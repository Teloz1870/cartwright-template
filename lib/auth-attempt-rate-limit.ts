import "server-only";

import { createHash } from "node:crypto";

import { createRateLimiter, type RateLimitResult } from "@/lib/rate-limit";
import { trustedClientIp } from "@/lib/trusted-client-ip";

export const AUTH_ATTEMPT_RATE_LIMIT = 120;
const AUTH_ATTEMPT_WINDOW_SECONDS = 60;

const authAttemptBuckets = createRateLimiter("auth-attempt", {
  capacity: AUTH_ATTEMPT_RATE_LIMIT,
  refillRate: 2,
});

/** The auth-attempt buckets; a full `reset()` also forgets recognised keys. */
export const authAttemptPerIpLimiter = {
  ...authAttemptBuckets,
  reset(key?: string): void {
    authAttemptBuckets.reset(key);
    if (!key) recognisedKeys.clear();
  },
};

/**
 * Keys that proved valid while the client address was unknown, by a SHA-256
 * of the token (never the token itself). Only a lookup that found the key
 * adds an entry, so the set is bounded by the shop's real keys; the cap is a
 * second fence. A key that later fails (revoked, expired, deleted) is removed
 * on that failure.
 */
const RECOGNISED_KEYS_MAX = 1_000;
const recognisedKeys = new Set<string>();

function bearerToken(headers: Pick<Headers, "get">): string | null {
  // Same parse as `extractBearerToken` in lib/api-auth.ts; repeated here so
  // the limiter does not import the database module.
  const match = (headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function remember(digest: string): void {
  recognisedKeys.delete(digest);
  recognisedKeys.add(digest);
  if (recognisedKeys.size > RECOGNISED_KEYS_MAX) {
    const oldest = recognisedKeys.values().next().value;
    if (oldest !== undefined) recognisedKeys.delete(oldest);
  }
}

export type AuthAttempt = {
  /** The bucket this request drew from; `allowed: false` ⇒ answer 429. */
  rate: RateLimitResult;
  /**
   * Hand the API-key lookup's result back. Returns it unchanged; a key the
   * lookup found (a 403 for a missing scope included) is recognised from then
   * on, a 401 forgets it.
   */
  settle<T extends object>(result: T): T;
};

/**
 * The one pre-lookup auth-attempt check for REST and MCP
 * (AUDIT-0691-APIKEY-SHARED-BUCKET).
 *
 * A known client address draws from its own bucket, before the lookup, as
 * before. Without one (self-hosted and no `CARTWRIGHT_TRUST_PROXY_IP_HEADERS`)
 * every client is "unknown", and one shared bucket let anyone sending junk
 * Bearer keys push the shop's own agents into 429. There, a key that has
 * already authenticated draws from a bucket of its own, keyed by its digest;
 * every other token, junk included, still draws from the shared bucket before
 * the lookup, so lookups for unproven tokens stay bounded at the same rate.
 * A key cannot be told from junk without the lookup, so a valid key's very
 * first call during a flood can still meet the shared limit.
 */
export function takeAuthAttempt(headers: Pick<Headers, "get">): AuthAttempt {
  const ip = trustedClientIp(headers);
  if (ip !== "unknown") {
    return {
      rate: authAttemptPerIpLimiter.check(ip),
      settle: (result) => result,
    };
  }

  const token = bearerToken(headers);
  const digest = token ? tokenDigest(token) : null;
  const bucket =
    digest && recognisedKeys.has(digest) ? `apikey:${digest}` : "unknown";
  return {
    rate: authAttemptPerIpLimiter.check(bucket),
    settle(result) {
      if (!digest) return result;
      const error = (result as { error?: { status?: number } }).error;
      if (!error || error.status === 403) remember(digest);
      else recognisedKeys.delete(digest);
      return result;
    },
  };
}

export function authAttemptRateLimitHeaders(
  result: RateLimitResult,
): Record<string, string> {
  return {
    "RateLimit-Policy": `"auth-attempt";q=${AUTH_ATTEMPT_RATE_LIMIT};w=${AUTH_ATTEMPT_WINDOW_SECONDS}`,
    "RateLimit": `"auth-attempt";r=${result.remaining};t=${result.resetAfterSec}`,
    "RateLimit-Limit": String(AUTH_ATTEMPT_RATE_LIMIT),
    "RateLimit-Remaining": String(result.remaining),
    "RateLimit-Reset": String(result.resetAfterSec),
  };
}

export function applyAuthAttemptRateLimitHeaders(
  response: Response,
  result: RateLimitResult,
): Response {
  for (const [name, value] of Object.entries(authAttemptRateLimitHeaders(result))) {
    response.headers.set(name, value);
  }
  return response;
}
