import "server-only";

import { prisma } from "@/lib/db";
import { formatPriceDkk } from "@/lib/format";
import { providerForOrder, refOf, type OrderPaymentRef, type PaymentProvider } from "@/lib/payments";

/**
 * PAY4-a: a refund OPERATION, written down before Stripe is called and
 * reconciled before a different one may run. No schema change: the ledger is
 * the order's system notes, each carrying `refundOp` in its metaJson.
 *
 *   requested     written BEFORE every Stripe call, a retry's too (write-ahead);
 *                 it marks the operation in flight again
 *   ended         the call came back with an error: the request is no longer
 *                 in flight, but the operation stays OPEN — an error never
 *                 says whether money moved
 *   refunded      Stripe answered with a refund, or a lookup found one
 *   not_executed  a lookup at Stripe found no refund for the operation; it
 *                 closes only the tries it saw (`tries`), so a retry written
 *                 while the lookup ran keeps the operation open
 *
 * A retry of an open operation reuses its key, so Stripe replays its stored
 * answer or runs it once. A new key only comes from a new operation the
 * operator starts on purpose, and only after every other open operation on the
 * order has been LOOKED UP at Stripe. If the lookup fails, nothing runs.
 * Nothing here reads an error's type or status to decide about a key.
 */

/** Once the call has come back, how long before a lookup may close an operation. */
export const REFUND_SETTLE_AFTER_ANSWER_MS = 60_000;
/** No answer recorded (a crash, or still running): wait out Stripe's client timeout and retries. */
export const REFUND_SETTLE_UNANSWERED_MS = 10 * 60_000;
/** Stripe keeps a key 24 h; an open try older than this is looked up instead of retried. */
export const REFUND_KEY_STALE_MS = 20 * 60 * 60_000;

/**
 * Stripe's `refund.status` (docs.stripe.com/api/refunds/object): `failed` and
 * `canceled` mean no money went back to the customer ("cancellations are a
 * type of refund failure", docs.stripe.com/refunds#failed-refunds), so the
 * operation did not run. One rule for an answer and for a lookup alike.
 */
export function refundDidNotRun(status: string | null | undefined): boolean {
  return status === "failed" || status === "canceled";
}

/**
 * `pending` / `requires_action`: Stripe holds the refund and is still working on
 * it. It counts as issued (it must never be sent again under a new key, since
 * it can still succeed), but it is not confirmed, and the operator note says so.
 */
export function refundUnconfirmedNote(status: string | null | undefined): string {
  return status === "pending" || status === "requires_action"
    ? ` Stripe reports it as ${status === "pending" ? "pending" : "waiting for the customer's bank details"}, so it is not confirmed yet.`
    : "";
}

/**
 * The base-currency amount a refund books. What was sent is what was typed only
 * when Stripe refunded exactly that; otherwise Stripe's figure is taken back
 * with the order's own rate.
 */
export function bookedBaseAmount(
  sent: { amountMinor: number | null; baseAmount: number | null },
  refundAmount: number,
  fxRate: number,
): number {
  if (sent.baseAmount != null && sent.amountMinor === refundAmount) return sent.baseAmount;
  return Math.round(refundAmount / (fxRate > 0 ? fxRate : 1));
}

export type RefundOpState = "open" | "refunded" | "not_executed";
export type RefundLedgerOp = {
  operationId: string;
  state: RefundOpState;
  amountMinor: number | null;
  baseAmount: number | null;
  reason: string | null;
  returnId: string | null;
  /**
   * Every try it was sent has come back (`answers >= tries`). One flag was not
   * enough: a second press that failed fast would mark a first try that is
   * still at Stripe as answered, and shorten its settle window.
   */
  answered: boolean;
  /** How many times it was sent (one `requested` note per press). */
  tries: number;
  /** How many of those tries came back with an error (one `ended` note each). */
  answers: number;
  /** The FIRST try: Stripe's key lifetime counts from it, not from a retry. */
  requestedAt: Date;
  lastAt: Date;
};
export type RefundLedger = Map<string, RefundLedgerOp>;
type FoundRefund = { refundId: string; amount: number; status: string | null };

