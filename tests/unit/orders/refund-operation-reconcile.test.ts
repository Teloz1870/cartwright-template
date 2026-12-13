import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PAY4-a: a refund OPERATION is written down before Stripe is called, kept
 * OPEN by any error, retried under the same key, and looked up at Stripe
 * before a different operation may run on the order. Nothing reads an error's
 * class to decide about a key, so every error class below must behave alike.
 *
 * Stripe is mocked at `@/lib/stripe` (`createRefund`, `findRefundByOperation`),
 * as the other refund-action tests do, with a small fake that keeps refunds
 * and replays a stored answer for a key it has seen. The notes live in memory
 * with real timestamps, so the settle window is exercised with a fake clock.
 */

type Note = { orderId: string; type: string; body: string; metaJson: string | null; createdAt: Date };
type FakeRefund = { refundId: string; amount: number; status: string; operationId: string };

const mocks = vi.hoisted(() => ({
  notes: [] as Note[],
  findOrder: vi.fn(),
  findReturn: vi.fn(),
  updateReturn: vi.fn(),
  createRefund: vi.fn(),
  findRefundByOperation: vi.fn(),
  noteCreate: vi.fn(),
  noteFindMany: vi.fn(),
  audits: [] as Array<{ tool: string; args: unknown }>,
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/admin", () => ({ requireAdmin: async () => ({ user: { id: "admin-1" } }) }));
vi.mock("@/lib/audit", () => ({
  withAudit: async (meta: { tool: string; args: unknown }, run: () => Promise<unknown>) => {
    mocks.audits.push(meta);
    return run();
  },
}));
vi.mock("@/lib/db", () => {
  const prisma = {
    order: { findUnique: mocks.findOrder },
    // A return's refund books through a conditional updateMany (idempotent on Stripe's refund id).
    return: { findUnique: mocks.findReturn, update: mocks.updateReturn, updateMany: mocks.updateReturn },
    orderNote: {
      create: mocks.noteCreate,
      findMany: mocks.noteFindMany,
    },
    $transaction: async (arg: unknown): Promise<unknown> =>
      typeof arg === "function" ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]),
  };
  return { prisma };
});
vi.mock("@/lib/stripe", () => ({
  createRefund: mocks.createRefund,
  findRefundByOperation: mocks.findRefundByOperation,
}));
vi.mock("@/lib/mailer", () => ({
  mailer: {},
  sendShippingNotificationEmail: vi.fn(),
  sendReturnReceivedEmail: vi.fn(),
  sendRefundConfirmationEmail: vi.fn(async () => undefined),
}));

import { issueRefund, refundReturn } from "@/app/admin/ordrer/actions";
import { newRefundOperationId } from "@/lib/refund-operation-id";

const ORDER = { id: "ord-1", status: "paid", stripePaymentIntentId: "pi_1", totalDkk: 100_000, currency: "DKK", fxRate: 1 };

// ── the fake Stripe ──────────────────────────────────────────────────────────
let stripeRefunds: FakeRefund[];
let saved: Map<string, { refund?: FakeRefund; error?: Error }>;
/** What the next NEW request does: run and answer, run and lose the answer, or fail without running. */
let plan: Array<"ok" | { lost: Error } | { fail: Error }>;

function fakeCreateRefund(args: { operationId: string; amountOere?: number }) {
  const prior = saved.get(args.operationId);
  if (prior?.error) throw prior.error;
  if (prior?.refund) return { refundId: prior.refund.refundId, amount: prior.refund.amount, status: prior.refund.status };
  const step = plan.shift() ?? "ok";
  if (typeof step === "object" && "fail" in step) throw step.fail;
  const refund: FakeRefund = {
    refundId: `re_${stripeRefunds.length + 1}`,
    amount: args.amountOere ?? ORDER.totalDkk,
    status: "succeeded",
    operationId: args.operationId,
  };
  stripeRefunds.push(refund);
  saved.set(args.operationId, { refund });
  if (typeof step === "object" && "lost" in step) throw step.lost;
  return { refundId: refund.refundId, amount: refund.amount, status: refund.status };
}

function opOf(call: number): string {
  return (mocks.createRefund.mock.calls[call][0] as { operationId: string }).operationId;
}
function notesOf(kind: string): Array<Record<string, unknown>> {
  return mocks.notes
    .map((n) => JSON.parse(n.metaJson ?? "null") as Record<string, unknown> | null)
    .filter((m): m is Record<string, unknown> => m?.refundOp === kind);
}
function returnRow(id: string, status = "approved") {
  return {
    id,
    status,
    order: { id: "ord-1", email: "kunde@example.test", shippingName: "Ada", stripePaymentIntentId: "pi_1", totalDkk: 100_000, fxRate: 1 },
  };
}
const minutes = (n: number) => vi.setSystemTime(new Date(Date.now() + n * 60_000));

const ERRORS: Array<[string, () => Error]> = [
  ["a card error", () => new Stripe.errors.StripeCardError({ message: "Your card was declined.", statusCode: 402, code: "card_declined" })],
  ["an invalid request", () => new Stripe.errors.StripeInvalidRequestError({ message: "Refund amount is greater than unrefunded amount.", statusCode: 400 })],
  ["a rate limit (429)", () => new Stripe.errors.StripeRateLimitError({ message: "Too many requests.", statusCode: 429 })],
  ["a rate limit sent as a 400", () => new Stripe.errors.StripeRateLimitError({ message: "Rate limited.", statusCode: 400, code: "rate_limit" })],
  ["an auth error", () => new Stripe.errors.StripeAuthenticationError({ message: "Invalid API key.", statusCode: 401 })],
  ["a network timeout", () => new Stripe.errors.StripeConnectionError({ message: "Request timed out." })],
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
  vi.clearAllMocks();
  mocks.notes.length = 0;
  mocks.audits.length = 0;
  stripeRefunds = [];
  saved = new Map();
  plan = [];
  mocks.findOrder.mockResolvedValue(ORDER);
  mocks.findReturn.mockImplementation(async ({ where }: { where: { id: string } }) => returnRow(where.id));
  mocks.updateReturn.mockImplementation(async (a: unknown) => a);
  mocks.noteFindMany.mockImplementation(async ({ where }: { where: { orderId: string; metaJson: { contains: string } } }) =>
    mocks.notes
      .filter((n) => n.orderId === where.orderId && (n.metaJson ?? "").includes(where.metaJson.contains))
      .map((n) => ({ metaJson: n.metaJson, createdAt: n.createdAt })),
  );
  mocks.noteCreate.mockImplementation(async (a: { data: Omit<Note, "createdAt"> }) => {
    mocks.notes.push({ ...a.data, metaJson: a.data.metaJson ?? null, createdAt: new Date() });
    return a;
  });
  mocks.createRefund.mockImplementation(async (args: { operationId: string; amountOere?: number }) => fakeCreateRefund(args));
  mocks.findRefundByOperation.mockImplementation(async ({ operationId }: { operationId: string }) => {
    const hit = stripeRefunds.find((r) => r.operationId === operationId);
    return { refund: hit ? { refundId: hit.refundId, amount: hit.amount, status: hit.status } : null };
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("manual refund: one operation per form", () => {
  it("gives two partial refunds of the same amount two keys, and Stripe two refunds", async () => {
    expect(await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() })).toEqual({ ok: true });
    expect(await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() })).toEqual({ ok: true });

    expect(opOf(0)).not.toBe(opOf(1));
    expect(stripeRefunds).toHaveLength(2);
  });

  it.each(ERRORS)("retries the same operation under the same key after %s", async (_label, make) => {
    plan = [{ fail: make() }];
    const formId = newRefundOperationId();

    const first = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    expect(first.ok).toBe(false);
    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });

    expect(mocks.createRefund).toHaveBeenCalledTimes(2);
    expect(opOf(1)).toBe(opOf(0));
    expect(opOf(0)).toBe(`manual_${formId}`);
    expect(notesOf("not_executed")).toHaveLength(0); // the error did not close it
  });

  it("writes the operation down before Stripe is called", async () => {
    mocks.createRefund.mockImplementationOnce(async (args: { operationId: string }) => {
      expect(notesOf("requested").map((m) => m.operationId)).toEqual([args.operationId]);
      return fakeCreateRefund(args);
    });
    await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the operation cannot be written down first", async () => {
    mocks.noteCreate.mockRejectedValueOnce(new Error("db down"));
    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/Nothing was sent/) });
    expect(mocks.createRefund).not.toHaveBeenCalled();
  });

  it("finds a lost success at Stripe before a new operation, and creates no second refund", async () => {
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const firstForm = newRefundOperationId();
    expect((await issueRefund("ord-1", { amountOere: 5_000, operationId: firstForm })).ok).toBe(false);
    expect(stripeRefunds).toHaveLength(1); // it did go through

    minutes(2);
    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/went through at Stripe/) });
    expect(mocks.findRefundByOperation).toHaveBeenCalledWith({ paymentIntentId: "pi_1", operationId: `manual_${firstForm}` });
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);
    expect(stripeRefunds).toHaveLength(1);
    expect(notesOf("refunded")).toEqual([expect.objectContaining({ operationId: `manual_${firstForm}`, refundId: "re_1" })]);
  });

  it("refuses a new operation when the lookup fails, and sends nothing", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
    minutes(2);
    mocks.findRefundByOperation.mockRejectedValueOnce(new Error("Stripe is down"));

    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/Could not check an earlier refund try.*Stripe is down/) });
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);
    expect(notesOf("not_executed")).toHaveLength(0);
  });

  it("closes the open operation as not run when the lookup finds nothing, then runs the new one", async () => {
    plan = [{ fail: new Stripe.errors.StripeInvalidRequestError({ message: "Amount too large.", statusCode: 400 }) }];
    const firstForm = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 90_000, operationId: firstForm });
    minutes(2);

    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(res).toEqual({ ok: true });
    expect(notesOf("not_executed")).toEqual([expect.objectContaining({ operationId: `manual_${firstForm}` })]);
    expect(opOf(1)).not.toBe(opOf(0));
    expect(stripeRefunds).toHaveLength(1);
  });

  it("closes a RETRIED open operation as not run when the lookup finds nothing (every try it saw)", async () => {
    const error = () => new Stripe.errors.StripeConnectionError({ message: "Request timed out." });
    plan = [{ fail: error() }, { fail: error() }];
    const firstForm = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 90_000, operationId: firstForm });
    await issueRefund("ord-1", { amountOere: 90_000, operationId: firstForm });
    minutes(2);

    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(res).toEqual({ ok: true });
    expect(notesOf("not_executed")).toEqual([expect.objectContaining({ operationId: `manual_${firstForm}`, tries: 2 })]);
    expect(stripeRefunds).toHaveLength(1);
  });

  // REFUND-LOOKUP-CANCELED-TEST: the lookup of an earlier try reads both of
  // Stripe's "did not run" statuses, not only `failed`.
  it.each(["failed", "canceled"])("closes an operation whose refund Stripe has as %s, and runs the new one", async (status) => {
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const firstForm = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 5_000, operationId: firstForm });
    stripeRefunds[0].status = status;
    minutes(2);

    expect(await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() })).toEqual({ ok: true });
    expect(notesOf("not_executed")).toEqual([expect.objectContaining({ operationId: `manual_${firstForm}`, refundId: "re_1" })]);
    expect(notesOf("refunded").map((m) => m.operationId)).not.toContain(`manual_${firstForm}`);
    expect(mocks.createRefund).toHaveBeenCalledTimes(2);
  });

  it("does not look up an operation whose answer came back less than a minute ago", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/still in progress/) });
    expect(mocks.findRefundByOperation).not.toHaveBeenCalled();
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);
  });

  it("waits ten minutes for an operation that never got an answer before looking it up", async () => {
    // A crash between the write-ahead note and Stripe's answer: requested, nothing else.
    mocks.notes.push({
      orderId: "ord-1", type: "system", body: "Refund requested", createdAt: new Date(),
      metaJson: JSON.stringify({ refundOp: "requested", operationId: "manual_0000000000000000aaaaaaaaaaaaaaaa", amountMinor: 5_000, baseAmount: 5_000, reason: null }),
    });
    minutes(5);
    expect((await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() })).ok).toBe(false);
    expect(mocks.findRefundByOperation).not.toHaveBeenCalled();

    minutes(6);
    expect(await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() })).toEqual({ ok: true });
    expect(mocks.findRefundByOperation).toHaveBeenCalledTimes(1);
  });

  it("refuses a retry of an open operation with another amount, without calling Stripe", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });

    const res = await issueRefund("ord-1", { amountOere: 6_000, operationId: formId });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/another amount or reason is still open/) });
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);
  });

  it("looks up an open operation older than Stripe's key lifetime instead of re-sending it", async () => {
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    minutes(21 * 60);

    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/went through at Stripe/) });
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);
    expect(stripeRefunds).toHaveLength(1);
  });

  it("sends neither of two operations whose write-ahead notes cross", async () => {
    const otherForm = "manual_ffffffffffffffffffffffffffffffff";
    mocks.noteCreate.mockImplementationOnce(async (a: { data: Omit<Note, "createdAt"> }) => {
      // Another tab writes its own operation between this tab's read and write.
      mocks.notes.push({
        orderId: "ord-1", type: "system", body: "Refund requested", createdAt: new Date(),
        metaJson: JSON.stringify({ refundOp: "requested", operationId: otherForm, amountMinor: 5_000, baseAmount: 5_000, reason: null }),
      });
      mocks.notes.push({ ...a.data, metaJson: a.data.metaJson ?? null, createdAt: new Date() });
      return a;
    });

    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/started at the same time/) });
    expect(mocks.createRefund).not.toHaveBeenCalled();
  });

  it("keeps a lost first try open after a retry refused by a crossing note, so a later form sends nothing", async () => {
    // The first try ran at Stripe, but its answer was lost.
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    expect((await issueRefund("ord-1", { amountOere: 5_000, operationId: formId })).ok).toBe(false);
    expect(stripeRefunds).toHaveLength(1);
    minutes(2);
    const otherForm = "manual_ffffffffffffffffffffffffffffffff";
    mocks.noteCreate.mockImplementationOnce(async (a: { data: Omit<Note, "createdAt"> }) => {
      // Another tab writes its own operation between the retry's read and its write-ahead note.
      mocks.notes.push({
        orderId: "ord-1", type: "system", body: "Refund requested", createdAt: new Date(),
        metaJson: JSON.stringify({ refundOp: "requested", operationId: otherForm, amountMinor: 5_000, baseAmount: 5_000, reason: null }),
      });
      mocks.notes.push({ ...a.data, metaJson: a.data.metaJson ?? null, createdAt: new Date() });
      return a;
    });
    const retry = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    expect(retry).toEqual({ ok: false, error: expect.stringMatching(/started at the same time/) });
    minutes(15);

    // The refused retry only ended its own call: the first try may have run, so a new form must look it up.
    await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(stripeRefunds).toHaveLength(1);
  });

  it("does not let a new form's refund close a retry that is still at Stripe", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    minutes(2);
    let second: unknown;
    mocks.createRefund.mockImplementationOnce(async (args: { operationId: string; amountOere?: number }) => {
      // Another tab, opened afresh, sends the same refund while this retry waits for Stripe.
      second = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
      return fakeCreateRefund(args);
    });

    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });

    expect(second).toEqual({ ok: false, error: expect.stringMatching(/still in progress/) });
    expect(stripeRefunds).toHaveLength(1);
  });

  it("does not close a manual retry that started while a new form was looking it up", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    minutes(2);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atStripe = new Promise<void>((r) => (reached = r));
    let retry: Promise<unknown> | undefined;
    mocks.findRefundByOperation.mockImplementationOnce(async () => {
      mocks.createRefund.mockImplementationOnce(async (args: { operationId: string; amountOere?: number }) => {
        reached();
        await gate;
        return fakeCreateRefund(args);
      });
      retry = issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
      await Promise.race([atStripe, retry]);
      return { refund: null };
    });

    const second = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
    release();
    await retry;

    expect(second).toMatchObject({ ok: false });
    expect(stripeRefunds).toHaveLength(1);
  });

  it("does not send a retry whose operation a lookup closed between its read and its write", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    minutes(2);
    let second: unknown;
    mocks.noteCreate.mockImplementationOnce(async (a: { data: Omit<Note, "createdAt"> }) => {
      // The retry read the order; a new form closes the open try and refunds before the retry's note lands.
      second = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
      mocks.notes.push({ ...a.data, metaJson: a.data.metaJson ?? null, createdAt: new Date() });
      return a;
    });

    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });

    expect(second).toEqual({ ok: true });
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/started at the same time/) });
    expect(stripeRefunds).toHaveLength(1);
  });

  it("does not send a new form's refund when the retry it looked up went through before the lookup answered", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    minutes(2);
    let retry: unknown;
    mocks.findRefundByOperation.mockImplementationOnce(async () => {
      // Stripe listed the refunds (none yet); before that answer arrives, the retry runs to the end in another tab.
      retry = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
      return { refund: null };
    });

    const second = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(retry).toEqual({ ok: true });
    expect(second).toEqual({ ok: false, error: expect.stringMatching(/went through at Stripe while this refund was being checked/) });
    expect(stripeRefunds).toHaveLength(1);
  });

  it.each([
    ["no operation id", undefined],
    ["an id the form does not make", "return_cmreturn000000001"],
  ])("refuses a refund with %s and sends nothing to Stripe", async (_label, operationId) => {
    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: operationId as unknown as string });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/out of date/) });
    expect(mocks.createRefund).not.toHaveBeenCalled();
    expect(mocks.notes).toHaveLength(0);
  });

  it("keeps saying Stripe is not configured when there is no Stripe client", async () => {
    mocks.createRefund.mockResolvedValueOnce(null);
    expect(await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() })).toEqual({
      ok: false,
      error: "Stripe is not configured",
    });
  });
});

