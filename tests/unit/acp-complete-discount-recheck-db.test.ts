import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";

/**
 * ACP-COMPLETE-DISCOUNT-RECHECK — an ACP session prices its discount code when
 * it is created or updated, and lives for 30 minutes. `/complete` used to
 * trust that snapshot: a code that expired during the session still applied,
 * and sessions that each had a once-only code accepted could all complete,
 * counting the code past its usage limit.
 *
 * Now the code is checked again when the session completes, the way the web
 * checkout checks it when the order is placed (`createOrder` in
 * `lib/orders/create.ts`): before the charge (`completeAcpSession`, so the
 * usual case charges nothing), and inside the order's transaction with a
 * conditional count (`createOrderFromAcpSession`, so two completions racing for
 * the last use cannot both win; the loser is refunded).
 *
 * Everything runs for real against one libSQL database on one faked clock;
 * only Stripe, mail and the owner notice are mocked.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
// A shop forked to Postgres generates a client the libSQL adapter cannot drive.
const sqlite =
  existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const state = vi.hoisted(() => ({
  prisma: null as unknown as PrismaClient,
  // Called with the session id at the moment its charge goes through.
  onCharge: null as null | ((acpSessionId: string) => Promise<void>),
  paymentIntentsCreate: vi.fn(),
  refundsCreate: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock("@/lib/stripe", () => ({
  getStripeClient: async () => ({
    paymentIntents: { create: state.paymentIntentsCreate },
    refunds: { create: state.refundsCreate },
  }),
}));
vi.mock("@/lib/mailer", () => ({ mailer: { sendOrderConfirmation: vi.fn() } }));
vi.mock("@/lib/orders/notify-owner", () => ({ notifyOwnerOfPaidOrder: vi.fn() }));
vi.mock("@/lib/audit", () => ({
  withAudit: async (_meta: unknown, fn: () => Promise<unknown>) => fn(),
}));

const { createSession, createSessionInputSchema } = await import("@/lib/acp");
const { completeAcpSession } = await import("@/lib/acp/complete");
const { createOrderFromAcpSession } = await import("@/lib/orders/create-acp");

const T0 = new Date("2026-12-19T12:00:00.000Z");
// The code expires ten minutes into a session that lives thirty.
const VALID_UNTIL = new Date(T0.getTime() + 10 * 60 * 1000);
const MUG = 12900;
const TEN_PERCENT = 1290;

let dir = "";

async function freshShop(code: {
  validUntil?: Date | null;
  usageLimit?: number | null;
  type?: "percent" | "fixed";
  value?: number;
}) {
  await closeShop();
  dir = mkdtempSync(join(tmpdir(), "cw-acp-discount-recheck-"));
  const url = `file:${join(dir, "shop.db")}`;
  const raw = createClient({ url });
  await raw.executeMultiple(
    readFileSync(join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql"), "utf8"),
  );
  raw.close();
  state.prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
  await state.prisma.category.create({ data: { id: "cat", slug: "cat", name: "Cat" } });
  await state.prisma.product.create({
    data: { id: "plain", slug: "plain", name: "Plain Mug", description: "", priceDkk: MUG, images: "[]", categoryId: "cat", stock: 5 },
  });
  await state.prisma.discountCode.create({
    data: {
      code: "EDGE10",
      type: code.type ?? "percent",
      value: code.value ?? 10,
      active: true,
      validUntil: code.validUntil ?? null,
      usageLimit: code.usageLimit ?? null,
    },
  });
}

async function closeShop() {
  await state.prisma?.$disconnect();
  state.prisma = null as unknown as PrismaClient;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
}

/** A ready-for-payment session for one mug with EDGE10, at the faked now. */
async function sessionWithCode(email = "agent-buyer@example.com") {
  const session = await createSession(
    createSessionInputSchema.parse({
      line_items: [{ slug: "plain", quantity: 1 }],
      buyer: { email },
      fulfillment_address: {
        name: "Kunde Jensen",
        address_line1: "Testvej 12",
        postal_code: "1234",
        city: "Testby",
        country: "DK",
      },
      discount_code: "edge10",
    }),
  );
  expect(session.status).toBe("ready_for_payment");
  return session;
}

async function usageCount() {
  return (await state.prisma.discountCode.findUniqueOrThrow({ where: { code: "EDGE10" } })).usageCount;
}

async function errorOf(p: Promise<unknown>): Promise<{ code?: string; status?: number; message: string } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e as { code?: string; status?: number; message: string };
  }
}

