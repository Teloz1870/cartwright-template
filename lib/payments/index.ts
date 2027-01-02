import "server-only";

import { getStripeMode } from "@/lib/stripe";
import { DEFAULT_PROVIDER_NAME, getProviderByName } from "@/lib/payments/registry";
import type {
  CheckoutRoute,
  OrderPaymentRef,
  PaymentProvider,
  PaymentRef,
} from "@/lib/payments/types";

export type * from "@/lib/payments/types";

/**
 * PAY-F1-a: the one door the rest of the engine uses for payments. F1-b moved
 * cancel (`lib/orders/cancel-payment.ts`) and refund (`lib/refund-operation.ts`)
 * here; F1-d moves checkout and the setup checklist. There is no flag: the active provider is Stripe
 * (`paymentProviderOverride` arrives with PAY-F2).
 */

export async function activeProvider(): Promise<PaymentProvider> {
  const provider = getProviderByName(DEFAULT_PROVIDER_NAME);
  if (!provider) throw new Error(`Payment provider "${DEFAULT_PROVIDER_NAME}" is not registered`);
  return provider;
}

/**
 * Today's rule in `lib/orders/create.ts`, read once: keys that exist but
 * cannot be read refuse the order; all three keys ⇒ Stripe; no key at all ⇒
 * mock (the order is paid at once). Only a shop that provably has no keys gets
 * mock.
 */
export async function checkoutRoute(): Promise<CheckoutRoute> {
  const mode = await getStripeMode();
  if (mode === "unavailable") return { mode: "unavailable" };
  if (mode === "stripe") return { mode: "provider", provider: await activeProvider() };
  return { mode: "mock" };
}

export async function isPaymentReady(): Promise<boolean> {
  return (await activeProvider()).isReady();
}

/**
 * Who took this order's payment. An order that names a provider gets that one,
 * or null when the name is unknown (an unknown provider reads and writes
 * nothing). An order that names none but has a Stripe PaymentIntent is a
 * Stripe order, as every order before PAY-F1 is. Else: no provider payment.
 */
export async function providerForOrder(o: OrderPaymentRef): Promise<PaymentProvider | null> {
  if (o.paymentProvider) return getProviderByName(o.paymentProvider);
  if (o.stripePaymentIntentId) return getProviderByName("stripe");
  return null;
}

/** The order's payment reference: `paymentRef`, else the Stripe PaymentIntent. An empty string counts as none. */
export function refOf(o: OrderPaymentRef): PaymentRef | null {
  return o.paymentRef || o.stripePaymentIntentId || null;
}
