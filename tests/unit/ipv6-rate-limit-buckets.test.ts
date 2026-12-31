import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { auditClientIp } from "@/lib/audit-client-ip";
import { createPublicAgentRateLimiter, PUBLIC_AGENT_RATE_LIMIT } from "@/lib/public-agent-rate-limit";
import { createRateLimiter } from "@/lib/rate-limit";
import { rateLimitKey, trustedClientIp } from "@/lib/trusted-client-ip";

/**
 * AUDIT-0691-IPV6-BUCKETS (+ IPV6-/64-LIMITER).
 *
 * One IPv6 customer line is a whole /64. Keyed on the full address, every
 * per-client limiter (login, sign-up, checkout, chat, reviews, the agent API…)
 * gave such a client 2^64 buckets. The limiters now key an IPv6 client on its
 * /64 and an IPv4-mapped one on its IPv4 address — while the rows that STORE
 * an address (audit, consent) keep the full one.
 */

const VERCEL = { vercel: "1", trustProxyIpHeaders: "" };
const DECLARED_PROXY = { vercel: "", trustProxyIpHeaders: "true" };
const SELF_HOSTED = { vercel: "", trustProxyIpHeaders: "" };

const vercelHeaders = (ip: string) => new Headers({ "x-vercel-forwarded-for": ip });
const proxyHeaders = (ip: string) => new Headers({ "x-forwarded-for": ip });

/** A limiter that allows one request per key and never refills within a test. */
const oneShot = (name: string) => createRateLimiter(name, { capacity: 1, refillRate: 1e-9 });

