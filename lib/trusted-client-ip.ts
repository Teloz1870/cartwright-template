export type TrustedClientIpEnvironment = {
  vercel?: string;
  trustProxyIpHeaders?: string;
};

function strictIpv4(candidate: string): string | null {
  const parts = candidate.split(".");
  if (parts.length !== 4) return null;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
  }
  return parts.join(".");
}

function canonicalIpv6(candidate: string): string | null {
  if (!candidate.includes(":")) return null;
  try {
    const hostname = new URL(`http://[${candidate}]/`).hostname;
    const canonical = hostname.startsWith("[")
      ? hostname.slice(1, -1)
      : hostname;
    return canonical.includes(":") ? canonical.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * The rate-limit bucket a client address falls in (AUDIT-0691-IPV6-BUCKETS).
 *
 * One IPv6 customer line is handed a whole /64 (2^64 addresses), so a limiter
 * keyed on the full address gave one client as many buckets as it had
 * addresses. Here an IPv6 address becomes its /64 prefix in one spelling
 * (`2001:db8:1:2::/64`), and an IPv4-mapped one (`::ffff:203.0.113.7`, any
 * spelling the URL parser accepts) becomes the IPv4 address it carries, so it
 * shares that address's bucket. Anything else — an IPv4 address, `"unknown"`,
 * an e-mail, a cookie, an id — comes back unchanged.
 *
 * Applied where `createRateLimiter` (lib/rate-limit.ts) and proxy.ts's Upstash
 * limiter turn a key into a bucket, NOT in `trustedClientIp`: that one also
 * feeds rows that store the client's address (`auditClientIp`, the OAuth
 * registration audit, the agent API's audit rows), and those keep the full
 * address. The trade-off: visitors who share one /64 share one bucket.
 */
export function rateLimitKey(key: string): string {
  if (!key.includes(":") || key.length > 64) return key;
  const canonical = canonicalIpv6(key);
  if (!canonical) return key;
  // The URL parser's serialisation is hex pieces only, at most one "::".
  const [head, tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill("0");
  const pieces = [...left, ...fill, ...right].map((piece) => parseInt(piece, 16));
  if (pieces.length !== 8 || pieces.some((piece) => Number.isNaN(piece))) return key;
  if (pieces.slice(0, 5).every((piece) => piece === 0) && pieces[5] === 0xffff) {
    return [pieces[6] >> 8, pieces[6] & 0xff, pieces[7] >> 8, pieces[7] & 0xff].join(".");
  }
  const prefix = canonicalIpv6(
    [...pieces.slice(0, 4).map((piece) => piece.toString(16)), "0", "0", "0", "0"].join(":"),
  );
  return prefix ? `${prefix}/64` : key;
}

function normalizeForwardedIp(value: string | null): string {
  // A real textual IP is at most 45 characters. Cap the complete forwarding
  // header too, before splitting it, so attacker-controlled chains cannot
  // create oversized Redis keys or parsing work.
  if (!value || value.length > 256) return "unknown";
  const candidate = value.split(",", 1)[0]?.trim() ?? "";
  if (!candidate || candidate.length > 64) return "unknown";
  return strictIpv4(candidate) ?? canonicalIpv6(candidate) ?? "unknown";
}

// Self-hosted without CARTWRIGHT_TRUST_PROXY_IP_HEADERS, every visitor counts as
// one client. The X-Forwarded-For header cannot tell a proxied server from a
// directly reached one: Next's Node server fills it with the socket address
// whenever the request has none (base-server.js, `??=`), so it is present on
// every request either way. Say so in the log whenever this path is taken — once
// per server process, not per request, and never on Vercel or when the variable
// is set. Only in production: `pnpm dev` takes this path on every machine, and a
// fresh scaffold's first run should not open with a proxy warning.
//
// The once-flag lives on globalThis under a registered symbol, not in a
// module-level `let`: a production build holds several instances of this module
// in one process — the proxy.ts chunk, the route-handler chunks and the
// SSR/server-action runtime each evaluate their own copy — and a module-level
// flag gave each copy its own warning (three in one process, measured). Every
// engine caller runs in the Node.js runtime (proxy.ts cannot choose another, and
// no engine route sets `runtime = "edge"`), and that runtime is one JS realm per
// server process, so all copies share this one flag. A route a shop adds with
// `runtime = "edge"` runs in a sandbox with its own globalThis and may log the
// warning once more from there.
const UNTRUSTED_SELF_HOSTED_WARNED = Symbol.for("cartwright.untrustedSelfHostedWarned");

function onceFlags(): Record<symbol, boolean | undefined> {
  return globalThis as unknown as Record<symbol, boolean | undefined>;
}

function warnUntrustedSelfHostedOnce(): void {
  if (process.env.NODE_ENV !== "production") return;
  const flags = onceFlags();
  if (flags[UNTRUSTED_SELF_HOSTED_WARNED]) return;
  flags[UNTRUSTED_SELF_HOSTED_WARNED] = true;
  console.warn(
    '[cartwright] Self-hosted without CARTWRIGHT_TRUST_PROXY_IP_HEADERS set to "true" or "1": ' +
      "X-Forwarded-For is not trusted, so every visitor counts as one client — the contact form " +
      "(its AI answer, its attachments and the message itself), the public agent API, the voice " +
      "shop's session start and the optional request limit in proxy.ts each have one rate-limit " +
      "bucket that the whole shop shares. Password login, password reset and magic link have no " +
      "per-client limit, only their per-account one; sign-up has no rate limit at all, only its " +
      "bot checks (a hidden field and a minimum fill time); review submission is limited per " +
      "product. Behind a reverse proxy that overwrites X-Forwarded-For, set " +
      "CARTWRIGHT_TRUST_PROXY_IP_HEADERS=true (or 1). If clients reach this server directly, put " +
      "such a proxy in front rather than setting the variable — without one the header is the " +
      "client's own and anyone could forge it. Logged once per server process; see " +
      "docs/self-hosting.md.",
  );
}

/** For tests — lets the once-per-server-process warning fire again. */
export function _resetUntrustedProxyWarningForTest(): void {
  delete onceFlags()[UNTRUSTED_SELF_HOSTED_WARNED];
}

/**
 * Resolve a conservative client identifier at both Edge and Node runtimes.
 * Vercel overwrites its ingress headers. Self-hosted deployments must opt in
 * only after placing Cartwright behind a proxy that overwrites client input.
 */
export function trustedClientIp(
  headers: Pick<Headers, "get">,
  environment: TrustedClientIpEnvironment = {
    vercel: process.env.VERCEL,
    trustProxyIpHeaders: process.env.CARTWRIGHT_TRUST_PROXY_IP_HEADERS,
  },
): string {
  const onVercel = environment.vercel === "1";
  const trustSelfHostedProxy = ["1", "true"].includes(
    environment.trustProxyIpHeaders?.trim().toLowerCase() ?? "",
  );
  if (!onVercel && !trustSelfHostedProxy) {
    warnUntrustedSelfHostedOnce();
    return "unknown";
  }

  const value = onVercel
    ? headers.get("x-vercel-forwarded-for") ?? headers.get("x-forwarded-for")
    : headers.get("x-forwarded-for") ?? headers.get("x-real-ip");
  return normalizeForwardedIp(value);
}
