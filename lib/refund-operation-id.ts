/**
 * PAY4-a: one refund OPERATION = one Stripe idempotency key, `refund_<operationId>`.
 *
 * - Returns flow: derived from the return row, `return_<returnId>`; after an
 *   earlier operation of that return was looked up at Stripe and found not to
 *   have run, the next one is `return_<returnId>_<n>`.
 * - Manual refund: `manual_<formId>`, where the form makes `formId` when it
 *   opens and keeps it until a refund went through or the operator starts a
 *   new refund on purpose.
 *
 * The software never picks a new key because of an error: see
 * `lib/refund-operation.ts`. There is no fallback to the old order + amount key.
 *
 * Client-safe on purpose (no `server-only`): the admin form imports it.
 */

// Stripe allows keys up to 255 characters; "refund_" + 200 stays inside it.
const OPERATION_ID = /^[A-Za-z0-9_-]{8,200}$/;
// What `newRefundOperationId` makes, and the only shape the manual form may send.
const FORM_OPERATION_ID = /^[0-9a-f]{32}$/;

export function isFormRefundOperationId(value: unknown): value is string {
  return typeof value === "string" && FORM_OPERATION_ID.test(value);
}

/** 32 hex characters from the Web Crypto RNG (also in a non-secure context). */
export function newRefundOperationId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function manualRefundOperationId(formId: string): string {
  return `manual_${formId}`;
}

/** `closedNotRun`: how many operations of this return Stripe was asked about and did not have. */
export function returnRefundOperationId(returnId: string, closedNotRun: number): string {
  return closedNotRun > 0 ? `return_${returnId}_${closedNotRun}` : `return_${returnId}`;
}

/**
 * ACP: a charge whose order could not be made is refunded as one operation per
 * session AND charge. A repeat of `complete` that replays the same PaymentIntent
 * gets the same key, so Stripe answers it with the first refund; a repeat that
 * charged a second PaymentIntent gets its own key, so that charge is refunded too.
 */
export function acpRefundOperationId(sessionId: string, paymentIntentId: string): string {
  return `acp_${sessionId}_${paymentIntentId}`;
}

export function refundIdempotencyKey(operationId: string): string {
  if (typeof operationId !== "string" || !OPERATION_ID.test(operationId)) {
    throw new Error("A refund needs an operation id; refusing to guess one from the amount.");
  }
  return `refund_${operationId}`;
}
