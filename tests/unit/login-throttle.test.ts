import { describe, it, expect, beforeEach } from "vitest";
import {
  checkLoginAttempt,
  normalizeIp,
  loginClientIp,
} from "@/lib/auth/login-throttle";
import { loginPerEmailLimiter, loginPerIpLimiter } from "@/lib/rate-limit";

/**
 * Login brute-force throttle (parity-audit gap #3). Verifies that repeated
 * attempts against one account (or from one IP) eventually get blocked, that
 * the two axes are independent, and that key normalization holds.
 */
describe("login brute-force throttle", () => {
  beforeEach(() => {
    loginPerEmailLimiter.reset();
    loginPerIpLimiter.reset();
  });

  it("allows the first burst then blocks once the per-email bucket drains", () => {
    const attempt = () =>
      checkLoginAttempt({ email: "victim@example.com", ip: "10.0.0.1" });

    // per-email capacity is 5; per-IP is 10 — email is the tighter axis here.
    const results = Array.from({ length: 6 }, attempt);
    const allowed = results.filter((r) => r.allowed).length;

    expect(allowed).toBe(5);
    expect(results[5].allowed).toBe(false);
    expect(results[5].retryAfterSec).toBeGreaterThan(0);
  });

  it("blocks a single noisy IP spreading across many accounts (per-IP axis)", () => {
    // Different email each time so the per-email bucket never drains; only the
    // per-IP bucket (capacity 10) can stop this credential-stuffing pattern.
    const results = Array.from({ length: 11 }, (_, i) =>
      checkLoginAttempt({ email: `user${i}@example.com`, ip: "203.0.113.9" }),
    );
    const allowed = results.filter((r) => r.allowed).length;

    expect(allowed).toBe(10);
    expect(results[10].allowed).toBe(false);
  });

  it("keeps the two axes independent (a blocked email doesn't block other IPs)", () => {
    // Drain victim@'s email bucket from one IP.
    for (let i = 0; i < 5; i++) {
      checkLoginAttempt({ email: "victim@example.com", ip: "10.0.0.1" });
    }
    const blocked = checkLoginAttempt({
      email: "victim@example.com",
      ip: "10.0.0.1",
    });
    expect(blocked.allowed).toBe(false);

    // A DIFFERENT account from a DIFFERENT IP is unaffected.
    const other = checkLoginAttempt({
      email: "someone@example.com",
      ip: "10.0.0.2",
    });
    expect(other.allowed).toBe(true);
  });

  it("normalizes email case/whitespace into the same bucket", () => {
    for (let i = 0; i < 5; i++) {
      checkLoginAttempt({ email: "Admin@Example.com", ip: "1.1.1.1" });
    }
    // Same account, different casing + trailing space → must hit same bucket.
    const blocked = checkLoginAttempt({
      email: "  admin@example.com ",
      ip: "9.9.9.9", // fresh IP so only the email axis can block
    });
    expect(blocked.allowed).toBe(false);
  });

  it("normalizeIp takes the first hop of an x-forwarded-for chain", () => {
    expect(normalizeIp("203.0.113.1, 70.41.3.18, 150.172.238.178")).toBe(
      "203.0.113.1",
    );
    expect(normalizeIp(" 198.51.100.7 ")).toBe("198.51.100.7");
    expect(normalizeIp(null)).toBe("");
    expect(normalizeIp(undefined)).toBe("");
  });

  // LOGIN-THROTTLE-IP (sikkerhedsnatten 2026-12-07): the address comes through
  // trustedClientIp, never from the raw headers.
  it("loginClientIp ignores a client-set X-Forwarded-For on a self-hosted server without a trusted proxy", () => {
    const req = new Request("https://shop.example/api/auth", {
      headers: { "x-forwarded-for": "203.0.113.5", "x-real-ip": "203.0.113.6", "cf-connecting-ip": "203.0.113.7" },
    });
    expect(loginClientIp(req, { vercel: undefined, trustProxyIpHeaders: undefined })).toBe("unknown");
  });

  it("loginClientIp reads the address on Vercel and behind a trusted self-hosted proxy", () => {
    const req = new Request("https://shop.example/api/auth", {
      headers: { "x-vercel-forwarded-for": "198.51.100.1", "x-forwarded-for": "203.0.113.5" },
    });
    expect(loginClientIp(req, { vercel: "1", trustProxyIpHeaders: undefined })).toBe("198.51.100.1");
    expect(loginClientIp(req, { vercel: undefined, trustProxyIpHeaders: "true" })).toBe("203.0.113.5");
  });

  it("loginClientIp answers unknown for a request without headers", () => {
    expect(loginClientIp(undefined)).toBe("unknown");
    expect(loginClientIp({})).toBe("unknown");
  });

  it("a forged address per attempt no longer gets a fresh bucket: the account's own bucket still closes", () => {
    const env = { vercel: undefined, trustProxyIpHeaders: undefined };
    const results = Array.from({ length: 6 }, (_, i) => {
      const req = new Request("https://shop.example/api/auth", {
        headers: { "x-forwarded-for": `198.51.100.${i}` },
      });
      return checkLoginAttempt({ email: "admin@example.com", ip: loginClientIp(req, env) });
    });
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect(results[5].allowed).toBe(false);
  });

  it("an unknown client is throttled per email only, so one client cannot lock everyone out", () => {
    // 11 attempts spread over accounts from unidentifiable clients: with one
    // shared "unknown" IP bucket (capacity 10) the 11th — any account, the
    // admin's included — would be refused.
    const results = Array.from({ length: 11 }, (_, i) =>
      checkLoginAttempt({ email: `user${i}@example.com`, ip: "unknown" }),
    );
    expect(results.every((r) => r.allowed)).toBe(true);
    expect(checkLoginAttempt({ email: "admin@example.com", ip: "unknown" }).allowed).toBe(true);
    expect(checkLoginAttempt({ email: "admin@example.com", ip: "" }).allowed).toBe(true);
  });

  it("the Credentials authorize() reads the address through loginClientIp, not the raw headers", async () => {
    const fs = await import("node:fs");
    const auth = fs.readFileSync("lib/auth.ts", "utf8");
    const authorize = auth.slice(auth.indexOf("async authorize(credentials, request)"));
    expect(authorize.indexOf("loginClientIp(request)")).toBeGreaterThan(-1);
    // The address reaches the throttle unchanged (falsifier R1: a pin on the
    // call alone let `loginClientIp(request) && "unknown"` through).
    expect(authorize).toMatch(/const ip = loginClientIp\(request\);\s*const throttle = checkLoginAttempt\(\{ email, ip \}\);/);
    expect(authorize.indexOf("loginClientIp(request)")).toBeLessThan(authorize.indexOf("checkLoginAttempt("));
    expect(authorize.slice(0, authorize.indexOf("checkLoginAttempt("))).not.toMatch(/x-forwarded-for|x-real-ip|cf-connecting-ip/i);
  });
});
