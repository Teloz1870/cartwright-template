/**
 * PAY-F1-a: the provider contract and its Stripe adapter. Nothing calls the
 * adapter yet; these tests pin that each verb is exactly today's Stripe call
 * (same function, same arguments, the result passed through), so the slices
 * that move the callers (F1-b, F1-d) are pure moves.
 *
 * `cancelPayment` is also run against `lib/orders/cancel-payment.ts` itself on
 * the same fake Stripe: same SDK calls, same outcome, in every branch.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  createPaymentIntent: vi.fn(),
  createRefund: vi.fn(),
  findRefundByOperation: vi.fn(),
  getStripeClient: vi.fn(),
  getStripeKeys: vi.fn(),
  getStripeMode: vi.fn(),
  isStripeReady: vi.fn(),
  retrieve: vi.fn(),
  cancel: vi.fn(),
  noteCreate: vi.fn(async (_a: unknown) => ({ id: "n1" })),
}));

vi.mock("@/lib/stripe", () => ({
  createPaymentIntent: m.createPaymentIntent,
  createRefund: m.createRefund,
  findRefundByOperation: m.findRefundByOperation,
  getStripeClient: m.getStripeClient,
  getStripeKeys: m.getStripeKeys,
  getStripeMode: m.getStripeMode,
  isStripeReady: m.isStripeReady,
}));
vi.mock("@/lib/db", () => ({ prisma: { orderNote: { create: m.noteCreate } } }));
vi.mock("@/lib/audit", () => ({
  withAudit: (_meta: unknown, fn: () => Promise<unknown>) => fn(),
}));

import { stripeProvider } from "@/lib/payments/stripe/provider";
import { getProviderByName } from "@/lib/payments/registry";
import {
  activeProvider,
  checkoutRoute,
  isPaymentReady,
  providerForOrder,
  refOf,
} from "@/lib/payments";
import { cancelOrderPaymentIntent } from "@/lib/orders/cancel-payment";

const KEYS = { secretKey: "sk_test_x", publishableKey: "pk_test_x", webhookSecret: "whsec_x" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  m.getStripeClient.mockResolvedValue({ paymentIntents: { retrieve: m.retrieve, cancel: m.cancel } });
});

describe("stripeProvider.openPayment = create.ts's Stripe branch", () => {
  it("creates the intent with the caller's figures and returns its secret and the publishable key", async () => {
    m.createPaymentIntent.mockResolvedValue({ clientSecret: "pi_1_secret", paymentIntentId: "pi_1" });
    m.getStripeKeys.mockResolvedValue(KEYS);
    const out = await stripeProvider.openPayment({
      orderId: "o1", email: "a@b.dk", amountMinor: 12345, currency: "EUR",
      window: { orderNumber: 7, currentRef: null, customerName: "A", phone: null, locale: "en", acceptUrl: "/a", cancelUrl: "/c" },
    });
    expect(m.createPaymentIntent).toHaveBeenCalledTimes(1);
    expect(m.createPaymentIntent.mock.calls[0]).toStrictEqual([
      { orderId: "o1", amountMinor: 12345, email: "a@b.dk", currency: "EUR" },
    ]);
    expect(out).toStrictEqual({ ui: "stripe-element", ref: "pi_1", clientSecret: "pi_1_secret", publishableKey: "pk_test_x" });
  });

  it("throws create.ts's two errors: no intent, then no keys", async () => {
    m.createPaymentIntent.mockResolvedValueOnce(null);
    await expect(
      stripeProvider.openPayment({ orderId: "o1", email: "a@b.dk", amountMinor: 1, currency: "DKK" }),
    ).rejects.toThrow("Stripe keys missing efter isStripeReady()=true");
    expect(m.getStripeKeys).not.toHaveBeenCalled();

    m.createPaymentIntent.mockResolvedValueOnce({ clientSecret: "s", paymentIntentId: "pi_2" });
    m.getStripeKeys.mockResolvedValueOnce(null);
    await expect(
      stripeProvider.openPayment({ orderId: "o1", email: "a@b.dk", amountMinor: 1, currency: "DKK" }),
    ).rejects.toThrow(/^Stripe keys missing$/);
  });
});

describe("stripeProvider.refund / findRefund = runRefundOperation's calls", () => {
  it("refund passes the operation through to createRefund and returns its answer unchanged", async () => {
    const answer = { refundId: "re_1", amount: 500, status: "succeeded" };
    m.createRefund.mockResolvedValue(answer);
    const out = await stripeProvider.refund({
      orderId: "o1", ref: "pi_1", amountMinor: 500, reason: "damaged", operationId: "manual_0123456789abcdef",
    });
    expect(m.createRefund.mock.calls[0]).toStrictEqual([
      { orderId: "o1", paymentIntentId: "pi_1", amountOere: 500, reason: "damaged", operationId: "manual_0123456789abcdef" },
    ]);
    expect(out).toBe(answer);
  });

  it("a full refund leaves the amount out, as runRefundOperation does; null (not configured) passes through", async () => {
    m.createRefund.mockResolvedValue(null);
    const out = await stripeProvider.refund({ orderId: "o1", ref: "pi_1", operationId: "return_r1" });
    expect(m.createRefund).toHaveBeenCalledWith({
      orderId: "o1", paymentIntentId: "pi_1", amountOere: undefined, reason: undefined, operationId: "return_r1",
    });
    expect(out).toBeNull();
  });

  it("findRefund is findRefundByOperation on the intent; its answer and its error pass through", async () => {
    const answer = { refund: { refundId: "re_9", amount: 100, status: "pending" } };
    m.findRefundByOperation.mockResolvedValueOnce(answer);
    expect(await stripeProvider.findRefund({ ref: "pi_1", operationId: "return_r1" })).toBe(answer);
    expect(m.findRefundByOperation.mock.calls[0]).toStrictEqual([{ paymentIntentId: "pi_1", operationId: "return_r1" }]);

    m.findRefundByOperation.mockRejectedValueOnce(new Error("stripe down"));
    await expect(stripeProvider.findRefund({ ref: "pi_1", operationId: "return_r1" })).rejects.toThrow("stripe down");
  });
});

describe("stripeProvider.cancelPayment = cancel-payment.ts's Stripe calls", () => {
  const cases: Array<{ name: string; status: string; cancelThrows?: boolean }> = [
    { name: "succeeded is never cancelled", status: "succeeded" },
    { name: "already cancelled", status: "canceled" },
    { name: "open intent is cancelled", status: "requires_payment_method" },
    { name: "Stripe refuses the cancel", status: "requires_action", cancelThrows: true },
  ];

  for (const c of cases) {
    it(`${c.name}: same SDK calls and outcome as cancelOrderPaymentIntent`, async () => {
      const setup = () => {
        m.retrieve.mockReset().mockResolvedValue({ id: "pi_1", status: c.status });
        m.cancel.mockReset();
        if (c.cancelThrows) m.cancel.mockRejectedValue(new Error("already succeeded"));
        else m.cancel.mockResolvedValue({ id: "pi_1", status: "canceled" });
      };

      setup();
      const today = await cancelOrderPaymentIntent({ orderId: "o1", payment: { paymentProvider: null, paymentRef: null, stripePaymentIntentId: "pi_1" }, actor: "user:x" });
      const todayCalls = { retrieve: m.retrieve.mock.calls, cancel: m.cancel.mock.calls };

      setup();
      let outcome: string;
      try {
        outcome = await stripeProvider.cancelPayment("pi_1");
      } catch {
        outcome = "failed";
      }
      expect(outcome).toBe(today!.outcome);
      expect({ retrieve: m.retrieve.mock.calls, cancel: m.cancel.mock.calls }).toStrictEqual(todayCalls);
    });
  }

  it("not configured throws, as cancelInStripe does (cancel-payment.ts turns it into 'failed')", async () => {
    m.getStripeClient.mockResolvedValue(null);
    await expect(stripeProvider.cancelPayment("pi_1")).rejects.toThrow("Stripe is not configured");
    const today = await cancelOrderPaymentIntent({ orderId: "o1", payment: { paymentProvider: null, paymentRef: null, stripePaymentIntentId: "pi_1" }, actor: "user:x" });
    expect(today!.outcome).toBe("failed");
    expect(m.retrieve).not.toHaveBeenCalled();
  });
});

describe("isReady / isPaymentReady", () => {
  it("is isStripeReady", async () => {
    m.isStripeReady.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await isPaymentReady()).toBe(true);
    expect(await stripeProvider.isReady()).toBe(false);
    expect(m.isStripeReady).toHaveBeenCalledTimes(2);
  });
});

describe("checkoutRoute = create.ts's mock rule", () => {
  // lib/orders/create.ts: "unavailable" refuses (PAYMENT_INIT_FAILED),
  // "stripe" ⇒ Stripe, anything else ⇒ mock (paid at once).
  const today = (mode: string) => (mode === "unavailable" ? "unavailable" : mode === "stripe" ? "provider" : "mock");

  for (const mode of ["stripe", "none", "unavailable"]) {
    it(`Stripe mode "${mode}" ⇒ ${today(mode)}`, async () => {
      m.getStripeMode.mockResolvedValue(mode);
      const route = await checkoutRoute();
      expect(route.mode).toBe(today(mode));
      if (route.mode === "provider") expect(route.provider).toBe(stripeProvider);
      expect(m.getStripeMode).toHaveBeenCalledTimes(1);
    });
  }
});

describe("activeProvider / providerForOrder / refOf", () => {
  it("the active provider is Stripe", async () => {
    expect(await activeProvider()).toBe(stripeProvider);
    expect(stripeProvider).toMatchObject({ name: "stripe", displayName: "Stripe", axis: "status" });
  });

  it("an order with a PaymentIntent and no provider name is a Stripe order", async () => {
    expect(await providerForOrder({ stripePaymentIntentId: "pi_1" })).toBe(stripeProvider);
    expect(await providerForOrder({ paymentProvider: "stripe" })).toBe(stripeProvider);
  });

  it("no payment, or a provider name the engine does not know, ⇒ null", async () => {
    expect(await providerForOrder({})).toBeNull();
    expect(await providerForOrder({ paymentProvider: null, paymentRef: null, stripePaymentIntentId: null })).toBeNull();
    expect(await providerForOrder({ paymentProvider: "frisbii", stripePaymentIntentId: "pi_1" })).toBeNull();
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(getProviderByName(name)).toBeNull();
      expect(await providerForOrder({ paymentProvider: name })).toBeNull();
    }
  });

  it("refOf prefers paymentRef over the PaymentIntent; empty counts as none", () => {
    expect(refOf({ paymentRef: "cw-1", stripePaymentIntentId: "pi_1" })).toBe("cw-1");
    expect(refOf({ stripePaymentIntentId: "pi_1" })).toBe("pi_1");
    expect(refOf({ paymentRef: "", stripePaymentIntentId: "pi_1" })).toBe("pi_1");
    expect(refOf({ paymentRef: null, stripePaymentIntentId: "" })).toBeNull();
    expect(refOf({})).toBeNull();
  });
});
