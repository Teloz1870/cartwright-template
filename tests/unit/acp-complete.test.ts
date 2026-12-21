import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Hul C (WIRED) — completeAcpSession. Tester orchestreringen med Stripe +
 * ordre-oprettelse MOCKET (kode-klar men inert: ingen ægte Stripe-adgang i
 * test): env-gate, validering, idempotency-replay, SPT-charge-args, refund-on-
 * failure, og det glade succes-flow.
 */

const mocks = vi.hoisted(() => ({
  retrieveSession: vi.fn(),
  getStripeClient: vi.fn(),
  createOrderFromAcpSession: vi.fn(),
  idemFindUnique: vi.fn(),
  idemCreate: vi.fn(),
  paymentIntentsCreate: vi.fn(),
  refundsCreate: vi.fn(),
  productFindMany: vi.fn(),
  sessionFindUnique: vi.fn(),
  discountFindUnique: vi.fn(),
}));

vi.mock("@/lib/acp", () => {
  class AcpError extends Error {
    constructor(
      public readonly code: string,
      message: string,
      public readonly status = 400,
    ) {
      super(message);
      this.name = "AcpError";
    }
  }
  return { AcpError, retrieveSession: mocks.retrieveSession };
});

vi.mock("@/lib/stripe", () => ({ getStripeClient: mocks.getStripeClient }));

vi.mock("@/lib/db", () => ({
  prisma: {
    acpIdempotencyKey: {
      findUnique: mocks.idemFindUnique,
      create: mocks.idemCreate,
    },
    product: { findMany: mocks.productFindMany },
    acpCheckoutSession: { findUnique: mocks.sessionFindUnique },
    discountCode: { findUnique: mocks.discountFindUnique },
  },
}));

vi.mock("@/lib/orders/create-acp", () => ({
  createOrderFromAcpSession: mocks.createOrderFromAcpSession,
}));

import { completeAcpSession } from "@/lib/acp/complete";

const VALID_INPUT = { shared_payment_token: "spt_test_123" };

const READY_SESSION = {
  id: "sess_1",
  status: "ready_for_payment",
  currency: "dkk",
  totals: { amount_total: 24900 },
  buyer: { email: "buyer@example.com" },
  line_items: [{ product_id: "prod-1", name: "Ceramic Mug" }],
};

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

function stripeOk() {
  mocks.paymentIntentsCreate.mockResolvedValue({ id: "pi_1", status: "succeeded" });
  mocks.getStripeClient.mockResolvedValue({
    paymentIntents: { create: mocks.paymentIntentsCreate },
    refunds: { create: mocks.refundsCreate },
  });
}

beforeEach(() => {
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.idemFindUnique.mockResolvedValue(null);
  mocks.idemCreate.mockResolvedValue({});
  // Every product on the session is live unless a test says otherwise.
  mocks.productFindMany.mockResolvedValue([{ id: "prod-1" }]);
  delete process.env.ACP_PAYMENT_COMPLETION;
});
afterEach(() => {
  delete process.env.ACP_PAYMENT_COMPLETION;
});

describe("completeAcpSession — env-gate", () => {
  it("kaster not_enabled når ACP_PAYMENT_COMPLETION ikke er sat (inert default)", async () => {
    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe(
      "acp_checkout_completion_not_enabled",
    );
    expect(mocks.retrieveSession).not.toHaveBeenCalled();
    expect(mocks.getStripeClient).not.toHaveBeenCalled();
  });
});

