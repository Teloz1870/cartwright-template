import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * VOICE-MINT-AFTER-MIC: since VOICE-TOKEN-EXPIRY-SWAP the ephemeral token can
 * open a Live session for its first minute only (`newSessionExpireTime`). The
 * overlay used to mint before `start()`, and `start()` asked for the
 * microphone before connecting — so a shopper who spent more than a minute on
 * the browser's permission prompt was refused at the connect. The client now
 * mints only after the microphone is granted, right before `live.connect`.
 */

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  apiKeys: [] as string[],
  sessionClose: vi.fn(),
}));

vi.mock("@google/genai", () => ({
  Modality: { AUDIO: "AUDIO" },
  GoogleGenAI: vi.fn(function GoogleGenAI(opts: { apiKey: string }) {
    mocks.apiKeys.push(opts.apiKey);
    return { live: { connect: mocks.connect } };
  }),
}));

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const trackStop = vi.fn();
const micStream = { getTracks: () => [{ stop: trackStop }] } as unknown as MediaStream;
let getUserMedia: ReturnType<typeof vi.fn>;

const audioContexts: FakeAudioContext[] = [];
class FakeAudioContext {
  constructor() {
    audioContexts.push(this);
  }
  state = "running";
  audioWorklet = { addModule: vi.fn(async () => {}) };
  createMediaStreamSource() {
    return { connect: vi.fn() };
  }
  async close() {
    this.state = "closed";
  }
}
class FakeAudioWorkletNode {
  port = { onmessage: null as unknown, close: vi.fn() };
  disconnect = vi.fn();
}

