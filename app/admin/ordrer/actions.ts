"use server";

import { revalidatePath } from "next/cache";
import { Prisma } from "@/app/generated/prisma/client";
import { brand } from "@/brand.config";
import { requireAdmin } from "@/lib/admin";
import { prisma } from "@/lib/db";
import { withAudit, type AuditActor } from "@/lib/audit";
import { formatPriceDkk } from "@/lib/format";
import {
  bookedBaseAmount,
  countNotRun,
  readRefundLedger,
  refundUnconfirmedNote,
  runRefundOperation,
  type RefundLedgerOp,
} from "@/lib/refund-operation";
import {
  isFormRefundOperationId,
  manualRefundOperationId,
  returnRefundOperationId,
} from "@/lib/refund-operation-id";
import {
  ReturnRefusedError,
  assertRestockWithinOrdered,
  assertReturnableQuantities,
  restockLines,
  returnRestockRefusal,
} from "@/lib/orders/restock";
import { cancelOrderPaymentIntent } from "@/lib/orders/cancel-payment";
import { refOf } from "@/lib/payments";
import { OrderChangedError } from "@/lib/orders/lifecycle";
import {
  isUnpaidCancel,
  statusTransitionLine,
  writeOperatorStatus,
} from "@/lib/orders/operator-status";
import { createFulfillmentOrders } from "@/lib/fulfillment";
import { notifyShipped, writeTracking } from "@/lib/orders/tracking";
import {
  mailer,
  sendRefundConfirmationEmail,
  sendReturnReceivedEmail,
} from "@/lib/mailer";
import {
  MANUAL_REFUND_NOTE,
  ORDER_TABS,
  ORDER_TABS_WITH_QUOTES,
  QUOTE_STATUS,
  assertTransition,
  isOperatorTarget,
  isOrderStatus,
  isRefundStatus,
  statusesForTab,
} from "@/lib/orders/status";
import {
  type ActionResult,
  type BulkResult,
  type OrderListQuery,
  type OrderListResult,
  DELAYED_SHIPMENT_DAYS,
  LOW_STOCK_THRESHOLD,
  ORDER_PAGE_SIZE,
} from "./types";

// ─── helpers (not exported; a "use server" file may only export async fns) ───

async function adminActor(): Promise<AuditActor> {
  const session = await requireAdmin();
  return `user:${session.user.id}` as AuditActor;
}

/**
 * What an operator is told on an action that presumes a purchase: a receipt, a
 * shipping mail, a supplier's packing slip, a return, a refund. The order page
 * does not offer them on a quote. An operator can still call one from an old tab.
 */
const NOT_AN_ORDER_YET = "This is a quote, not an order yet. Move it to awaiting payment first.";

/**
 * Core transition: used by both updateOrderStatusAdmin and bulkUpdateStatus.
 * Validates against the operator state machine, writes the status + a system
 * timeline note atomically, and audits. Returns ActionResult (never throws to the UI).
 * The write only lands if the order is still in the status read here
 * (lib/orders/operator-status.ts); otherwise the operator is told to reload.
 *
 * A refund status moves no money here (a card refund is `issueRefund`), so the
 * note and audit say so — the same wording `orders.update_status` writes.
 * A cancel also cancels the order's Stripe PaymentIntent, as the tool does,
 * and a cancel of an order still awaiting payment returns its stock.
 */
