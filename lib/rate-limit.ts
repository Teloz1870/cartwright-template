import "server-only";
import { rateLimitKey } from "@/lib/trusted-client-ip";

/**
 * Simple in-memory token-bucket rate limiter.
 *
 * Design: per key (IP or session id) a bucket of tokens is kept. Each request
 * "draws" 1 token. Buckets are refilled at `refillRate` tokens/sec up to
 * `capacity`. When the bucket is empty, `allowed: false` is returned.
 *
 * **Limitations:**
 * - In-memory: state resets on deploy/restart, and is not shared across
 *   several server instances. For a single-instance dev/preview deploy that
 *   is fine. Production callers can wrap it with a distributed provider.
 * - No persistent ban state — only mid-window throttling.
 *
 * **Why token bucket and not fixed window?**
 * A fixed window (X req/min) lets users make Y × X requests if they time them
 * right around the window boundary. A token bucket handles bursts naturally:
 * the user gets X tokens to "spend" at once, but earns new ones slowly.
 */

type Bucket = {
  tokens: number;
  lastRefillMs: number;
};

type LimiterConfig = {
  /** Max tokens in a bucket. Allows a burst up to this size. */
  capacity: number;
  /** How many tokens are earned per second. */
  refillRate: number;
  /** How many tokens a call costs (default 1). */
  cost?: number;
};

export type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  /** Seconds until the next request when not allowed (estimate). */
  retryAfterSec: number;
  /** Seconds until the bucket is fully refilled. */
  resetAfterSec: number;
};

/**
 * Factory that returns a limiter instance bound to a named scope. Each scope
 * has its own Map, so e.g. the chat rate and the admin rate do not compete.
 *
 *   const chatLimiter = createRateLimiter("assistant-chat", {
 *     capacity: 10, refillRate: 1/6,  // 10 chats burst, 1 hver 6 sek
 *   });
 *   const r = chatLimiter.check(req-ip);
 *   if (!r.allowed) return 429;
 */
export function createRateLimiter(name: string, config: LimiterConfig) {
  const buckets = new Map<string, Bucket>();
  const cost = config.cost ?? 1;

  // Periodic garbage collection: remove buckets not touched for 10 minutes.
  // Important so memory does not leak when we see many unique IPs.
  function gcIfNeeded(now: number) {
    if (buckets.size < 1000) return;
    const cutoff = now - 10 * 60 * 1000;
    for (const [key, b] of buckets) {
      if (b.lastRefillMs < cutoff) buckets.delete(key);
    }
  }

  // Every key passes through rateLimitKey: an IPv6 client's bucket is its /64,
  // an IPv4-mapped one is the IPv4 address's (AUDIT-0691-IPV6-BUCKETS). Other
  // keys — IPv4, "unknown", e-mails, cookies, ids — are left as they are.
  function check(rawKey: string): RateLimitResult {
    const key = rateLimitKey(rawKey);
    const now = Date.now();
    gcIfNeeded(now);

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { tokens: config.capacity, lastRefillMs: now };
      buckets.set(key, bucket);
    } else {
      // Refill based on elapsed time
      const elapsedSec = (now - bucket.lastRefillMs) / 1000;
      bucket.tokens = Math.min(
        config.capacity,
        bucket.tokens + elapsedSec * config.refillRate,
      );
      bucket.lastRefillMs = now;
    }

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      const resetAfterSec = Math.ceil(
        (config.capacity - bucket.tokens) / config.refillRate,
      );
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterSec: 0,
        resetAfterSec,
      };
    }

    const deficit = cost - bucket.tokens;
    const retryAfterSec = Math.ceil(deficit / config.refillRate);
    const resetAfterSec = Math.ceil(
      (config.capacity - bucket.tokens) / config.refillRate,
    );
    return { allowed: false, remaining: 0, retryAfterSec, resetAfterSec };
  }

  // Exposed for tests
  function reset(key?: string) {
    if (key) buckets.delete(rateLimitKey(key));
    else buckets.clear();
  }

  return { name, check, reset };
}

