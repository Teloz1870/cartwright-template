import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { _resetUntrustedProxyWarningForTest } from "@/lib/trusted-client-ip";

/**
 * REVIEWS-XFF + VOICE-XFF — the review submit route (`/api/reviews`, handler in
 * plugins/reviews/api/submit.ts) and the voice-shop token mint
 * (`/api/live/token`) key their per-client limits on `trustedClientIp`, not on
 * the raw first hop of `x-forwarded-for`. Self-hosted that header is the
 * client's own text (Next fills it only when the request has none), so a fresh
 * forged value per request was a fresh bucket per request.
 *
 * Unidentified clients ("unknown" — self-hosted without
 * CARTWRIGHT_TRUST_PROXY_IP_HEADERS):
 *   - reviews are limited per product, not in one shop-wide bucket (five
 *     reviews an hour from anyone would otherwise refuse every other customer);
 *   - the voice token mint shares one bucket — a session costs money, and
 *     canStartVoiceSession caps the day's spend on top.
 *
 * The limiters are the real in-memory ones; vi.resetModules() gives every test
 * fresh buckets.
 */

const mocks = vi.hoisted(() => ({
  productFindUnique: vi.fn(),
  reviewCreate: vi.fn(),
  canStartVoiceSession: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/db", () => ({
  prisma: {
    product: { findUnique: (a: unknown) => mocks.productFindUnique(a) },
    productReview: { create: (a: unknown) => mocks.reviewCreate(a) },
    order: { findFirst: vi.fn(), findUnique: vi.fn() },
    auditLog: { create: vi.fn(async () => ({})) },
  },
}));
vi.mock("@/plugins/reviews/lib/review-token", () => ({ verifyReviewToken: () => null }));
vi.mock("botid/server", () => ({ checkBotId: async () => ({ isBot: false }) }));
vi.mock("@google/genai", () => ({ GoogleGenAI: vi.fn() }));
vi.mock("@/lib/voice/settings", () => ({
  canStartVoiceSession: () => mocks.canStartVoiceSession(),
  getVoiceShopSettings: vi.fn(),
}));
vi.mock("@/lib/voice/tools", () => ({ buildVoiceShopTools: vi.fn() }));
vi.mock("@/lib/voice/prompts", () => ({ buildVoiceShopPrompt: vi.fn() }));
vi.mock("@/lib/brand", () => ({ getBrand: vi.fn() }));

async function submitReview(productId: string, headers: Record<string, string>) {
  const { POST } = await import("@/plugins/reviews/api/submit");
  return POST(
    new NextRequest("http://localhost:3000/api/reviews", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        productId,
        rating: 5,
        body: "Lovely product, would buy again.",
        authorEmail: "kunde@example.test",
      }),
    }),
  );
}

async function mintVoiceToken(headers: Record<string, string>) {
  const { POST } = await import("@/app/api/live/token/route");
  return POST(new NextRequest("http://localhost:3000/api/live/token", { method: "POST", headers }));
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  _resetUntrustedProxyWarningForTest();
  mocks.productFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    id: where.id,
    deletedAt: null,
  }));
  mocks.reviewCreate.mockResolvedValue({ id: "rev_1" });
  // Stops the mint right after the limiter with a 503, before any Google call.
  mocks.canStartVoiceSession.mockResolvedValue({ ok: false, reason: "disabled" });
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("review submit — per-client key (REVIEWS-XFF)", () => {
  it("self-hosted without the trust variable: a forged x-forwarded-for per request is not a fresh bucket", async () => {
    const statuses: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const res = await submitReview("prod_a", { "x-forwarded-for": `198.51.100.${i}` });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(mocks.reviewCreate).toHaveBeenCalledTimes(5);
  });

  it("self-hosted without the trust variable: one product's full bucket does not refuse a review of another", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await submitReview("prod_a", {})).status).toBe(200);
    }
    expect((await submitReview("prod_a", {})).status).toBe(429);
    expect((await submitReview("prod_b", {})).status).toBe(200);
  });

  it("an unknown product is refused before it gets a bucket of its own", async () => {
    mocks.productFindUnique.mockResolvedValue(null);
    for (let i = 0; i < 7; i++) {
      expect((await submitReview("ghost", {})).status).toBe(404);
    }
    expect(mocks.reviewCreate).not.toHaveBeenCalled();
  });

  it("on Vercel, keys on Vercel's own forwarded-for, not the client's x-forwarded-for", async () => {
    vi.stubEnv("VERCEL", "1");
    const statuses: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const res = await submitReview(`prod_${i}`, {
        "x-vercel-forwarded-for": "203.0.113.7",
        "x-forwarded-for": `198.51.100.${i}`,
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    // Another client of the same shop is unaffected.
    const other = await submitReview("prod_1", { "x-vercel-forwarded-for": "203.0.113.8" });
    expect(other.status).toBe(200);
  });

  // A known client keeps exactly the old per-IP bucket — no per-product limit on
  // top. All three canaries run on Vercel: a sixth visitor reviewing the same
  // product within the hour must not be refused.
  it("a known client has no per-product limit: six visitors review one product (Vercel and a trusted proxy)", async () => {
    vi.stubEnv("VERCEL", "1");
    for (let i = 1; i <= 6; i++) {
      expect((await submitReview("prod_same", { "x-vercel-forwarded-for": `203.0.113.${i}` })).status).toBe(200);
    }
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "true");
    for (let i = 1; i <= 6; i++) {
      expect((await submitReview("prod_other", { "x-forwarded-for": `192.0.2.${i}` })).status).toBe(200);
    }
    expect(mocks.reviewCreate).toHaveBeenCalledTimes(12);
  });

  it("behind a trusted proxy, keys on the proxy's normalised first hop", async () => {
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "true");
    for (let i = 1; i <= 5; i++) {
      expect((await submitReview(`prod_${i}`, { "x-forwarded-for": " 192.0.2.4 , 10.0.0.1" })).status).toBe(200);
    }
    expect((await submitReview("prod_9", { "x-forwarded-for": "192.0.2.4" })).status).toBe(429);
    expect((await submitReview("prod_9", { "x-forwarded-for": "192.0.2.5" })).status).toBe(200);
  });
});

describe("voice token mint — per-client key (VOICE-XFF)", () => {
  it("self-hosted without the trust variable: a forged x-forwarded-for per request is not a fresh bucket", async () => {
    const statuses: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const res = await mintVoiceToken({ "x-forwarded-for": `198.51.100.${i}` });
      statuses.push(res.status);
    }
    // 503 = past the limiter (canStartVoiceSession says disabled); 429 = limited.
    expect(statuses).toEqual([503, 503, 503, 429]);
    expect(mocks.canStartVoiceSession).toHaveBeenCalledTimes(3);
  });

  it("on Vercel, keys on Vercel's own forwarded-for, not the client's x-forwarded-for", async () => {
    vi.stubEnv("VERCEL", "1");
    const statuses: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const res = await mintVoiceToken({
        "x-vercel-forwarded-for": "203.0.113.7",
        "x-forwarded-for": `198.51.100.${i}`,
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([503, 503, 503, 429]);
    const other = await mintVoiceToken({ "x-vercel-forwarded-for": "203.0.113.8" });
    expect(other.status).toBe(503);
  });
});