async function transitionCore(
  actor: AuditActor,
  orderId: string,
  toStatus: string,
): Promise<ActionResult> {
  // Not a move into a quote either, from any status: none leads there.
  if (!isOperatorTarget(toStatus)) {
    return { ok: false, error: `Invalid status: ${toStatus}` };
  }
  const current = await prisma.order.findUnique({
    where: { id: orderId },
    // The three payment columns pick who cancels the payment (AUDIT-0691-PAY-SEAM-PROVIDER).
    select: { status: true, stripePaymentIntentId: true, paymentProvider: true, paymentRef: true },
  });
  if (!current) return { ok: false, error: "Order not found" };

  // Validate only if the current status is a known canonical state. We cannot
  // validate transitions out of legacy/unknown strings → allow the change.
  if (isOrderStatus(current.status)) {
    try {
      assertTransition(current.status, toStatus);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Illegal status change",
      };
    }
  }

  const from = current.status;
  const manual = isRefundStatus(toStatus);
  const moneyFlags = manual ? { manual: true, moneyMoved: false } : {};
  // Cancelled before it was paid: the stock checkout took goes back, through
  // the one rule every cancel path shares (lib/orders/cancel-unpaid.ts).
  const restockFlag = isUnpaidCancel(from, toStatus) ? { restocked: true } : {};
  try {
    await withAudit(
      {
        actor,
        tool: "orders.update_status",
        args: { orderId, from, to: toStatus, ...moneyFlags, ...restockFlag },
        before: () => ({ status: from }),
      },
      () =>
        prisma.$transaction((tx) =>
          writeOperatorStatus(tx, {
            orderId,
            from,
            to: toStatus,
            actor,
            source: "admin",
            note: manual
              ? {
                  body: `${MANUAL_REFUND_NOTE}: ${statusTransitionLine(from, toStatus)}`,
                  meta: { from, to: toStatus, ...moneyFlags },
                }
              : undefined,
          }),
        ),
    );
  } catch (err) {
    // The order moved on after the read above — the webhook or the cron
    // cancelled it, the customer paid, another operator got there first:
    // nothing was written, and no Stripe call follows.
    if (err instanceof OrderChangedError) return { ok: false, error: err.message };
    throw err;
  }
  // After the status is written: a live PaymentIntent would still take the
  // customer's money for this order. Fail-soft — never blocks the cancel.
  if (toStatus === "cancelled") {
    await cancelOrderPaymentIntent({
      orderId,
      payment: current,
      actor,
    });
  }
  return { ok: true };
}

// ─── Phase A: order workspace ─────────────────────────────────────────────────

export async function listOrdersPage(
  query: OrderListQuery,
): Promise<OrderListResult> {
  await requireAdmin();

  const take = query.take ?? ORDER_PAGE_SIZE;
  const where: Prisma.OrderWhereInput = {};

  const statuses = statusesForTab(
    query.tab ?? "all",
    brand.features.quotes ? ORDER_TABS_WITH_QUOTES : ORDER_TABS,
  );
  if (statuses) where.status = { in: [...statuses] };

  const q = query.q?.trim();
  if (q) {
    where.OR = [{ email: { contains: q } }, { id: { startsWith: q } }];
  }

  if (query.fromDate || query.toDate) {
    let toBound: Date | undefined;
    if (query.toDate) {
      toBound = new Date(query.toDate);
      // A "YYYY-MM-DD"-only value parses as midnight → include the whole day.
      if (query.toDate.length <= 10) toBound.setHours(23, 59, 59, 999);
    }
    where.createdAt = {
      ...(query.fromDate ? { gte: new Date(query.fromDate) } : {}),
      ...(toBound ? { lte: toBound } : {}),
    };
  }

  const orders = await prisma.order.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    select: {
      id: true,
      email: true,
      shippingName: true,
      status: true,
      totalDkk: true,
      createdAt: true,
      carrier: true,
      trackingNumber: true,
      items: {
        select: {
          quantity: true,
          product: { select: { stock: true } },
          variant: { select: { stock: true } },
        },
      },
    },
  });

  const now = Date.now();
  const rows = orders.map((o) => {
    const itemCount = o.items.reduce((sum, i) => sum + i.quantity, 0);
    const ageDays = (now - o.createdAt.getTime()) / 86_400_000;
    const lowStock = o.items.some(
      // A line whose product is gone has no stock to run low.
      (i) => (i.variant?.stock ?? i.product?.stock ?? Infinity) <= LOW_STOCK_THRESHOLD,
    );
    return {
      id: o.id,
      email: o.email,
      shippingName: o.shippingName,
      status: o.status,
      totalDkk: o.totalDkk,
      itemCount,
      createdAt: o.createdAt.toISOString(),
      carrier: o.carrier,
      trackingNumber: o.trackingNumber,
      flags: {
        delayed: o.status === "shipped" && ageDays > DELAYED_SHIPMENT_DAYS,
        lowStock,
        attention: o.status === "flagged_review" || o.status === "disputed",
      },
    };
  });

  return {
    rows,
    nextCursor: rows.length === take ? rows[rows.length - 1].id : null,
  };
}