/**
 * Pre-configured limiter for /api/assistant/chat. Generous enough for a real
 * conversation (a burst of 10 messages, then 1 new every 6 seconds), but
 * blocks scripted abuse (loops of 100+ requests/sec).
 *
 * If the budget still runs away, lower capacity to 5 or refillRate to 0.1.
 */
export const chatRateLimiter = createRateLimiter("assistant-chat", {
  capacity: 10,
  refillRate: 1 / 6, // 1 token every 6 seconds = 10 chats / minute sustained
});

/**
 * The storefront chat's per-client bucket, keyed on `trustedClientIp` — an
 * address the client cannot choose (AUDIT-0691-CHAT-LIMIT). `chatRateLimiter`
 * is keyed on the cart cookie, which the client sends itself, so a new cookie
 * per request was a full bucket per request. Wider than the cookie bucket: a
 * household or an office shares one address. A client that cannot be
 * identified (self-hosted without a trusted proxy) shares the "unknown"
 * bucket, as on the contact form's AI answer.
 */
export const chatPerIpLimiter = createRateLimiter("assistant-chat-ip", {
  capacity: 30,
  refillRate: 1 / 4, // 1 token every 4 seconds = 15 chats / minute sustained
});

/**
 * Rate limiter for /api/admin/chat. Higher capacity than the customer chat
 * because the admin is one trusted user who may run multi-step workflows in a
 * burst ("update stock on 8 products"). Keyed per session.user.id, not IP.
 */
export const adminChatRateLimiter = createRateLimiter("admin-chat", {
  capacity: 30,
  refillRate: 1 / 3, // 1 token every 3 seconds = 20 chats / minute sustained
});

export const magicLinkPerEmailLimiter = createRateLimiter("magic-link-email", {
  capacity: 3,
  refillRate: 1 / 1200,
});

export const magicLinkPerIpLimiter = createRateLimiter("magic-link-ip", {
  capacity: 10,
  refillRate: 1 / 360,
});

// Contact form: throttles spam submissions to /api/inquiries per IP. Generous
// enough for a real user (5 in a burst), but stops scripted spam.
export const inquiryPerIpLimiter = createRateLimiter("inquiry-ip", {
  capacity: 5,
  refillRate: 1 / 60, // 1 new per minute sustained
});

// Customer sign-up (registerUser): a person creates one account; a script many.
// 5 in a burst (room for typos and a household behind the same IP), then 1 new
// every 5 minutes. A throttle gives a visible error — the account is not
// created (AUTH-REG1).
export const registerPerIpLimiter = createRateLimiter("register-ip", {
  capacity: 5,
  refillRate: 1 / 300,
});

// Checkout (placeOrder, UNPAID-ORDER-HOLD-a): a Stripe-mode order is created
// unpaid and takes its stock and a limited discount code's use at once, and
// only the daily reconcile cron gives them back — so a script placing orders
// it never pays could hold a shop's stock for a day. Server actions do not pass
// the /api limiter in proxy.ts (which also needs Upstash), so this is the
// checkout's own brake, in memory like the login throttle. A customer places
// one order and retries a few times at most: 5 in a burst, then 1 new every
// 2 minutes (WooCommerce's optional checkout limit is 3 per 60 seconds).
// Keyed on trustedClientIp; an unknown client is not limited (see placeOrder).
export const placeOrderPerIpLimiter = createRateLimiter("place-order-ip", {
  capacity: 5,
  refillRate: 1 / 120,
});

// Public AI self-service (/api/support/triage): the contact form calls it
// BEFORE /api/inquiries, so one submission costs two LLM round trips. It is
// unauthenticated and calls a paid model, so it needs its own brake — not only
// the conditional global Upstash limiter in proxy.ts. A tighter burst than
// inquiry: a real user presses once per enquiry.
export const supportTriagePerIpLimiter = createRateLimiter("support-triage-ip", {
  capacity: 3,
  refillRate: 1 / 60, // 1 new per minute sustained
});

