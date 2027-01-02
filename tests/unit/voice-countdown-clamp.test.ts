import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

/**
 * VOICE-COUNTDOWN-CLAMP: the token's session cut clamps the stored
 * per-session minutes to 1–60, but the overlay countdown got the raw row
 * value. A SitePack-restored 0 left the overlay without a countdown that ever
 * closed; 120 let Google cut the session long before the countdown said so.
 * Both readers now share `clampSessionMinutes`.
 */

const mocks = vi.hoisted(() => ({ maxMinutesPerSession: 5 as number }));

vi.mock("@/brand.config", () => ({ brand: { features: { voiceShop: true } } }));
vi.mock("@/lib/voice/settings", () => ({
  getVoiceShopSettings: async () => ({
    configured: true,
    visionEnabled: false,
    maxMinutesPerSession: mocks.maxMinutesPerSession,
  }),
}));
vi.mock("@/components/voice/VoiceShopButton", () => ({ default: () => null }));

async function countdownMinutes(stored: number): Promise<number> {
  mocks.maxMinutesPerSession = stored;
  const { default: VoiceShopMount } = await import("@/components/voice/VoiceShopMount");
  const el = (await VoiceShopMount()) as ReactElement<{
    capabilities: { maxMinutes: number };
  }>;
  return el.props.capabilities.maxMinutes;
}

beforeEach(() => {
  vi.resetModules();
});

describe("VoiceShopMount — the countdown gets the token's clamp (VOICE-COUNTDOWN-CLAMP)", () => {
  it("passes an in-range value through", async () => {
    expect(await countdownMinutes(30)).toBe(30);
  });

  it("raises a restored 0 to the 1-minute floor", async () => {
    expect(await countdownMinutes(0)).toBe(1);
  });

  it("caps a restored 120 at the 60 minutes the token allows", async () => {
    expect(await countdownMinutes(120)).toBe(60);
  });

  it("falls back to the default for a value that is not a number", async () => {
    expect(await countdownMinutes(Number.NaN)).toBe(5);
  });
});

describe("clampSessionMinutes", () => {
  it("clamps to 1–60 and falls back to the default for NaN or ±Infinity", async () => {
    const { clampSessionMinutes, DEFAULT_SESSION_MINUTES } = await import(
      "@/lib/voice/session-minutes"
    );
    expect(DEFAULT_SESSION_MINUTES).toBe(5);
    expect(clampSessionMinutes(-3)).toBe(1);
    expect(clampSessionMinutes(1)).toBe(1);
    expect(clampSessionMinutes(60)).toBe(60);
    expect(clampSessionMinutes(61)).toBe(60);
    expect(clampSessionMinutes(Number.NaN)).toBe(5);
    expect(clampSessionMinutes(Number.POSITIVE_INFINITY)).toBe(5);
    expect(clampSessionMinutes(Number.NEGATIVE_INFINITY)).toBe(5);
  });
});