export async function updateOrderStatusAdmin(
  orderId: string,
  toStatus: string,
): Promise<ActionResult> {
  const actor = await adminActor();
  const result = await transitionCore(actor, orderId, toStatus);
  if (result.ok) {
    revalidatePath(`/admin/ordrer/${orderId}`);
    revalidatePath("/admin/ordrer");
  }
  return result;
}

export async function bulkUpdateStatus(
  orderIds: string[],
  toStatus: string,
): Promise<BulkResult> {
  const actor = await adminActor();
  let updated = 0;
  const skipped: { id: string; reason: string }[] = [];
  for (const id of orderIds) {
    const r = await transitionCore(actor, id, toStatus);
    if (r.ok) updated++;
    else skipped.push({ id, reason: r.error });
  }
  revalidatePath("/admin/ordrer");
  return { updated, skipped };
}

export async function addOrderNote(
  orderId: string,
  body: string,
): Promise<ActionResult> {
  const actor = await adminActor();
  const trimmed = body?.trim();
  if (!trimmed) return { ok: false, error: "The note is empty" };
  await withAudit(
    { actor, tool: "orders.note", args: { orderId } },
    () =>
      prisma.orderNote.create({
        data: { orderId, type: "private", author: actor, body: trimmed },
      }),
  );
  revalidatePath(`/admin/ordrer/${orderId}`);
  return { ok: true };
}

export async function setTracking(
  orderId: string,
  data: {
    carrier?: string;
    trackingNumber?: string;
    trackingUrl?: string;
    estDeliveryFrom?: string;
    estDeliveryTo?: string;
  },
): Promise<ActionResult> {
  const actor = await adminActor();
  const carrier = data.carrier?.trim() || null;
  const trackingNumber = data.trackingNumber?.trim() || null;
  const trackingUrl = data.trackingUrl?.trim() || null;
  const estFrom = data.estDeliveryFrom ? new Date(data.estDeliveryFrom) : null;
  const estTo = data.estDeliveryTo ? new Date(data.estDeliveryTo) : null;

  await withAudit(
    {
      actor,
      tool: "orders.set_tracking",
      args: { orderId, carrier, trackingNumber },
    },
    () =>
      writeTracking(orderId, actor, {
        carrier,
        trackingNumber,
        trackingUrl,
        estDeliveryFrom: estFrom,
        estDeliveryTo: estTo,
      }),
  );
  revalidatePath(`/admin/ordrer/${orderId}`);
  return { ok: true };
}

export async function resendConfirmation(orderId: string): Promise<ActionResult> {
  const actor = await adminActor();
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true },
  });
  if (!order) return { ok: false, error: "Order not found" };
  if (order.status === QUOTE_STATUS) return { ok: false, error: NOT_AN_ORDER_YET };
  try {
    await mailer.sendOrderConfirmation({
      orderId: order.id,
      email: order.email,
      shippingName: order.shippingName,
      items: order.items.map((i) => ({
        productName: i.productName,
        quantity: i.quantity,
        unitPriceDkk: i.unitPriceDkk,
      })),
      subtotalDkk: order.subtotalDkk,
      discountDkk: order.discountDkk,
      shippingDkk: order.shippingDkk,
      totalDkk: order.totalDkk,
      // Resend in the order's presentment currency at the snapshotted rate so a
      // resent receipt matches what was charged (not base / live anchors).
      currency: order.currency,
      fxRate: order.fxRate,
    });
  } catch {
    return { ok: false, error: "Could not send receipt" };
  }
  await withAudit(
    { actor, tool: "orders.resend_confirmation", args: { orderId } },
    () =>
      prisma.orderNote.create({
        data: {
          orderId,
          type: "system",
          author: actor,
          body: "Order receipt resent to the customer",
        },
      }),
  );
  revalidatePath(`/admin/ordrer/${orderId}`);
  return { ok: true };
}

