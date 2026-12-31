import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";

/**
 * DISCOUNT-LIMIT-RACE (security night 2026-11-02), against a real database.
 * createOrder checks a code's `usageLimit` before its transaction opens; a
 * second checkout can use the last use in between. The transaction now counts
 * the use only while `usageCount < usageLimit`, so the late checkout is refused
 * as INVALID_DISCOUNT and rolls back: no order, no stock moved, no payment set
 * up, and the count stays at the limit.
 *
 * The seam: `beforeTransaction` runs after the limit check and before the
 * order transaction — exactly where the other checkout lands.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
// A shop forked to Postgres generates a client the libSQL adapter cannot drive.
const sqlite =
  existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const state = vi.hoisted(() => ({
  prisma: null as unknown as PrismaClient,
  /** Runs as an order transaction opens — after the cart was read. */
  beforeTransaction: null as null | (() => Promise<unknown>),
  createPaymentIntent: vi.fn(),
}));

// The real client, with one seam: `$transaction` can run a step first.
vi.mock("@/lib/db", () => ({
  get prisma() {
    return new Proxy(state.prisma, {
      get(target, key) {
        if (key === "$transaction") {
          return async (fn: Parameters<PrismaClient["$transaction"]>[0]) => {
            await state.beforeTransaction?.();
            return target.$transaction(fn as never);
          };
        }
        return Reflect.get(target, key, target);
      },
    });
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "cart_session" ? { value: "sess-1" } : undefined),
    set: vi.fn(),
  }),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/stripe", () => ({
  getStripeMode: async () => "stripe",
  isStripeReady: async () => true,
  createPaymentIntent: state.createPaymentIntent,
  getStripeKeys: async () => ({ publishableKey: "pk_test_123" }),
}));
vi.mock("@/lib/currency-server", () => ({ getCheckoutCurrency: async () => "DKK" }));
vi.mock("@/lib/fx/rates", () => ({ primeFxRatesFromDb: async () => undefined }));
vi.mock("@/lib/mailer", () => ({ mailer: { sendOrderConfirmation: vi.fn() } }));
vi.mock("@/lib/orders/notify-owner", () => ({ notifyOwnerOfPaidOrder: vi.fn() }));

const { createOrder } = await import("@/lib/orders/create");

const shipping = {
  email: "kunde@example.dk",
  shippingName: "Kunde Jensen",
  shippingAddress: "Testvej 12",
  shippingZip: "1234",
  shippingCity: "Testby",
};

let dir = "";

beforeEach(async () => {
  if (!sqlite) return;
  dir = mkdtempSync(join(tmpdir(), "cw-discount-race-"));
  const url = `file:${join(dir, "shop.db")}`;
  const raw = createClient({ url });
  await raw.executeMultiple(
    readFileSync(join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql"), "utf8"),
  );
  raw.close();
  state.prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
  state.beforeTransaction = null;
  state.createPaymentIntent.mockReset().mockResolvedValue({
    paymentIntentId: "pi_123",
    clientSecret: "pi_123_secret",
  });
  const db = state.prisma;
  await db.category.create({ data: { id: "cat", slug: "cat", name: "Cat" } });
  await db.product.create({
    data: { id: "plain", slug: "plain", name: "Plain Mug", description: "", priceDkk: 12900, images: "[]", categoryId: "cat", stock: 5 },
  });
  await db.cart.create({ data: { id: "cart-1", sessionId: "sess-1" } });
  await db.cartItem.create({ data: { cartId: "cart-1", productId: "plain", quantity: 1 } });
}, 60_000);

afterEach(async () => {
  await state.prisma?.$disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const code = (usageLimit: number | null, usageCount = 0) =>
  state.prisma.discountCode.create({
    data: { code: "ONCE", type: "percent", value: 10, usageLimit, usageCount },
  });
const usageCount = async () =>
  (await state.prisma.discountCode.findUniqueOrThrow({ where: { code: "ONCE" } })).usageCount;
const plainStock = async () =>
  (await state.prisma.product.findUniqueOrThrow({ where: { id: "plain" } })).stock;

describe.skipIf(!sqlite)("a limited discount code under concurrent checkouts", () => {
  it("control: the last use is counted and the order placed", async () => {
    await code(1);
    const result = await createOrder({ ...shipping, discountCode: "once" });
    expect(result).toMatchObject({ ok: true, paymentMode: "stripe" });
    expect(await usageCount()).toBe(1);
    expect(await plainStock()).toBe(4);
  });

  it("the last use taken between the check and the transaction: refused, nothing moves", async () => {
    await code(1);
    // The other checkout commits its use after ours read `0 < 1`.
    state.beforeTransaction = () =>
      state.prisma.discountCode.update({ where: { code: "ONCE" }, data: { usageCount: 1 } });

    const result = await createOrder({ ...shipping, discountCode: "ONCE" });

    expect(result).toMatchObject({ ok: false, code: "INVALID_DISCOUNT" });
    expect(await usageCount()).toBe(1);
    expect(await state.prisma.order.count()).toBe(0);
    expect(await plainStock()).toBe(5);
    expect(await state.prisma.cartItem.count()).toBe(1);
    expect(state.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("a code with uses left after the other checkout still works", async () => {
    await code(2);
    state.beforeTransaction = () =>
      state.prisma.discountCode.update({ where: { code: "ONCE" }, data: { usageCount: 1 } });
    const result = await createOrder({ ...shipping, discountCode: "ONCE" });
    expect(result).toMatchObject({ ok: true });
    expect(await usageCount()).toBe(2);
  });

  it("an unlimited code is counted however often it is used", async () => {
    await code(null, 500);
    const result = await createOrder({ ...shipping, discountCode: "ONCE" });
    expect(result).toMatchObject({ ok: true });
    expect(await usageCount()).toBe(501);
  });
});
