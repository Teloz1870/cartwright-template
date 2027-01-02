import { INTENT, MONEY, ORDER, minutesAgo, network, openTheShop, orderIn, sqlite, world } from "./golden/shop";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { bulkUpdateStatus, issueRefund, refundReturn, updateOrderStatusAdmin } from "@/app/admin/ordrer/actions";
import { updateOrderStatus } from "@/lib/tools/orders";

/**
 * AUDIT-0691-PAY-SEAM-PROVIDER: the two money verbs an operator triggers,
 * cancel and refund, go to the provider that took the order's payment — read
 * from the order's own columns by every caller, not from its PaymentIntent
 * alone.
 *
 * Before, every caller passed only `stripePaymentIntentId`, so an order a
 * non-Stripe provider took that still carried a PaymentIntent (a customer who
 * switched method) would be cancelled or refunded AT STRIPE, and an order with
 * only a `paymentRef` could not be refunded at all.
 *
 * Driven over the real server actions and the tool on the golden record's real
 * libSQL shop (./golden/shop.ts), so a caller that does not SELECT
 * `paymentProvider`/`paymentRef` reads them as missing and goes red here. A
 * second provider, "acme", is registered beside the real Stripe adapter; every
 * Stripe SDK call lands in `world.sdk`.
 */

const acme = vi.hoisted(() => ({
  name: "acme",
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
}));

vi.mock("@/lib/payments/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payments/registry")>();
  return {
    ...actual,
    getProviderByName: (name: string) => (name === "acme" ? acme : actual.getProviderByName(name)),
  };
});

openTheShop();

const FORM = "0123456789abcdef0123456789abcdef";
const RETURN = "ret-1";

/** The order as each case stores it; `over` goes on top of the golden order (PaymentIntent `pi_golden`). */
const ORDERS = {
  acmeOnly: { stripePaymentIntentId: null, paymentProvider: "acme", paymentRef: "acme_ref_1" },
  acmeWithLeftoverIntent: { paymentProvider: "acme", paymentRef: "acme_ref_1" },
  unknownProvider: { paymentProvider: "gone-psp", paymentRef: "gone_ref_1" },
} as const;

type Over = (typeof ORDERS)[keyof typeof ORDERS] | Record<string, never>;

const cancelPaths: Array<[string, () => Promise<unknown>]> = [
  ["the admin status form", () => updateOrderStatusAdmin(ORDER, "cancelled")],
  ["the bulk action", () => bulkUpdateStatus([ORDER], "cancelled")],
  [
    "orders.update_status",
    () => updateOrderStatus.handler({ orderId: ORDER, status: "cancelled" }, { actor: "apikey:k1" } as never),
  ],
];

/** Runs between the order's insert and the press: e.g. an earlier, still-open refund try in the ledger. */
type Seed = () => Promise<unknown>;
const noSeed: Seed = async () => {};

const refundPaths: Array<[string, (over: Over, seed?: Seed) => Promise<unknown>, string]> = [
  [
    "issueRefund",
    async (over, seed = noSeed) => {
      await orderIn("paid", over);
      await seed();
      return issueRefund(ORDER, { operationId: FORM });
    },
    `manual_${FORM}`,
  ],
  [
    "refundReturn",
    async (over, seed = noSeed) => {
      await orderIn("shipped", over);
      await seed();
      await world.prisma.return.create({
        data: { id: RETURN, orderId: ORDER, status: "received", reason: "damaged", restocked: true, createdBy: "user:admin" },
      });
      return refundReturn(RETURN, 5000);
    },
    `return_${RETURN}`,
  ],
];

const stripeCalls = () => world.sdk.map((call) => call[0]);
const noteBodies = async () =>
  (await world.prisma.orderNote.findMany({ where: { orderId: ORDER }, select: { body: true } })).map((n) => n.body);

beforeEach(() => {
  acme.cancelPayment.mockReset().mockResolvedValue("canceled");
  acme.refund.mockReset().mockImplementation(async (i: { amountMinor?: number }) => ({
    refundId: "acme_re_1",
    amount: i.amountMinor ?? MONEY.totalDkk,
    status: "succeeded",
  }));
  acme.findRefund.mockReset().mockResolvedValue({ refund: null });
});

