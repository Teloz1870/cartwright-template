/**
 * PAY-F1-b: the two money verbs an operator triggers, cancel and refund, go
 * through the order's payment provider, not straight to `lib/stripe.ts`.
 *
 * The Stripe adapter is swapped for a provider that answers differently
 * ("Acme"), and every `lib/stripe.ts` money call throws. If cancel or refund
 * still called Stripe directly, the Acme answers would never show up here.
 * That Stripe itself is unchanged is the golden record's job
 * (`tests/unit/payments/golden/{cancel,refund}-db.test.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const direct = (name: string) => () => {
    throw new Error(`direct lib/stripe call: ${name}`);
  };
  return {
    direct,
    provider: {
      name: "stripe",
      displayName: "Acme",
      axis: "status" as const,
      isReady: async () => true,
      describeSetup: async () => [],
      openPayment: async () => {
        throw new Error("not in this test");
      },
      cancelPayment: vi.fn(),
      refund: vi.fn(),
      findRefund: vi.fn(),
    },
    notes: [] as { orderId: string; body: string; metaJson: string | null; createdAt: Date }[],
  };
});

vi.mock("@/lib/payments/stripe/provider", () => ({ stripeProvider: m.provider }));
vi.mock("@/lib/stripe", () => ({
  createRefund: m.direct("createRefund"),
  findRefundByOperation: m.direct("findRefundByOperation"),
  getStripeClient: m.direct("getStripeClient"),
  getStripeMode: m.direct("getStripeMode"),
}));
vi.mock("@/lib/audit", () => ({
  withAudit: (_meta: unknown, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    orderNote: {
      create: async ({ data }: { data: { orderId: string; body: string; metaJson?: string } }) => {
        const note = { orderId: data.orderId, body: data.body, metaJson: data.metaJson ?? null, createdAt: new Date() };
        m.notes.push(note);
        return note;
      },
      findMany: async ({ where }: { where: { orderId: string } }) =>
        m.notes.filter((n) => n.orderId === where.orderId && (n.metaJson ?? "").includes('"refundOp"')),
    },
  },
}));

import { cancelOrderPaymentIntent } from "@/lib/orders/cancel-payment";
import { runRefundOperation } from "@/lib/refund-operation";

beforeEach(() => {
  m.notes.length = 0;
  m.provider.cancelPayment.mockReset();
  m.provider.refund.mockReset();
  m.provider.findRefund.mockReset();
});

describe("cancel goes through provider.cancelPayment", () => {
  const cases = [
    ["canceled", "Acme payment cancelled — the customer can no longer pay for this order."],
    ["already_canceled", "The Acme payment was already cancelled."],
    [
      "succeeded",
      "The customer had already paid, so the Acme payment was left as it is. " +
        "Cancelling the order does not return the money — issue a refund from this order page.",
    ],
  ] as const;

  for (const [outcome, note] of cases) {
    it(`${outcome}: the provider's answer, and a note in the provider's name`, async () => {
      m.provider.cancelPayment.mockResolvedValue(outcome);
      const result = await cancelOrderPaymentIntent({ orderId: "o1", paymentIntentId: "pi_1", actor: "user:x" });
      expect(m.provider.cancelPayment.mock.calls).toStrictEqual([["pi_1"]]);
      expect(result).toStrictEqual({ outcome, note });
      expect(m.notes.map((n) => [n.body, n.metaJson])).toStrictEqual([
        [note, JSON.stringify({ intentId: "pi_1", outcome })],
      ]);
    });
  }

  it("a provider that throws is the failed note, in the provider's name; the cancel is not blocked", async () => {
    m.provider.cancelPayment.mockRejectedValue(new Error("Acme is down"));
    const result = await cancelOrderPaymentIntent({ orderId: "o1", paymentIntentId: "pi_1", actor: "user:x" });
    expect(result).toStrictEqual({
      outcome: "failed",
      note:
        "Could not cancel the Acme payment (Acme is down). Cancel it in the Acme Dashboard; " +
        "if the customer pays anyway, issue a refund from this order page.",
    });
  });

  it("no PaymentIntent: no provider call, nothing written", async () => {
    expect(await cancelOrderPaymentIntent({ orderId: "o1", paymentIntentId: null, actor: "user:x" })).toBeNull();
    expect(m.provider.cancelPayment).not.toHaveBeenCalled();
    expect(m.notes).toHaveLength(0);
  });
});

describe("refund goes through provider.findRefund and provider.refund", () => {
  const run = (operationId: string) =>
    runRefundOperation({
      orderId: "o1",
      paymentIntentId: "pi_1",
      actor: "user:x",
      operationIdFor: () => operationId,
      amountMinor: 500,
      baseAmount: 500,
      reason: "damaged",
      recordFound: async () => {},
    });

  it("an open earlier try is looked up at the provider, then the new refund is sent to it", async () => {
    // An earlier try that came back with an error an hour ago: open, settled, to be looked up.
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    m.notes.push(
      { orderId: "o1", body: "", createdAt: hourAgo, metaJson: JSON.stringify({ refundOp: "requested", operationId: "manual_old", amountMinor: 100, baseAmount: 100, reason: null }) },
      { orderId: "o1", body: "", createdAt: hourAgo, metaJson: JSON.stringify({ refundOp: "ended", operationId: "manual_old" }) },
    );
    m.provider.findRefund.mockResolvedValue({ refund: null });
    m.provider.refund.mockResolvedValue({ refundId: "acme_re_1", amount: 500, status: "succeeded" });

    const result = await run("manual_new");

    expect(m.provider.findRefund.mock.calls).toStrictEqual([[{ ref: "pi_1", operationId: "manual_old" }]]);
    expect(m.provider.refund.mock.calls).toStrictEqual([
      [{ orderId: "o1", ref: "pi_1", amountMinor: 500, reason: "damaged", operationId: "manual_new" }],
    ]);
    expect(result).toStrictEqual({
      kind: "refunded",
      operationId: "manual_new",
      refund: { refundId: "acme_re_1", amount: 500, status: "succeeded" },
    });
  });

  it("a provider lookup that finds the earlier refund stops the new one before it is sent", async () => {
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    m.notes.push(
      { orderId: "o1", body: "", createdAt: hourAgo, metaJson: JSON.stringify({ refundOp: "requested", operationId: "manual_old", amountMinor: 500, baseAmount: 500, reason: null }) },
      { orderId: "o1", body: "", createdAt: hourAgo, metaJson: JSON.stringify({ refundOp: "ended", operationId: "manual_old" }) },
    );
    m.provider.findRefund.mockResolvedValue({ refund: { refundId: "acme_re_0", amount: 500, status: "succeeded" } });

    const result = await run("manual_new");

    expect(result.kind).toBe("refused");
    expect(m.provider.refund).not.toHaveBeenCalled();
  });

  it("the provider answering null (not configured) is not_configured", async () => {
    m.provider.refund.mockResolvedValue(null);
    expect(await run("manual_new")).toStrictEqual({ kind: "not_configured" });
    expect(m.notes.at(-1)?.body).toBe("Refund not sent: Stripe is not configured.");
  });
});