type Meta = {
  refundOp?: unknown; operationId?: unknown; amountMinor?: unknown; baseAmount?: unknown;
  reason?: unknown; returnId?: unknown; tries?: unknown;
};

export function foldRefundLedger(notes: ReadonlyArray<{ metaJson: string | null; createdAt: Date }>): RefundLedger {
  const ops: RefundLedger = new Map();
  for (const note of notes) {
    let meta: Meta | null = null;
    try {
      meta = JSON.parse(note.metaJson ?? "null") as Meta | null;
    } catch {
      continue;
    }
    if (!meta || typeof meta.operationId !== "string" || typeof meta.refundOp !== "string") continue;
    const op: RefundLedgerOp = ops.get(meta.operationId) ?? {
      operationId: meta.operationId, state: "open", amountMinor: null, baseAmount: null,
      reason: null, returnId: null, answered: false, tries: 0, answers: 0, requestedAt: note.createdAt, lastAt: note.createdAt,
    };
    if (note.createdAt > op.lastAt) op.lastAt = note.createdAt;
    if (meta.refundOp === "requested") {
      // A retry is in flight again until its own answer is written.
      op.tries++;
      op.amountMinor = typeof meta.amountMinor === "number" ? meta.amountMinor : null;
      op.baseAmount = typeof meta.baseAmount === "number" ? meta.baseAmount : null;
      op.reason = typeof meta.reason === "string" ? meta.reason : null;
      op.returnId = typeof meta.returnId === "string" ? meta.returnId : null;
    } else if (meta.refundOp === "ended") {
      op.answers++;
    } else if (meta.refundOp === "refunded") {
      op.state = "refunded";
    } else if (meta.refundOp === "not_executed" && op.state !== "refunded" && meta.tries === op.tries) {
      // A lookup closes only the tries it saw: a retry written meanwhile keeps the operation open.
      op.state = "not_executed";
    }
    // Each try that came back writes one `ended`; one still at Stripe has none yet.
    op.answered = op.answers >= op.tries;
    ops.set(meta.operationId, op);
  }
  return ops;
}