const MINTED = { token: "auth_tokens/fresh", sessionId: "sess-1", model: "gemini-live-test" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.apiKeys.length = 0;
  audioContexts.length = 0;
  mocks.connect.mockImplementation(async () => ({
    close: mocks.sessionClose,
    sendRealtimeInput: vi.fn(),
  }));
  getUserMedia = vi.fn(async () => micStream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("window", { AudioContext: FakeAudioContext });
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function newClient(mintToken: () => Promise<typeof MINTED>) {
  const { VoiceShopClient } = await import("@/lib/voice/client");
  const client = new VoiceShopClient({ mintToken });
  const errors: string[] = [];
  client.on("error", (e) => errors.push(e.message));
  return { client, errors };
}

/** Let every queued microtask run (the awaits inside start()). */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("VoiceShopClient.start — the token is minted after the microphone (VOICE-MINT-AFTER-MIC)", () => {
  it("does not mint while the permission prompt is open, then mints once and connects with that token", async () => {
    const prompt = deferred<MediaStream>();
    getUserMedia.mockImplementation(() => prompt.promise);
    const mintToken = vi.fn(async () => MINTED);
    const { client, errors } = await newClient(mintToken);

    const started = client.start();
    await flush();
    // The shopper is still on the browser's prompt: no token is ticking yet.
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(mintToken).not.toHaveBeenCalled();

    prompt.resolve(micStream);
    await expect(started).resolves.toBe(true);
    expect(mintToken).toHaveBeenCalledTimes(1);
    expect(mintToken.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.connect.mock.invocationCallOrder[0],
    );
    expect(mocks.apiKeys).toEqual([MINTED.token]);
    expect(mocks.connect.mock.calls[0][0].model).toBe(MINTED.model);
    expect(errors).toEqual([]);
  });

  it("mints nothing when the microphone is denied", async () => {
    getUserMedia.mockRejectedValue(new Error("Permission denied"));
    const mintToken = vi.fn(async () => MINTED);
    const { client, errors } = await newClient(mintToken);

    await expect(client.start()).resolves.toBe(false);
    expect(mintToken).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(errors).toEqual(["Permission denied"]);
  });

  it("mints nothing, and releases the mic, when the overlay is closed during the prompt", async () => {
    const prompt = deferred<MediaStream>();
    getUserMedia.mockImplementation(() => prompt.promise);
    const mintToken = vi.fn(async () => MINTED);
    const { client } = await newClient(mintToken);

    const started = client.start();
    await flush();
    await client.close();
    prompt.resolve(micStream);

    await expect(started).resolves.toBe(false);
    expect(mintToken).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
  });

  it("a second start() on the same client mints no second token", async () => {
    const mintToken = vi.fn(async () => MINTED);
    const { client } = await newClient(mintToken);

    const [first, second] = await Promise.all([client.start(), client.start()]);
    expect([first, second]).toEqual([true, false]);
    expect(mintToken).toHaveBeenCalledTimes(1);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
  });

  it("a failed mint surfaces its own message and never connects", async () => {
    const mintToken = vi.fn(async () => {
      throw new Error("Voice shopping has reached today's limit.");
    });
    const { client, errors } = await newClient(mintToken);

    await expect(client.start()).resolves.toBe(false);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(errors).toEqual(["Voice shopping has reached today's limit."]);
  });

  // The mint now runs after the microphone is granted, so a mint refused for
  // the daily cap or a rate limit (and a failed pipeline or connect) must give
  // the microphone back: the overlay stays open on the error.
  it.each([
    [
      "the mint",
      () => {},
      async () => {
        throw new Error("Voice shopping has reached today's limit.");
      },
    ],
    [
      "the connect",
      () => {
        mocks.connect.mockRejectedValue(new Error("socket refused"));
      },
      async () => MINTED,
    ],
    [
      "the audio pipeline",
      () => {
        class BrokenAudioContext extends FakeAudioContext {
          audioWorklet = { addModule: vi.fn(async () => { throw new Error("worklet"); }) };
        }
        vi.stubGlobal("window", { AudioContext: BrokenAudioContext });
      },
      async () => MINTED,
    ],
  ])("releases the microphone and the AudioContext when %s fails", async (_what, arrange, mint) => {
    arrange();
    const { client, errors } = await newClient(mint);

    await expect(client.start()).resolves.toBe(false);
    await flush();
    expect(errors).toHaveLength(1);
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(audioContexts).toHaveLength(1);
    expect(audioContexts[0].state).toBe("closed");
  });

  it("emits no error after close when the pending mint then fails", async () => {
    const minting = deferred<typeof MINTED>();
    const { client, errors } = await newClient(() => minting.promise);
    const states: string[] = [];
    client.on("state", (s) => states.push(s));

    const started = client.start();
    await flush();
    await client.close();
    minting.reject(new Error("network"));

    await expect(started).resolves.toBe(false);
    expect(errors).toEqual([]);
    expect(states.at(-1)).toBe("ended");
  });

  it("never connects when the overlay is closed while the token is being minted", async () => {
    const minting = deferred<typeof MINTED>();
    const mintToken = vi.fn(() => minting.promise);
    const { client } = await newClient(mintToken);

    const started = client.start();
    await flush();
    expect(mintToken).toHaveBeenCalledTimes(1);
    await client.close();
    minting.resolve(MINTED);

    await expect(started).resolves.toBe(false);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("mints nothing when the overlay is closed while the audio pipeline loads", async () => {
    const loading = deferred<void>();
    class SlowAudioContext extends FakeAudioContext {
      audioWorklet = { addModule: vi.fn(() => loading.promise) };
    }
    vi.stubGlobal("window", { AudioContext: SlowAudioContext });
    const mintToken = vi.fn(async () => MINTED);
    const { client } = await newClient(mintToken);

    const started = client.start();
    await flush();
    await client.close();
    loading.resolve();

    await expect(started).resolves.toBe(false);
    expect(mintToken).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("closes a session that opens after the overlay was closed", async () => {
    const opening = deferred<{ close: () => void; sendRealtimeInput: () => void }>();
    mocks.connect.mockImplementation(() => opening.promise);
    const { client } = await newClient(async () => MINTED);

    const started = client.start();
    await flush();
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    await client.close();
    opening.resolve({ close: mocks.sessionClose, sendRealtimeInput: vi.fn() });

    await expect(started).resolves.toBe(false);
    expect(mocks.sessionClose).toHaveBeenCalledTimes(1);
  });
});
