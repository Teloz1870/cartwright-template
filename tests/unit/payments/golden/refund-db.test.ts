import {
  BUYER,
  INTENT,
  MONEY,
  ORDER,
  failing,
  network,
  openTheShop,
  orderIn,
  outcome,
  price,
  record,
  sqlite,
  stripeNotConfigured,
  world,
} from "./shop";

import { beforeEach, describe, expect, it } from "vitest";

import { bulkUpdateStatus, issueRefund, refundReturn, updateOrderStatusAdmin } from "@/app/admin/ordrer/actions";
import { updateOrderStatus } from "@/lib/tools/orders";

/**
 * PAY-F1-0 (./shop.ts): every way money, or the record of money, goes back. The
 * operator's two refund actions call Stripe and leave the status to the
 * charge.refunded webhook (./webhook-charges-db.test.ts). A status moved by hand moves
 * no money and says so.
 */

openTheShop();

const ORDER_PAGE = [`/admin/ordrer/${ORDER}`];

// PAY4-a (#809), on purpose: one refund OPERATION is one Stripe key, `refund_<operationId>`,
// and its id rides on Stripe's metadata (lib/refund-operation-id.ts). The order page's form
// makes a 32-hex id when it opens and sends it with every press (components/admin/
// OrderActionButtons.tsx); a return's operation is named after the return. Each try is
// written down as an order note before Stripe is asked (lib/refund-operation.ts).
const FORM = "0123456789abcdef0123456789abcdef";
const MANUAL_OP = `manual_${FORM}`;
const refundKey = (operationId: string) => ({ idempotencyKey: `refund_${operationId}` });

/** The write-ahead note every try leaves before Stripe is asked (#809). */
const requestedNote = (
  operationId: string,
  { amountMinor = null, baseAmount = null, reason = null, returnId }: {
    amountMinor?: number | null; baseAmount?: number | null; reason?: string | null; returnId?: string;
  } = {},
) => ({
  orderId: ORDER,
  type: "system",
  author: "user:admin",
  body: `Refund requested${amountMinor == null ? " (full)" : `: ${price(baseAmount ?? amountMinor)}`}.`,
  metaJson: { refundOp: "requested", operationId, amountMinor, baseAmount, reason, ...(returnId ? { returnId } : {}) },
});

// #809, on purpose: an error never says whether money moved, so the try stays open in
// the ledger (the write-ahead note and an "ended" note), and the operator is told that
// pressing again repeats this same refund at Stripe.
const RETRY_HINT =
  "Pressing Refund again repeats this same refund at Stripe, so it cannot refund twice. To change the amount, start a new refund (the open try is checked at Stripe first).";
const endedNote = (operationId: string, message: string) => ({
  orderId: ORDER,
  type: "system",
  author: "user:admin",
  body: `Refund try had no confirmed result: ${message}. It stays open until it is retried or checked at Stripe.`,
  metaJson: { refundOp: "ended", operationId },
});
// #809, on purpose: no Stripe client means nothing was sent, so the try is closed as not run.
const notConfiguredNote = (operationId: string) => ({
  orderId: ORDER,
  type: "system",
  author: "user:admin",
  body: "Refund not sent: Stripe is not configured.",
  metaJson: { refundOp: "not_executed", operationId, tries: 1 },
});

beforeEach(() => {
  network("refunds.create").mockImplementation(async (args: { amount?: number }) => ({
    id: "re_1",
    amount: args.amount ?? MONEY.totalDkk,
    status: "succeeded",
  }));
});

const issueRefundNote = (body: string, amount: number) => ({
  orderId: ORDER,
  type: "system",
  author: "user:admin",
  body,
  // #809: the note closes the operation in the ledger.
  metaJson: { refundId: "re_1", amount, refundOp: "refunded", operationId: MANUAL_OP },
});