describe("rateLimitKey — the bucket a client address falls in", () => {
  it("an IPv6 address becomes its /64 prefix, in one spelling", () => {
    expect(rateLimitKey("2001:db8:1:2::a")).toBe("2001:db8:1:2::/64");
    expect(rateLimitKey("2001:0DB8:0001:0002:FFFF:0:0:9")).toBe("2001:db8:1:2::/64");
    expect(rateLimitKey("2001:db8::1")).toBe("2001:db8::/64");
    expect(rateLimitKey("2001:db8:0:0:1::")).toBe("2001:db8::/64");
    expect(rateLimitKey("2001:db8:1:3::a")).toBe("2001:db8:1:3::/64");
    expect(rateLimitKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
  });

  it("an IPv4-mapped IPv6 address becomes the IPv4 address, however it is spelled", () => {
    for (const spelling of [
      "::ffff:203.0.113.7",
      "::FFFF:203.0.113.7",
      "::ffff:cb00:7107",
      "0:0:0:0:0:ffff:203.0.113.7",
      "0000:0000:0000:0000:0000:FFFF:CB00:7107",
    ]) {
      expect(rateLimitKey(spelling), spelling).toBe("203.0.113.7");
    }
    expect(rateLimitKey("::ffff:0.0.0.0")).toBe("0.0.0.0");
    expect(rateLimitKey("::ffff:255.255.255.255")).toBe("255.255.255.255");
  });

  it("everything else comes back unchanged", () => {
    for (const key of [
      "unknown",
      "203.0.113.7",
      "admin@example.com",
      "clx0abc123def456",
      "user:42",
      "fe80::1%eth0",
      "[2001:db8::1]",
      "",
    ]) {
      expect(rateLimitKey(key), key).toBe(key);
    }
  });
});

describe("createRateLimiter — every per-client limiter keys IPv6 on its /64", () => {
  it("two addresses in one /64 share a bucket; another /64 has its own", () => {
    const limiter = oneShot("ipv6-test-share");
    expect(limiter.check("2001:db8:1:2::a").allowed).toBe(true);
    expect(limiter.check("2001:db8:1:2:dead:beef:0:1").allowed).toBe(false);
    expect(limiter.check("2001:db8:1:3::a").allowed).toBe(true);
  });

  it("an IPv4-mapped address and the plain IPv4 address share a bucket", () => {
    const limiter = oneShot("ipv6-test-mapped");
    expect(limiter.check("::ffff:203.0.113.7").allowed).toBe(true);
    expect(limiter.check("203.0.113.7").allowed).toBe(false);
    expect(limiter.check("203.0.113.8").allowed).toBe(true);
  });

  it("reset clears the same bucket check filled", () => {
    const limiter = oneShot("ipv6-test-reset");
    limiter.check("2001:db8:1:2::a");
    limiter.reset("2001:db8:1:2::b");
    expect(limiter.check("2001:db8:1:2::c").allowed).toBe(true);
  });

  it('"unknown" is still one shared bucket, and IPv4 keys are still per address', () => {
    const limiter = oneShot("ipv6-test-unknown");
    expect(limiter.check("unknown").allowed).toBe(true);
    expect(limiter.check("unknown").allowed).toBe(false);
    expect(limiter.check("198.51.100.1").allowed).toBe(true);
    expect(limiter.check("198.51.100.2").allowed).toBe(true);
  });

  it("the public agent API's in-memory bucket groups the same way", async () => {
    const limiter = createPublicAgentRateLimiter(() => null);
    for (let i = 0; i < PUBLIC_AGENT_RATE_LIMIT; i++) {
      expect((await limiter.check(`2001:db8:9:9::${(i + 1).toString(16)}`)).allowed).toBe(true);
    }
    expect((await limiter.check("2001:db8:9:9:ffff::1")).allowed).toBe(false);
    expect((await limiter.check("2001:db8:9:a::1")).allowed).toBe(true);
  });

  it("the public agent API asks its shared store for the same buckets", async () => {
    // On Vercel each instance has its own in-memory bucket, so this one is the limit that holds.
    const asked: string[] = [];
    const limiter = createPublicAgentRateLimiter(() => ({
      limit: async (key) => {
        asked.push(key);
        return { success: true, limit: PUBLIC_AGENT_RATE_LIMIT, remaining: 59, reset: Date.now() + 1000 };
      },
    }));
    for (const ip of ["2001:db8:1:2::a", "2001:db8:1:2:dead:beef:0:1", "2001:db8:1:3::a", "::ffff:203.0.113.7", "203.0.113.8", "unknown"]) {
      await limiter.check(ip);
    }
    expect(asked).toEqual([
      "2001:db8:1:2::/64",
      "2001:db8:1:2::/64",
      "2001:db8:1:3::/64",
      "203.0.113.7",
      "203.0.113.8",
      "unknown",
    ]);
  });
});

describe("the request path — Vercel and a declared proxy agree", () => {
  for (const [label, environment, headersFor] of [
    ["on Vercel", VERCEL, vercelHeaders],
    ["behind a declared proxy", DECLARED_PROXY, proxyHeaders],
  ] as const) {
    it(`${label}: two clients in one /64 resolve to two addresses but one bucket`, () => {
      const a = trustedClientIp(headersFor("2001:db8:1:2::a"), environment);
      const b = trustedClientIp(headersFor("2001:DB8:1:2:0:0:0:B"), environment);
      expect(a).toBe("2001:db8:1:2::a");
      expect(b).toBe("2001:db8:1:2::b");

      const limiter = oneShot(`ipv6-test-path-${label}`);
      expect(limiter.check(a).allowed).toBe(true);
      expect(limiter.check(b).allowed).toBe(false);
    });

    it(`${label}: an IPv4-mapped forwarded address shares the IPv4 client's bucket`, () => {
      const mapped = trustedClientIp(headersFor("::ffff:203.0.113.7"), environment);
      const plain = trustedClientIp(headersFor("203.0.113.7"), environment);
      const limiter = oneShot(`ipv6-test-path-mapped-${label}`);
      expect(limiter.check(mapped).allowed).toBe(true);
      expect(limiter.check(plain).allowed).toBe(false);
    });
  }

  it('self-hosted without a declared proxy: still "unknown" for every client', () => {
    expect(trustedClientIp(proxyHeaders("2001:db8:1:2::a"), SELF_HOSTED)).toBe("unknown");
  });
});

describe("stored addresses stay full", () => {
  it("auditClientIp stores an IPv6 client's whole address, not its /64", () => {
    expect(auditClientIp(vercelHeaders("2001:db8:1:2::a"), VERCEL)).toBe("2001:db8:1:2::a");
    expect(auditClientIp(proxyHeaders("2001:db8:1:2:dead:beef:0:1"), DECLARED_PROXY)).toBe(
      "2001:db8:1:2:dead:beef:0:1",
    );
  });

  it("trustedClientIp — which the OAuth registration audit, the voice token's audit row and the agent API's audit rows store — answers the whole address", () => {
    expect(trustedClientIp(vercelHeaders("2001:db8:1:2::a"), VERCEL)).toBe("2001:db8:1:2::a");
    expect(trustedClientIp(vercelHeaders("::ffff:203.0.113.7"), VERCEL)).toBe("::ffff:cb00:7107");
  });
});

describe("proxy.ts's Upstash limiter keys through rateLimitKey", () => {
  it("the bucket key it builds wraps the client address in rateLimitKey", () => {
    const source = readFileSync(join(process.cwd(), "proxy.ts"), "utf8");
    const calls = source.match(/ratelimit\.limit\([^)]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toContain("rateLimitKey(ip");
  });
});
