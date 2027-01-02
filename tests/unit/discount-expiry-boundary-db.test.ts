import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";

/**
 * DISCOUNT-FU2-NITS (2) — where a discount code's expiry falls, and that
 * checkout and marketing.create_campaign agree on it. DISCOUNT-EXPIRY-
 * BOUNDARY-ACP adds the two other callers of `validateDiscountCode`: an ACP
 * checkout session (`createSession` in `lib/acp`, which prices the code
 * silently: an expired one is a session without a discount, not an error) and
 * the storefront chat's `discounts.try_apply` preview (`lib/tools/customer.ts`).
 *
 * The rule is written twice: checkout (`lib/discount.ts`, `validUntil < now`)
 * and the campaign tool (`hasExpired` in `lib/tools/marketing.ts`, "same
 * comparison as checkout"), plus the campaign's conditional write in SQL
 * (`validUntil >= now`). The ACP session and the try_apply preview each read
 * the row and pass their own `new Date()` to `validateDiscountCode`. A code is
 * still valid in the very millisecond of its `validUntil` and expired one
 * millisecond later, on every path.
 *
 * Every path runs for real against one libSQL database and one stored row, on
 * one faked clock: checkout is `createOrder` (it reads the row and takes
 * `new Date()` itself), the campaign is the tool's handler (step 0 and the
 * write read their own `new Date()`), the ACP session is `createSession`, the
 * preview is the tool's handler. Only `Date` is faked, so every `new Date()`
 * in any module sees the same instant. The code is active and unlimited, so
 * expiry is the only reason a path can refuse it: a verdict that is neither
 * "valid" nor "expired" fails the test instead of counting.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
// A shop forked to Postgres generates a client the libSQL adapter cannot drive.
const sqlite =
  existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const state = vi.hoisted(() => ({
  prisma: null as unknown as PrismaClient,
  createPaymentIntent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  get prisma() {
    return state.prisma;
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
vi.mock("@/lib/audit", () => ({
  withAudit: async (_meta: unknown, fn: () => Promise<unknown>) => fn(),
}));

const { createOrder } = await import("@/lib/orders/create");
const { createCampaign } = await import("@/lib/tools/marketing");
const { createSession, createSessionInputSchema } = await import("@/lib/acp");
const { tryApplyDiscount } = await import("@/lib/tools/customer");

// Milliseconds on purpose: the boundary is the stored instant, not the second.
const VALID_UNTIL = new Date("2026-12-19T12:00:00.123Z");
const at = (offsetMs: number) => new Date(VALID_UNTIL.getTime() + offsetMs);

const shipping = {
  email: "kunde@example.dk",
  shippingName: "Kunde Jensen",
  shippingAddress: "Testvej 12",
  shippingZip: "1234",
  shippingCity: "Testby",
};
// An admin's call: apiDiscountBounds only binds API keys.
const CTX = { actor: "admin:boundary", ip: "10.0.0.1", userAgent: "boundary/1" } as never;

let dir = "";

/** A fresh shop: one product in the cart, one active, unlimited code expiring at VALID_UNTIL. */
async function freshShop() {
  await closeShop();
  dir = mkdtempSync(join(tmpdir(), "cw-discount-boundary-"));
  const url = `file:${join(dir, "shop.db")}`;
  const raw = createClient({ url });
  await raw.executeMultiple(
    readFileSync(join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql"), "utf8"),
  );
  raw.close();
  state.prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
  const db = state.prisma;
  await db.brandingSettings.create({
    data: { id: 1, storeName: "Boundary shop", heroImage: "", announcement: "Old banner" },
  });
  await db.category.create({ data: { id: "cat", slug: "cat", name: "Cat" } });
  await db.product.create({
    data: { id: "plain", slug: "plain", name: "Plain Mug", description: "", priceDkk: 12900, images: "[]", categoryId: "cat", stock: 5 },
  });
  await db.cart.create({ data: { id: "cart-1", sessionId: "sess-1" } });
  await db.cartItem.create({ data: { cartId: "cart-1", productId: "plain", quantity: 1 } });
  await db.discountCode.create({
    data: { code: "EDGE10", type: "percent", value: 10, validUntil: VALID_UNTIL, active: true },
  });
}

async function closeShop() {
  await state.prisma?.$disconnect();
  state.prisma = null as unknown as PrismaClient;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
}

type Verdict = "valid" | "expired";

/** Checkout's verdict on EDGE10 at the faked now. */
async function checkoutVerdict(): Promise<Verdict> {
  const result = await createOrder({ ...shipping, discountCode: "edge10" });
  if (result.ok) {
    const order = await state.prisma.order.findUniqueOrThrow({ where: { id: result.orderId } });
    // The code was applied, not merely ignored: 10 % of the 129.00 mug.
    expect(order.discountDkk).toBe(1290);
    return "valid";
  }
  expect(result).toEqual({ ok: false, code: "INVALID_DISCOUNT", error: "The discount code has expired" });
  return "expired";
}

/** marketing.create_campaign's verdict on EDGE10 at the faked now. */
async function campaignVerdict(): Promise<Verdict> {
  const args = createCampaign.input.parse({
    discountCode: "edge10",
    discountType: "percent",
    discountValue: 10,
    announcement: "Edge sale is on",
  });
  try {
    const result = await createCampaign.handler(args, CTX);
    expect(result).toMatchObject({ ok: true, discount: { code: "EDGE10" } });
    // Updated, not re-created: no validUntil given, so the stored expiry stands.
    const row = await state.prisma.discountCode.findUniqueOrThrow({ where: { code: "EDGE10" } });
    expect(row.validUntil).toEqual(VALID_UNTIL);
    return "valid";
  } catch (e) {
    expect(e).toEqual(
      expect.objectContaining({
        name: "ToolRefusal",
        code: "discount_code_expired",
        status: 409,
        message: expect.stringMatching(/^Discount code EDGE10 exists and has expired/),
      }),
    );
    return "expired";
  }
}

/**
 * An ACP checkout session's verdict on EDGE10 at the faked now. The session
 * never refuses a code: an expired one is priced as no discount at all, so
 * "expired" is read off the totals, and the stored code shows it was asked for.
 */
async function acpVerdict(): Promise<Verdict> {
  const session = await createSession(
    createSessionInputSchema.parse({
      line_items: [{ slug: "plain", quantity: 1 }],
      discount_code: "edge10",
    }),
  );
  const row = await state.prisma.acpCheckoutSession.findUniqueOrThrow({ where: { id: session.id } });
  expect(row.discountCode).toBe("EDGE10");
  const { subtotal, total_shipping, total_discount, amount_total } = session.totals;
  expect(subtotal).toBe(12900);
  if (total_discount === 1290) {
    // 10 % of the 129.00 mug, taken off what the agent is asked to pay.
    expect(amount_total).toBe(subtotal + total_shipping - 1290);
    return "valid";
  }
  expect(total_discount).toBe(0);
  expect(amount_total).toBe(subtotal + total_shipping);
  return "expired";
}

/** discounts.try_apply's verdict on EDGE10 against the cart at the faked now. */
async function tryApplyVerdict(): Promise<Verdict> {
  const result = await tryApplyDiscount.handler(tryApplyDiscount.input.parse({ code: "edge10" }), CTX);
  if (result.ok) {
    // The preview's saving is the 10 % the checkout would take.
    expect(result).toMatchObject({ ok: true, code: "EDGE10", savingsOere: 1290 });
    return "valid";
  }
  expect(result).toEqual({ ok: false, reason: "The discount code has expired" });
  return "expired";
}

beforeEach(() => {
  state.createPaymentIntent.mockReset().mockResolvedValue({
    paymentIntentId: "pi_123",
    clientSecret: "pi_123_secret",
  });
  // Only Date is faked: libSQL's own timers and I/O keep running.
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(async () => {
  vi.useRealTimers();
  await closeShop();
});

// Every test builds its own database inside its body (the init migration
// plus a Prisma client), so the 60 s budget the sibling *-db tests give their
// setup hooks belongs on each test here: a cold run under load overshot the
// default 5 s (5222 ms, measured 2026-12-19).
describe.skipIf(!sqlite)("a discount code at the exact millisecond of its validUntil", { timeout: 60_000 }, () => {
  it("checkout: still applied when now equals validUntil", async () => {
    await freshShop();
    vi.setSystemTime(at(0));
    expect(Date.now()).toBe(VALID_UNTIL.getTime());
    expect(await checkoutVerdict()).toBe("valid");
  });

  it("checkout: refused as expired one millisecond later", async () => {
    await freshShop();
    vi.setSystemTime(at(1));
    expect(await checkoutVerdict()).toBe("expired");
    expect(state.createPaymentIntent).not.toHaveBeenCalled();
  });

  it("campaign: an active code is updated, not refused as discount_code_expired, when now equals validUntil", async () => {
    await freshShop();
    vi.setSystemTime(at(0));
    expect(await campaignVerdict()).toBe("valid");
    const banner = await state.prisma.brandingSettings.findUniqueOrThrow({ where: { id: 1 } });
    expect(banner.announcement).toBe("Edge sale is on");
  });

  it("campaign: refused as discount_code_expired one millisecond later, banner untouched", async () => {
    await freshShop();
    vi.setSystemTime(at(1));
    expect(await campaignVerdict()).toBe("expired");
    const banner = await state.prisma.brandingSettings.findUniqueOrThrow({ where: { id: 1 } });
    expect(banner.announcement).toBe("Old banner");
  });

  it("acp: a session gets the discount when now equals validUntil", async () => {
    await freshShop();
    vi.setSystemTime(at(0));
    expect(Date.now()).toBe(VALID_UNTIL.getTime());
    expect(await acpVerdict()).toBe("valid");
  });

  it("acp: a session gets no discount one millisecond later", async () => {
    await freshShop();
    vi.setSystemTime(at(1));
    expect(await acpVerdict()).toBe("expired");
  });

  it("try_apply: the preview shows the saving when now equals validUntil", async () => {
    await freshShop();
    vi.setSystemTime(at(0));
    expect(Date.now()).toBe(VALID_UNTIL.getTime());
    expect(await tryApplyVerdict()).toBe("valid");
  });

  it("try_apply: the preview says expired one millisecond later", async () => {
    await freshShop();
    vi.setSystemTime(at(1));
    expect(await tryApplyVerdict()).toBe("expired");
  });

  it("checkout, the campaign, the ACP session and the preview agree at -1 ms, 0 and +1 ms", async () => {
    const offsets = [-1, 0, 1];
    const checkout: Verdict[] = [];
    const campaign: Verdict[] = [];
    const acp: Verdict[] = [];
    const preview: Verdict[] = [];
    for (const offset of offsets) {
      // A fresh shop per side and offset: a placed order empties the cart, and
      // the campaign rewrites the code's row.
      for (const [verdicts, verdict] of [
        [checkout, checkoutVerdict],
        [campaign, campaignVerdict],
        [acp, acpVerdict],
        [preview, tryApplyVerdict],
      ] as const) {
        await freshShop();
        vi.setSystemTime(at(offset));
        verdicts.push(await verdict());
      }
    }
    expect(checkout).toEqual(["valid", "valid", "expired"]);
    expect(campaign).toEqual(checkout);
    expect(acp).toEqual(checkout);
    expect(preview).toEqual(checkout);
  });
});