describe.skipIf(!sqlite)("issueRefund, the order page's refund", () => {
  it("in full: no amount to Stripe, one note, one audit row, and the order itself untouched", async () => {
    await orderIn("paid");

    const seen = await record(() => issueRefund(ORDER, { operationId: FORM }));

    const note = issueRefundNote(
      `Refund issued: ${price(MONEY.totalDkk)}. Status is finalised by the Stripe webhook.`,
      MONEY.totalDkk,
    );
    expect(seen).toEqual(
      outcome({
        result: { ok: true },
        rows: {
          // #809: the write-ahead note beside the one that says it went through
          // (the recorder sorts rows by content: "Refund issued…" before "Refund requested…").
          OrderNote: { inserted: [note, requestedNote(MANUAL_OP)] },
          AuditLog: {
            inserted: [
              {
                actor: "user:admin",
                tool: "orders.refund",
                argsJson: { orderId: ORDER, amountOere: null, reason: null },
                afterJson: note,
                ok: true,
                requestId: "<uuid>",
                modality: "text",
              },
            ],
          },
        },
        sdk: [
          [
            "refunds.create",
            { payment_intent: INTENT, metadata: { orderId: ORDER, operationId: MANUAL_OP } },
            refundKey(MANUAL_OP),
          ],
        ],
        revalidated: [ORDER_PAGE],
      }),
    );
  });

  it("in part, with a reason: the amount, the reason on Stripe's metadata and in the note", async () => {
    await orderIn("paid");

    const seen = await record(() => issueRefund(ORDER, { amountOere: 5000, reason: "damaged", operationId: FORM }));

    const note = issueRefundNote(
      `Refund issued: ${price(5000)} (damaged). Status is finalised by the Stripe webhook.`,
      5000,
    );
    expect(seen).toEqual(
      outcome({
        result: { ok: true },
        rows: {
          OrderNote: {
            inserted: [note, requestedNote(MANUAL_OP, { amountMinor: 5000, baseAmount: 5000, reason: "damaged" })],
          },
          AuditLog: {
            inserted: [
              {
                actor: "user:admin",
                tool: "orders.refund",
                argsJson: { orderId: ORDER, amountOere: 5000, reason: "damaged" },
                afterJson: note,
                ok: true,
                requestId: "<uuid>",
                modality: "text",
              },
            ],
          },
        },
        sdk: [
          [
            "refunds.create",
            { payment_intent: INTENT, amount: 5000, metadata: { orderId: ORDER, operationId: MANUAL_OP, reason: "damaged" } },
            refundKey(MANUAL_OP),
          ],
        ],
        revalidated: [ORDER_PAGE],
      }),
    );
  });

  it("what Stripe answers is what the note says, not what was typed", async () => {
    await orderIn("paid");
    network("refunds.create").mockResolvedValue({ id: "re_9", amount: 4000, status: "pending" });

    const seen = await record(() => issueRefund(ORDER, { amountOere: 5000, operationId: FORM }));

    // #809: [1] is the write-ahead note (what was typed); [0] is what Stripe answered
    // (sorted by content: "Refund issued…" before "Refund requested…").
    expect(seen.rows.OrderNote?.inserted?.[0]).toMatchObject({
      // REFUND-STATUS-FAILED, on purpose: a pending refund is issued (it can still succeed,
      // so it is never sent again), but the note says Stripe has not confirmed it.
      body: `Refund issued: ${price(4000)}. Stripe reports it as pending, so it is not confirmed yet. Status is finalised by the Stripe webhook.`,
      metaJson: { refundId: "re_9", amount: 4000 },
    });
    expect(seen.rows.AuditLog?.inserted?.[0]).toMatchObject({
      argsJson: { orderId: ORDER, amountOere: 5000, reason: null },
    });
  });

  // REFUND-STATUS-FAILED: before, any answer was noted "Refund udstedt" (now "Refund issued") and audited.
  it.each(["failed", "canceled"])("a refund Stripe answers %s: no refund note, no audit row, ok:false", async (status) => {
    await orderIn("paid");
    network("refunds.create").mockResolvedValue({ id: "re_9", amount: 5000, status });

    const seen = await record(() => issueRefund(ORDER, { amountOere: 5000, operationId: FORM }));

    expect(seen.result).toEqual({
      ok: false,
      error: `Stripe answered that this refund ${status === "failed" ? "failed" : "was canceled"}, so no money was refunded and nothing is recorded as refunded. To try again, start a new refund (the open try is checked at Stripe first).`,
    });
    expect(seen.rows.AuditLog).toBeUndefined();
    // The recorder sorts rows by content: "Refund not…" before "Refund requested…".
    expect(seen.rows.OrderNote?.inserted).toEqual([
      {
        orderId: ORDER,
        type: "system",
        author: "user:admin",
        body: `Refund not carried out: Stripe answered "${status}". No money was refunded.`,
        metaJson: { refundOp: "not_executed", operationId: MANUAL_OP, tries: 1, refundId: "re_9" },
      },
      requestedNote(MANUAL_OP, { amountMinor: 5000, baseAmount: 5000 }),
    ]);
    expect(seen.revalidated).toEqual([]);
  });

  it("the smallest amount there is: allowed", async () => {
    await orderIn("paid");

    const seen = await record(() => issueRefund(ORDER, { amountOere: 1, operationId: FORM }));

    expect(seen.result).toEqual({ ok: true });
    expect(seen.sdk[0]).toEqual([
      "refunds.create",
      { payment_intent: INTENT, amount: 1, metadata: { orderId: ORDER, operationId: MANUAL_OP } },
      refundKey(MANUAL_OP),
    ]);
  });

  it("exactly the order's total is still allowed, as an amount", async () => {
    await orderIn("paid");

    const seen = await record(() => issueRefund(ORDER, { amountOere: MONEY.totalDkk, operationId: FORM }));

    expect(seen.result).toEqual({ ok: true });
    expect(seen.sdk[0]).toEqual([
      "refunds.create",
      { payment_intent: INTENT, amount: MONEY.totalDkk, metadata: { orderId: ORDER, operationId: MANUAL_OP } },
      refundKey(MANUAL_OP),
    ]);
  });

  it("an order charged in another currency: the amount at its own rate, rounded, for Stripe", async () => {
    await orderIn("paid", { currency: "XTS", fxRate: 0.5 });

    const seen = await record(() => issueRefund(ORDER, { amountOere: 5001, operationId: FORM }));

    expect(seen.sdk).toEqual([
      [
        "refunds.create",
        { payment_intent: INTENT, amount: 2501, metadata: { orderId: ORDER, operationId: MANUAL_OP } },
        refundKey(MANUAL_OP),
      ],
    ]);
    // #809: the write-ahead note holds both, the charge-currency amount and the base one typed.
    expect(seen.rows.OrderNote?.inserted?.[1]).toEqual(
      requestedNote(MANUAL_OP, { amountMinor: 2501, baseAmount: 5001 }),
    );
    // Known: the note prints what Stripe answered, in the charge's currency, as a
    // base-currency price; the audit row keeps what the operator typed.
    expect(seen.rows.OrderNote?.inserted?.[0]).toMatchObject({
      body: `Refund issued: ${price(2501)}. Status is finalised by the Stripe webhook.`,
      metaJson: { refundId: "re_1", amount: 2501 },
    });
    expect(seen.rows.AuditLog?.inserted?.[0]).toMatchObject({
      argsJson: { orderId: ORDER, amountOere: 5001, reason: null },
    });
  });

  // #809, on purpose: the old key was the order and the amount, so a second press was the
  // same refund at Stripe, and so was a second, deliberate refund of the same amount (the
  // bug). Now the same press (one form id) is refused once it went through, and the form
  // makes a new id after a refund went through, so the next one is a refund of its own.
  it("the same press twice (one form id): Stripe asked once, the second refused, nothing written", async () => {
    await orderIn("paid");
    await issueRefund(ORDER, { amountOere: 5000, operationId: FORM });

    const seen = await record(() => issueRefund(ORDER, { amountOere: 5000, operationId: FORM }));

    expect(seen).toEqual(
      outcome({ result: { ok: false, error: "This refund already went through. Reload the order to see it." } }),
    );
  });

  it("two refunds of the same amount (a new form id): two keys, two refunds", async () => {
    await orderIn("paid");
    await issueRefund(ORDER, { amountOere: 5000, operationId: FORM });
    const second = "fedcba9876543210fedcba9876543210";

    const seen = await record(() => issueRefund(ORDER, { amountOere: 5000, operationId: second }));

    expect(seen.result).toEqual({ ok: true });
    expect(seen.sdk).toEqual([
      [
        "refunds.create",
        { payment_intent: INTENT, amount: 5000, metadata: { orderId: ORDER, operationId: `manual_${second}` } },
        refundKey(`manual_${second}`),
      ],
    ]);
    expect(seen.rows.OrderNote?.inserted).toHaveLength(2);
  });

  it.each([
    ["an order the shop does not have", "ord_gone", {}, "Order not found"],
    ["a zero amount", ORDER, { amountOere: 0 }, "Invalid refund amount"],
    ["a negative amount", ORDER, { amountOere: -1 }, "Invalid refund amount"],
    ["a fraction of a minor unit", ORDER, { amountOere: 1.5 }, "Invalid refund amount"],
    ["more than the total", ORDER, { amountOere: MONEY.totalDkk + 1 }, "Refund amount exceeds order total"],
  ])("refused, %s: Stripe not asked, nothing written", async (_case, id, args, error) => {
    await orderIn("paid");

    // #809: the call carries the form's id, as the real form sends it; the refusal is unchanged.
    const seen = await record(() => issueRefund(id, { ...args, operationId: FORM }));

    expect(seen).toEqual(outcome({ result: { ok: false, error } }));
  });

  // #809: a form with no id, or one in another shape, is refused before anything is read.
  it.each([
    ["no operation id", undefined],
    ["an id the form never makes", "manual_not-a-form-id"],
  ])("refused, %s: Stripe not asked, nothing written", async (_case, operationId) => {
    await orderIn("paid");

    const seen = await record(() => issueRefund(ORDER, { operationId } as never));

    expect(seen).toEqual(
      outcome({
        result: { ok: false, error: "This refund form is out of date. Reload the order page and try again." },
      }),
    );
  });

  // app/admin/ordrer/actions.ts:421: a quote is not an order yet, so it has nothing to refund.
  it("refused, a quote: Stripe not asked, nothing written", async () => {
    await orderIn("quote");

    const seen = await record(() => issueRefund(ORDER, { operationId: FORM }));

    expect(seen).toEqual(
      outcome({ result: { ok: false, error: "This is a quote, not an order yet. Move it to awaiting payment first." } }),
    );
  });

  it("refused, an order with no Stripe payment", async () => {
    await orderIn("paid", { stripePaymentIntentId: null });

    const seen = await record(() => issueRefund(ORDER, { operationId: FORM }));

    expect(seen).toEqual(
      outcome({
        result: {
          ok: false,
          error: "Order without a Stripe payment — refund it manually in the Stripe Dashboard.",
        },
      }),
    );
  });

  it("Stripe refuses: its reason back to the operator, the try left open in the ledger", async () => {
    await orderIn("paid");
    network("refunds.create").mockRejectedValue(new Error("charge already refunded"));

    const seen = await record(() => issueRefund(ORDER, { operationId: FORM }));

    expect(seen).toEqual(
      outcome({
        result: { ok: false, error: `Stripe refund failed: charge already refunded. ${RETRY_HINT}` },
        rows: {
          OrderNote: { inserted: [requestedNote(MANUAL_OP), endedNote(MANUAL_OP, "charge already refunded")] },
        },
        sdk: [
          [
            "refunds.create",
            { payment_intent: INTENT, metadata: { orderId: ORDER, operationId: MANUAL_OP } },
            refundKey(MANUAL_OP),
          ],
        ],
      }),
    );
  });

  it("Stripe throws something that is not an error: \"unknown error\" for a reason", async () => {
    await orderIn("paid");
    network("refunds.create").mockRejectedValue("no");

    const seen = await record(() => issueRefund(ORDER, { operationId: FORM }));

    expect(seen.result).toEqual({ ok: false, error: `Stripe refund failed: unknown error. ${RETRY_HINT}` });
    expect(seen.rows).toEqual({
      OrderNote: { inserted: [requestedNote(MANUAL_OP), endedNote(MANUAL_OP, "unknown error")] },
    });
  });

  it("Stripe not configured", async () => {
    await orderIn("paid");
    stripeNotConfigured();

    const seen = await record(() => issueRefund(ORDER, { operationId: FORM }));

    expect(seen).toEqual(
      outcome({
        result: { ok: false, error: "Stripe is not configured" },
        rows: { OrderNote: { inserted: [notConfiguredNote(MANUAL_OP), requestedNote(MANUAL_OP)] } },
      }),
    );
  });

  // #809: the write-ahead note is written before Stripe is asked; when it cannot be, nothing is sent.
  it("the write-ahead note cannot be written: refused, Stripe not asked, nothing written", async () => {
    await orderIn("paid");
    failing("orderNote.create");

    const seen = await record(() => issueRefund(ORDER, { operationId: FORM }));

    expect(seen).toEqual(
      outcome({
        result: { ok: false, error: "Could not record the refund before sending it. Nothing was sent to Stripe." },
      }),
    );
  });

  it("known: the note after Stripe cannot be written: it throws, after Stripe has refunded, with a failed audit row", async () => {
    await orderIn("paid");
    // #809: the first note is the write-ahead one; the second is the one that fails here.
    failing("orderNote.create", "db down", 1);

    const seen = await record(() =>
      issueRefund(ORDER, { operationId: FORM }).catch((err: Error) => ({ threw: err.message })),
    );

    expect(seen).toEqual(
      outcome({
        result: { threw: "db down" },
        rows: {
          OrderNote: { inserted: [requestedNote(MANUAL_OP)] },
          AuditLog: {
            inserted: [
              {
                actor: "user:admin",
                tool: "orders.refund",
                argsJson: { orderId: ORDER, amountOere: null, reason: null },
                ok: false,
                errorMsg: "db down",
                requestId: "<uuid>",
                modality: "text",
              },
            ],
          },
        },
        sdk: [
          [
            "refunds.create",
            { payment_intent: INTENT, metadata: { orderId: ORDER, operationId: MANUAL_OP } },
            refundKey(MANUAL_OP),
          ],
        ],
      }),
    );
  });
});