describe("returns flow: the operation is the return", () => {
  it("gives two returns two keys", async () => {
    await refundReturn("ret-a", 5_000);
    await refundReturn("ret-b", 5_000);

    expect(opOf(0)).toBe("return_ret-a");
    expect(opOf(1)).toBe("return_ret-b");
    expect(stripeRefunds).toHaveLength(2);
  });

  it.each(ERRORS)("retries the same return under the same key after %s", async (_label, make) => {
    plan = [{ fail: make() }];
    expect((await refundReturn("ret-a", 5_000)).ok).toBe(false);
    await refundReturn("ret-a", 5_000);

    expect(mocks.createRefund).toHaveBeenCalledTimes(2);
    expect(opOf(1)).toBe(opOf(0));
  });

  it("finds a lost success when the operator starts a new refund, and marks the return refunded", async () => {
    plan = [{ lost: new Stripe.errors.StripeRateLimitError({ message: "Rate limited.", statusCode: 400, code: "rate_limit" }) }];
    await refundReturn("ret-a", 5_000);
    minutes(2);

    const res = await refundReturn("ret-a", 4_000, { newOperation: true });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/went through at Stripe/) });
    expect(stripeRefunds).toHaveLength(1);
    expect(mocks.updateReturn).toHaveBeenCalledWith({
      where: { id: "ret-a", OR: [{ stripeRefundId: null }, { stripeRefundId: { not: "re_1" } }] },
      data: { status: "refunded", refundDkk: 5_000, stripeRefundId: "re_1" },
    });
  });

  it("starts the next operation of a return only after the lookup says the last did not run", async () => {
    plan = [{ fail: new Stripe.errors.StripeInvalidRequestError({ message: "Amount too large.", statusCode: 400 }) }];
    await refundReturn("ret-a", 90_000);
    minutes(2);

    expect(await refundReturn("ret-a", 4_000, { newOperation: true })).toEqual({ ok: true });
    expect(opOf(0)).toBe("return_ret-a");
    expect(opOf(1)).toBe("return_ret-a_1");
  });

  it("does not let Start a new refund close a retry that is still at Stripe", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await refundReturn("ret-a", 5_000);
    minutes(2);
    let second: unknown;
    mocks.createRefund.mockImplementationOnce(async (args: { operationId: string; amountOere?: number }) => {
      // A second tab presses Start a new refund while this retry has waited two minutes for Stripe.
      minutes(2);
      second = await refundReturn("ret-a", 5_000, { newOperation: true });
      return fakeCreateRefund(args);
    });

    await refundReturn("ret-a", 5_000);

    expect(second).toEqual({ ok: false, error: expect.stringMatching(/still in progress/) });
    expect(stripeRefunds).toHaveLength(1);
  });

  it("does not close a retry that started while another press was looking it up", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await refundReturn("ret-a", 5_000);
    minutes(2);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atStripe = new Promise<void>((r) => (reached = r));
    let retry: Promise<unknown> | undefined;
    mocks.findRefundByOperation.mockImplementationOnce(async () => {
      // Tab 1 retries the open try after tab 2 read the order and before Stripe answered tab 2.
      mocks.createRefund.mockImplementationOnce(async (args: { operationId: string; amountOere?: number }) => {
        reached();
        await gate;
        return fakeCreateRefund(args);
      });
      retry = refundReturn("ret-a", 5_000);
      await Promise.race([atStripe, retry]);
      return { refund: null }; // the retry has not landed yet
    });

    const second = await refundReturn("ret-a", 5_000, { newOperation: true });
    release();
    await retry;

    expect(second).toMatchObject({ ok: false });
    expect(stripeRefunds).toHaveLength(1);
  });

  it.each([
    ["Start a new refund on the same return", "ret-a", { newOperation: true }],
    ["a refund of another return", "ret-b", {}],
  ] as const)("does not send %s when the retry it looked up went through before the lookup answered", async (_label, returnId, opts) => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await refundReturn("ret-a", 5_000);
    minutes(2);
    let retry: unknown;
    mocks.findRefundByOperation.mockImplementationOnce(async () => {
      // Stripe listed the refunds (none yet); before that answer arrives, tab 1's retry runs to the end.
      retry = await refundReturn("ret-a", 5_000);
      return { refund: null };
    });

    const second = await refundReturn(returnId, 5_000, opts);

    expect(retry).toEqual({ ok: true });
    expect(second).toMatchObject({ ok: false });
    expect(stripeRefunds).toHaveLength(1);
  });

  it("measures Stripe's key lifetime from the first try, not from a retry", async () => {
    plan = [
      { fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) },
      { fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) },
    ];
    await refundReturn("ret-a", 5_000);
    minutes(19 * 60);
    await refundReturn("ret-a", 5_000);
    minutes(2 * 60);

    const res = await refundReturn("ret-a", 5_000);

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/did not run/) });
    expect(mocks.createRefund).toHaveBeenCalledTimes(2);
    expect(mocks.findRefundByOperation).toHaveBeenCalledWith({ paymentIntentId: "pi_1", operationId: "return_ret-a" });
  });

  it("refuses a new return refund while another return's lookup fails", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await refundReturn("ret-a", 5_000);
    minutes(2);
    mocks.findRefundByOperation.mockRejectedValueOnce(new Error("Stripe is down"));

    const res = await refundReturn("ret-b", 5_000);

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/Could not check/) });
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting for a first try still at Stripe when a second press of it fails fast (R6 P1)", async () => {
    // Press 1 is held at Stripe (stripe-node waits 80 s per attempt, up to 3 attempts).
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    mocks.createRefund.mockImplementationOnce(async (args: { operationId: string; amountOere?: number }) => {
      await held;
      return fakeCreateRefund(args);
    });
    const first = refundReturn("ret-a", 5_000);
    await vi.waitFor(() => expect(mocks.createRefund).toHaveBeenCalledTimes(1));
    // Press 2 (another tab, or reload and press) retries the same operation and fails at once.
    mocks.createRefund.mockImplementationOnce(async () => {
      throw new Stripe.errors.StripeConnectionError({ message: "ECONNRESET" });
    });
    expect(await refundReturn("ret-a", 5_000)).toMatchObject({ ok: false });

    // The error offers "Start a new refund"; 61 s later press 1 has still not come back.
    vi.setSystemTime(new Date(Date.now() + 61_000));
    const startNew = await refundReturn("ret-a", 5_000, { newOperation: true });
    release();
    await first;

    expect(startNew).toEqual({ ok: false, error: expect.stringMatching(/still in progress/) });
    expect(mocks.findRefundByOperation).not.toHaveBeenCalled();
    expect(stripeRefunds).toHaveLength(1);
  });

  it.each([1, 2])("books the amount Stripe refunded when two first presses sent different amounts (R6 P2, fx %s)", async (fxRate) => {
    mocks.findReturn.mockImplementation(async ({ where }: { where: { id: string } }) => {
      const row = returnRow(where.id);
      return { ...row, order: { ...row.order, fxRate } };
    });
    // Stripe runs the first request and its answer is lost; the second, same key
    // with another amount, gets Stripe's idempotency error.
    let n = 0;
    mocks.createRefund.mockImplementation(async (args: { operationId: string; amountOere?: number }) => {
      n++;
      const prior = saved.get(args.operationId);
      if (prior?.refund && prior.refund.amount !== args.amountOere) {
        throw new Stripe.errors.StripeIdempotencyError({ message: "Keys for idempotent requests can only be used with the same parameters", statusCode: 400 });
      }
      if (n === 1) {
        fakeCreateRefund(args);
        throw new Stripe.errors.StripeConnectionError({ message: "Request timed out." });
      }
      return fakeCreateRefund(args);
    });
    await Promise.all([refundReturn("ret-a", 6_000), refundReturn("ret-a", 5_000)]);
    minutes(2);

    const res = await refundReturn("ret-a", 5_000, { newOperation: true });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/went through at Stripe/) });
    expect(stripeRefunds.map((r) => r.amount)).toEqual([6_000 * fxRate]);
    expect(mocks.updateReturn.mock.calls.map((c) => (c[0] as { data: { refundDkk: number } }).data.refundDkk)).toEqual([6_000]);
  });
});

