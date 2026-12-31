import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PAY4-a. The refund key used to be `refund_${orderId}_${amount ?? "full"}`,
 * so two legitimate partial refunds of the same amount shared a key: Stripe
 * replayed the first, the admin was told "Partial refund issued" and the
 * customer never got the second payment. The key is now one per refund
 * OPERATION, stamped as `metadata.operationId`, which `findRefundByOperation`
 * looks up.
 */

const mocks = vi.hoisted(() => ({ refundsCreate: vi.fn(), refundsList: vi.fn() }));

vi.mock("stripe", () => ({
  default: class FakeStripe {
    refunds = { create: mocks.refundsCreate, list: mocks.refundsList };
  },
}));
vi.mock("@/lib/db", () => ({
  prisma: { integrationSettings: { findUnique: vi.fn(async () => null) } },
}));
vi.mock("@/lib/secret-encryption", () => ({ decryptSecret: (v: string) => v }));

process.env.STRIPE_SECRET_KEY = "sk_test_fake";
process.env.STRIPE_PUBLISHABLE_KEY = "pk_test_fake";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_fake";

const { createRefund, findRefundByOperation } = await import("@/lib/stripe");

function keyOf(call: number): string {
  return (mocks.refundsCreate.mock.calls[call][1] as { idempotencyKey: string }).idempotencyKey;
}

beforeEach(() => {
  mocks.refundsCreate.mockReset();
  mocks.refundsList.mockReset();
  mocks.refundsCreate.mockImplementation(async (params: { amount?: number }) => ({
    id: `re_${mocks.refundsCreate.mock.calls.length}`,
    amount: params.amount ?? 10_000,
    status: "succeeded",
  }));
});

describe("createRefund idempotency key", () => {
  it("gives two partial refunds of the same amount on one order two keys", async () => {
    await createRefund({ orderId: "ord_1", paymentIntentId: "pi_1", amountOere: 5_000, operationId: "manual_aaaaaaaaaaaaaaaa" });
    await createRefund({ orderId: "ord_1", paymentIntentId: "pi_1", amountOere: 5_000, operationId: "manual_bbbbbbbbbbbbbbbb" });

    expect(keyOf(0)).not.toBe(keyOf(1));
  });

  it("keys a repeat of the same operation alike and stamps the operation on the refund", async () => {
    await createRefund({ orderId: "ord_1", paymentIntentId: "pi_1", amountOere: 5_000, operationId: "manual_aaaaaaaaaaaaaaaa" });
    await createRefund({ orderId: "ord_1", paymentIntentId: "pi_1", amountOere: 5_000, operationId: "manual_aaaaaaaaaaaaaaaa" });

    expect(keyOf(0)).toBe(keyOf(1));
    expect(keyOf(0)).toBe("refund_manual_aaaaaaaaaaaaaaaa");
    expect(mocks.refundsCreate.mock.calls[0][0]).toMatchObject({
      metadata: { orderId: "ord_1", operationId: "manual_aaaaaaaaaaaaaaaa" },
    });
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["too short", "abc"],
    ["a character Stripe keys should not carry", "manual_aaaa aaaa aaaa aaaa"],
  ])("refuses an operation id that is %s, and sends nothing to Stripe", async (_label, operationId) => {
    await expect(
      createRefund({ orderId: "ord_1", paymentIntentId: "pi_1", amountOere: 5_000, operationId: operationId as unknown as string }),
    ).rejects.toThrow(/operation id/i);
    expect(mocks.refundsCreate).not.toHaveBeenCalled();
  });
});

describe("findRefundByOperation", () => {
  const refund = (id: string, operationId?: string) => ({
    id, amount: 5_000, status: "succeeded", metadata: operationId ? { operationId } : {},
  });

  it("reads every page of the payment's refunds and matches on metadata.operationId", async () => {
    mocks.refundsList
      .mockResolvedValueOnce({ data: [refund("re_1", "manual_x"), refund("re_2")], has_more: true })
      .mockResolvedValueOnce({ data: [refund("re_3", "return_ret-a")], has_more: false });

    const found = await findRefundByOperation({ paymentIntentId: "pi_1", operationId: "return_ret-a" });

    expect(found).toEqual({ refund: { refundId: "re_3", amount: 5_000, status: "succeeded" } });
    expect(mocks.refundsList.mock.calls[0][0]).toMatchObject({ payment_intent: "pi_1" });
    expect(mocks.refundsList.mock.calls[1][0]).toMatchObject({ payment_intent: "pi_1", starting_after: "re_2" });
  });

  it("answers not found only after the last page", async () => {
    mocks.refundsList.mockResolvedValueOnce({ data: [refund("re_1", "manual_x")], has_more: false });

    expect(await findRefundByOperation({ paymentIntentId: "pi_1", operationId: "manual_y" })).toEqual({ refund: null });
  });

  it("throws when Stripe fails, so a failed lookup is never read as not found", async () => {
    mocks.refundsList.mockRejectedValueOnce(new Error("Stripe is down"));

    await expect(findRefundByOperation({ paymentIntentId: "pi_1", operationId: "manual_y" })).rejects.toThrow(/down/);
  });
});