export async function sendShippingNotification(
  orderId: string,
): Promise<ActionResult> {
  const actor = await adminActor();
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true },
  });
  if (!order) return { ok: false, error: "Order not found" };
  if (order.status === QUOTE_STATUS) return { ok: false, error: NOT_AN_ORDER_YET };
  if (!(await notifyShipped(order, actor))) {
    return { ok: false, error: "Could not send shipping notification" };
  }
  revalidatePath(`/admin/ordrer/${orderId}`);
  return { ok: true };
}

/**
 * Manual refund. Calls Stripe and STAMPS metadata.orderId, but does NOT set
 * Order.status/refundedAt — the charge.refunded webhook does that (single writer →
 * idempotent partial-vs-full logic stays in one place). Restock does NOT happen here;
 * only via the returns flow (refund = money back, return = money + stock back).
 */
export async function issueRefund(
  orderId: string,
  args: { amountOere?: number; reason?: string; operationId: string },
): Promise<ActionResult> {
  const actor = await adminActor();
  // PAY4-a: the form's id for this refund operation. No id, no refund: the old
  // order + amount key is what made two equal partial refunds collapse.
  if (!isFormRefundOperationId(args.operationId)) {
    return { ok: false, error: "This refund form is out of date. Reload the order page and try again." };
  }
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      stripePaymentIntentId: true,
      // Who took the payment, under which reference (AUDIT-0691-PAY-SEAM-PROVIDER).
      paymentProvider: true,
      paymentRef: true,
      totalDkk: true,
      // The presentment snapshot. Stripe interprets a refund amount in the
      // PAYMENT INTENT's currency, so a base-currency figure sent for a
      // non-base order refunds the wrong magnitude — 149 sent for a 19.97 EUR
      // charge is a 149 EUR refund request. Full refunds were always fine
      // (no amount is sent); partial ones were not.
      currency: true,
      fxRate: true,
    },
  });
  if (!order) return { ok: false, error: "Order not found" };
  if (order.status === QUOTE_STATUS) return { ok: false, error: NOT_AN_ORDER_YET };
  if (!refOf(order)) {
    return {
      ok: false,
      error: "Order without a Stripe payment — refund it manually in the Stripe Dashboard.",
    };
  }
  const amountOere = args.amountOere;
  if (amountOere != null) {
    if (!Number.isInteger(amountOere) || amountOere <= 0) {
      return { ok: false, error: "Invalid refund amount" };
    }
    if (amountOere > order.totalDkk) {
      return { ok: false, error: "Refund amount exceeds order total" };
    }
  }

  // Converted with the order's OWN snapshotted rate, not the live table — the
  // same reasoning as the webhook's amount check: an FX move between purchase
  // and refund must not change what the customer gets back.
  const refundAmountInChargeCurrency =
    amountOere == null ? undefined : Math.round(amountOere * order.fxRate);

  const operationId = manualRefundOperationId(args.operationId);
  const run = await runRefundOperation({
    orderId: order.id,
    payment: order,
    actor,
    operationIdFor: () => operationId,
    amountMinor: refundAmountInChargeCurrency,
    baseAmount: amountOere ?? null,
    reason: args.reason,
    recordFound: recordFoundRefund(order.id, actor),
  });
  if (run.kind === "not_configured") return { ok: false, error: "Stripe is not configured" };
  if (run.kind === "refused") return { ok: false, error: run.error };

  const r = run.refund;
  await withAudit(
    {
      actor,
      tool: "orders.refund",
      args: { orderId, amountOere: amountOere ?? null, reason: args.reason ?? null },
    },
    () =>
      prisma.orderNote.create({
        data: {
          orderId,
          type: "system",
          author: actor,
          body: `Refund issued: ${formatPriceDkk(r.amount)}${
            args.reason ? ` (${args.reason})` : ""
          }.${refundUnconfirmedNote(r.status)} Status is finalised by the Stripe webhook.`,
          metaJson: JSON.stringify({ refundId: r.refundId, amount: r.amount, refundOp: "refunded", operationId }),
        },
      }),
  );
  revalidatePath(`/admin/ordrer/${orderId}`);
  return { ok: true };
}