// Public contact upload endpoint (/api/contact/upload) — tighter than inquiry,
// since every upload costs Blob storage. 6 in a burst (≤3 files × 2 attempts).
export const contactUploadPerIpLimiter = createRateLimiter("contact-upload-ip", {
  capacity: 6,
  refillRate: 1 / 120,
});

// Password reset: the same conservative budget as magic link (a token-based
// email flow). Per-email throttles reset spam against one account; per-IP
// throttles bulk attempts.
export const passwordResetPerEmailLimiter = createRateLimiter(
  "password-reset-email",
  { capacity: 3, refillRate: 1 / 1200 },
);

export const passwordResetPerIpLimiter = createRateLimiter("password-reset-ip", {
  capacity: 10,
  refillRate: 1 / 360,
});

/**
 * Voice-plan token-mint limiter. Voice sessions cost money per minute, so the
 * cap must be much more conservative than ordinary chat: 3 in a burst (gives
 * a normal customer room for two retries on a network hiccup), 1 new per
 * 20 min sustained — ~3 voice sessions/hour per IP.
 */
export const voiceTokenLimiter = createRateLimiter("voice-token-mint", {
  capacity: 3,
  refillRate: 1 / 1200, // 1 token per 20 minutes
});

/**
 * DSAR export (/api/account/export) limiter. A real customer fetches their
 * data rarely; the export touches many tables (orders+items, reviews, leads,
 * ACP), so we protect against a signed-in user hammering the endpoint. Keyed
 * per session.user.id. 3 in a burst (room to re-download), 1 new per 10
 * minutes.
 */
export const dataExportLimiter = createRateLimiter("account-data-export", {
  capacity: 3,
  refillRate: 1 / 600, // 1 token per 10 minutes
});

/**
 * Login brute-force limiters (parity-audit gap #3). The Credentials provider
 * had timing-oracle protection but NO attempt limiting — admin passwords could
 * be brute-forced unthrottled. We gate each authorize() attempt on TWO keys:
 *
 *  - per-IP: stops one host hammering many accounts (credential stuffing).
 *  - per-email: stops a distributed guess of ONE account's password.
 *
 * Budgets are tuned so a real human who fat-fingers their password a few times
 * is never blocked, but a script looping guesses backs off fast:
 *   per-email: 5 in burst, 1 new per 30s  → ~120 guesses/hr against one account
 *   per-IP:   10 in burst, 1 new per 12s  → wider net for a noisy source IP
 *
 * **TRADEOFF (documented):** this is the in-memory limiter — state is
 * per-instance and resets on deploy/restart, so on a multi-instance serverless
 * deploy an attacker spread across instances gets N× the budget. It is strictly
 * better than nothing (a single instance / single-region deploy is fully
 * covered) but for production at scale, set the Upstash env keys so the global
 * Redis limiter (proxy.ts) fronts /api/auth too. See this file's header note.
 */
export const loginPerEmailLimiter = createRateLimiter("login-email", {
  capacity: 5,
  refillRate: 1 / 30, // 1 new attempt token per 30 seconds
});

export const loginPerIpLimiter = createRateLimiter("login-ip", {
  capacity: 10,
  refillRate: 1 / 12, // 1 new attempt token per 12 seconds
});

/**
 * Helper that turns a rate-limit failure into a Response.
 */
export function rateLimitResponse(result: RateLimitResult): Response {
  return Response.json(
    {
      error: "You are moving a little too fast. Wait a moment and try again.",
      retryAfterSec: result.retryAfterSec,
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(result.retryAfterSec),
        "X-RateLimit-Remaining": "0",
      },
    },
  );
}
