"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { getCartSessionId } from "@/lib/cart";
import { createOrder } from "@/lib/orders/create";
import { placeOrderPerIpLimiter } from "@/lib/rate-limit";
import { trustedClientIp } from "@/lib/trusted-client-ip";
import { checkoutSchema } from "@/lib/validation";

/**
 * Stable, language-neutral failure codes so the client can render a localized
 * message (the `error` string stays English for logs/tests/non-UI callers).
 * Mirrors createOrder's code union + a VALIDATION code for the schema step
 * and RATE_LIMITED for the per-client brake below.
 */
export type OrderErrorCode =
  | "VALIDATION"
  | "EMPTY_CART"
  | "OUT_OF_STOCK"
  | "QUANTITY_LIMIT"
  | "RATE_LIMITED"
  | "PRODUCT_UNAVAILABLE"
  | "INVALID_DISCOUNT"
  | "PAYMENT_INIT_FAILED"
  | "SHIPPING_CHOICE"
  | "INTERNAL";

export type PlaceOrderResult =
  | {
      ok: true;
      mode: "stripe";
      orderId: string;
      clientSecret: string;
      publishableKey: string;
      totalDkk: number;
      /**
       * What the card is charged, in the currency it is charged in — passed
       * through from createOrder rather than re-derived. `totalDkk` is the
       * base-currency ledger figure and is NOT the Stripe amount whenever
       * multiCurrency puts the shopper in another currency.
       */
      chargeAmountMinor: number;
      chargeCurrency: string;
    }
  | { ok: true; mode: "mock"; orderId: string }
  | {
      ok: false;
      error: string;
      code: OrderErrorCode;
      /** PRODUCT_UNAVAILABLE only: the lines taken out of the cart, by name. */
      unavailableItems?: string[];
      /** PRODUCT_UNAVAILABLE only: the cart is empty once they are out. */
      cartEmpty?: boolean;
    };

export async function placeOrder(
  formData: FormData,
): Promise<PlaceOrderResult> {
  const parsed = checkoutSchema.safeParse({
    shippingName: formData.get("shippingName"),
    email: formData.get("email"),
    shippingAddress: formData.get("shippingAddress"),
    shippingZip: formData.get("shippingZip"),
    shippingCity: formData.get("shippingCity"),
    discountCode: formData.get("discountCode"),
    shippingRateId: formData.get("shippingRateId"),
  });

  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid fields",
      code: "VALIDATION",
    };
  }

  // UNPAID-ORDER-HOLD-a: every order this creates in Stripe mode holds its
  // stock (and a limited discount code's use) until it is paid or the daily
  // reconcile cancels it, so one client may only place a few in a row
  // (placeOrderPerIpLimiter). Checked after validation, so a typo costs
  // nothing, and before createOrder, so a refused attempt takes nothing.
  // trustedClientIp answers "unknown" when the client cannot be identified
  // (self-hosted without CARTWRIGHT_TRUST_PROXY_IP_HEADERS): one shared bucket
  // would then stop every customer of the shop at once, so the limit applies
  // only to a known client — the same rule as sign-up and password login.
  const ip = trustedClientIp(await headers());
  if (ip !== "unknown") {
    const limit = placeOrderPerIpLimiter.check(ip);
    if (!limit.allowed) {
      return {
        ok: false,
        error: `Too many orders from this address. Try again in ${limit.retryAfterSec} seconds.`,
        code: "RATE_LIMITED",
      };
    }
  }

  const session = await auth();
  const cartSessionId = await getCartSessionId();
  const actor = session?.user?.id
    ? `user:${session.user.id}`
    : `cart:${cartSessionId}`;

  const result = await createOrder(parsed.data, { actor });
  if (!result.ok) {
    if (result.code === "PRODUCT_UNAVAILABLE") {
      // createOrder took the withdrawn lines out of the cart: refresh what
      // the cart actions refresh after any change (cart page, header count).
      revalidatePath("/cart");
      revalidatePath("/", "layout");
      return {
        ok: false,
        error: result.error,
        code: result.code,
        unavailableItems: result.unavailableItems,
        cartEmpty: result.cartEmpty,
      };
    }
    return { ok: false, error: result.error, code: result.code };
  }

  revalidatePath("/cart");
  revalidatePath("/account/orders");

  // Discriminér på createOrder's `paymentMode`. Stripe-mode leverer
  // paymentIntentClientSecret + publishableKey + totalDkk; vi mapper
  // paymentIntentClientSecret → clientSecret ved boundary'en så frontend
  // (StripePaymentPanel) kan bruge det enklere navn.
  if (result.paymentMode === "stripe") {
    return {
      ok: true,
      mode: "stripe",
      orderId: result.orderId,
      clientSecret: result.paymentIntentClientSecret,
      publishableKey: result.publishableKey,
      totalDkk: result.totalDkk,
      chargeAmountMinor: result.chargeAmountMinor,
      chargeCurrency: result.chargeCurrency,
    };
  }

  // paymentMode === "mock"
  return { ok: true, mode: "mock", orderId: result.orderId };
}
