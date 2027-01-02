"use client";

import { GoogleGenAI, Modality } from "@google/genai";

/**
 * Voice plan phase 1.6: a browser-side WS wrapper around @google/genai's
 * ai.live.connect().
 *
 * The session runs directly from the browser → Google with an ephemeral token.
 * A server relay is deliberately avoided because (a) Vercel Fluid Compute cannot
 * host persistent WebSockets, and (b) Google's pre-committed setup message
 * + lockAdditionalFields guarantee that the session can only use the tools
 * the server side decided at token mint.
 *
 * Tool calls are still routed through the server via /api/live/tool-dispatch
 * so scope guards, confirmation gates and the audit log work identically to
 * the text chat.
 *
 * Audio handling:
 *   - Input: 16 kHz mono PCM (Google's requirement). An AudioContext with an AudioWorklet
 *     resamples the getUserMedia stream.
 *   - Output: Gemini sends 24 kHz PCM. We play it via an AudioContext with
 *     scheduled buffer sources to avoid glitches between frames.
 */

/** What /api/live/token answers with. */
export type MintedVoiceToken = {
  /** Ephemeral token name */
  token: string;
  /** Stable session-id (round-trip via /api/live/tool-dispatch) */
  sessionId: string;
  /** Model id; must match the setup minted server-side */
  model: string;
};

export type VoiceShopClientOptions = {
  /**
   * Mints the one-use ephemeral token (POST /api/live/token). `start()` calls
   * it once, only AFTER the microphone is granted and right before
   * `live.connect`: the token can open a session for its first minute only
   * (`newSessionExpireTime`), and a shopper can sit on the browser's
   * permission prompt longer than that (VOICE-MINT-AFTER-MIC). A denied
   * microphone, or a client closed during the prompt, mints nothing. Throw to
   * fail the start; an `Error`'s message is emitted as is.
   */
  mintToken: () => Promise<MintedVoiceToken>;
};

export type ToolCallFrame = {
  functionCalls: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
  }>;
};

export type ToolResponsePayload = {
  result?: unknown;
  error?: string;
};

export type VoiceShopState =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "ended"
  | "error";

type Listeners = {
  state?: (state: VoiceShopState) => void;
  transcript?: (text: string, isFinal: boolean) => void;
  toolCall?: (frame: ToolCallFrame) => void;
  error?: (err: Error) => void;
};

const TARGET_INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;

/**
 * The AudioWorklet code is inlined as a Blob URL so we avoid build-tool friction
 * (Next.js + Turbopack do not handle AudioWorklet loading transparently).
 * The worklet down-samples mic input to 16 kHz mono and emits Float32 frames.
 */
const PCM_WORKLET_SOURCE = `
class PCMCaptureProcessor extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    this.targetRate = opts.processorOptions.targetRate;
    this.sourceRate = sampleRate;
    this.ratio = this.sourceRate / this.targetRate;
    this.acc = 0;
    this.buffer = [];
    this.FRAME_SIZE = 1600; // 100ms ved 16 kHz
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    for (let i = 0; i < channel.length; i++) {
      this.acc += 1;
      if (this.acc >= this.ratio) {
        this.acc -= this.ratio;
        this.buffer.push(channel[i]);
        if (this.buffer.length >= this.FRAME_SIZE) {
          const out = new Float32Array(this.buffer);
          this.buffer = [];
          this.port.postMessage(out, [out.buffer]);
        }
      }
    }
    return true;
  }
}
registerProcessor('pcm-capture', PCMCaptureProcessor);
`;

export class VoiceShopClient {
  private readonly opts: VoiceShopClientOptions;
  private readonly listeners: Listeners = {};

  private session: Awaited<
    ReturnType<GoogleGenAI["live"]["connect"]>
  > | null = null;
  private audioCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private playbackCursor = 0;
  private startedAt = 0;
  private videoTimer: ReturnType<typeof setInterval> | null = null;
  private videoStream: MediaStream | null = null;
  private state: VoiceShopState = "idle";
  /** One client, one start, one token. */
  private startCalled = false;
  /** Set by close(); start() checks it after every await. */
  private closed = false;

  constructor(opts: VoiceShopClientOptions) {
    this.opts = opts;
  }

  on<K extends keyof Listeners>(event: K, handler: Listeners[K]) {
    this.listeners[event] = handler;
  }

  /** Total session-tid i minutter siden start() blev kaldt. */
  get sessionMinutes(): number {
    if (!this.startedAt) return 0;
    return (Date.now() - this.startedAt) / 60_000;
  }

