import "server-only";

import { prisma } from "@/lib/db";
import { providerForOrder, refOf, type OrderPaymentRef, type PaymentProvider } from "@/lib/payments";
import { withAudit, type AuditActor } from "@/lib/audit";

/**
 * When an operator cancels an order, its Stripe PaymentIntent is cancelled too.
 *
 * Without this the intent stayed live: a customer still on the payment page
 * could finish 3-D Secure and pay for an order the shop had already
 * cancelled. The webhook would (rightly) not mark that order paid — it leaves
 * a cancelled order alone and writes `orders.payment_not_applied` — so the
 * money sat in Stripe with nothing in the order saying so.
 *
 * Called by every operator cancel path (the admin status form, the bulk
 * action, the `orders.update_status` tool) AFTER the order's status is
 * written, so a cancel the state machine refused never touches Stripe.
 *
 * Fail-soft by contract: it never throws, and nothing it meets — Stripe not
 * configured, a network error, an intent that already succeeded — undoes or
 * blocks the order cancel. It never cancels an intent that has succeeded:
 * that money was captured, and a refund (the order page's refund action) is
 * how it goes back. Every outcome is logged, audited as
 * `orders.cancel_payment_intent`, and written to the order's timeline.
 */

export type PaymentIntentCancelOutcome =
  | "canceled"
  | "already_canceled"
  | "succeeded"
  | "failed";

export type PaymentIntentCancelResult = {
  outcome: PaymentIntentCancelOutcome;
  /** The order-timeline note — what the merchant reads. */
  note: string;
};

// PAY-F1-b: the notes name the provider by its `displayName`, so a Stripe
// order's timeline reads exactly as before.
function notes(name: string): Record<Exclude<PaymentIntentCancelOutcome, "failed">, string> {
  return {
    canceled: `${name} payment cancelled — the customer can no longer pay for this order.`,
    already_canceled: `The ${name} payment was already cancelled.`,
    succeeded:
      `The customer had already paid, so the ${name} payment was left as it is. ` +
      "Cancelling the order does not return the money — issue a refund from this order page.",
  };
}

function failedNote(name: string, message: string): string {
  return (
    `Could not cancel the ${name} payment (${message}). Cancel it in the ${name} Dashboard; ` +
    "if the customer pays anyway, issue a refund from this order page."
  );
}

/**
 * The provider reads the payment, never cancels one that succeeded, else
 * cancels it (`PaymentProviderBase.cancelPayment`). Not configured, or the
 * provider refusing (the customer paid after the read), throws: that lands in
 * the failed branch, with the provider's reason.
 */
async function cancelAtProvider(provider: PaymentProvider, ref: string): Promise<PaymentIntentCancelResult> {
  const outcome = await provider.cancelPayment(ref);
  return { outcome, note: notes(provider.displayName)[outcome] };
}

/**
 * An order that names a provider this shop does not have: nothing is called,
 * and the operator is told where the payment lives.
 */
function unknownProviderNote(name: string): string {
  return (
    `Could not cancel the payment: it was taken by "${name}", a payment provider this shop does not have, ` +
    `so nothing was sent anywhere. Cancel it with ${name}; if the customer pays anyway, refund it there.`
  );
}

/**
 * Cancel the payment of an order an operator just cancelled. Returns null when
 * the order has no provider payment (mock or manual payment) — nothing to
 * cancel, nothing written.
 *
 * AUDIT-0691-PAY-SEAM-PROVIDER: `payment` is the order's own three columns,
 * whole. Every one is required so a caller that forgets to select one does not
 * compile: given only the PaymentIntent, an order a non-Stripe provider took
 * (with a leftover PaymentIntent) would be cancelled at Stripe.
 */
export async function cancelOrderPaymentIntent(args: {
  orderId: string;
  payment: Required<OrderPaymentRef>;
  actor: AuditActor;
}): Promise<PaymentIntentCancelResult | null> {
  const { orderId, actor, payment } = args;
  // The order's reference at its provider; for a Stripe order, its PaymentIntent.
  // The audit row, the log line and the note keep the name `intentId`, so a
  // Stripe order's record reads exactly as before.
  const intentId = refOf(payment);
  if (!intentId) return null;
  // PAY-F1-b: the order's provider takes the cancel. An order with a
  // PaymentIntent and no provider name is a Stripe order.
  const provider = await providerForOrder(payment);
  if (!provider && !payment.paymentProvider) return null;

  let result: PaymentIntentCancelResult;
  if (!provider) {
    result = { outcome: "failed", note: unknownProviderNote(payment.paymentProvider ?? "") };
  } else {
    try {
      result = await withAudit(
        { actor, tool: "orders.cancel_payment_intent", args: { orderId, intentId } },
        () => cancelAtProvider(provider, intentId),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result = { outcome: "failed", note: failedNote(provider.displayName, message) };
    }
  }

  const line = `[orders] payment intent ${intentId} of cancelled order ${orderId}: ${result.outcome}`;
  if (result.outcome === "failed") console.error(line);
  else console.info(line);

  await prisma.orderNote
    .create({
      data: {
        orderId,
        type: "system",
        author: actor,
        body: result.note,
        metaJson: JSON.stringify({ intentId, outcome: result.outcome }),
      },
    })
    .catch((err: unknown) => {
      console.error(`[orders] could not write the payment note for ${orderId}:`, err);
    });

  return result;
}