describe("completeAcpSession — validering (flag on)", () => {
  beforeEach(() => {
    process.env.ACP_PAYMENT_COMPLETION = "1";
  });

  it("kaster not_found når sessionen ikke findes", async () => {
    mocks.retrieveSession.mockResolvedValue(null);
    expect(await codeOf(completeAcpSession("ghost", VALID_INPUT))).toBe(
      "acp_session_not_found",
    );
    expect(mocks.getStripeClient).not.toHaveBeenCalled();
  });

  it("kaster not_ready når status ikke er ready_for_payment", async () => {
    mocks.retrieveSession.mockResolvedValue({
      ...READY_SESSION,
      status: "not_ready_for_payment",
    });
    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe(
      "acp_session_not_ready",
    );
    expect(mocks.getStripeClient).not.toHaveBeenCalled();
  });

  it("kaster buyer_email_required når email mangler (selv hvis ready)", async () => {
    mocks.retrieveSession.mockResolvedValue({
      ...READY_SESSION,
      buyer: { email: null },
    });
    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe(
      "acp_buyer_email_required",
    );
    expect(mocks.getStripeClient).not.toHaveBeenCalled();
  });

  it("refuses a session whose product the shop deleted since, before any charge (CART-DELETED-PRODUCT)", async () => {
    // The session snapshotted its lines when the product was live; the shop
    // has deleted it since, so no live product answers to that id.
    stripeOk();
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    mocks.productFindMany.mockResolvedValue([]);

    const err = await completeAcpSession("sess_1", VALID_INPUT).catch((e) => e);

    expect(err).toMatchObject({ code: "acp_line_item_not_found", status: 409 });
    expect((err as Error).message).toContain("Ceramic Mug");
    expect(mocks.productFindMany).toHaveBeenCalledWith({
      // CART-DRAFT-FILTER: live means not deleted AND not a draft.
      where: { id: { in: ["prod-1"] }, status: "active", deletedAt: null },
      select: { id: true },
    });
    expect(mocks.paymentIntentsCreate).not.toHaveBeenCalled();
    expect(mocks.createOrderFromAcpSession).not.toHaveBeenCalled();
  });

  it("refuses a session whose product is a draft since, before any charge (CART-DRAFT-FILTER)", async () => {
    // Answered by the `where` it is sent, as the database would: the product
    // exists and is not deleted, only kept back as a draft.
    stripeOk();
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    const rows = [{ id: "prod-1", status: "draft", deletedAt: null }];
    mocks.productFindMany.mockImplementation(
      async ({ where }: { where: { id: { in: string[] }; status?: string; deletedAt?: null } }) =>
        rows
          .filter(
            (r) =>
              where.id.in.includes(r.id) &&
              (where.status === undefined || r.status === where.status) &&
              (where.deletedAt !== null || r.deletedAt === null),
          )
          .map((r) => ({ id: r.id })),
    );

    const err = await completeAcpSession("sess_1", VALID_INPUT).catch((e) => e);

    expect(err).toMatchObject({ code: "acp_line_item_not_found", status: 409 });
    expect((err as Error).message).toContain("Ceramic Mug");
    expect(mocks.paymentIntentsCreate).not.toHaveBeenCalled();
    expect(mocks.createOrderFromAcpSession).not.toHaveBeenCalled();
  });

  it("kaster payment_provider_unavailable når Stripe ikke er konfigureret", async () => {
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    mocks.getStripeClient.mockResolvedValue(null);
    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe(
      "acp_payment_provider_unavailable",
    );
  });

  it("kaster payment_failed når PaymentIntent ikke succeeder", async () => {
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    mocks.paymentIntentsCreate.mockResolvedValue({ id: "pi_x", status: "requires_action" });
    mocks.getStripeClient.mockResolvedValue({
      paymentIntents: { create: mocks.paymentIntentsCreate },
      refunds: { create: mocks.refundsCreate },
    });
    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe(
      "acp_payment_failed",
    );
    expect(mocks.createOrderFromAcpSession).not.toHaveBeenCalled();
  });
});