describe("REFUND-STATUS-FAILED: what Stripe's answer says, not that it answered", () => {
  const answer = (status: string) =>
    mocks.createRefund.mockImplementationOnce(async (args: { operationId: string; amountOere?: number }) => ({
      refundId: "re_x",
      amount: args.amountOere ?? ORDER.totalDkk,
      status,
    }));

  it.each(["failed", "canceled"])("a manual refund answered %s closes its try, and a retry needs a new operation", async (status) => {
    answer(status);
    const formId = newRefundOperationId();

    const first = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    expect(first).toEqual({ ok: false, error: expect.stringMatching(/no money was refunded/) });
    expect(notesOf("refunded")).toEqual([]);
    expect(notesOf("not_executed")).toEqual([
      expect.objectContaining({ operationId: `manual_${formId}`, tries: 1, refundId: "re_x" }),
    ]);

    // The same form again would only replay Stripe's stored "failed": refused, nothing sent.
    const again = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    expect(again).toEqual({ ok: false, error: expect.stringMatching(/did not run/) });
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);

    // Start a new refund: a new key, sent at once (the failed try is closed, nothing to look up).
    const next = newRefundOperationId();
    expect(await issueRefund("ord-1", { amountOere: 5_000, operationId: next })).toEqual({ ok: true });
    expect(opOf(1)).toBe(`manual_${next}`);
    expect(mocks.findRefundByOperation).not.toHaveBeenCalled();
  });

  it.each(["failed", "canceled"])("a return refund answered %s is not booked, and the next press gets the next key", async (status) => {
    answer(status);

    const first = await refundReturn("ret-a", 5_000);
    expect(first).toEqual({ ok: false, error: expect.stringMatching(/no money was refunded/) });
    expect(mocks.updateReturn).not.toHaveBeenCalled();

    expect(await refundReturn("ret-a", 5_000)).toEqual({ ok: true });
    expect(opOf(0)).toBe("return_ret-a");
    expect(opOf(1)).toBe("return_ret-a_1");
    expect(mocks.updateReturn).toHaveBeenCalledTimes(1);
  });

  // The answer closes every try written so far: a RETRY answered failed must
  // write the retry's count, or the operation stays open and the same form
  // keeps re-sending a key Stripe only answers "failed" for.
  it.each(["failed", "canceled"])("a manual RETRY answered %s closes the operation too", async (status) => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    expect((await issueRefund("ord-1", { amountOere: 5_000, operationId: formId })).ok).toBe(false);

    answer(status);
    const retry = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    expect(retry).toEqual({ ok: false, error: expect.stringMatching(/no money was refunded/) });
    expect(notesOf("not_executed")).toEqual([
      expect.objectContaining({ operationId: `manual_${formId}`, tries: 2, refundId: "re_x" }),
    ]);

    const again = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    expect(again).toEqual({ ok: false, error: expect.stringMatching(/did not run/) });
    expect(mocks.createRefund).toHaveBeenCalledTimes(2);
  });

  it.each(["failed", "canceled"])("a return RETRY answered %s closes the operation, and the next press gets the next key", async (status) => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    expect((await refundReturn("ret-a", 5_000)).ok).toBe(false);

    answer(status);
    expect(await refundReturn("ret-a", 5_000)).toEqual({ ok: false, error: expect.stringMatching(/no money was refunded/) });
    expect(notesOf("not_executed")).toEqual([expect.objectContaining({ operationId: "return_ret-a", tries: 2 })]);

    expect(await refundReturn("ret-a", 5_000)).toEqual({ ok: true });
    expect(opOf(1)).toBe("return_ret-a");
    expect(opOf(2)).toBe("return_ret-a_1");
    expect(mocks.updateReturn).toHaveBeenCalledTimes(1);
  });

  it("a pending refund counts as issued: the same form cannot send it again", async () => {
    answer("pending");
    const formId = newRefundOperationId();

    expect(await issueRefund("ord-1", { amountOere: 5_000, operationId: formId })).toEqual({ ok: true });
    const again = await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });

    expect(again).toEqual({ ok: false, error: expect.stringMatching(/already went through/) });
    expect(mocks.createRefund).toHaveBeenCalledTimes(1);
  });
});