/**
 * A refund a lookup found at Stripe for an operation whose answer was lost
 * (PAY4-a). A return's operation marks that return refunded, as a normal
 * answer would; a manual one gets the note a normal answer writes.
 */
function recordFoundRefund(orderId: string, actor: AuditActor) {
  return async (
    op: RefundLedgerOp,
    refund: { refundId: string; amount: number; status?: string | null },
  ): Promise<void> => {
    if (op.returnId) {
      const ret = await prisma.return.findUnique({
        where: { id: op.returnId },
        select: {
          id: true,
          stripeRefundId: true,
          order: { select: { id: true, email: true, shippingName: true, totalDkk: true, fxRate: true } },
        },
      });
      // Another tab that found the same refund recorded it already.
      if (ret?.stripeRefundId === refund.refundId) return;
      if (ret) {
        // The ledger keeps the LAST try's amount. Two first presses with
        // different amounts can leave the other one's refund at Stripe, so the
        // try's base figure is used only when it is the amount Stripe refunded.
        const base = bookedBaseAmount(op, refund.amount, ret.order.fxRate);
        await markReturnRefunded(ret, base, refund.refundId, op.operationId, actor, {
          entered: op.baseAmount,
          status: refund.status,
        });
        return;
      }
    }
    // Another tab that found the same refund may have recorded it already.
    if ((await readRefundLedger(orderId)).get(op.operationId)?.state === "refunded") return;
    await withAudit(
      {
        actor,
        tool: "orders.refund",
        args: { orderId, refundId: refund.refundId, amount: refund.amount, foundAtStripe: true },
      },
      () =>
        prisma.orderNote.create({
          data: {
            orderId,
            type: "system",
            author: actor,
            body: `Refund found at Stripe: ${formatPriceDkk(refund.amount)}, from an earlier try whose answer was lost.${refundUnconfirmedNote(refund.status)} Status is finalised by the Stripe webhook.`,
            metaJson: JSON.stringify({ refundId: refund.refundId, amount: refund.amount, refundOp: "refunded", operationId: op.operationId }),
          },
        }),
    );
  };
}

/**
 * Books a return's refund: row, note, audit row and the customer's mail, with
 * the amount Stripe refunded. The row only moves if it does not carry this
 * Stripe refund yet, so a second tab that found the same refund adds no second
 * note or mail.
 */
