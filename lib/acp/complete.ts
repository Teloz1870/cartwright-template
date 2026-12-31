import "server-only";

import { z } from "zod";
import { AcpError, retrieveSession } from "@/lib/acp";
import { getStripeClient } from "@/lib/stripe";
import { prisma } from "@/lib/db";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import { validateDiscountCode } from "@/lib/discount";
import { createOrderFromAcpSession } from "@/lib/orders/create-acp";
import { acpRefundOperationId, refundIdempotencyKey } from "@/lib/refund-operation-id";

/**
 * Hul C — ACP checkout completion (delegated payment). WIRED.
 *
 * Sidste brik i ACP-session-lifecyclen: create/update/retrieve/cancel findes
 * (lib/acp/index.ts); /complete (betaling) er nu implementeret.
 *
 * Flow: idempotency-replay → hent + validér session → opkræv via Stripe
 * **Shared Payment Token** (off-session, agent-delegeret) → opret ordre fra
 * session-line-items (lib/orders/create-acp.ts) → markér completed. Hele
 * blokken er gated bag env `ACP_PAYMENT_COMPLETION=1` og er **inert som
 * default** — uden flaget svarer endpointet 501 som før.
 *
 * Bygget kode-klar men inert: stien afventer to EKSTERNE forudsætninger der
 * ikke kan skaffes i kode — Stripe SPT-adgang + ChatGPT merchant-onboarding.
 * Se docs/HUL-C-ACP-COMPLETION.md. Når flowet er verificeret end-to-end:
 * promovér env-gaten til en `acpPaymentCompletion`-feature-flag.
 */

export const completeSessionInputSchema = z.object({
  // ACP-spec bruger snake_case. SPT'en delegeres af buyer-agenten.
  shared_payment_token: z.string().trim().min(1),
  idempotency_key: z.string().trim().min(1).optional(),
});

export type CompleteSessionInput = z.infer<typeof completeSessionInputSchema>;

/** Er payment-completion aktiveret? Default OFF (inert). */
export function isAcpCompletionEnabled(): boolean {
  return process.env.ACP_PAYMENT_COMPLETION === "1";
}

/**
 * Det eneste eksternt-afhængige trin: opkræv via en Stripe Shared Payment
 * Token. Afviger bevidst fra lib/stripe.ts:createPaymentIntent (som bruger
 * `automatic_payment_methods` on-session): SPT-flowet er off-session +
 * delegeret — agenten er ikke til stede, så vi `confirm: true` straks og
 * forventer `succeeded` (3DS/requires_action kan ikke løses off-session og
 * behandles som fejl). idempotencyKey dedup'er en retry til samme PaymentIntent.
 */
async function chargeViaSharedPaymentToken(args: {
  sharedPaymentToken: string;
  amountMinor: number;
  currency: string;
  acpSessionId: string;
  idempotencyKey?: string;
}): Promise<{ paymentIntentId: string }> {
  const stripe = await getStripeClient();
  if (!stripe) {
    throw new AcpError(
      "acp_payment_provider_unavailable",
      "Stripe is not configured for this store; cannot complete agentic checkout.",
      503,
    );
  }

  const intent = await stripe.paymentIntents.create(
    {
      amount: args.amountMinor,
      currency: args.currency.toLowerCase(),
      payment_method: args.sharedPaymentToken,
      confirm: true,
      off_session: true,
      metadata: { acpSessionId: args.acpSessionId, source: "agentic_commerce" },
    },
    { idempotencyKey: args.idempotencyKey ?? `acp_${args.acpSessionId}` },
  );

  if (intent.status !== "succeeded") {
    throw new AcpError(
      "acp_payment_failed",
      `Delegated payment did not succeed (status: ${intent.status}).`,
      402,
    );
  }
  return { paymentIntentId: intent.id };
}

/**
 * Best-effort refund when order creation fails AFTER a successful charge.
 *
 * ACP-REFUND-KEY: one Stripe idempotency key per session + charge
 * (`refund_acp_<sessionId>_<paymentIntentId>`), so a retried `complete` that
 * replays the same PaymentIntent cannot refund it twice. Not `createRefund`
 * (lib/stripe.ts): that one stamps `metadata.orderId`, and here there is no
 * order — the refund exists because creating it failed. A key that cannot be
 * formed never blocks the refund: the call then goes out unkeyed, as before.
 */
async function refundAfterFailure(sessionId: string, paymentIntentId: string): Promise<void> {
  try {
    const stripe = await getStripeClient();
    if (!stripe) return;
    const operationId = acpRefundOperationId(sessionId, paymentIntentId);
    let idempotencyKey: string | undefined;
    try {
      idempotencyKey = refundIdempotencyKey(operationId);
    } catch (err) {
      console.error("[acp] refund after failed completion has no idempotency key", err);
    }
    await stripe.refunds.create(
      {
        payment_intent: paymentIntentId,
        metadata: { operationId, acpSessionId: sessionId, source: "agentic_commerce" },
      },
      idempotencyKey ? { idempotencyKey } : undefined,
    );
  } catch (err) {
    console.error("[acp] refund after failed completion failed", err);
  }
}

/**
 * Fuldfør en ACP-checkout-session: (idempotency) → validér → opkræv (SPT) →
 * opret ordre → returnér completed session + order-reference.
 */
