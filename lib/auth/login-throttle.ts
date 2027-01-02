import "server-only";
import { loginPerEmailLimiter, loginPerIpLimiter } from "@/lib/rate-limit";
import {
  trustedClientIp,
  type TrustedClientIpEnvironment,
} from "@/lib/trusted-client-ip";

/**
 * Login brute-force throttle (parity-audit gap #3).
 *
 * Pulled out of lib/auth.ts as a pure-ish helper so it can be unit-tested
 * without booting NextAuth. Each call CONSUMES one token from BOTH the per-IP
 * and per-email token buckets and returns whether the attempt may proceed.
 *
 * Keys are normalized: email lowercased/trimmed (so `Admin@x` and `admin@x `
 * share a bucket), IP first hop of the address `loginClientIp` resolved.
 *
 * LOGIN-THROTTLE-IP: the per-IP bucket applies only to a known client. An
 * unknown one (`"unknown"`, empty) gets the per-email bucket alone — one
 * shared "unknown" bucket would let a single client lock every account,
 * the admin's included, out of password login. Same rule as magic link and
 * sign-up (lib/auth.ts, app/[locale]/account/actions.ts).
 *
 * When both apply we check BOTH buckets unconditionally (no short-circuit) so
 * an attacker can't keep one bucket full by varying the other axis.
 */
export function checkLoginAttempt(opts: {
  email: string;
  ip: string | null | undefined;
}): { allowed: boolean; retryAfterSec: number } {
  const emailKey = opts.email.trim().toLowerCase() || "unknown";
  const ipKey = normalizeIp(opts.ip);
  const knownClient = ipKey !== "" && ipKey !== "unknown";

  const byEmail = loginPerEmailLimiter.check(emailKey);
  const byIp = knownClient
    ? loginPerIpLimiter.check(ipKey)
    : { allowed: true, retryAfterSec: 0 };

  const allowed = byEmail.allowed && byIp.allowed;
  const retryAfterSec = Math.max(
    byEmail.allowed ? 0 : byEmail.retryAfterSec,
    byIp.allowed ? 0 : byIp.retryAfterSec,
  );
  return { allowed, retryAfterSec };
}

/** First hop of an x-forwarded-for chain (the client), trimmed. */
export function normalizeIp(ip: string | null | undefined): string {
  if (!ip) return "";
  return ip.split(",")[0]?.trim() ?? "";
}

/**
 * The caller's address for the login throttle, from the Request Auth.js passes
 * as the second argument to authorize(). LOGIN-THROTTLE-IP: read through
 * `trustedClientIp` like the contact form, password reset, magic link and
 * sign-up limiters, never from the raw headers — on a
 * self-hosted server without a trusted proxy `X-Forwarded-For` is the client's
 * own text, so a forged value per attempt was a fresh bucket per attempt.
 * `"unknown"` when the client cannot be identified (or the request carries no
 * headers); `checkLoginAttempt` then applies the per-email bucket alone.
 */
export function loginClientIp(
  req: unknown,
  environment?: TrustedClientIpEnvironment,
): string {
  if (!req || typeof req !== "object") return "unknown";
  const headers = (req as { headers?: unknown }).headers;
  if (!headers || typeof (headers as Headers).get !== "function") return "unknown";
  return environment
    ? trustedClientIp(headers as Headers, environment)
    : trustedClientIp(headers as Headers);
}