export async function readRefundLedger(orderId: string): Promise<RefundLedger> {
  const notes = await prisma.orderNote.findMany({
    where: { orderId, metaJson: { contains: '"refundOp"' } },
    select: { metaJson: true, createdAt: true },
    // Two notes in the same millisecond come back in one fixed order.
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return foldRefundLedger(notes);
}

export function countNotRun(ledger: RefundLedger, returnId: string): number {
  let n = 0;
  for (const op of ledger.values()) if (op.returnId === returnId && op.state === "not_executed") n++;
  return n;
}

function settled(op: RefundLedgerOp, now: number): boolean {
  const wait = op.answered ? REFUND_SETTLE_AFTER_ANSWER_MS : REFUND_SETTLE_UNANSWERED_MS;
  return now - op.lastAt.getTime() >= wait;
}

export type RefundRun =
  | { kind: "refunded"; operationId: string; refund: FoundRefund }
  | { kind: "not_configured" }
  | { kind: "refused"; error: string };

const refuse = (error: string): RefundRun => ({ kind: "refused", error });

export async function runRefundOperation(a: {
  orderId: string;
  /**
   * AUDIT-0691-PAY-SEAM-PROVIDER: the order's own three payment columns, whole
   * (all required, so a caller that does not select one does not compile).
   * They pick the provider and the reference; the PaymentIntent alone would
   * send an order a non-Stripe provider took, with a leftover PaymentIntent,
   * to Stripe.
   */
  payment: Required<OrderPaymentRef>;
  actor: string;
  /** Which operation this press belongs to, given the order's ledger. */
  operationIdFor: (ledger: RefundLedger) => string;
  /** The operator asked for a new operation although this one is open (returns flow). */
  startNew?: boolean;
  amountMinor?: number;
  baseAmount: number | null;
  reason?: string;
  returnId?: string;
  /** Records a refund a lookup found (a lost answer): note, and the return row for a return's operation. */
  recordFound: (op: RefundLedgerOp, refund: FoundRefund) => Promise<void>;
}): Promise<RefundRun> {
  const note = (body: string, meta: Record<string, unknown>) =>
    prisma.orderNote.create({
      data: { orderId: a.orderId, type: "system", author: a.actor, body, metaJson: JSON.stringify(meta) },
    });
  const read = () => readRefundLedger(a.orderId).catch(() => null);
  // PAY-F1-b: the order's provider sends and looks up the refund. An order with
  // a PaymentIntent and no provider name is a Stripe order.
  const ref = refOf(a.payment);
  const provider = ref ? await providerForOrder(a.payment) : null;
  if (ref && !provider && a.payment.paymentProvider) {
    const name = a.payment.paymentProvider;
    return refuse(`This order was paid through "${name}", a payment provider this shop does not have. Nothing was sent; refund it with ${name}.`);
  }
  if (!provider || !ref) return { kind: "not_configured" };
  // AUDIT-0691-REFUND-NOTES-NAME: notes and refusals name the order's provider,
  // as cancel-payment's do; for Stripe they read as before.
  const psp = provider.displayName;
  const NEW_REFUND = `start a new refund (the open try is checked at ${psp} first)`;
  const NOT_READ = `Could not read this order's refund history. Nothing was sent to ${psp}.`;

  let ledger = await read();
  if (!ledger) return refuse(NOT_READ);
  let operationId = a.operationIdFor(ledger);
  let mine = ledger.get(operationId);
  const amountMinor = a.amountMinor ?? null;
  const reason = a.reason ?? null;

  if (mine?.state === "refunded") return refuse("This refund already went through. Reload the order to see it.");
  if (mine?.state === "not_executed") return refuse(`${psp} was checked and this refund try did not run. Please ${NEW_REFUND}.`);
  const now = Date.now();
  // Stripe forgets a key after 24 h: an old open try is looked up, never re-sent blind.
  const stale = mine !== undefined && now - mine.requestedAt.getTime() >= REFUND_KEY_STALE_MS;
  const checkMine = a.startNew || stale;
  if (mine && !checkMine && (mine.amountMinor !== amountMinor || mine.reason !== reason)) {
    return refuse(`A refund try with another amount or reason is still open. Press Refund with the same amount and reason to retry it, or ${NEW_REFUND}.`);
  }

  // Reconcile: every OTHER open operation on the order is looked up first.
  const others = [...ledger.values()].filter(
    (op) => op.state === "open" && (op.operationId !== operationId || checkMine),
  );
  const found: FoundRefund[] = [];
  for (const op of others) {
    if (!settled(op, now)) return refuse("Another refund try on this order is still in progress. Wait a minute, reload the order and try again.");
    let lookup: Awaited<ReturnType<PaymentProvider["findRefund"]>>;
    try {
      lookup = await provider.findRefund({ ref, operationId: op.operationId });
    } catch (err) {
      const why = err instanceof Error ? `: ${err.message}` : "";
      return refuse(`Could not check an earlier refund try at ${psp}${why}. Nothing was sent; try again shortly.`);
    }
    if (!lookup) return { kind: "not_configured" };
    const hit = lookup.refund;
    try {
      if (hit && !refundDidNotRun(hit.status)) {
        await a.recordFound(op, hit);
        found.push(hit);
      } else {
        await note(`Earlier refund try checked at ${psp}: it did not run.`, {
          refundOp: "not_executed", operationId: op.operationId, tries: op.tries, ...(hit ? { refundId: hit.refundId } : {}),
        });
      }
    } catch {
      return refuse(`Could not record what ${psp} said about an earlier refund try. Nothing was sent.`);
    }
  }
  if (found.length > 0) {
    const total = found.reduce((s, r) => s + r.amount, 0);
    return refuse(`An earlier refund try went through at ${psp} (${formatPriceDkk(total)}) and is now recorded on the order. Nothing new was sent. Check the order before refunding again.`);
  }

  if (mine && checkMine) {
    // Mine was looked up and did not run. Only the operator starts the next one.
    if (!a.startNew) return refuse(`${psp} was checked and this refund try did not run. Please ${NEW_REFUND}.`);
    ledger = await read();
    if (!ledger) return refuse(NOT_READ);
    operationId = a.operationIdFor(ledger);
    mine = ledger.get(operationId);
    if (mine) return refuse("Could not start a new refund. Reload the order and try again.");
  }

  // Every try is written down before it is sent, a retry too: a lookup elsewhere
  // must see that this operation is in flight again.
  const retry = mine !== undefined;
  // What closes this press's try if it is not sent: a first try for certain; a
  // retry only says its call is over, since an earlier try may have run.
  const unsent = retry
    ? { refundOp: "ended", operationId }
    : { refundOp: "not_executed", operationId, tries: 1 };
  try {
    await note(`Refund ${retry ? "retried" : "requested"}${amountMinor == null ? " (full)" : `: ${formatPriceDkk(a.baseAmount ?? amountMinor)}`}.`, {
      refundOp: "requested", operationId, amountMinor, baseAmount: a.baseAmount, reason,
      ...(a.returnId ? { returnId: a.returnId } : {}),
    });
  } catch {
    return refuse(`Could not record the refund before sending it. Nothing was sent to ${psp}.`);
  }
  // Two operations started at once (each sees the other, neither runs), or a
  // lookup closed this one meanwhile.
  const after = await read();
  const closed = after?.get(operationId)?.state;
  // A try this press looked up and found not run may have been retried and
  // gone through before the lookup's answer came back: then it is "refunded",
  // not "not_executed", and this press must not send a second refund.
  const ranMeanwhile = after !== null &&
    others.some((op) => op.operationId !== operationId && after.get(op.operationId)?.state === "refunded");
  if (ranMeanwhile) {
    await note(`Refund not sent: an earlier refund try went through at ${psp} while it was being checked.`, unsent).catch(() => {});
    return refuse(`An earlier refund try went through at ${psp} while this refund was being checked. Nothing new was sent. Check the order before refunding again.`);
  }
  const concurrent = !after || (closed !== undefined && closed !== "open") ||
    [...after.values()].some((op) => op.state === "open" && op.operationId !== operationId);
  if (concurrent) {
    await note("Refund not sent: another refund on this order started at the same time.", unsent).catch(() => {});
    return refuse("Another refund on this order started at the same time. Nothing was sent; reload the order and try again.");
  }

  let refund: Awaited<ReturnType<PaymentProvider["refund"]>>;
  try {
    refund = await provider.refund({
      orderId: a.orderId,
      ref,
      amountMinor: a.amountMinor,
      reason: a.reason,
      operationId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    await note(`Refund try had no confirmed result: ${message}. It stays open until it is retried or checked at ${psp}.`, {
      refundOp: "ended", operationId,
    }).catch(() => {});
    return refuse(`${psp} refund failed: ${message}. Pressing Refund again repeats this same refund at ${psp}, so it cannot refund twice. To change the amount, ${NEW_REFUND}.`);
  }
  if (!refund) {
    // No provider client: nothing was sent, by construction.
    await note(`Refund not sent: ${psp} is not configured.`, unsent).catch(() => {});
    return { kind: "not_configured" };
  }
  if (refundDidNotRun(refund.status)) {
    // Stripe answered, and the answer is that no money went back: the try is
    // closed as not run, as a lookup that found it would close it. Stripe
    // replays this answer for the same key, so a new try needs a new operation.
    await note(`Refund not carried out: ${psp} answered "${refund.status}". No money was refunded.`, {
      refundOp: "not_executed", operationId, tries: after?.get(operationId)?.tries ?? 1, refundId: refund.refundId,
    }).catch(() => {});
    return refuse(`${psp} answered that this refund ${refund.status === "canceled" ? "was canceled" : "failed"}, so no money was refunded and nothing is recorded as refunded. To try again, ${NEW_REFUND}.`);
  }
  return { kind: "refunded", operationId, refund };
}