export async function completeAcpSession(
  sessionId: string,
  input: CompleteSessionInput,
): Promise<Record<string, unknown>> {
  if (!isAcpCompletionEnabled()) {
    throw new AcpError(
      "acp_checkout_completion_not_enabled",
      "ACP checkout completion (payment) is not enabled on this store.",
      501,
    );
  }

  // 0) Idempotency-replay: samme idempotency_key → tidligere svar (ingen
  //    dobbelt-charge). Modellen AcpIdempotencyKey er beregnet til netop dette.
  if (input.idempotency_key) {
    const prior = await prisma.acpIdempotencyKey.findUnique({
      where: { key: input.idempotency_key },
    });
    if (prior) return JSON.parse(prior.responseJson) as Record<string, unknown>;
  }

  // 1) Hent + validér session.
  const session = await retrieveSession(sessionId);
  if (!session) {
    throw new AcpError("acp_session_not_found", "ACP checkout session not found.", 404);
  }
  if (session.status !== "ready_for_payment") {
    throw new AcpError(
      "acp_session_not_ready",
      `Session must be 'ready_for_payment' to complete (was '${session.status}').`,
      409,
    );
  }
  if (!session.buyer.email) {
    throw new AcpError(
      "acp_buyer_email_required",
      "A buyer email is required to complete checkout.",
      422,
    );
  }

  // 1b) CART-DELETED-PRODUCT: the session snapshotted its lines when it was
  //     created; a product the shop deleted — or set to draft (CART-DRAFT-
  //     FILTER) — since must not be charged for. Same code session creation
  //     answers for a product it cannot find.
  const productIds = [...new Set(session.line_items.map((l) => l.product_id))];
  const live = new Set(
    (
      await prisma.product.findMany({
        where: { id: { in: productIds }, ...LIVE_PRODUCT_WHERE },
        select: { id: true },
      })
    ).map((p) => p.id),
  );
  const withdrawn = session.line_items.find((l) => !live.has(l.product_id));
  if (withdrawn) {
    throw new AcpError(
      "acp_line_item_not_found",
      `Line item no longer available: ${withdrawn.name}. Nothing was charged.`,
      409,
    );
  }

  // 1c) ACP-COMPLETE-DISCOUNT-RECHECK: the session priced its discount code
  //     when it was created or last updated, up to 30 minutes ago. A code that
  //     has expired, been switched off or used up since is refused here, before
  //     the charge, as checkout refuses it when the order is placed. The order's
  //     transaction checks again and counts the use conditionally (a race).
  if (session.totals.total_discount > 0) {
    const row = await prisma.acpCheckoutSession.findUnique({
      where: { id: sessionId },
      select: { discountCode: true, orderId: true },
    });
    // A concurrent /complete on this session may have completed it (and used
    // the code) since it was read above: then the code is not this call's to
    // check, and the order step below returns that order.
    if (row?.discountCode && !row.orderId) {
      const record = await prisma.discountCode.findUnique({ where: { code: row.discountCode } });
      const typed =
        record && (record.type === "percent" || record.type === "fixed")
          ? { ...record, type: record.type as "percent" | "fixed" }
          : null;
      const validation = validateDiscountCode(typed, new Date());
      // That completion can also commit between the two reads: the order and
      // the code's use land in one transaction, so a code that looks used up
      // here may be this session's own use. Read the session once more before
      // refusing.
      const completedMeanwhile =
        !validation.ok &&
        Boolean(
          (
            await prisma.acpCheckoutSession.findUnique({
              where: { id: sessionId },
              select: { orderId: true },
            })
          )?.orderId,
        );
      if (!validation.ok && !completedMeanwhile) {
        throw new AcpError(
          "acp_discount_code_invalid",
          `${validation.reason}. Nothing was charged. Update the checkout session to get a new total, then complete it again.`,
          409,
        );
      }
    }
  }

  // 2) Opkræv via SPT. amount_total er allerede minor-units (øre) i base-
  //    currency (ACP-sessioner oprettes i base-currency).
  const { paymentIntentId } = await chargeViaSharedPaymentToken({
    sharedPaymentToken: input.shared_payment_token,
    amountMinor: session.totals.amount_total,
    currency: session.currency,
    acpSessionId: sessionId,
    idempotencyKey: input.idempotency_key,
  });

  // 3) Opret ordren fra session-line-items. Fejler den EFTER charge →
  //    best-effort refund så vi aldrig opkræver uden en ordre.
  let orderId: string;
  try {
    orderId = await createOrderFromAcpSession({
      sessionId,
      paymentIntentId,
      paymentMethod: "acp_spt",
    });
  } catch (err) {
    await refundAfterFailure(sessionId, paymentIntentId);
    if (err instanceof AcpError) throw err;
    if (err instanceof Error && err.message.startsWith("OUT_OF_STOCK:")) {
      throw new AcpError(
        "acp_out_of_stock",
        `${err.message.slice("OUT_OF_STOCK:".length)} sold out during completion; payment refunded.`,
        409,
      );
    }
    throw new AcpError(
      "acp_order_creation_failed",
      "Order creation failed after payment; payment refunded.",
      500,
    );
  }

  // 4) Returnér den serialiserede completed session + order-reference.
  const completed = await retrieveSession(sessionId);
  const response: Record<string, unknown> = {
    ...(completed ?? { id: sessionId, status: "completed" }),
    order: { id: orderId, payment_intent_id: paymentIntentId },
  };

  // 5) Persistér idempotency-svaret til replay.
  if (input.idempotency_key) {
    await prisma.acpIdempotencyKey
      .create({
        data: {
          key: input.idempotency_key,
          sessionId,
          responseJson: JSON.stringify(response),
        },
      })
      .catch(() => {
        /* race på samme key — replay-readen ovenfor dækker normalvejen */
      });
  }

  return response;
}
