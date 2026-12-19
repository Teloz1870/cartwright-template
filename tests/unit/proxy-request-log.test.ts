import { afterEach, describe, expect, it, vi } from "vitest";
// The real request/response classes, not the minimal tests/shims/next-server.ts:
// next-intl's middleware runs for real behind proxy.ts.
import { NextRequest } from "next/dist/server/web/spec-extension/request";
import { NextResponse } from "next/dist/server/web/spec-extension/response";

/**
 * HØST-KZ-1-a — the proxy's per-request log line never carries the query.
 *
 * Until v0.69.0 `proxy.ts` ran `console.log("… Full URL:", req.nextUrl.toString())`
 * on every request the matcher covers, in production too. The matcher covers
 * `/account/reset-password?token=…` (the link in the reset mail) and the auth
 * callbacks under `/api`, so the host's request logs held live reset and
 * magic-link tokens. Found while comparing KompositZaun's proxy with the engine's
 * (the shop had already made its own log development-only).
 *
 * Production: no request log at all. Development: the path, never the query.
 * Every brand value the proxy reads is set here, so the file passes in a
 * scaffold whose own brand.config differs.
 */

const ORIGIN = "https://shop.example";
const SECRET = "tok_9f3a1c";
const BRAND = { locales: ["da", "en"], defaultLocale: "da", urls: { localePrefix: "always" } };

type Handler = (req: NextRequest) => Promise<Response> | Response;

async function loadProxy(nodeEnv: string) {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", nodeEnv);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const shim = await vi.importActual<Record<string, unknown>>("next/server");
  vi.doMock("next/server", () => ({ ...shim, NextRequest, NextResponse }));
  const actual = await vi.importActual<typeof import("@/brand.config")>("@/brand.config");
  vi.doMock("@/brand.config", () => ({ ...actual, brand: { ...actual.brand, ...BRAND } }));
  vi.doMock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
  vi.doMock("@/lib/auth.config", () => ({ default: {} }));
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://stub.upstash.io");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "stub-token");
  vi.doMock("@upstash/redis", () => ({ Redis: { fromEnv: () => ({ get: async () => null }) } }));
  vi.doMock("@upstash/ratelimit", () => ({
    Ratelimit: Object.assign(
      class {
        limit = async () => ({ success: true, limit: 20, remaining: 19, reset: Date.now() + 10_000 });
      },
      { slidingWindow: () => ({}) },
    ),
  }));
  const proxy = (await import("@/proxy")).default as unknown as Handler;
  return { proxy, log };
}

const request = (path: string) =>
  Object.assign(new NextRequest(new URL(path, ORIGIN)), { auth: null });

const PATHS = [
  `/da/account/reset-password?token=${SECRET}`,
  `/account/reset-password?token=${SECRET}`,
  `/api/auth/callback/resend?token=${SECRET}&email=a%40b.dk`,
  `/da/produkter?utm_source=${SECRET}`,
];

const logged = (log: { mock: { calls: unknown[][] } }): string[] =>
  log.mock.calls.map((args: unknown[]) => args.map(String).join(" "));

afterEach(() => {
  for (const mod of [
    "@/brand.config",
    "next/server",
    "next-auth",
    "@/lib/auth.config",
    "@upstash/redis",
    "@upstash/ratelimit",
  ]) {
    vi.doUnmock(mod);
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("the proxy's request log", () => {
  it("writes no request line in production — a reset or magic-link token never reaches the host's logs", async () => {
    const { proxy, log } = await loadProxy("production");
    for (const path of PATHS) await proxy(request(path));
    const lines = logged(log);
    expect(lines.filter((line) => line.includes("[Proxy Middleware] Path"))).toEqual([]);
    expect(lines.filter((line) => line.includes(SECRET))).toEqual([]);
  });

  it("logs the path in development, never the query", async () => {
    const { proxy, log } = await loadProxy("development");
    for (const path of PATHS) await proxy(request(path));
    const lines = logged(log).filter((line) => line.includes("[Proxy Middleware] Path"));
    expect(lines).toEqual(PATHS.map((path) => `[Proxy Middleware] Path: ${path.split("?")[0]}`));
    expect(logged(log).filter((line) => line.includes(SECRET))).toEqual([]);
  });
});
