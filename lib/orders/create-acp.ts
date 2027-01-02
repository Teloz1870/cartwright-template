import "server-only";

import { prisma } from "@/lib/db";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import { onOrderPaid } from "@/lib/orders/on-paid";
import { AcpError } from "@/lib/acp";
import { resolveShipping } from "@/lib/shipping/zones";
import { validateDiscountCode } from "@/lib/discount";

/**
 * Hul C — opret en Order fra en ACP-checkout-session (IKKE fra cart).
 *
 * `createOrder()` i lib/orders/create.ts læser den cookie-bundne Cart og kan
 * derfor ikke genbruges for ACP (server-til-server, ingen cookie). Denne
 * funktion er KILDE = AcpCheckoutSession-rækken: line items, buyer + shipping
 * og de allerede-beregnede totaler (øre). Den er bevidst Stripe-fri — selve
 * SPT-opkrævningen sker i lib/acp/complete.ts FØR denne kaldes, og
 * paymentIntentId rækkes ind.
 *
 * Genbruger samme atomiske anti-oversell-stock-decrement + bekræftelses-mail
 * som createOrder, men med session-data som kilde. Sætter
 * Order.channel = "acp", Order.acpSessionId, Order.status = "paid" (SPT er
 * allerede confirmed) og markerer sessionen completed i samme transaktion.
 */

type AcpLineSnapshot = {
  id: string;
  productId: string;
  variantId: string | null;
  slug: string;
  sku: string | null;
  name: string;
  quantity: number;
  unitPriceDkk: number;
};

/**
 * The delivery an ACP session was charged for, to record on the order (SHIP0-b)
 * so fulfilment uses that rate's carrier and shipment template. The session
 * keeps only the amounts, so the rate is resolved again the way the session
 * priced it (the cheapest for the parcel); it is recorded only when its fee is
 * still the one charged. Otherwise (rates changed since, zones unreadable)
 * nothing is recorded and fulfilment falls back to the shop's default, as before.
 */
async function acpDelivery(lines: AcpLineSnapshot[], subtotalDkk: number, shippingDkk: number) {
  try {
    const weights = new Map(
      (
        await prisma.product.findMany({
          where: { id: { in: [...new Set(lines.map((l) => l.productId))] } },
          select: { id: true, weightGram: true },
        })
      ).map((p) => [p.id, p.weightGram]),
    );
    const weightGram = lines.reduce((g, l) => g + (weights.get(l.productId) ?? 0) * l.quantity, 0);
    const quote = await resolveShipping({ subtotalDkk, weightGram });
    if (quote.source !== "zone" || quote.feeDkk !== shippingDkk) return {};
    return {
      shippingRateId: quote.rateId ?? null,
      shippingMethod: quote.rateName ?? null,
      shippingCarrier: quote.carrierCode ?? null,
      shipmentTemplateId: quote.shipmentTemplateId ?? null,
    };
  } catch {
    return {};
  }
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Re-validate the session's discount code inside the order's transaction and
 * count one use, conditionally (DISCOUNT-LIMIT-RACE in lib/orders/create.ts).
 * Throws an AcpError, which rolls the order back; complete.ts refunds.
 */
async function useAcpDiscount(tx: Tx, code: string): Promise<void> {
  const record = await tx.discountCode.findUnique({ where: { code } });
  const typed =
    record && (record.type === "percent" || record.type === "fixed")
      ? { ...record, type: record.type as "percent" | "fixed" }
      : null;
  const validation = validateDiscountCode(typed, new Date());
  const used =
    validation.ok && record
      ? await tx.discountCode.updateMany({
          where:
            record.usageLimit === null
              ? { id: record.id }
              : { id: record.id, usageCount: { lt: record.usageLimit } },
          data: { usageCount: { increment: 1 } },
        })
      : { count: 0 };
  if (used.count === 0) {
    const reason = validation.ok ? "The discount code has been fully used" : validation.reason;
    // Not "update the session and complete it again": this session's charge
    // was made and refunded, and a retry without its own idempotency_key
    // reuses that charge's Stripe key (complete.ts), which Stripe refuses for
    // a new amount. A new session gets a new key.
    throw new AcpError(
      "acp_discount_code_invalid",
      `${reason}; payment refunded. Start a new checkout session to get a new total.`,
      409,
    );
  }
}

/** Parser lineItemsJson-snapshottet skrevet af createSession (lib/acp/index.ts). */
function parseLines(raw: string): AcpLineSnapshot[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (l): l is AcpLineSnapshot =>
        l &&
        typeof l.productId === "string" &&
        typeof l.name === "string" &&
        typeof l.quantity === "number" &&
        typeof l.unitPriceDkk === "number",
    );
  } catch {
    return [];
  }
}

/**
 * Opret ordren + markér sessionen completed atomisk. Returnerer orderId.
 *
 * Idempotent: hvis sessionen allerede har en orderId (eller en samtidig
 * /complete vandt status-flippet), returneres den eksisterende orderId UDEN at
 * oprette en dublet — så kalderen (complete.ts) ikke fejl-refunderer den
 * delte, Stripe-idempotente PaymentIntent.
 */