async function markReturnRefunded(
  ret: { id: string; order: { id: string; email: string; shippingName: string; totalDkk: number } },
  amountOere: number,
  refundId: string,
  operationId: string,
  actor: AuditActor,
  stripe: { entered: number | null; status?: string | null },
): Promise<void> {
  const differs = stripe.entered != null && stripe.entered !== amountOere
    ? ` (Stripe refunded this amount; ${formatPriceDkk(stripe.entered)} was entered.)`
    : "";
  const body = `Retur refunderet: ${formatPriceDkk(amountOere)}${differs}${refundUnconfirmedNote(stripe.status)}`;
  let booked = false;
  await withAudit(
    { actor, tool: "orders.return_refund", args: { returnId: ret.id, amountOere: stripe.entered ?? amountOere } },
    async () => {
      await prisma.$transaction(async (tx) => {
        // Not "status not refunded": a second, different refund must still show.
        const moved = await tx.return.updateMany({
          where: { id: ret.id, OR: [{ stripeRefundId: null }, { stripeRefundId: { not: refundId } }] },
          data: { status: "refunded", refundDkk: amountOere, stripeRefundId: refundId },
        });
        if (moved.count === 0) return;
        await tx.orderNote.create({
          data: {
            orderId: ret.order.id,
            type: "system",
            author: actor,
            body,
            metaJson: JSON.stringify({ refundId, returnId: ret.id, refundOp: "refunded", operationId }),
          },
        });
        booked = true;
      });
    },
  );
  if (!booked) return;
  await sendRefundConfirmationEmail({
    orderId: ret.order.id,
    email: ret.order.email,
    shippingName: ret.order.shippingName,
    refundDkk: amountOere,
    partial: amountOere < ret.order.totalDkk,
  }).catch(() => {});
}

// ─── Phase B: fulfillment ─────────────────────────────────────────────────────

export async function createFulfillment(orderId: string): Promise<ActionResult> {
  const actor = await adminActor();
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (order?.status === QUOTE_STATUS) return { ok: false, error: NOT_AN_ORDER_YET };
  const res = await createFulfillmentOrders(orderId, actor);
  await prisma.orderNote
    .create({
      data: {
        orderId,
        type: "system",
        author: actor,
        body: `Fulfillment created: ${res.created} supplier order(s)`,
      },
    })
    .catch(() => {});
  revalidatePath(`/admin/ordrer/${orderId}`);
  return { ok: true };
}

// ─── Phase C: returneringer (RMA, admin-initieret) ────────────────────────────

export async function createReturn(
  orderId: string,
  input: { items: { orderItemId: string; quantity: number }[]; reason: string },
): Promise<ActionResult> {
  const actor = await adminActor();
  const reason = input.reason?.trim();
  if (!reason) return { ok: false, error: "Provide a reason" };
  if (!input.items?.length) return { ok: false, error: "Select at least one item" };

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true },
  });
  if (!order) return { ok: false, error: "Order not found" };
  if (order.status === QUOTE_STATUS) return { ok: false, error: NOT_AN_ORDER_YET };
  const refusal = await returnRestockRefusal(prisma, order);
  if (refusal) return { ok: false, error: refusal };

  const itemMap = new Map(order.items.map((i) => [i.id, i]));
  const returnItemsData: {
    orderItemId: string;
    quantity: number;
    productName: string;
    variantId: string | null;
  }[] = [];
  for (const ri of input.items) {
    if (ri.quantity <= 0) continue; // skip zero quantities
    const oi = itemMap.get(ri.orderItemId);
    if (!oi) return { ok: false, error: "Ukendt ordre-linje" };
    if (!Number.isInteger(ri.quantity) || ri.quantity > oi.quantity) {
      return { ok: false, error: `Quantity exceeds the amount ordered (${oi.productName})` };
    }
    returnItemsData.push({
      orderItemId: oi.id,
      quantity: ri.quantity,
      productName: oi.productName,
      variantId: oi.variantId,
    });
  }
  if (returnItemsData.length === 0) {
    return { ok: false, error: "Select at least one item" };
  }

  const lines = returnItemsData.map((item) => ({
    ...item,
    ordered: itemMap.get(item.orderItemId)?.quantity ?? 0,
  }));
  try {
    await withAudit(
      { actor, tool: "orders.return_create", args: { orderId, reason } },
      async () => {
        await prisma.$transaction(async (tx) => {
          await assertReturnableQuantities(tx, lines);
          const ret = await tx.return.create({
            data: {
              orderId,
              status: "requested",
              reason,
              createdBy: actor,
              items: { create: returnItemsData },
            },
          });
          await tx.orderNote.create({
            data: {
              orderId,
              type: "system",
              author: actor,
              body: `Return created (${returnItemsData.length} item(s)): ${reason}`,
              metaJson: JSON.stringify({ returnId: ret.id }),
            },
          });
        });
      },
    );
  } catch (err) {
    if (err instanceof ReturnRefusedError) return { ok: false, error: err.message };
    throw err;
  }
  revalidatePath(`/admin/ordrer/${orderId}`);
  return { ok: true };
}

