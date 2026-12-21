import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * VOICE-TOKEN-EXPIRY-SWAP: the configured per-session minutes must sit on the
 * token's `expireTime` (Google rejects the session's messages after it) and
 * the short open window on `newSessionExpireTime` (Google refuses to START a
 * session after it). Swapped, Google cut every voice session about a minute
 * after the mint, whatever the shop configured.
 */

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  settings: { maxMinutesPerSession: 5 },
}));

vi.mock("@/lib/db", () => ({ prisma: { auditLog: { create: vi.fn(async () => ({})) } } }));
vi.mock("botid/server", () => ({ checkBotId: async () => ({ isBot: false }) }));
vi.mock("@google/genai", () => ({
  GoogleGenAI: vi.fn(function GoogleGenAI() {
    return { authTokens: { create: mocks.create } };
  }),
}));
vi.mock("@/lib/voice/settings", () => ({
  canStartVoiceSession: async () => ({ ok: true, minutesRemainingToday: 60 }),
  getVoiceShopSettings: async () => ({
    apiKey: "test-key",
    allowedTools: [],
    model: "gemini-live-test",
    voice: "Puck",
    visionEnabled: false,
    ...mocks.settings,
  }),
}));
vi.mock("@/lib/voice/tools", () => ({
  buildVoiceShopTools: () => ({ effectiveTools: ["search_products"], geminiTools: [] }),
}));
vi.mock("@/lib/voice/prompts", () => ({ buildVoiceShopPrompt: () => "prompt" }));
vi.mock("@/lib/brand", () => ({ getBrand: async () => ({}) }));

const NOW = new Date("2026-12-19T12:00:00.000Z");
const MINUTE = 60 * 1000;

async function mint(): Promise<{
  status: number;
  config: { expireTime: string; newSessionExpireTime: string; uses: number };
  body: { expiresAt: string };
}> {
  const { POST } = await import("@/app/api/live/token/route");
  const res = await POST(
    new NextRequest("http://localhost:3000/api/live/token", { method: "POST" }),
  );
  expect(mocks.create).toHaveBeenCalledTimes(1);
  return {
    status: res.status,
    config: mocks.create.mock.calls[0][0].config,
    body: await res.json(),
  };
}

function offsetMs(iso: string): number {
  return new Date(iso).getTime() - NOW.getTime();
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.create.mockResolvedValue({ name: "auth_tokens/test" });
  mocks.settings.maxMinutesPerSession = 5;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /api/live/token — token expiry (VOICE-TOKEN-EXPIRY-SWAP)", () => {
  it("cuts the session at the configured minutes plus the one-minute grace, and opens it within a minute", async () => {
    const { status, config, body } = await mint();
    expect(status).toBe(200);
    expect(offsetMs(config.expireTime)).toBe(5 * MINUTE + MINUTE);
    expect(offsetMs(config.newSessionExpireTime)).toBe(MINUTE);
    expect(config.uses).toBe(1);
    expect(body.expiresAt).toBe(config.expireTime);
  });

  it("follows the configured minutes, not a fixed minute", async () => {
    mocks.settings.maxMinutesPerSession = 30;
    const { config } = await mint();
    expect(offsetMs(config.expireTime)).toBe(30 * MINUTE + MINUTE);
    expect(offsetMs(config.newSessionExpireTime)).toBe(MINUTE);
  });

  it("never trusts a stored value beyond the admin form's 1–60 bounds", async () => {
    mocks.settings.maxMinutesPerSession = 100_000; // would be > 20 h — Google refuses it
    const high = await mint();
    expect(offsetMs(high.config.expireTime)).toBe(60 * MINUTE + MINUTE);

    vi.clearAllMocks();
    mocks.create.mockResolvedValue({ name: "auth_tokens/test" });
    vi.resetModules();
    mocks.settings.maxMinutesPerSession = 0;
    const low = await mint();
    expect(offsetMs(low.config.expireTime)).toBe(1 * MINUTE + MINUTE);
    expect(offsetMs(low.config.newSessionExpireTime)).toBe(MINUTE);
  });

  it("falls back to the default minutes for a stored value that is not a number, never a 500", async () => {
    mocks.settings.maxMinutesPerSession = Number.NaN;
    const { status, config } = await mint();
    expect(status).toBe(200);
    expect(offsetMs(config.expireTime)).toBe(5 * MINUTE + MINUTE);
    expect(offsetMs(config.newSessionExpireTime)).toBe(MINUTE);
  });
});
