import {
  trustedClientIp,
  type TrustedClientIpEnvironment,
} from "@/lib/trusted-client-ip";

/**
 * The client's address for a row that STORES it — an audit row, the consent
 * proof, the guardian's record of an agent call — or `null` when there is no
 * address the server can stand behind.
 *
 * Read through `trustedClientIp`, as every rate limit is: on Vercel and behind
 * a proxy the operator declared with `CARTWRIGHT_TRUST_PROXY_IP_HEADERS`, the
 * first forwarded hop, validated as an IPv4/IPv6 literal; self-hosted without
 * that variable the forwarding headers are the caller's own text, so nothing
 * is recorded rather than an address the caller chose. `null`, not
 * `"unknown"`: the column means "the client's address" and there is none to
 * record — the convention `/api/v1/tools/[name]` already stores.
 *
 * This never keys a rate limit. A limiter needs a bucket for the unidentified
 * caller too, and takes `trustedClientIp` itself, where `"unknown"` is that
 * shared bucket.
 *
 * The full address, also for IPv6: the /64 grouping rate limits use
 * (`rateLimitKey`, AUDIT-0691-IPV6-BUCKETS) happens inside the limiters, never
 * here.
 */
export function auditClientIp(
  headers: Pick<Headers, "get">,
  environment?: TrustedClientIpEnvironment,
): string | null {
  const ip = environment
    ? trustedClientIp(headers, environment)
    : trustedClientIp(headers);
  return ip === "unknown" ? null : ip;
}
