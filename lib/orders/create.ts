import "server-only";

import { getCart } from "@/lib/cart";
import { MAX_CART_LINE_QUANTITY } from "@/lib/cart-limits";
import { prisma } from "@/lib/db";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import { validateDiscountCode } from "@/lib/discount";
import type { DiscountCodeRecord } from "@/lib/discount";
import { onOrderPaid } from "@/lib/orders/on-paid";
import { unitPriceDkk } from "@/lib/pricing";
import { priceCart } from "@/lib/shipping/price-cart";
import { ShippingChoiceError, ShippingUnavailableError } from "@/lib/shipping/zones";
import type { DiscountInput } from "@/lib/pricing";
import { cancelUnpaidOrder } from "@/lib/orders/cancel-unpaid";
import {
  createPaymentIntent,
  getStripeKeys,
  getStripeMode,
} from "@/lib/stripe";
import { getCheckoutCurrency } from "@/lib/currency-server";
import { primeFxRatesFromDb } from "@/lib/fx/rates";
import { convertMinor, fxRate } from "@/lib/money";

/**
 * Task B: render variant-attributes som "2m × 3m, grå" til e-mail/kvitteringer.
 * Værdier joines med komma; ren JSON-fallback hvis ikke et flat objekt.
 */
function formatVariantAttributes(attrs: unknown): string {
  if (!attrs || typeof attrs !== "object") return "variant";
  const values = Object.values(attrs as Record<string, unknown>)
    .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    .map(String);
  return values.length ? values.join(" · ") : "variant";
}

export type CreateOrderInput = {
  email: string;
  shippingName: string;
  shippingAddress: string;
  shippingZip: string;
  shippingCity: string;
  // Phase 4: optional telefonnummer for fremtidig mobil-lookup. Normaliseres
  // i tool-handleren før den når createOrder.
  phoneNumber?: string | null;
  discountCode?: string | null;
  /**
   * The delivery option chosen in checkout's delivery step (a ShippingRate id).
   * None = the cheapest option, which is what an agent or older client gets.
   * One that is not an option for this cart is refused, never swapped.
   */
  shippingRateId?: string | null;
};

/**
 * createOrder har 2 modes baseret på Stripe-keys:
 *  - **Mock** (Phase 2 fallback): Order opretrettes med status="paid"
 *    øjeblikkeligt, email sendes, paymentMode="mock"
 *  - **Stripe** (Phase 3, når 3 keys er sat): Order opretrettes med
 *    status="pending_payment", PaymentIntent oprettes, clientSecret
 *    returneres så frontend kan rendere Stripe Payment Element. Order
 *    sættes til "paid" af webhook efter payment_intent.succeeded.
 */
export type CreateOrderResult =
  | {
      ok: true;
      orderId: string;
      totalDkk: number;
      paymentMode: "mock";
    }
  | {
      ok: true;
      orderId: string;
      totalDkk: number;
      paymentMode: "stripe";
      /**
       * What the card is charged, in the currency it is charged in.
       *
       * Separate from `totalDkk` on purpose: that is the base-currency ledger
       * figure, and with multiCurrency on it is NOT the number Stripe sees.
       * The pay button used to render `totalDkk` through a base-currency
       * formatter, so the customer read one amount and was charged another.
       */
      chargeAmountMinor: number;
      chargeCurrency: string;
      paymentIntentClientSecret: string;
      publishableKey: string;
    }
  | {
      ok: false;
      error: string;
      code:
        | "VALIDATION"
        | "EMPTY_CART"
        | "OUT_OF_STOCK"
        | "QUANTITY_LIMIT"
        | "PRODUCT_UNAVAILABLE"
        | "INVALID_DISCOUNT"
        | "PAYMENT_INIT_FAILED"
        | "SHIPPING_CHOICE"
        | "INTERNAL";
      /** PRODUCT_UNAVAILABLE only: the names of the lines taken out of the cart. */
      unavailableItems?: string[];
      /** PRODUCT_UNAVAILABLE only: nothing is left to buy once they are out. */
      cartEmpty?: boolean;
    };