export async function createOrderFromAcpSession(args: {
  sessionId: string;
  paymentIntentId: string | null;
  paymentMethod?: string;
}): Promise<string> {
  const row = await prisma.acpCheckoutSession.findUnique({
    where: { id: args.sessionId },
  });
  if (!row) {
    throw new AcpError("acp_session_not_found", "ACP checkout session not found.", 404);
  }
  // Allerede completed → returnér den eksisterende ordre (idempotent).
  if (row.orderId) return row.orderId;

  if (!row.buyerEmail) {
    throw new AcpError(
      "acp_buyer_email_required",
      "A buyer email is required to complete checkout.",
      422,
    );
  }
  if (
    !row.shippingName ||
    !row.shippingAddress ||
    !row.shippingZip ||
    !row.shippingCity
  ) {
    throw new AcpError(
      "acp_fulfillment_address_required",
      "A complete fulfillment address is required before completion.",
      422,
    );
  }

  const lines = parseLines(row.lineItemsJson);
  if (lines.length === 0) {
    throw new AcpError("acp_session_empty", "ACP session has no line items.", 422);
  }

  const delivery = await acpDelivery(lines, row.subtotalDkk, row.shippingDkk);

  let orderId: string;
  try {
    orderId = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          status: "paid", // SPT er allerede confirmed når vi når hertil
          paymentMethod: args.paymentMethod ?? "acp_spt",
          paidAt: new Date(),
          stripePaymentIntentId: args.paymentIntentId,
          email: row.buyerEmail!,
          shippingName: row.shippingName!,
          shippingAddress: row.shippingAddress!,
          shippingZip: row.shippingZip!,
          shippingCity: row.shippingCity!,
          phoneNumber: row.buyerPhone,
          subtotalDkk: row.subtotalDkk,
          shippingDkk: row.shippingDkk,
          ...delivery,
          discountDkk: row.discountDkk,
          totalDkk: row.totalDkk,
          // ACP-sessioner oprettes i base-currency (lib/acp/index.ts), så
          // presentment == base: fxRate 1. Multi-currency-ACP ville her bruge
          // convertMinor + en snapshottet rate (jf. lib/orders/create.ts).
          currency: row.currency.toUpperCase(),
          fxRate: 1,
          discountCode: row.discountCode,
          channel: "acp",
          acpSessionId: row.id,
          isAiGenerated: true,
          aiAgentSource: "acp",
          items: {
            create: lines.map((l) => ({
              productId: l.productId,
              productName: l.name,
              unitPriceDkk: l.unitPriceDkk,
              quantity: l.quantity,
              variantId: l.variantId,
              variantSku: l.sku,
            })),
          },
        },
      });

      // Atomisk anti-oversell-decrement (samme conditional-WHERE som
      // createOrder): decrement sker KUN hvis stock >= quantity. Ellers
      // throw → rollback af hele $transaction. CART-DELETED-PRODUCT: and only
      // while the product is live (not deleted, not a draft — CART-DRAFT-
      // FILTER) — one withdrawn after complete.ts checked it rolls back here,
      // and complete.ts refunds.
      for (const l of lines) {
        if (l.variantId) {
          const r = await tx.productVariant.updateMany({
            where: {
              id: l.variantId,
              stock: { gte: l.quantity },
              product: LIVE_PRODUCT_WHERE,
            },
            data: { stock: { decrement: l.quantity } },
          });
          if (r.count === 0) throw new Error(`OUT_OF_STOCK:${l.name}`);
        } else {
          const r = await tx.product.updateMany({
            where: { id: l.productId, stock: { gte: l.quantity }, ...LIVE_PRODUCT_WHERE },
            data: { stock: { decrement: l.quantity } },
          });
          if (r.count === 0) throw new Error(`OUT_OF_STOCK:${l.name}`);
        }
      }

      // Claim sessionen atomisk: flip KUN ready_for_payment → completed. To
      // samtidige /complete-kald kan ikke begge vinde → højst én Order pr.
      // session. Taberen ruller sin egen (endnu ikke committede) ordre tilbage.
      const claim = await tx.acpCheckoutSession.updateMany({
        where: { id: row.id, status: "ready_for_payment", orderId: null },
        data: { status: "completed", orderId: order.id },
      });
      if (claim.count === 0) throw new Error("ACP_ALREADY_COMPLETED");

      // ACP-COMPLETE-DISCOUNT-RECHECK: the session priced its code up to 30
      // minutes ago. Check it again now, as createOrder does at order time,
      // and count the use only while one is left, so sessions racing for the
      // last use cannot all win. After the claim, so the loser of a race on
      // the SAME session returns the winner's order above instead of being
      // refused (and refunded) here. A code the session did not apply
      // (discountDkk 0) is neither checked nor counted.
      if (row.discountCode && row.discountDkk > 0) {
        await useAcpDiscount(tx, row.discountCode);
      }

      return order.id;
    });
  } catch (err) {
    // Tabte status-flip-racet: en samtidig /complete oprettede den rigtige
    // ordre mod den delte (Stripe-idempotente) PaymentIntent. Returnér dens
    // orderId frem for at fejle/refundere.
    if (err instanceof Error && err.message === "ACP_ALREADY_COMPLETED") {
      const fresh = await prisma.acpCheckoutSession.findUnique({
        where: { id: args.sessionId },
        select: { orderId: true },
      });
      if (fresh?.orderId) return fresh.orderId;
    }
    throw err; // OUT_OF_STOCK m.fl. bobler op til complete.ts (→ refund)
  }

  // The ACP order is created paid, so what follows a paid order fires now, post
  // commit. A session that already had an order, and the loser of the claim
  // race, returned above, so this runs once per order.
  await onOrderPaid({
    order: {
      orderId,
      email: row.buyerEmail,
      shippingName: row.shippingName,
      items: lines.map((l) => ({
        productName: l.name,
        quantity: l.quantity,
        unitPriceDkk: l.unitPriceDkk,
      })),
      subtotalDkk: row.subtotalDkk,
      discountDkk: row.discountDkk,
      shippingDkk: row.shippingDkk,
      totalDkk: row.totalDkk,
      currency: row.currency.toUpperCase(),
      fxRate: 1,
    },
    receiptSentAt: null,
    emitOrderPlaced: false,
    receiptFailureLog: "[acp] order confirmation email failed",
  });

  return orderId;
}
