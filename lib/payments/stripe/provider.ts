import "server-only";

import {
  createPaymentIntent,
  createRefund,
  findRefundByOperation,
  getStripeClient,
  getStripeKeys,
  isStripeReady,
} from "@/lib/stripe";
import type { SetupItem } from "@/lib/setup-status";
import type { StatusAxisProvider } from "@/lib/payments/types";

/**
 * PAY-F1-a: Stripe behind the provider contract. Each verb is the Stripe call
 * its call site made, with the same arguments and the same errors, so moving
 * that caller here is a pure move. F1-b moved cancel (`lib/orders/cancel-payment.ts`)
 * and refund (`lib/refund-operation.ts`); F1-d moves checkout + setup.
 * `lib/stripe.ts` is unchanged, so every `vi.mock("@/lib/stripe")` still holds.
 *
 * A plain object: nothing is built at import time; `getStripeClient()` builds
 * the SDK client lazily, as before.
 */
export const stripeProvider: StatusAxisProvider = {
  name: "stripe",
  displayName: "Stripe",
  axis: "status",

  isReady: () => isStripeReady(),

  // The two payment items of `lib/setup-status.ts:getSetupStatus`, unchanged.
  async describeSetup(): Promise<SetupItem[]> {
    const stripeKeys = await getStripeKeys();
    const publicAppUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() ?? "";
    const stripeEndpoint = publicAppUrl
      ? `${publicAppUrl.replace(/\/$/, "")}/api/webhook/stripe`
      : "/api/webhook/stripe";
    return [
      {
        id: "stripe-keys",
        category: "payment",
        label: "Stripe keys",
        status: stripeKeys ? "ok" : "missing",
        description: stripeKeys
          ? "Stripe secret, publishable key, and webhook secret are configured."
          : "Stripe requires secret key, publishable key, and webhook secret before real payment.",
        setupHref: "/admin/integrations",
        helpUrl: "https://docs.stripe.com/keys",
      },
      {
        id: "stripe-webhook-endpoint",
        category: "payment",
        label: "Stripe webhook endpoint",
        status: stripeKeys ? "ok" : "missing",
        description: "Add the endpoint in Stripe Dashboard with payment/refund/dispute events.",
        setupHref: "/admin/integrations",
        helpUrl: "https://docs.stripe.com/webhooks",
        copyableValue: stripeEndpoint,
      },
    ];
  },

  // `lib/orders/create.ts`'s Stripe branch: the intent, then the publishable
  // key, the same two errors. The caller still writes `stripePaymentIntentId`.
  async openPayment(input) {
    const intent = await createPaymentIntent({
      orderId: input.orderId,
      amountMinor: input.amountMinor,
      email: input.email,
      currency: input.currency,
    });
    if (!intent) {
      throw new Error("Stripe keys missing efter isStripeReady()=true");
    }
    const keys = await getStripeKeys();
    if (!keys) {
      throw new Error("Stripe keys missing");
    }
    return {
      ui: "stripe-element",
      ref: intent.paymentIntentId,
      clientSecret: intent.clientSecret,
      publishableKey: keys.publishableKey,
    };
  },

  // The Stripe calls `lib/orders/cancel-payment.ts` made before F1-b: read the
  // intent, never cancel one that succeeded, else cancel. Errors throw (Stripe
  // refuses the cancel if the customer paid after the read), and
  // cancel-payment.ts turns them into its "failed" note.
  async cancelPayment(ref) {
    const stripe = await getStripeClient();
    if (!stripe) throw new Error("Stripe is not configured");
    const intent = await stripe.paymentIntents.retrieve(ref);
    if (intent.status === "succeeded") return "succeeded";
    if (intent.status === "canceled") return "already_canceled";
    await stripe.paymentIntents.cancel(ref);
    return "canceled";
  },

  // `lib/refund-operation.ts:runRefundOperation`'s refund call.
  refund: (input) =>
    createRefund({
      orderId: input.orderId,
      paymentIntentId: input.ref,
      amountOere: input.amountMinor,
      reason: input.reason,
      operationId: input.operationId,
    }),

  // `lib/refund-operation.ts:runRefundOperation`'s lookup of an open operation.
  findRefund: (a) => findRefundByOperation({ paymentIntentId: a.ref, operationId: a.operationId }),
};
