/**
 * PAY-F1-a: `stripeProvider.describeSetup()` returns the setup checklist's two
 * Stripe items exactly as `getSetupStatus()` builds them today, so F1-d can
 * move the checklist onto the provider without a visible change. Real
 * `lib/stripe.ts` key loading; only the database row is faked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));

vi.mock("@/lib/db", () => ({
  prisma: { integrationSettings: { findUnique: mocks.findUnique } },
}));
vi.mock("@/lib/secret-encryption", () => ({ decryptSecret: (value: string) => value }));

import { invalidateApiKeyCache } from "@/lib/ai/client";
import { invalidateGeminiKeyCache } from "@/lib/ai/gemini";
import { invalidateResendKeyCache } from "@/lib/mailer/resend";
import { getSetupStatus, invalidateSetupStatusCache } from "@/lib/setup-status";
import { invalidateStripeKeysCache } from "@/lib/stripe";
import { stripeProvider } from "@/lib/payments/stripe/provider";

function row(values: Record<string, string | null>) {
  mocks.findUnique.mockImplementation(({ select }: { select: Record<string, boolean> }) =>
    Promise.resolve(Object.fromEntries(Object.keys(select).map((k) => [k, values[k] ?? null]))),
  );
}

const KEYS = { stripeSecretKey: "sk_test_x", stripePublishableKey: "pk_test_x", stripeWebhookSecret: "whsec_x" };

async function both() {
  invalidateSetupStatusCache();
  invalidateStripeKeysCache();
  invalidateResendKeyCache();
  invalidateApiKeyCache();
  invalidateGeminiKeyCache();
  const checklist = (await getSetupStatus()).items.filter((i) => i.category === "payment");
  invalidateStripeKeysCache();
  return { checklist, provider: await stripeProvider.describeSetup() };
}

describe("stripeProvider.describeSetup = the checklist's payment items", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
  });

  const cases: Array<{ name: string; keys: Record<string, string | null>; appUrl: string }> = [
    { name: "keys set, app URL with a trailing slash", keys: KEYS, appUrl: "https://shop.example/" },
    { name: "keys set, no app URL", keys: KEYS, appUrl: "" },
    { name: "no keys, app URL with spaces", keys: {}, appUrl: "  https://shop.example  " },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      row(c.keys);
      vi.stubEnv("NEXT_PUBLIC_APP_URL", c.appUrl);
      const { checklist, provider } = await both();
      expect(checklist.map((i) => i.id)).toStrictEqual(["stripe-keys", "stripe-webhook-endpoint"]);
      expect(provider).toStrictEqual(checklist);
    });
  }
});