describe("completeAcpSession — SPT-charge + ordre (flag on)", () => {
  beforeEach(() => {
    process.env.ACP_PAYMENT_COMPLETION = "1";
    stripeOk();
  });

  it("opkræver SPT off-session med beløb fra totals.amount_total + idempotencyKey", async () => {
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    mocks.createOrderFromAcpSession.mockResolvedValue("order_1");

    const result = (await completeAcpSession("sess_1", VALID_INPUT)) as {
      order?: { id?: string };
    };

    expect(mocks.paymentIntentsCreate).toHaveBeenCalledTimes(1);
    const [body, opts] = mocks.paymentIntentsCreate.mock.calls[0];
    expect(body).toMatchObject({
      amount: 24900,
      currency: "dkk",
      payment_method: "spt_test_123",
      confirm: true,
      off_session: true,
    });
    expect(opts).toMatchObject({ idempotencyKey: "acp_sess_1" });
    expect(mocks.createOrderFromAcpSession).toHaveBeenCalledWith({
      sessionId: "sess_1",
      paymentIntentId: "pi_1",
      paymentMethod: "acp_spt",
    });
    expect(result.order?.id).toBe("order_1");
  });

  it("refunderer og kaster out_of_stock når ordre-oprettelse fejler efter charge", async () => {
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    mocks.createOrderFromAcpSession.mockRejectedValue(new Error("OUT_OF_STOCK:Solbrille"));

    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe(
      "acp_out_of_stock",
    );
    expect(mocks.refundsCreate).toHaveBeenCalledTimes(1);
    expect(mocks.refundsCreate.mock.calls[0][0]).toMatchObject({ payment_intent: "pi_1" });
  });

  it("replayer tidligere svar ved gentaget idempotency_key uden at opkræve igen", async () => {
    mocks.idemFindUnique.mockResolvedValue({
      responseJson: JSON.stringify({ id: "sess_1", status: "completed", order: { id: "order_1" } }),
    });

    const result = (await completeAcpSession("sess_1", {
      ...VALID_INPUT,
      idempotency_key: "idem_1",
    })) as { order?: { id?: string } };

    expect(result.order?.id).toBe("order_1");
    expect(mocks.getStripeClient).not.toHaveBeenCalled();
    expect(mocks.paymentIntentsCreate).not.toHaveBeenCalled();
    expect(mocks.retrieveSession).not.toHaveBeenCalled();
  });

  it("persisterer idempotency-svaret efter en succesfuld completion", async () => {
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    mocks.createOrderFromAcpSession.mockResolvedValue("order_1");

    await completeAcpSession("sess_1", { ...VALID_INPUT, idempotency_key: "idem_2" });

    expect(mocks.idemCreate).toHaveBeenCalledTimes(1);
    const arg = mocks.idemCreate.mock.calls[0][0];
    expect(arg.data).toMatchObject({ key: "idem_2", sessionId: "sess_1" });
  });
});