const complete = (id: string) => completeAcpSession(id, { shared_payment_token: `spt_${id}` });

beforeEach(() => {
  process.env.ACP_PAYMENT_COMPLETION = "1";
  state.onCharge = null;
  state.refundsCreate.mockReset().mockResolvedValue({ id: "re_1" });
  state.paymentIntentsCreate.mockReset().mockImplementation(async (params: { metadata: { acpSessionId: string } }) => {
    const id = params.metadata.acpSessionId;
    if (state.onCharge) await state.onCharge(id);
    return { id: `pi_${id}`, status: "succeeded" };
  });
  // Only Date is faked: libSQL's own timers and I/O keep running.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(async () => {
  vi.useRealTimers();
  delete process.env.ACP_PAYMENT_COMPLETION;
  await closeShop();
});

describe.skipIf(!sqlite)("ACP /complete checks the session's discount code again", { timeout: 60_000 }, () => {
  it("control: a code still valid and unused completes with the discount, counted once", async () => {
    await freshShop({ validUntil: VALID_UNTIL, usageLimit: 1 });
    const session = await sessionWithCode();
    expect(session.totals.total_discount).toBe(TEN_PERCENT);
    vi.setSystemTime(VALID_UNTIL); // the very millisecond of validUntil is still valid
    const done = (await complete(session.id)) as { order: { id: string } };
    const order = await state.prisma.order.findUniqueOrThrow({ where: { id: done.order.id } });
    expect(order.discountDkk).toBe(TEN_PERCENT);
    expect(order.discountCode).toBe("EDGE10");
    expect(await usageCount()).toBe(1);
    expect(state.refundsCreate).not.toHaveBeenCalled();
  });

  it("a code that expired during the session is refused before anything is charged", async () => {
    await freshShop({ validUntil: VALID_UNTIL });
    const session = await sessionWithCode();
    expect(session.totals.total_discount).toBe(TEN_PERCENT);
    vi.setSystemTime(new Date(VALID_UNTIL.getTime() + 1)); // the session itself still has 20 minutes
    const err = await errorOf(complete(session.id));
    expect(err).toMatchObject({ code: "acp_discount_code_invalid", status: 409 });
    expect(err?.message).toMatch(/^The discount code has expired\. Nothing was charged\./);
    expect(state.paymentIntentsCreate).not.toHaveBeenCalled();
    expect(await state.prisma.order.count()).toBe(0);
    expect(await usageCount()).toBe(0);
    const row = await state.prisma.acpCheckoutSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.status).toBe("ready_for_payment");
  });

  it("the order's transaction refuses a code that has expired, even past the pre-charge check", async () => {
    await freshShop({ validUntil: VALID_UNTIL });
    const session = await sessionWithCode();
    vi.setSystemTime(new Date(VALID_UNTIL.getTime() + 1));
    const err = await errorOf(createOrderFromAcpSession({ sessionId: session.id, paymentIntentId: "pi_x" }));
    expect(err).toMatchObject({ code: "acp_discount_code_invalid", status: 409 });
    expect(err?.message).toMatch(/^The discount code has expired; payment refunded\./);
    expect(await state.prisma.order.count()).toBe(0);
    expect(await usageCount()).toBe(0);
    // The whole transaction rolled back: the stock is where it was.
    expect((await state.prisma.product.findUniqueOrThrow({ where: { id: "plain" } })).stock).toBe(5);
  });

  it("a code switched off during the session is refused before anything is charged", async () => {
    await freshShop({});
    const session = await sessionWithCode();
    expect(session.totals.total_discount).toBe(TEN_PERCENT);
    await state.prisma.discountCode.update({ where: { code: "EDGE10" }, data: { active: false } });
    const err = await errorOf(complete(session.id));
    expect(err).toMatchObject({ code: "acp_discount_code_invalid", status: 409 });
    expect(err?.message).toMatch(/^The discount code is not active\. Nothing was charged\./);
    expect(state.paymentIntentsCreate).not.toHaveBeenCalled();
    expect(await state.prisma.order.count()).toBe(0);
  });

  it("two sessions on a once-only code: the second is refused before it is charged", async () => {
    await freshShop({ usageLimit: 1 });
    const a = await sessionWithCode("a@example.com");
    const b = await sessionWithCode("b@example.com");
    expect(a.totals.total_discount).toBe(TEN_PERCENT);
    expect(b.totals.total_discount).toBe(TEN_PERCENT);
    await complete(a.id);
    const err = await errorOf(complete(b.id));
    expect(err).toMatchObject({ code: "acp_discount_code_invalid", status: 409 });
    expect(err?.message).toMatch(/^The discount code has been fully used\. Nothing was charged\./);
    expect(state.paymentIntentsCreate).toHaveBeenCalledTimes(1);
    expect(await state.prisma.order.count()).toBe(1);
    expect(await usageCount()).toBe(1);
  });

  it("two sessions racing for the last use: one order, the loser refunded, the code counted once", async () => {
    await freshShop({ usageLimit: 1 });
    const a = await sessionWithCode("a@example.com");
    const b = await sessionWithCode("b@example.com");
    // A passes its pre-charge check; while its charge is in flight, B completes
    // in full and takes the last use. A's order transaction must then refuse.
    state.onCharge = async (id) => {
      if (id !== a.id) return;
      state.onCharge = null;
      await complete(b.id);
    };
    const err = await errorOf(complete(a.id));
    expect(err).toMatchObject({ code: "acp_discount_code_invalid", status: 409 });
    expect(err?.message).toMatch(/^The discount code has been fully used; payment refunded\./);
    // A's charge is spent (refunded) under A's Stripe key: retrying A at a new
    // total would reuse that key, so the advice is a new session.
    expect(err?.message).toMatch(/Start a new checkout session/);
    expect(err?.message).not.toMatch(/complete it again/);
    expect(state.refundsCreate).toHaveBeenCalledTimes(1);
    expect(state.refundsCreate.mock.calls[0][0]).toMatchObject({ payment_intent: `pi_${a.id}` });
    expect(await state.prisma.order.count()).toBe(1);
    expect(await usageCount()).toBe(1);
    const rowA = await state.prisma.acpCheckoutSession.findUniqueOrThrow({ where: { id: a.id } });
    expect(rowA.status).toBe("ready_for_payment");
    expect(rowA.orderId).toBeNull();
  });

  it("the same session completed by a concurrent call between the session read and the code read returns that order", async () => {
    await freshShop({ usageLimit: 1 });
    const s = await sessionWithCode();
    const real = state.prisma;
    // The first read of the code waits while another /complete on this
    // session commits its order and the code's last use (one transaction).
    state.prisma = new Proxy(real, {
      get(target, prop) {
        if (prop !== "discountCode") return Reflect.get(target, prop);
        return {
          findUnique: async (args: Parameters<typeof real.discountCode.findUnique>[0]) => {
            state.prisma = real;
            await createOrderFromAcpSession({ sessionId: s.id, paymentIntentId: `pi_${s.id}` });
            return real.discountCode.findUnique(args);
          },
        };
      },
    });
    try {
      const done = (await complete(s.id)) as { order: { id: string } };
      const row = await real.acpCheckoutSession.findUniqueOrThrow({ where: { id: s.id } });
      expect(done.order.id).toBe(row.orderId);
    } finally {
      state.prisma = real;
    }
    expect(await state.prisma.order.count()).toBe(1);
    expect(await usageCount()).toBe(1);
    expect(state.refundsCreate).not.toHaveBeenCalled();
  });

  it("two /complete calls on the same session with a once-only code: both get the one order, nothing is refunded", async () => {
    await freshShop({ usageLimit: 1 });
    const s = await sessionWithCode();
    // The first call is charged and reads the session (no order yet). Just
    // before its order transaction starts, a second call on the SAME session
    // completes in full and takes the code's last use. The first call's
    // transaction must then lose the session claim and return that order, not
    // refuse the code: a refusal there refunds the PaymentIntent both calls
    // share (key acp_<sessionId>), which is the paid order's payment.
    const real = state.prisma;
    let second: { order: { id: string } } | null = null;
    state.prisma = new Proxy(real, {
      get(target, prop) {
        if (prop !== "$transaction") return Reflect.get(target, prop);
        return async (...args: unknown[]) => {
          state.prisma = real;
          second = (await complete(s.id)) as { order: { id: string } };
          return (real.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      },
    });
    let first: { order: { id: string } };
    try {
      first = (await complete(s.id)) as { order: { id: string } };
    } finally {
      state.prisma = real;
    }
    const row = await state.prisma.acpCheckoutSession.findUniqueOrThrow({ where: { id: s.id } });
    expect(second).not.toBeNull();
    expect(second!.order.id).toBe(row.orderId);
    expect(first.order.id).toBe(row.orderId);
    expect(row.status).toBe("completed");
    expect(state.refundsCreate).not.toHaveBeenCalled();
    expect(await state.prisma.order.count()).toBe(1);
    expect(await usageCount()).toBe(1);
  });

  it("the same race run as two truly concurrent calls: both succeed, nothing is refunded", async () => {
    await freshShop({ usageLimit: 1 });
    const s = await sessionWithCode();
    const results = await Promise.allSettled([complete(s.id), complete(s.id)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(state.refundsCreate).not.toHaveBeenCalled();
    expect(await state.prisma.order.count()).toBe(1);
    expect(await usageCount()).toBe(1);
  });

  it("a code the session did not apply (already expired) neither blocks the purchase nor counts a use", async () => {
    await freshShop({ validUntil: new Date(T0.getTime() - 1) });
    const session = await sessionWithCode();
    expect(session.totals.total_discount).toBe(0);
    const done = (await complete(session.id)) as { order: { id: string } };
    const order = await state.prisma.order.findUniqueOrThrow({ where: { id: done.order.id } });
    expect(order.discountDkk).toBe(0);
    expect(order.totalDkk).toBe(session.totals.amount_total);
    expect(await usageCount()).toBe(0);
  });
});

/**
 * ACP-DISCOUNT-FIXED-TEST — every case above uses a percent code. Both re-checks
 * read the stored row and narrow its `type` to "percent" | "fixed" before
 * validating it (`lib/acp/complete.ts`, `useAcpDiscount` in
 * `lib/orders/create-acp.ts`); a narrowing that kept only "percent" turned
 * every fixed-amount code into "Unknown discount code" and still passed them
 * all. These cases run a fixed-amount code through the same three steps.
 */
const FIXED = 2000; // 20 kr off, in øre like every price here

describe.skipIf(!sqlite)("ACP /complete re-checks a fixed-amount discount code too", { timeout: 60_000 }, () => {
  it("control: a valid fixed code completes with its amount off, counted once", async () => {
    await freshShop({ type: "fixed", value: FIXED, validUntil: VALID_UNTIL, usageLimit: 1 });
    const session = await sessionWithCode();
    expect(session.totals.total_discount).toBe(FIXED);
    vi.setSystemTime(VALID_UNTIL);
    const done = (await complete(session.id)) as { order: { id: string } };
    const order = await state.prisma.order.findUniqueOrThrow({ where: { id: done.order.id } });
    expect(order.discountDkk).toBe(FIXED);
    expect(order.discountCode).toBe("EDGE10");
    expect(await usageCount()).toBe(1);
    expect(state.paymentIntentsCreate).toHaveBeenCalledTimes(1);
    expect(state.refundsCreate).not.toHaveBeenCalled();
  });

  it("a fixed code that expired during the session is refused before anything is charged", async () => {
    await freshShop({ type: "fixed", value: FIXED, validUntil: VALID_UNTIL });
    const session = await sessionWithCode();
    expect(session.totals.total_discount).toBe(FIXED);
    vi.setSystemTime(new Date(VALID_UNTIL.getTime() + 1));
    const err = await errorOf(complete(session.id));
    expect(err).toMatchObject({ code: "acp_discount_code_invalid", status: 409 });
    expect(err?.message).toMatch(/^The discount code has expired\. Nothing was charged\./);
    expect(state.paymentIntentsCreate).not.toHaveBeenCalled();
    expect(await usageCount()).toBe(0);
  });

  it("the order's transaction counts a valid fixed code once and refuses an expired one", async () => {
    await freshShop({ type: "fixed", value: FIXED, validUntil: VALID_UNTIL, usageLimit: 2 });
    const first = await sessionWithCode();
    const second = await sessionWithCode("second-buyer@example.com");
    await createOrderFromAcpSession({ sessionId: first.id, paymentIntentId: "pi_first" });
    const placed = await state.prisma.order.findFirstOrThrow();
    expect(placed.discountDkk).toBe(FIXED);
    expect(await usageCount()).toBe(1);
    vi.setSystemTime(new Date(VALID_UNTIL.getTime() + 1));
    const err = await errorOf(createOrderFromAcpSession({ sessionId: second.id, paymentIntentId: "pi_second" }));
    expect(err).toMatchObject({ code: "acp_discount_code_invalid", status: 409 });
    expect(err?.message).toMatch(/^The discount code has expired; payment refunded\./);
    expect(await usageCount()).toBe(1);
    // The refused order rolled back: only the first one exists.
    expect(await state.prisma.order.count()).toBe(1);
  });
});