  /**
   * Asks for the microphone, mints the token, connects. Resolves `true` once
   * the session is open; `false` when it failed (the `error` listener has the
   * reason), was closed meanwhile, or this client was already started.
   */
  async start(): Promise<boolean> {
    if (this.startCalled) return false;
    this.startCalled = true;
    this.setState("connecting");
    this.startedAt = Date.now();

    let mic: MediaStream;
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, sampleRate: 48000, echoCancellation: true },
      });
    } catch (err) {
      return this.failStart(err, "Microphone access was denied.");
    }
    if (this.closed) {
      // Closed while the permission prompt was open: release the mic, mint nothing.
      mic.getTracks().forEach((t) => t.stop());
      return false;
    }
    this.mediaStream = mic;

    this.audioCtx = new (window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext)({
      sampleRate: OUTPUT_SAMPLE_RATE,
    });

    const workletBlob = new Blob([PCM_WORKLET_SOURCE], {
      type: "application/javascript",
    });
    const workletUrl = URL.createObjectURL(workletBlob);
    try {
      await this.audioCtx.audioWorklet.addModule(workletUrl);
    } catch (err) {
      URL.revokeObjectURL(workletUrl);
      return this.failStart(err, "Kunne ikke starte audio-pipeline.");
    }
    URL.revokeObjectURL(workletUrl);
    if (this.closed) return false;

    try {
      // Minted here, not before the permission prompt: the open window starts
      // at the mint, so the connect below lands within it.
      const minted = await this.opts.mintToken();
      if (this.closed) return false;
      const ai = new GoogleGenAI({
        apiKey: minted.token,
        httpOptions: { apiVersion: "v1alpha" },
      });

      const session = await ai.live.connect({
        model: minted.model,
        // The config field is pre-committed in the token setup; we cannot change
        // it here, but the SDK requires a minimal default.
        config: { responseModalities: [Modality.AUDIO] },
        callbacks: {
          onopen: () => this.setState("listening"),
          onmessage: (msg: unknown) => this.handleServerMessage(msg),
          onerror: (err: unknown) => {
            this.emitError(err, "Voice-forbindelsen blev afbrudt.");
          },
          onclose: () => {
            if (this.state !== "ended") this.setState("ended");
          },
        },
      });
      if (this.closed) {
        session.close();
        return false;
      }
      this.session = session;
    } catch (err) {
      return this.failStart(err, "Kunne ikke forbinde til voice-service.");
    }

    const source = this.audioCtx.createMediaStreamSource(this.mediaStream);
    this.workletNode = new AudioWorkletNode(this.audioCtx, "pcm-capture", {
      processorOptions: { targetRate: TARGET_INPUT_SAMPLE_RATE },
    });
    this.workletNode.port.onmessage = (e: MessageEvent<Float32Array>) => {
      this.sendAudioFrame(e.data);
    };
    source.connect(this.workletNode);
    return true;
  }

  /** Send one 16 kHz mono PCM frame to Gemini. */
  private sendAudioFrame(pcm: Float32Array): void {
    if (!this.session) return;
    const int16 = float32ToInt16(pcm);
    const base64 = base64FromArrayBuffer(int16.buffer as ArrayBuffer);
    this.session.sendRealtimeInput({
      audio: { data: base64, mimeType: `audio/pcm;rate=${TARGET_INPUT_SAMPLE_RATE}` },
    });
  }

  /**
   * Start sampling video frames at 1 fps from getUserMedia. The rear camera on
   * mobile if available (facingMode: 'environment').
   */
  async startVideo(): Promise<void> {
    if (this.videoStream) return;
    try {
      this.videoStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: 1280, height: 720 },
      });
    } catch (err) {
      this.emitError(err, "Camera access was denied.");
      return;
    }
    const track = this.videoStream.getVideoTracks()[0];
    const imageCapture =
      typeof (window as unknown as { ImageCapture?: unknown }).ImageCapture ===
      "function"
        ? new (window as unknown as { ImageCapture: new (t: MediaStreamTrack) => { grabFrame: () => Promise<ImageBitmap> } }).ImageCapture(track)
        : null;

    this.videoTimer = setInterval(async () => {
      if (!this.session) return;
      try {
        let blob: Blob;
        if (imageCapture) {
          const bitmap = await imageCapture.grabFrame();
          const canvas = document.createElement("canvas");
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
          blob = await new Promise<Blob>((resolve, reject) =>
            canvas.toBlob(
              (b) => (b ? resolve(b) : reject(new Error("toBlob failed"))),
              "image/jpeg",
              0.7,
            ),
          );
        } else {
          // Fallback: <video> + canvas-grab
          const video = document.createElement("video");
          video.srcObject = this.videoStream;
          await video.play();
          const canvas = document.createElement("canvas");
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          canvas.getContext("2d")?.drawImage(video, 0, 0);
          blob = await new Promise<Blob>((resolve, reject) =>
            canvas.toBlob(
              (b) => (b ? resolve(b) : reject(new Error("toBlob failed"))),
              "image/jpeg",
              0.7,
            ),
          );
        }
        const buf = await blob.arrayBuffer();
        const base64 = base64FromArrayBuffer(buf);
        this.session.sendRealtimeInput({
          video: { data: base64, mimeType: "image/jpeg" },
        });
      } catch {
        // A frame failure is silent — the next tick tries again
      }
    }, 1000);
  }

  stopVideo(): void {
    if (this.videoTimer) {
      clearInterval(this.videoTimer);
      this.videoTimer = null;
    }
    this.videoStream?.getTracks().forEach((t) => t.stop());
    this.videoStream = null;
  }

  /**
   * The browser calls this after it has POSTed to /api/live/tool-dispatch
   * and got `kind: "result"`. Forwards Gemini's BidiGenerateContentToolResponse.
   */
  sendToolResponse(payload: {
    functionResponses: Array<{ id: string; name: string; response: unknown }>;
  }): void {
    if (!this.session) return;
    // Google's type signature requires response: Record<string, unknown>, but in
    // practice we can send our discriminated {result|error} shape — cast.
    this.session.sendToolResponse(
      payload as unknown as Parameters<typeof this.session.sendToolResponse>[0],
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    this.setState("ended");
    if (this.workletNode) {
      try {
        this.workletNode.port.close();
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    this.stopVideo();
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // ignore
      }
      this.session = null;
    }
    await this.releaseCapture();
  }

  /**
   * A start() that fails after the microphone was granted (the audio
   * pipeline, the mint — a daily cap, a rate limit — or the connect) gives the
   * microphone and the AudioContext back at once: the overlay stays open on
   * the error, and the browser's mic-in-use indicator must not stay lit
   * behind it. A client closed meanwhile emits no error after its "ended".
   */
  private failStart(err: unknown, fallback: string): false {
    void this.releaseCapture();
    if (!this.closed) this.emitError(err, fallback);
    return false;
  }

  /** Stops the microphone tracks and closes the AudioContext. */
  private async releaseCapture(): Promise<void> {
    this.mediaStream?.getTracks().forEach((t) => t.stop());
    this.mediaStream = null;
    const ctx = this.audioCtx;
    this.audioCtx = null;
    if (ctx && ctx.state !== "closed") {
      try {
        await ctx.close();
      } catch {
        // ignore
      }
    }
  }

  private handleServerMessage(msg: unknown): void {
    const m = msg as {
      serverContent?: {
        modelTurn?: {
          parts?: Array<{
            inlineData?: { data: string; mimeType: string };
            text?: string;
          }>;
        };
        turnComplete?: boolean;
        outputTranscription?: { text: string };
        inputTranscription?: { text: string };
      };
      toolCall?: ToolCallFrame;
    };

    if (m.toolCall) {
      this.setState("thinking");
      this.listeners.toolCall?.(m.toolCall);
      return;
    }

    if (m.serverContent) {
      const sc = m.serverContent;
      if (sc.outputTranscription?.text) {
        this.listeners.transcript?.(sc.outputTranscription.text, false);
      }
      if (sc.inputTranscription?.text) {
        this.listeners.transcript?.(sc.inputTranscription.text, false);
      }
      const parts = sc.modelTurn?.parts ?? [];
      for (const part of parts) {
        if (part.inlineData?.data && part.inlineData.mimeType.startsWith("audio")) {
          this.setState("speaking");
          this.playAudioChunk(part.inlineData.data);
        }
        if (part.text) {
          this.listeners.transcript?.(part.text, false);
        }
      }
      if (sc.turnComplete) {
        this.listeners.transcript?.("", true);
        this.setState("listening");
      }
    }
  }

  private playAudioChunk(base64: string): void {
    if (!this.audioCtx) return;
    const bytes = arrayBufferFromBase64(base64);
    const int16 = new Int16Array(bytes);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768;
    }
    const audioBuffer = this.audioCtx.createBuffer(
      1,
      float32.length,
      OUTPUT_SAMPLE_RATE,
    );
    audioBuffer.getChannelData(0).set(float32);
    const source = this.audioCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.audioCtx.destination);
    const startAt = Math.max(this.audioCtx.currentTime, this.playbackCursor);
    source.start(startAt);
    this.playbackCursor = startAt + audioBuffer.duration;
  }

  private setState(next: VoiceShopState): void {
    if (this.state === next) return;
    this.state = next;
    this.listeners.state?.(next);
  }

  private emitError(err: unknown, fallback: string): void {
    const e = err instanceof Error ? err : new Error(fallback);
    this.setState("error");
    this.listeners.error?.(e);
  }
}

// ── Utilities ───────────────────────────────────────────────────────────────

function float32ToInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const clamped = Math.max(-1, Math.min(1, input[i]));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

function base64FromArrayBuffer(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function arrayBufferFromBase64(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}