describe.skipIf(!sqlite)("cancel goes to the provider that took the payment", () => {
  for (const [path, cancel] of cancelPaths) {
    it(`${path}: an order with only a paymentRef is cancelled at its provider`, async () => {
      await orderIn("pending_payment", ORDERS.acmeOnly);
      await cancel();
      expect(acme.cancelPayment.mock.calls).toStrictEqual([["acme_ref_1"]]);
      expect(stripeCalls()).toStrictEqual([]);
      expect(await noteBodies()).toContain("Acme payment cancelled — the customer can no longer pay for this order.");
    });

    it(`${path}: a leftover PaymentIntent does not send the cancel to Stripe`, async () => {
      await orderIn("pending_payment", ORDERS.acmeWithLeftoverIntent);
      await cancel();
      expect(acme.cancelPayment.mock.calls).toStrictEqual([["acme_ref_1"]]);
      expect(stripeCalls()).toStrictEqual([]);
    });

    it(`${path}: a provider the shop does not have — nothing is called, the order says so`, async () => {
      await orderIn("pending_payment", ORDERS.unknownProvider);
      await cancel();
      expect(acme.cancelPayment).not.toHaveBeenCalled();
      expect(stripeCalls()).toStrictEqual([]);
      const order = await world.prisma.order.findUnique({ where: { id: ORDER }, select: { status: true } });
      expect(order?.status).toBe("cancelled");
      expect(await noteBodies()).toContain(
        'Could not cancel the payment: it was taken by "gone-psp", a payment provider this shop does not have, ' +
          "so nothing was sent anywhere. Cancel it with gone-psp; if the customer pays anyway, refund it there.",
      );
    });

    it(`${path}: a Stripe order is cancelled at Stripe, by its PaymentIntent, as before`, async () => {
      await orderIn("pending_payment");
      network("paymentIntents.retrieve").mockResolvedValue({ id: INTENT, status: "requires_payment_method" });
      network("paymentIntents.cancel").mockResolvedValue({ id: INTENT, status: "canceled" });
      await cancel();
      expect(acme.cancelPayment).not.toHaveBeenCalled();
      expect(world.sdk.map((call) => [call[0], call[1]])).toStrictEqual([
        ["paymentIntents.retrieve", INTENT],
        ["paymentIntents.cancel", INTENT],
      ]);
    });
  }
});

describe.skipIf(!sqlite)("refund goes to the provider that took the payment", () => {
  for (const [path, refund, operationId] of refundPaths) {
    it(`${path}: an order with only a paymentRef is refunded at its provider`, async () => {
      expect(await refund(ORDERS.acmeOnly)).toEqual({ ok: true });
      expect(acme.refund).toHaveBeenCalledTimes(1);
      expect(acme.refund.mock.calls[0][0]).toMatchObject({ orderId: ORDER, ref: "acme_ref_1", operationId });
      expect(stripeCalls()).toStrictEqual([]);
    });

    it(`${path}: a leftover PaymentIntent does not send the refund to Stripe`, async () => {
      expect(await refund(ORDERS.acmeWithLeftoverIntent)).toEqual({ ok: true });
      expect(acme.refund.mock.calls[0][0]).toMatchObject({ ref: "acme_ref_1", operationId });
      expect(stripeCalls()).toStrictEqual([]);
    });

    // The reconcile path: an earlier try whose answer was lost is looked up
    // first, at the order's provider and by its paymentRef. A lookup by the
    // leftover PaymentIntent would ask acme about a Stripe id, find nothing,
    // and count a refund that may have run as not run.
    for (const [kind, over] of [
      ["only a paymentRef", ORDERS.acmeOnly],
      ["a leftover PaymentIntent", ORDERS.acmeWithLeftoverIntent],
    ] as const) {
      it(`${path}: an earlier open try on an order with ${kind} is looked up at its provider, by its paymentRef`, async () => {
        const earlier = async () =>
          world.prisma.orderNote.create({
            data: {
              orderId: ORDER,
              type: "system",
              author: "user:admin",
              body: "Refund requested (full).",
              createdAt: minutesAgo(60),
              metaJson: JSON.stringify({ refundOp: "requested", operationId: "manual_earlier", amountMinor: null, baseAmount: null, reason: null }),
            },
          });
        expect(await refund(over, earlier)).toEqual({ ok: true });
        expect(acme.findRefund.mock.calls).toStrictEqual([[{ ref: "acme_ref_1", operationId: "manual_earlier" }]]);
        expect(acme.refund.mock.calls[0][0]).toMatchObject({ ref: "acme_ref_1", operationId });
        expect(stripeCalls()).toStrictEqual([]);
      });
    }

    it(`${path}: a provider the shop does not have — nothing is sent or written, a clear refusal`, async () => {
      expect(await refund(ORDERS.unknownProvider)).toEqual({
        ok: false,
        error:
          'This order was paid through "gone-psp", a payment provider this shop does not have. ' +
          "Nothing was sent; refund it with gone-psp.",
      });
      expect(acme.refund).not.toHaveBeenCalled();
      expect(acme.findRefund).not.toHaveBeenCalled();
      expect(stripeCalls()).toStrictEqual([]);
      expect(await noteBodies()).toStrictEqual([]);
    });

    it(`${path}: a Stripe order is refunded at Stripe, on its PaymentIntent, as before`, async () => {
      network("refunds.create").mockImplementation(async (args: { amount?: number }) => ({
        id: "re_1",
        amount: args.amount ?? MONEY.totalDkk,
        status: "succeeded",
      }));
      expect(await refund({})).toEqual({ ok: true });
      expect(acme.refund).not.toHaveBeenCalled();
      expect(world.sdk).toHaveLength(1);
      const [method, args, options] = world.sdk[0] as [string, { payment_intent: string }, unknown];
      expect([method, args.payment_intent, options]).toStrictEqual([
        "refunds.create",
        INTENT,
        { idempotencyKey: `refund_${operationId}` },
      ]);
    });
  }
});