export async function approveReturn(returnId: string): Promise<ActionResult> {
  const actor = await adminActor();
  const ret = await prisma.return.findUnique({
    where: { id: returnId },
    select: { orderId: true, status: true },
  });
  if (!ret) return { ok: false, error: "Return not found" };
  if (ret.status !== "requested") {
    return { ok: false, error: "Only requested returns can be approved" };
  }
  await withAudit(
    { actor, tool: "orders.return_approve", args: { returnId } },
    async () => {
      await prisma.$transaction([
        prisma.return.update({ where: { id: returnId }, data: { status: "approved" } }),
        prisma.orderNote.create({
          data: {
            orderId: ret.orderId,
            type: "system",
            author: actor,
            body: "Retur godkendt",
          },
        }),
      ]);
    },
  );
  revalidatePath(`/admin/ordrer/${ret.orderId}`);
  return { ok: true };
}

export async function rejectReturn(
  returnId: string,
  reason: string,
): Promise<ActionResult> {
  const actor = await adminActor();
  const ret = await prisma.return.findUnique({
    where: { id: returnId },
    select: { orderId: true, status: true, restocked: true },
  });
  if (!ret) return { ok: false, error: "Return not found" };
  if (ret.restocked || ret.status === "refunded") {
    return { ok: false, error: "A return that has been received or refunded cannot be rejected" };
  }
  const note = reason?.trim() ? `Retur afvist: ${reason.trim()}` : "Retur afvist";
  await withAudit(
    { actor, tool: "orders.return_reject", args: { returnId } },
    async () => {
      await prisma.$transaction([
        prisma.return.update({ where: { id: returnId }, data: { status: "rejected" } }),
        prisma.orderNote.create({
          data: { orderId: ret.orderId, type: "system", author: actor, body: note },
        }),
      ]);
    },
  );
  revalidatePath(`/admin/ordrer/${ret.orderId}`);
  return { ok: true };
}

/**
 * Receive a return + restock. Idempotent via the Return.restocked boolean inside
 * the transaction: a double-click / retry increments stock exactly once.
 */
export async function receiveAndRestock(returnId: string): Promise<ActionResult> {
  const actor = await adminActor();
  let payload: {
    restockedNow: boolean;
    order: { id: string; email: string; shippingName: string };
    items: { productName: string; quantity: number }[];
  };
  try {
    payload = await withAudit(
      { actor, tool: "orders.return_restock", args: { returnId } },
      () =>
        prisma.$transaction(async (tx) => {
          const ret = await tx.return.findUnique({
            where: { id: returnId },
            include: {
              items: { include: { orderItem: { select: { productId: true, quantity: true } } } },
              order: { select: { id: true, email: true, shippingName: true, status: true, paidAt: true } },
            },
          });
          if (!ret) throw new Error("RETURN_NOT_FOUND");
          const items = ret.items.map((i) => ({
            productName: i.productName,
            quantity: i.quantity,
          }));
          if (ret.restocked) {
            return { restockedNow: false, order: ret.order, items };
          }
          if (ret.status === "rejected") {
            throw new ReturnRefusedError("This return was rejected, so it cannot be received. Create a new return for these items.");
          }
          const refusal = await returnRestockRefusal(tx, ret.order);
          if (refusal) throw new ReturnRefusedError(refusal);
          await assertRestockWithinOrdered(
            tx,
            ret.items.map((i) => ({
              orderItemId: i.orderItemId,
              productName: i.productName,
              ordered: i.orderItem.quantity,
              quantity: i.quantity,
            })),
            { refunded: ret.status === "refunded" },
          );
          await restockLines(
            tx,
            ret.items.map((i) => ({
              productId: i.orderItem.productId,
              variantId: i.variantId,
              quantity: i.quantity,
            })),
          );
          await tx.return.update({
            where: { id: returnId },
            // Refunded before the goods arrived: the refund stays on record.
            data: ret.status === "refunded" ? { restocked: true } : { restocked: true, status: "received" },
          });
          await tx.orderNote.create({
            data: {
              orderId: ret.orderId,
              type: "system",
              author: actor,
              body: `Return received + stock restored (${items.length} item(s))`,
            },
          });
          return { restockedNow: true, order: ret.order, items };
        }),
    );
  } catch (err) {
    if (err instanceof Error && err.message === "RETURN_NOT_FOUND") {
      return { ok: false, error: "Return not found" };
    }
    if (err instanceof ReturnRefusedError) return { ok: false, error: err.message };
    return { ok: false, error: "Could not register the return" };
  }

  if (payload.restockedNow) {
    await sendReturnReceivedEmail({
      orderId: payload.order.id,
      email: payload.order.email,
      shippingName: payload.order.shippingName,
      items: payload.items,
    }).catch(() => {});
  }
  revalidatePath(`/admin/ordrer/${payload.order.id}`);
  return { ok: true };
}