describe("PAY4-a follow-ups", () => {
  it("measures the settle window from the last try, not the first (falsifier M6)", async () => {
    plan = [{ fail: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    const formId = newRefundOperationId();
    await issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    minutes(9);
    // The retry is still at Stripe: no answer is written for it.
    mocks.createRefund.mockImplementationOnce(() => new Promise(() => {}));
    void issueRefund("ord-1", { amountOere: 5_000, operationId: formId });
    await vi.waitFor(() => expect(mocks.createRefund).toHaveBeenCalledTimes(2));
    minutes(2); // 11 min after the first try, 2 min after the retry

    const res = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(res).toEqual({ ok: false, error: expect.stringMatching(/still in progress/) });
    expect(mocks.findRefundByOperation).not.toHaveBeenCalled();
    expect(mocks.createRefund).toHaveBeenCalledTimes(2);
  });

  it("reads the ledger in one fixed order when two notes share a millisecond", async () => {
    await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    expect(mocks.noteFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    );
  });

  it("two tabs that find the same lost return refund book it once: one note, one mail", async () => {
    // The Return row as the database keeps it, with the conditional update the action sends.
    const booked = new Map<string, string>();
    mocks.findReturn.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      ...returnRow(where.id),
      stripeRefundId: booked.get(where.id) ?? null,
    }));
    mocks.updateReturn.mockImplementation(
      async (a: { where: { id: string; OR?: unknown }; data: { stripeRefundId: string } }) => {
        if (a.where.OR !== undefined && booked.get(a.where.id) === a.data.stripeRefundId) return { count: 0 };
        booked.set(a.where.id, a.data.stripeRefundId);
        return { count: 1 };
      },
    );
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await refundReturn("ret-a", 5_000);
    minutes(2);
    const { sendRefundConfirmationEmail } = await import("@/lib/mailer");

    const both = await Promise.all([
      refundReturn("ret-a", 5_000, { newOperation: true }),
      refundReturn("ret-a", 5_000, { newOperation: true }),
    ]);

    expect(both).toEqual([
      { ok: false, error: expect.stringMatching(/went through at Stripe/) },
      { ok: false, error: expect.stringMatching(/went through at Stripe/) },
    ]);
    expect(stripeRefunds).toHaveLength(1);
    expect(mocks.notes.filter((n) => n.body.startsWith("Retur refunderet"))).toHaveLength(1);
    expect(sendRefundConfirmationEmail).toHaveBeenCalledTimes(1);
  });

  it("a tab whose lookup answers after another tab booked the same return refund writes no second audit row", async () => {
    const booked = new Map<string, string>();
    mocks.findReturn.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      ...returnRow(where.id),
      stripeRefundId: booked.get(where.id) ?? null,
    }));
    mocks.updateReturn.mockImplementation(
      async (a: { where: { id: string; OR?: unknown }; data: { stripeRefundId: string } }) => {
        if (a.where.OR !== undefined && booked.get(a.where.id) === a.data.stripeRefundId) return { count: 0 };
        booked.set(a.where.id, a.data.stripeRefundId);
        return { count: 1 };
      },
    );
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await refundReturn("ret-a", 5_000);
    minutes(2);
    let tab1Done!: () => void;
    const recorded = new Promise<void>((r) => (tab1Done = r));
    const lookup = mocks.findRefundByOperation.getMockImplementation()!;
    mocks.findRefundByOperation
      .mockImplementationOnce(async (args: { operationId: string }) => {
        await recorded;
        return lookup(args);
      })
      .mockImplementationOnce(lookup);

    const tab2 = refundReturn("ret-a", 5_000, { newOperation: true });
    await vi.waitFor(() => expect(mocks.findRefundByOperation).toHaveBeenCalledTimes(1));
    await refundReturn("ret-a", 5_000, { newOperation: true });
    tab1Done();
    await tab2;

    expect(mocks.audits.filter((m) => m.tool === "orders.return_refund")).toHaveLength(1);
    expect(mocks.notes.filter((n) => n.body.startsWith("Retur refunderet"))).toHaveLength(1);
  });

  it("two tabs that find the same lost manual refund note it once, with an audit row", async () => {
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
    minutes(2);
    // Tab 2's lookup answers only after tab 1 has recorded what it found.
    let tab1Done!: () => void;
    const recorded = new Promise<void>((r) => (tab1Done = r));
    const lookup = mocks.findRefundByOperation.getMockImplementation()!;
    mocks.findRefundByOperation
      .mockImplementationOnce(async (args: { operationId: string }) => {
        await recorded;
        return lookup(args);
      })
      .mockImplementationOnce(lookup);

    const tab2 = issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
    await vi.waitFor(() => expect(mocks.findRefundByOperation).toHaveBeenCalledTimes(1));
    const tab1 = await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
    tab1Done();
    await tab2;

    expect(tab1).toEqual({ ok: false, error: expect.stringMatching(/went through at Stripe/) });
    expect(mocks.notes.filter((n) => n.body.startsWith("Refund found at Stripe"))).toHaveLength(1);
    expect(mocks.audits).toEqual([expect.objectContaining({ tool: "orders.refund", args: expect.objectContaining({ foundAtStripe: true }) })]);
    expect(stripeRefunds).toHaveLength(1);
  });
});