describe.skipIf(!sqlite)("refundReturn, a return's refund", () => {
  const RETURN = "ret-1";
  // #809: a return's first operation is named after the return (lib/refund-operation-id.ts).
  const RETURN_OP = `return_${RETURN}`;
  const returnRequested = (amount: number, amountMinor = amount) =>
    requestedNote(RETURN_OP, { amountMinor, baseAmount: amount, reason: `return:${RETURN}`, returnId: RETURN });

  async function aReturn(over: Parameters<typeof orderIn>[1] = {}, status = "received") {
    await orderIn("shipped", over);
    await world.prisma.return.create({
      data: { id: RETURN, orderId: ORDER, status, reason: "damaged", restocked: true, createdBy: "user:admin" },
    });
  }

  it("in part: Stripe's refund on the return, a note, an audit row, the customer told", async () => {
    await aReturn();

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen).toEqual(
      outcome({
        result: { ok: true },
        rows: {
          Return: { updated: { [RETURN]: { status: "refunded", refundDkk: 5000, stripeRefundId: "re_1" } } },
          OrderNote: {
            inserted: [
              // #809: the write-ahead note, and the return's note closes the operation.
              returnRequested(5000),
              {
                orderId: ORDER,
                type: "system",
                author: "user:admin",
                body: `Retur refunderet: ${price(5000)}`,
                metaJson: { refundId: "re_1", returnId: RETURN, refundOp: "refunded", operationId: RETURN_OP },
              },
            ],
          },
          AuditLog: {
            inserted: [
              {
                actor: "user:admin",
                tool: "orders.return_refund",
                argsJson: { returnId: RETURN, amountOere: 5000 },
                ok: true,
                requestId: "<uuid>",
                modality: "text",
              },
            ],
          },
        },
        sdk: [
          [
            "refunds.create",
            { payment_intent: INTENT, amount: 5000, metadata: { orderId: ORDER, operationId: RETURN_OP, reason: `return:${RETURN}` } },
            refundKey(RETURN_OP),
          ],
        ],
        mails: [
          [
            "sendRefundConfirmationEmail",
            { orderId: ORDER, email: BUYER.email, shippingName: BUYER.shippingName, refundDkk: 5000, partial: true },
          ],
        ],
        revalidated: [ORDER_PAGE],
      }),
    );
  });

  // REFUND-RETURN-AMOUNT, on purpose (was #761's "what was typed"): the return, its note
  // and the mail carry the amount Stripe refunded; the note says what was entered when
  // the two differ, and the audit row keeps what the operator asked for.
  it("what Stripe refunded is what is written, what the note says and what the customer is told", async () => {
    await aReturn();
    network("refunds.create").mockResolvedValue({ id: "re_9", amount: 4000, status: "succeeded" });

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.result).toEqual({ ok: true });
    expect(seen.rows.Return).toEqual({
      updated: { [RETURN]: { status: "refunded", refundDkk: 4000, stripeRefundId: "re_9" } },
    });
    // #809: [0] is the write-ahead note; [1] is the return's.
    expect(seen.rows.OrderNote?.inserted?.[1]).toMatchObject({
      body: `Retur refunderet: ${price(4000)} (Stripe refunded this amount; ${price(5000)} was entered.)`,
      metaJson: { refundId: "re_9", returnId: RETURN },
    });
    expect(seen.rows.AuditLog?.inserted?.[0]).toMatchObject({ argsJson: { returnId: RETURN, amountOere: 5000 } });
    expect(seen.mails).toEqual([
      [
        "sendRefundConfirmationEmail",
        { orderId: ORDER, email: BUYER.email, shippingName: BUYER.shippingName, refundDkk: 4000, partial: true },
      ],
    ]);
  });

  it("a pending refund is booked and mailed as issued, and the note says Stripe has not confirmed it", async () => {
    await aReturn();
    network("refunds.create").mockResolvedValue({ id: "re_9", amount: 5000, status: "pending" });

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.result).toEqual({ ok: true });
    expect(seen.rows.Return).toEqual({
      updated: { [RETURN]: { status: "refunded", refundDkk: 5000, stripeRefundId: "re_9" } },
    });
    expect(seen.rows.OrderNote?.inserted?.[1]).toMatchObject({
      body: `Retur refunderet: ${price(5000)} Stripe reports it as pending, so it is not confirmed yet.`,
    });
    expect(seen.mails).toHaveLength(1);
  });

  // REFUND-RETURN-AMOUNT, on purpose (was "what was typed against the total"): Stripe
  // refunded the whole order, so the customer is told a full refund.
  it("partial or not is what Stripe refunded against the total", async () => {
    await aReturn();
    network("refunds.create").mockResolvedValue({ id: "re_9", amount: MONEY.totalDkk, status: "succeeded" });

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.mails).toEqual([
      [
        "sendRefundConfirmationEmail",
        { orderId: ORDER, email: BUYER.email, shippingName: BUYER.shippingName, refundDkk: MONEY.totalDkk, partial: false },
      ],
    ]);
  });

  // REFUND-STATUS-FAILED: Stripe answered, and the answer is that no money went back.
  it.each(["failed", "canceled"])("a refund Stripe answers %s is not booked, noted or mailed as refunded", async (status) => {
    await aReturn();
    network("refunds.create").mockResolvedValue({ id: "re_9", amount: 5000, status });

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.result).toEqual({
      ok: false,
      error: `Stripe answered that this refund ${status === "failed" ? "failed" : "was canceled"}, so no money was refunded and nothing is recorded as refunded. To try again, start a new refund (the open try is checked at Stripe first).`,
    });
    expect(seen.rows.Return).toBeUndefined();
    expect(seen.rows.AuditLog).toBeUndefined();
    expect(seen.mails).toEqual([]);
    expect(seen.rows.OrderNote?.inserted).toEqual([
      {
        orderId: ORDER,
        type: "system",
        author: "user:admin",
        body: `Refund not carried out: Stripe answered "${status}". No money was refunded.`,
        metaJson: { refundOp: "not_executed", operationId: RETURN_OP, tries: 1, refundId: "re_9" },
      },
      returnRequested(5000),
    ]);
  });

  it("the smallest amount there is: allowed", async () => {
    await aReturn();

    const seen = await record(() => refundReturn(RETURN, 1));

    expect(seen.result).toEqual({ ok: true });
    expect(seen.mails).toHaveLength(1);
    expect(seen.sdk).toEqual([
      [
        "refunds.create",
        { payment_intent: INTENT, amount: 1, metadata: { orderId: ORDER, operationId: RETURN_OP, reason: `return:${RETURN}` } },
        refundKey(RETURN_OP),
      ],
    ]);
    expect(seen.rows.Return).toEqual({
      updated: { [RETURN]: { status: "refunded", refundDkk: 1, stripeRefundId: "re_1" } },
    });
  });

  it("in full: the mail is not partial", async () => {
    await aReturn();

    const seen = await record(() => refundReturn(RETURN, MONEY.totalDkk));

    expect(seen.mails).toEqual([
      [
        "sendRefundConfirmationEmail",
        { orderId: ORDER, email: BUYER.email, shippingName: BUYER.shippingName, refundDkk: MONEY.totalDkk, partial: false },
      ],
    ]);
  });

  // #761 (bc9b2f52): Stripe gets the amount at the order's rate, the shop keeps the base amount.
  it("an order charged in another currency: Stripe gets the amount at its rate, the shop writes the base amount", async () => {
    await aReturn({ currency: "XTS", fxRate: 0.5 });

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.sdk).toEqual([
      [
        "refunds.create",
        { payment_intent: INTENT, amount: 2500, metadata: { orderId: ORDER, operationId: RETURN_OP, reason: `return:${RETURN}` } },
        refundKey(RETURN_OP),
      ],
    ]);
    expect(seen.rows.Return).toEqual({
      updated: { [RETURN]: { status: "refunded", refundDkk: 5000, stripeRefundId: "re_1" } },
    });
    // #809: the write-ahead note holds the charge-currency amount and the base one.
    expect(seen.rows.OrderNote?.inserted?.[0]).toEqual(returnRequested(5000, 2500));
    expect(seen.rows.OrderNote?.inserted?.[1]).toMatchObject({ body: `Retur refunderet: ${price(5000)}` });
    expect(seen.mails).toEqual([
      [
        "sendRefundConfirmationEmail",
        { orderId: ORDER, email: BUYER.email, shippingName: BUYER.shippingName, refundDkk: 5000, partial: true },
      ],
    ]);
  });

  it("the mail fails: the refund stands, the operator hears nothing of it", async () => {
    await aReturn();
    world.mailFaults.set("sendRefundConfirmationEmail", new Error("mail down"));

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.result).toEqual({ ok: true });
    expect(seen.rows.Return).toEqual({
      updated: { [RETURN]: { status: "refunded", refundDkk: 5000, stripeRefundId: "re_1" } },
    });
    expect(seen.logs).toEqual([]);
  });

  it("known: the return cannot be written: it throws, after Stripe has refunded, and the customer is not told", async () => {
    await aReturn();
    failing("$transaction");

    const seen = await record(() => refundReturn(RETURN, 5000).catch((err: Error) => ({ threw: err.message })));

    expect(seen.result).toEqual({ threw: "db down" });
    expect(seen.sdk).toHaveLength(1);
    expect(seen.mails).toEqual([]);
    expect(seen.rows.Return).toBeUndefined();
    expect(seen.rows.AuditLog?.inserted?.[0]).toMatchObject({ tool: "orders.return_refund", ok: false, errorMsg: "db down" });
  });

  it.each([
    ["a return the shop does not have", "ret-gone", 5000, "Return not found"],
    ["a zero amount", RETURN, 0, "Invalid refund amount"],
    ["a negative amount", RETURN, -5, "Invalid refund amount"],
    ["a fraction of a minor unit", RETURN, 1.5, "Invalid refund amount"],
    ["more than the total", RETURN, MONEY.totalDkk + 1, "Refund amount exceeds order total"],
  ])("refused, %s: Stripe not asked, nothing written", async (_case, id, amount, error) => {
    await aReturn();

    const seen = await record(() => refundReturn(id, amount));

    expect(seen).toEqual(outcome({ result: { ok: false, error } }));
  });

  // app/admin/ordrer/actions.ts:764: an old tab still shows the Refund box, so money
  // moves only on a return that is approved or received.
  it.each([["requested"], ["rejected"], ["refunded"]])(
    "refused, a %s return: Stripe not asked, nothing written",
    async (status) => {
      await aReturn({}, status);

      const seen = await record(() => refundReturn(RETURN, 5000));

      expect(seen).toEqual(outcome({ result: { ok: false, error: "Only an approved or received return can be refunded" } }));
    },
  );

  it("an approved return, not yet received: refunded", async () => {
    await aReturn({}, "approved");

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.result).toEqual({ ok: true });
    expect(seen.rows.Return).toEqual({
      updated: { [RETURN]: { status: "refunded", refundDkk: 5000, stripeRefundId: "re_1" } },
    });
  });

  it("refused, an order with no Stripe payment", async () => {
    await aReturn({ stripePaymentIntentId: null });

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen).toEqual(outcome({ result: { ok: false, error: "Order without a Stripe payment — refund it manually." } }));
  });

  // #809, on purpose: the return stays as it was; the try stays open in the ledger.
  it("Stripe refuses: its reason back to the operator, the return as it was, the try left open", async () => {
    await aReturn();
    network("refunds.create").mockRejectedValue(new Error("charge already refunded"));

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.result).toEqual({ ok: false, error: `Stripe refund failed: charge already refunded. ${RETRY_HINT}` });
    expect(seen.rows).toEqual({
      OrderNote: { inserted: [returnRequested(5000), endedNote(RETURN_OP, "charge already refunded")] },
    });
    expect(seen.mails).toEqual([]);
  });

  it("Stripe throws something that is not an error: \"unknown error\" for a reason", async () => {
    await aReturn();
    network("refunds.create").mockRejectedValue("no");

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen.result).toEqual({ ok: false, error: `Stripe refund failed: unknown error. ${RETRY_HINT}` });
  });

  it("Stripe not configured", async () => {
    await aReturn();
    stripeNotConfigured();

    const seen = await record(() => refundReturn(RETURN, 5000));

    expect(seen).toEqual(
      outcome({
        result: { ok: false, error: "Stripe is not configured" },
        rows: { OrderNote: { inserted: [notConfiguredNote(RETURN_OP), returnRequested(5000)] } },
      }),
    );
  });
});

