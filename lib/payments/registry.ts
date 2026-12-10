import "server-only";

import { stripeProvider } from "@/lib/payments/stripe/provider";
import type { PaymentProvider } from "@/lib/payments/types";

/**
 * PAY-F1-a: every payment provider the engine knows, by `Order.paymentProvider`.
 * Stripe only. A new PSP is one line here plus its `lib/payments/<psp>/`.
 */
const PROVIDERS: Readonly<Record<string, PaymentProvider>> = {
  stripe: stripeProvider,
};

export const DEFAULT_PROVIDER_NAME = "stripe";

/**
 * The provider with this name, or null. Own keys only: the name comes from a
 * database column, so `"constructor"` or `"__proto__"` must not resolve to
 * something off the object's prototype.
 */
export function getProviderByName(name: string): PaymentProvider | null {
  return Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : null;
}