describe("completeAcpSession — refund after a failed order carries one key per session + charge (ACP-REFUND-KEY)", () => {
  beforeEach(() => {
    process.env.ACP_PAYMENT_COMPLETION = "1";
    stripeOk();
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    mocks.createOrderFromAcpSession.mockRejectedValue(new Error("db down"));
    mocks.refundsCreate.mockResolvedValue({ id: "re_1" });
  });

  function refundCall(i: number): { body: Record<string, unknown>; opts: unknown } {
    const [body, opts] = mocks.refundsCreate.mock.calls[i];
    return { body, opts };
  }

  it("a repeated completion of one session that replays the same charge sends the same key both times", async () => {
    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe("acp_order_creation_failed");
    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe("acp_order_creation_failed");

    expect(mocks.refundsCreate).toHaveBeenCalledTimes(2);
    expect(refundCall(0).opts).toEqual({ idempotencyKey: "refund_acp_sess_1_pi_1" });
    expect(refundCall(1).opts).toEqual(refundCall(0).opts);
    expect(refundCall(0).body).toEqual({
      payment_intent: "pi_1",
      metadata: { operationId: "acp_sess_1_pi_1", acpSessionId: "sess_1", source: "agentic_commerce" },
    });
  });

  it("two sessions get two keys", async () => {
    await codeOf(completeAcpSession("sess_1", VALID_INPUT));
    mocks.retrieveSession.mockResolvedValue({ ...READY_SESSION, id: "sess_2" });
    await codeOf(completeAcpSession("sess_2", VALID_INPUT));

    expect(refundCall(0).opts).toEqual({ idempotencyKey: "refund_acp_sess_1_pi_1" });
    expect(refundCall(1).opts).toEqual({ idempotencyKey: "refund_acp_sess_2_pi_1" });
  });

  it("a repeat that charged a second PaymentIntent refunds it under its own key", async () => {
    await codeOf(completeAcpSession("sess_1", { ...VALID_INPUT, idempotency_key: "idem_a" }));
    mocks.paymentIntentsCreate.mockResolvedValue({ id: "pi_2", status: "succeeded" });
    await codeOf(completeAcpSession("sess_1", { ...VALID_INPUT, idempotency_key: "idem_b" }));

    expect(refundCall(0)).toMatchObject({
      body: { payment_intent: "pi_1" },
      opts: { idempotencyKey: "refund_acp_sess_1_pi_1" },
    });
    expect(refundCall(1)).toMatchObject({
      body: { payment_intent: "pi_2" },
      opts: { idempotencyKey: "refund_acp_sess_1_pi_2" },
    });
  });

  it("a refused refund is still only logged, and the completion fails with the same error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.refundsCreate.mockRejectedValue(new Error("charge_already_refunded"));
    try {
      expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe("acp_order_creation_failed");
      expect(log).toHaveBeenCalledWith(
        "[acp] refund after failed completion failed",
        expect.any(Error),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("a session id that cannot form a key still gets its charge refunded, unkeyed as before", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await codeOf(completeAcpSession("sess.1", VALID_INPUT))).toBe("acp_order_creation_failed");
      expect(mocks.refundsCreate).toHaveBeenCalledTimes(1);
      expect(refundCall(0).body).toMatchObject({ payment_intent: "pi_1" });
      expect(refundCall(0).opts).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });
});

describe("completeAcpSession — discount re-check (ACP-COMPLETE-DISCOUNT-RECHECK)", () => {
  const DISCOUNTED = { ...READY_SESSION, totals: { amount_total: 22410, total_discount: 2490 } };
  const USED_UP = {
    id: "dc-1", code: "EDGE10", type: "percent", value: 10,
    validUntil: null, usageLimit: 1, usageCount: 1, active: true,
  };
  beforeEach(() => {
    process.env.ACP_PAYMENT_COMPLETION = "1";
    stripeOk();
    mocks.createOrderFromAcpSession.mockResolvedValue("order-1");
    mocks.discountFindUnique.mockResolvedValue(USED_UP);
  });

  it("refuses a used-up code before any charge", async () => {
    mocks.retrieveSession.mockResolvedValue(DISCOUNTED);
    mocks.sessionFindUnique.mockResolvedValue({ discountCode: "EDGE10", orderId: null });
    expect(await codeOf(completeAcpSession("sess_1", VALID_INPUT))).toBe("acp_discount_code_invalid");
    expect(mocks.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it("a session a concurrent /complete finished since it was read is not refused as 'Nothing was charged'", async () => {
    // Read as ready_for_payment; by the re-check the other call has completed
    // it and taken the code's last use. That order is the answer, not a 409.
    mocks.retrieveSession.mockResolvedValue(DISCOUNTED);
    mocks.sessionFindUnique.mockResolvedValue({ discountCode: "EDGE10", orderId: "order-1" });
    const res = await completeAcpSession("sess_1", VALID_INPUT);
    expect(res.order).toMatchObject({ id: "order-1" });
  });

  it("a concurrent /complete that finishes between the session read and the code read still returns its order", async () => {
    // Read without an order; the other call then commits the order and the
    // code's last use in one transaction, before this call reads the code.
    // The code looks used up, but this session used it: the order is the
    // answer, never a 409 saying nothing was charged.
    mocks.retrieveSession.mockResolvedValue(DISCOUNTED);
    mocks.sessionFindUnique
      .mockResolvedValueOnce({ discountCode: "EDGE10", orderId: null })
      .mockResolvedValue({ discountCode: "EDGE10", orderId: "order-1" });
    const res = await completeAcpSession("sess_1", VALID_INPUT);
    expect(res.order).toMatchObject({ id: "order-1" });
  });

  it("a session without a discount is not re-checked", async () => {
    mocks.retrieveSession.mockResolvedValue(READY_SESSION);
    await completeAcpSession("sess_1", VALID_INPUT);
    expect(mocks.sessionFindUnique).not.toHaveBeenCalled();
    expect(mocks.discountFindUnique).not.toHaveBeenCalled();
  });
});