describe.skipIf(!sqlite)("a refund status moved by hand: no money moves, and the record says so", () => {
  it("the status form, refunded: the status and a note that no money moved, Stripe not asked", async () => {
    await orderIn("paid");

    const seen = await record(() => updateOrderStatusAdmin(ORDER, "refunded"));

    expect(seen).toEqual(
      outcome({
        result: { ok: true },
        rows: {
          Order: { updated: { [ORDER]: { status: "refunded" } } },
          OrderNote: {
            inserted: [
              {
                orderId: ORDER,
                type: "system",
                author: "user:admin",
                body: "Manual registration — no money moved: Status: Paid → Refunded",
                metaJson: { from: "paid", to: "refunded", manual: true, moneyMoved: false },
              },
            ],
          },
          AuditLog: {
            inserted: [
              {
                actor: "user:admin",
                tool: "orders.update_status",
                argsJson: { orderId: ORDER, from: "paid", to: "refunded", manual: true, moneyMoved: false },
                beforeJson: { status: "paid" },
                afterJson: { restocked: false },
                ok: true,
                requestId: "<uuid>",
                modality: "text",
              },
            ],
          },
        },
        revalidated: [ORDER_PAGE, ["/admin/ordrer"]],
      }),
    );
  });

  it("the bulk action, partial_refund: the same wording", async () => {
    await orderIn("paid");

    const seen = await record(() => bulkUpdateStatus([ORDER], "partial_refund"));

    expect(seen.result).toEqual({ updated: 1, skipped: [] });
    expect(seen.rows.Order).toEqual({ updated: { [ORDER]: { status: "partial_refund" } } });
    expect(seen.rows.OrderNote?.inserted).toEqual([
      {
        orderId: ORDER,
        type: "system",
        author: "user:admin",
        body: "Manual registration — no money moved: Status: Paid → Partially refunded",
        metaJson: { from: "paid", to: "partial_refund", manual: true, moneyMoved: false },
      },
    ]);
    expect(seen.sdk).toEqual([]);
    expect(seen.revalidated).toEqual([["/admin/ordrer"]]);
  });

  it("orders.update_status, refunded: the status, the note, moneyMoved false", async () => {
    await orderIn("paid");

    const seen = await record(() =>
      updateOrderStatus.handler({ orderId: ORDER, status: "refunded", manual: true, confirm: true }, { actor: "apikey:k1" }),
    );

    expect(seen).toEqual(
      outcome({
        result: { id: ORDER, status: "refunded", moneyMoved: false },
        rows: {
          Order: { updated: { [ORDER]: { status: "refunded" } } },
          OrderNote: {
            inserted: [
              {
                orderId: ORDER,
                type: "system",
                author: "apikey:k1",
                body: "Manual registration — no money moved: status set to refunded.",
                metaJson: { manual: true, moneyMoved: false },
              },
            ],
          },
          AuditLog: {
            inserted: [
              {
                actor: "apikey:k1",
                tool: "orders.update_status",
                argsJson: { orderId: ORDER, status: "refunded", manual: true, confirm: true },
                beforeJson: { status: "paid" },
                afterJson: { id: ORDER, status: "refunded", moneyMoved: false },
                ok: true,
                requestId: "<uuid>",
                modality: "text",
              },
            ],
          },
        },
      }),
    );
  });

  it("orders.update_status, partial_refund: the amount in the note", async () => {
    await orderIn("paid");

    const seen = await record(() =>
      updateOrderStatus.handler(
        { orderId: ORDER, status: "partial_refund", manual: true, confirm: true, refundDkk: 5000 },
        { actor: "apikey:k1" },
      ),
    );

    expect(seen.result).toEqual({ id: ORDER, status: "partial_refund", moneyMoved: false });
    expect(seen.rows.OrderNote?.inserted).toEqual([
      {
        orderId: ORDER,
        type: "system",
        author: "apikey:k1",
        body: "Manual registration — no money moved: status set to partial_refund (5000 øre refunded outside the shop).",
        metaJson: { manual: true, moneyMoved: false, refundDkk: 5000 },
      },
    ]);
  });

  it.each([
    [
      "without manual and confirm",
      { status: "refunded" },
      "refund_requires_payment_path: setting 'refunded' here moves no money. Refund the payment from the admin order page, or — to record a refund made outside the shop — send manual: true and confirm: true.",
    ],
    [
      "a partial refund with no amount",
      { status: "partial_refund", manual: true, confirm: true },
      "A manual partial_refund needs refundDkk (the amount refunded, in øre).",
    ],
    [
      "manual without confirm",
      { status: "refunded", manual: true },
      "refund_requires_payment_path: setting 'refunded' here moves no money. Refund the payment from the admin order page, or — to record a refund made outside the shop — send manual: true and confirm: true.",
    ],
    [
      "confirm without manual",
      { status: "partial_refund", confirm: true, refundDkk: 5000 },
      "refund_requires_payment_path: setting 'partial_refund' here moves no money. Refund the payment from the admin order page, or — to record a refund made outside the shop — send manual: true and confirm: true.",
    ],
    [
      "an amount on a full refund",
      { status: "refunded", manual: true, confirm: true, refundDkk: 5000 },
      "refundDkk is only accepted with status partial_refund.",
    ],
    [
      "an amount on any other move",
      { status: "shipped", refundDkk: 5000 },
      "refundDkk is only accepted with status partial_refund.",
    ],
    [
      "an amount that is not whole",
      { status: "partial_refund", manual: true, confirm: true, refundDkk: 1.5 },
      "refundDkk must be a positive whole number of øre.",
    ],
    [
      "an amount of nothing",
      { status: "partial_refund", manual: true, confirm: true, refundDkk: 0 },
      "refundDkk must be a positive whole number of øre.",
    ],
  ])("orders.update_status refuses %s, before anything is read", async (_case, args, message) => {
    await orderIn("paid");

    const seen = await record(() =>
      updateOrderStatus
        .handler({ orderId: ORDER, ...args } as never, { actor: "apikey:k1" })
        .catch((err: Error) => ({ threw: err.message })),
    );

    expect(seen).toEqual(outcome({ result: { threw: message } }));
  });

  it("orders.update_status takes one just under the total", async () => {
    await orderIn("paid");

    const seen = await record(() =>
      updateOrderStatus.handler(
        { orderId: ORDER, status: "partial_refund", manual: true, confirm: true, refundDkk: MONEY.totalDkk - 1 },
        { actor: "apikey:k1" },
      ),
    );

    expect(seen.result).toEqual({ id: ORDER, status: "partial_refund", moneyMoved: false });
  });

  it("orders.update_status takes one minor unit", async () => {
    await orderIn("paid");

    const seen = await record(() =>
      updateOrderStatus.handler(
        { orderId: ORDER, status: "partial_refund", manual: true, confirm: true, refundDkk: 1 },
        { actor: "apikey:k1" },
      ),
    );

    expect(seen.result).toEqual({ id: ORDER, status: "partial_refund", moneyMoved: false });
  });

  it("orders.update_status refuses an amount as large as the total: a full refund has its own status", async () => {
    await orderIn("paid");

    const seen = await record(() =>
      updateOrderStatus
        .handler(
          { orderId: ORDER, status: "partial_refund", manual: true, confirm: true, refundDkk: MONEY.totalDkk },
          { actor: "apikey:k1" },
        )
        .catch((err: Error) => ({ threw: err.message })),
    );

    expect(seen.result).toEqual({
      threw: `refundDkk (${MONEY.totalDkk}) must be below the order total (${MONEY.totalDkk}); a full refund is status refunded.`,
    });
    expect(seen.rows.Order).toBeUndefined();
    expect(seen.rows.AuditLog?.inserted?.[0]).toMatchObject({ ok: false, tool: "orders.update_status" });
  });
});