/** Thrown inside the order transaction when a limited code ran out under us. */
const DISCOUNT_EXHAUSTED = "DISCOUNT_EXHAUSTED";

export async function createOrder(
  input: CreateOrderInput,
  ctx?: { actor?: string },
): Promise<CreateOrderResult> {
  try {
    const cart = await getCart();

    // CART-DELETED-PRODUCT: a line whose product the shop deleted (or, since
    // CART-DRAFT-FILTER, set to draft) is refused by name before anything is
    // created or charged. getCart already leaves such lines out of every total
    // the customer saw; they are cleared here so the next attempt goes through
    // on exactly the cart that is shown. Checked before EMPTY_CART: a cart of
    // withdrawn lines alone is told why.
    if (cart && cart.unavailableItems.length > 0) {
      const names = [...new Set(cart.unavailableItems.map((i) => i.product.name))];
      await prisma.cartItem.deleteMany({
        where: { cartId: cart.id, id: { in: cart.unavailableItems.map((i) => i.id) } },
      });
      return {
        ok: false,
        error: `No longer available, so removed from your cart: ${names.join(", ")}. Review your order and place it again.`,
        code: "PRODUCT_UNAVAILABLE",
        unavailableItems: names,
        cartEmpty: cart.items.length === 0,
      };
    }

    if (!cart || cart.items.length === 0) {
      return { ok: false, error: "The cart is empty", code: "EMPTY_CART" };
    }

    // UNPAID-ORDER-HOLD-a: the cart's ceiling again, here, because this is
    // where stock is taken — a line that got past the cart (two first adds
    // racing, a guest cart merged into an account cart, a row written before
    // the ceiling existed) must not reserve more than one line may hold.
    // Summed per product and variant, not per row: two first adds of a
    // product without variants can race into two rows (variantId NULL is not
    // unique in SQL), and each row alone would pass.
    const heldPerLine = new Map<string, number>();
    for (const item of cart.items) {
      const key = `${item.product.id}\u0000${item.variantId ?? ""}`;
      const held = (heldPerLine.get(key) ?? 0) + item.quantity;
      heldPerLine.set(key, held);
      if (held > MAX_CART_LINE_QUANTITY) {
        return {
          ok: false,
          error: `At most ${MAX_CART_LINE_QUANTITY} of ${item.product.name} per order`,
          code: "QUANTITY_LIMIT",
        };
      }
    }

    // Task B: stock-check er variant-aware. Hvis cart-item har variant,
    // brug variant.stock; ellers product.stock (eksisterende adfærd).
    for (const item of cart.items) {
      const availableStock = item.variant?.stock ?? item.product.stock;
      if (item.quantity > availableStock) {
        return {
          ok: false,
          error: `${item.product.name} is out of stock`,
          code: "OUT_OF_STOCK",
        };
      }
    }

    let discountInput: DiscountInput = null;
    let discountRecord: { id: string; usageLimit: number | null } | null = null;
    const trimmedCode = input.discountCode?.trim().toUpperCase();

    if (trimmedCode) {
      const dbRecord = await prisma.discountCode.findUnique({
        where: { code: trimmedCode },
      });
      const validation = validateDiscountCode(
        dbRecord as DiscountCodeRecord | null,
        new Date(),
      );
      if (!validation.ok) {
        return {
          ok: false,
          error: validation.reason,
          code: "INVALID_DISCOUNT",
        };
      }
      discountInput = { type: validation.type, value: validation.value };
      discountRecord = dbRecord;
    }

    // Task B: pris-beregning bruger variant-pris hvis sat, ellers produkt-pris.
    const lines = cart.items.map((i) => ({
      unitPriceDkk: unitPriceDkk(i),
      quantity: i.quantity,
      weightGram: i.product.weightGram,
    }));
    // SHIP0-b: the shop's shipping rate when it uses zones, else the flat rate.
    const { subtotalDkk, discountDkk, shippingDkk, totalDkk, shippingRate } = await priceCart(lines, discountInput, {
      rateId: input.shippingRateId,
    });

    // Multi-currency: presentment currency the customer is charged in. Base
    // currency unless `multiCurrency` is on (see getCheckoutCurrency), so
    // default shops are unaffected. The order snapshots currency + fxRate;
    // totalDkk and the *Dkk columns stay the canonical base-currency ledger.
    const currency = await getCheckoutCurrency();
    await primeFxRatesFromDb();
    const orderFxRate = fxRate(currency);

    // Phase 3: Stripe-mode hvis 3 keys er sat, ellers fall back til mock.
    // Mode bestemmer initial status:
    //  - mock → status="paid" øjeblikkeligt (Phase 2-adfærd, ingen Stripe)
    //  - stripe → status="pending_payment", webhook opdaterer til "paid"
    // One read: a failed read is not cached, so a second one could disagree.
    const stripeMode = await getStripeMode();
    if (stripeMode === "unavailable") {
      console.error("[createOrder] Stripe keys exist but cannot be read; refusing the order.");
      return {
        ok: false,
        error: "Could not initialize payment. Try again shortly.",
        code: "PAYMENT_INIT_FAILED",
      };
    }
    const paymentMode: "mock" | "stripe" = stripeMode === "stripe" ? "stripe" : "mock";
    const initialStatus = paymentMode === "stripe" ? "pending_payment" : "paid";
    const initialPaymentMethod = paymentMode === "mock" ? "mock" : null;
    const initialPaidAt = paymentMode === "mock" ? new Date() : null;

    const userMatch = ctx?.actor?.match(/^user:(.+)$/);
    const userId = userMatch?.[1] ?? null;

    const orderId = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          userId,
          status: initialStatus,
          paymentMethod: initialPaymentMethod,
          paidAt: initialPaidAt,
          email: input.email,
          shippingName: input.shippingName,
          shippingAddress: input.shippingAddress,
          shippingZip: input.shippingZip,
          shippingCity: input.shippingCity,
          phoneNumber: input.phoneNumber ?? null,
          subtotalDkk,
          shippingDkk,
          discountDkk,
          totalDkk,
          // SHIP0-b: the delivery chosen, as it was when the order was placed.
          ...(shippingRate
            ? {
                shippingRateId: shippingRate.rateId ?? null,
                shippingMethod: shippingRate.rateName ?? null,
                shippingCarrier: shippingRate.carrierCode ?? null,
                shipmentTemplateId: shippingRate.shipmentTemplateId ?? null,
              }
            : {}),
          currency,
          fxRate: orderFxRate,
          discountCode: trimmedCode ?? null,
          items: {
            // Task B: snapshot variant-data så ordrer er læselige selvom
            // variant slettes senere. variantSku + variantAttributes er
            // frosne kopier (ikke FK-references).
            create: cart.items.map((i) => ({
              productId: i.product.id,
              productName: i.product.name,
              unitPriceDkk: unitPriceDkk(i),
              quantity: i.quantity,
              variantId: i.variantId,
              variantSku: i.variant?.sku ?? null,
              variantAttributes: i.variant?.attributes ?? undefined,
            })),
          },
        },
      });

      // Phase 4 atomic stock-decrement (anti-oversell): conditional WHERE
      // sikrer at decrement KUN sker hvis stock >= quantity. Hvis 3 kunder
      // race på sidste vare, fejler 2 af dem her → throw trigger rollback
      // af hele $transaction. Uden conditional kunne stock blive negativ.
      //
      // Task B: hvis cart-item har variant, decrement variant-stock; ellers
      // product-stock (eksisterende adfærd for non-variant produkter).
      //
      // CART-DELETED-PRODUCT: the decrement also requires the product to be
      // live (LIVE_PRODUCT_WHERE: not deleted, not a draft), so one deleted or
      // set to draft between getCart and here rolls the order back before
      // Stripe is called. That race answers as OUT_OF_STOCK below — the one
      // count cannot tell the two apart, and both mean "not for sale".
      for (const i of cart.items) {
        if (i.variantId) {
          const result = await tx.productVariant.updateMany({
            where: {
              id: i.variantId,
              stock: { gte: i.quantity },
              product: LIVE_PRODUCT_WHERE,
            },
            data: { stock: { decrement: i.quantity } },
          });
          if (result.count === 0) {
            throw new Error(`OUT_OF_STOCK:${i.product.name}`);
          }
        } else {
          const result = await tx.product.updateMany({
            where: { id: i.product.id, stock: { gte: i.quantity }, ...LIVE_PRODUCT_WHERE },
            data: { stock: { decrement: i.quantity } },
          });
          if (result.count === 0) {
            throw new Error(`OUT_OF_STOCK:${i.product.name}`);
          }
        }
      }

      if (discountRecord) {
        // The limit was checked above, outside this transaction: two checkouts
        // can both read `usageCount < usageLimit` and both pass. Counting the
        // use only while the count is still under the limit makes the second
        // one lose here, before any payment is set up (DISCOUNT-LIMIT-RACE,
        // security night 2026-11-02).
        const used = await tx.discountCode.updateMany({
          where:
            discountRecord.usageLimit === null
              ? { id: discountRecord.id }
              : { id: discountRecord.id, usageCount: { lt: discountRecord.usageLimit } },
          data: { usageCount: { increment: 1 } },
        });
        if (used.count === 0) throw new Error(DISCOUNT_EXHAUSTED);
      }

      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });

      // Phase 2: hvis kunde er logget ind, gem shipping på User-profil
      // så user.get_last_shipping kan returnere den ved næste besøg.
      // Sker uanset rememberAddress — for loggede ind brugere er det
      // altid relevant (de har eksplicit oprettet konto = consent).
      if (userId) {
        await tx.user.update({
          where: { id: userId },
          data: {
            shippingName: input.shippingName,
            shippingAddress: input.shippingAddress,
            shippingZip: input.shippingZip,
            shippingCity: input.shippingCity,
            // Phase 4: gem phoneNumber hvis kunden har angivet det, så
            // næste-ordre lookup-by-phone virker.
            ...(input.phoneNumber ? { phoneNumber: input.phoneNumber } : {}),
          },
        });
      }

      return order.id;
    });

    // Stripe-mode: opret PaymentIntent + gem ID på order. Mail sendes
    // IKKE her — webhook sender den efter payment_intent.succeeded så
    // kunden ikke får kvittering for ikke-betalte ordrer.
    if (paymentMode === "stripe") {
      try {
        // The amount Stripe will actually charge, computed ONCE and reused for
        // both the intent and the number the pay button shows. They used to be
        // computed independently — the button through `formatPriceDkk`, which
        // always renders the BASE currency — so with multiCurrency on the
        // customer read one figure and was charged another.
        const chargeAmountMinor = convertMinor(totalDkk, currency);
        const intent = await createPaymentIntent({
          orderId,
          // Charge the customer in their presentment currency: convert the
          // base-currency total to that currency's minor units via the same
          // rate-table the order snapshotted. Base currency → unchanged.
          amountMinor: chargeAmountMinor,
          email: input.email,
          currency,
        });
        if (!intent) {
          throw new Error("Stripe keys missing efter isStripeReady()=true");
        }
        const keys = await getStripeKeys();
        if (!keys) {
          throw new Error("Stripe keys missing");
        }
        await prisma.order.update({
          where: { id: orderId },
          data: { stripePaymentIntentId: intent.paymentIntentId },
        });
        return {
          ok: true,
          orderId,
          totalDkk,
          // What the card is charged, in the currency it is charged in. The
          // client must not re-derive this: `totalDkk` is the base-currency
          // ledger figure and is NOT what Stripe sees whenever the two differ.
          chargeAmountMinor,
          chargeCurrency: currency,
          paymentMode: "stripe" as const,
          paymentIntentClientSecret: intent.clientSecret,
          publishableKey: keys.publishableKey,
        };
      } catch (stripeErr) {
        console.error("[createOrder] Stripe-init failed:", stripeErr);
        // Phase 4 fix: rollback stock-decrement + cancel ordre. Uden dette
        // mister vi stock til en ordre der aldrig kunne betales.
        await restockOrder(orderId).catch((restockErr) => {
          console.error("[createOrder] rollback-restock failed:", restockErr);
        });
        return {
          ok: false,
          error: "Could not initialize payment. Try again shortly.",
          code: "PAYMENT_INIT_FAILED",
        };
      }
    }

    // Mock-mode creates the order paid, so what follows a paid order fires now.
    await onOrderPaid({
      order: {
        orderId,
        email: input.email,
        shippingName: input.shippingName,
        // Task B: the variant is appended to the product name, so both mails say
        // which one was ordered. The price is the variant's price if it has one.
        items: cart.items.map((i) => ({
          productName: i.variant
            ? `${i.product.name} (${formatVariantAttributes(i.variant.attributes)})`
            : i.product.name,
          quantity: i.quantity,
          unitPriceDkk: unitPriceDkk(i),
        })),
        subtotalDkk,
        discountDkk,
        shippingDkk,
        totalDkk,
        currency,
        fxRate: orderFxRate,
      },
      receiptSentAt: null,
      emitOrderPlaced: false,
      receiptFailureLog: "[createOrder] could not send order confirmation",
    });

    return { ok: true, orderId, totalDkk, paymentMode: "mock" as const };
  } catch (err) {
    if (err instanceof Error && err.message === DISCOUNT_EXHAUSTED) {
      return {
        ok: false,
        error: "The discount code has been fully used",
        code: "INVALID_DISCOUNT",
      };
    }
    // Phase 4: detect OUT_OF_STOCK fra atomic-decrement race-loss
    if (err instanceof Error && err.message.startsWith("OUT_OF_STOCK:")) {
      const productName = err.message.slice("OUT_OF_STOCK:".length);
      return {
        ok: false,
        error: `${productName} sold out while the order was being created. Try again or choose another item.`,
        code: "OUT_OF_STOCK",
      };
    }
    if (err instanceof ShippingChoiceError) {
      // The option shown is gone (the shop changed its rates, or the cart's
      // weight moved it to another band): never charge a different one silently.
      return {
        ok: false,
        error: "That delivery option is no longer available for this order. Choose another.",
        code: "SHIPPING_CHOICE",
      };
    }
    if (err instanceof ShippingUnavailableError) {
      // PAY1: never charge a shipping price the shop did not set.
      console.error("[createOrder] Shipping rates unreadable; refusing the order:", err.cause);
      return {
        ok: false,
        error: "Shipping could not be priced right now. Try again shortly.",
        code: "INTERNAL",
      };
    }
    console.error("[createOrder] Unexpected error:", err);
    return {
      ok: false,
      error: "Something went wrong while placing the order. Try again.",
      code: "INTERNAL",
    };
  }
}

/**
 * Phase 4: rollback hjælper for Stripe-mode hvor PaymentIntent-creation
 * fejler EFTER ordre + stock-decrement er commit'tet. Vi vil ikke have stock
 * tabt for en ordre der aldrig kan betales — cancel + re-incrementér.
 *
 * Samme regel som alle andre cancel-paths (lib/orders/cancel-unpaid.ts):
 * status-skiftet er betinget af pending_payment og restock sker kun hvis det
 * landede, i samme $transaction. Fejler den, rulles alt tilbage og ordren
 * forbliver i pending_payment.
 */
async function restockOrder(orderId: string): Promise<void> {
  await prisma.$transaction((tx) =>
    cancelUnpaidOrder(tx, orderId, { actor: "system:checkout", source: "checkout-rollback" }),
  );
}