describe("ADJ R2: the note branches the claim promises", () => {
  const answer = (status: string) =>
    mocks.createRefund.mockImplementationOnce(async (args: { operationId: string; amountOere?: number }) => ({
      refundId: "re_x",
      amount: args.amountOere ?? ORDER.totalDkk,
      status,
    }));

  it("a manual refund answered requires_action is issued, with the unconfirmed note", async () => {
    answer("requires_action");
    expect(await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() })).toEqual({ ok: true });
    const note = mocks.notes.find((n) => n.body.startsWith("Refund udstedt"));
    expect(note?.body).toMatch(/waiting for the customer's bank details, so it is not confirmed yet\./);
  });

  it("a return refund answered requires_action is booked, with the unconfirmed note", async () => {
    answer("requires_action");
    expect(await refundReturn("ret-a", 5_000)).toEqual({ ok: true });
    const note = mocks.notes.find((n) => n.body.startsWith("Retur refunderet"));
    expect(note?.body).toMatch(/waiting for the customer's bank details, so it is not confirmed yet\./);
  });

  it("a found return whose Stripe amount differs books Stripe's amount and says what was entered", async () => {
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await refundReturn("ret-a", 5_000);
    stripeRefunds[0].amount = 4_000;
    minutes(2);

    await refundReturn("ret-a", 5_000, { newOperation: true });

    expect(mocks.updateReturn).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "refunded", refundDkk: 4_000, stripeRefundId: "re_1" } }),
    );
    const note = mocks.notes.find((n) => n.body.startsWith("Retur refunderet"));
    expect(note?.body).toMatch(/\(Stripe refunded this amount; .*50.* was entered\.\)/);
  });

  it("a found return that Stripe still has as pending says it is not confirmed", async () => {
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await refundReturn("ret-a", 5_000);
    stripeRefunds[0].status = "pending";
    minutes(2);

    await refundReturn("ret-a", 5_000, { newOperation: true });

    const note = mocks.notes.find((n) => n.body.startsWith("Retur refunderet"));
    expect(note?.body).toMatch(/pending, so it is not confirmed yet\./);
  });

  it("a found manual refund that Stripe still has as pending says it is not confirmed", async () => {
    plan = [{ lost: new Stripe.errors.StripeConnectionError({ message: "Request timed out." }) }];
    await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });
    stripeRefunds[0].status = "pending";
    minutes(2);

    await issueRefund("ord-1", { amountOere: 5_000, operationId: newRefundOperationId() });

    const note = mocks.notes.find((n) => n.body.startsWith("Refund found at Stripe"));
    expect(note?.body).toMatch(/pending, so it is not confirmed yet\./);
  });
});