export async function refundReturn(
  returnId: string,
  amountOere: number,
  // PAY4-a: the operator's explicit "Start a new refund" for this return.
  opts: { newOperation?: boolean } = {},
): Promise<ActionResult> {
  const actor = await adminActor();
  const ret = await prisma.return.findUnique({
    where: { id: returnId },
    include: {
      order: {
        select: {
          id: true,
          email: true,
          shippingName: true,
          stripePaymentIntentId: true,
          // Who took the payment, under which reference (AUDIT-0691-PAY-SEAM-PROVIDER).
          paymentProvider: true,
          paymentRef: true,
          totalDkk: true,
          fxRate: true,
        },
      },
    },
  });
  if (!ret) return { ok: false, error: "Return not found" };
  // An old tab still shows the Refund box: money must not move on a return that
  // was rejected or refunded since.
  if (ret.status !== "approved" && ret.status !== "received") {
    return { ok: false, error: "Only an approved or received return can be refunded" };
  }
  if (!refOf(ret.order)) {
    return { ok: false, error: "Order without a Stripe payment — refund it manually." };
  }
  if (!Number.isInteger(amountOere) || amountOere <= 0) {
    return { ok: false, error: "Invalid refund amount" };
  }
  if (amountOere > ret.order.totalDkk) {
    return { ok: false, error: "Refund amount exceeds order total" };
  }

  // Stripe takes the charge currency; `amountOere` is base currency, as in issueRefund.
  const amountMinor = Math.round(amountOere * ret.order.fxRate);
  const run = await runRefundOperation({
    orderId: ret.order.id,
    payment: ret.order,
    actor,
    // One return, one operation; a new one only after Stripe was asked about the last.
    operationIdFor: (ledger) => returnRefundOperationId(returnId, countNotRun(ledger, returnId)),
    startNew: opts.newOperation === true,
    amountMinor,
    baseAmount: amountOere,
    reason: `return:${returnId}`,
    returnId,
    recordFound: recordFoundRefund(ret.order.id, actor),
  });
  if (run.kind === "not_configured") return { ok: false, error: "Stripe is not configured" };
  if (run.kind === "refused") return { ok: false, error: run.error };

  // What Stripe refunded is what is booked and mailed, not what was typed.
  const r = run.refund;
  const booked = bookedBaseAmount({ amountMinor, baseAmount: amountOere }, r.amount, ret.order.fxRate);
  await markReturnRefunded(ret, booked, r.refundId, run.operationId, actor, { entered: amountOere, status: r.status });
  revalidatePath(`/admin/ordrer/${ret.order.id}`);
  return { ok: true };
}
