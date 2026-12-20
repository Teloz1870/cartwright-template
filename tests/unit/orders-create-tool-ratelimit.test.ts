import { beforeEach, describe, expect, it, vi } from "vitest";

// ORDERS-CREATE-TOOL-RATELIMIT: `orders.create` (the shop's AI chat and voice
// assistant) creates the same unpaid, stock-holding order as the checkout form,
// so it must draw on the same per-client limiter with the same rule.

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getCartSessionId: vi.fn(),
  createOrder: vi.fn(),
  headers: new Headers(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/cart", () => ({ getCartSessionId: mocks.getCartSessionId }));
vi.mock("@/lib/orders/create", () => ({ createOrder: mocks.createOrder }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => mocks.headers }));

import { createOrderTool } from "@/lib/tools/customer";
import { placeOrder } from "@/app/[locale]/checkout/actions";
import { placeOrderPerIpLimiter } from "@/lib/rate-limit";

const IP = "203.0.113.7";
const placed = { ok: true, orderId: "ord_rl", totalDkk: 100, paymentMode: "mock" } as const;

const toolArgs = {
  shippingName: "Test Testesen",
  email: "test@example.com",
  shippingAddress: "Testvej 1",
  shippingZip: "1000",
  shippingCity: "København",
  rememberAddress: false,
};

function callTool(ip: string | null | undefined) {
  return createOrderTool.handler(createOrderTool.input.parse(toolArgs), {
    actor: "storefront-chat:sess_rl",
    ip,
  });
}

function formData() {
  const fd = new FormData();
  for (const [k, v] of Object.entries({
    shippingName: "Test Testesen",
    email: "test@example.com",
    shippingAddress: "Testvej 1",
    shippingZip: "1000",
    shippingCity: "København",
    discountCode: "",
  })) {
    fd.append(k, v);
  }
  return fd;
}

describe("orders.create — the checkout's per-client order limit", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    placeOrderPerIpLimiter.reset();
    mocks.headers = new Headers();
    mocks.auth.mockResolvedValue(null);
    mocks.getCartSessionId.mockResolvedValue("sess_rl");
    mocks.createOrder.mockResolvedValue(placed);
  });

  it("a known client places 5 orders through the tool, the 6th is refused before createOrder", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await callTool(IP);
      expect(res).toMatchObject({ ok: true, orderId: "ord_rl" });
    }
    expect(mocks.createOrder).toHaveBeenCalledTimes(5);

    const refused = await callTool(IP);
    expect(refused).toMatchObject({ ok: false, code: "RATE_LIMITED" });
    if (!refused.ok) {
      expect(refused.error).toMatch(/Try again in \d+ seconds\./);
    }
    // A refused attempt never reached createOrder, so it took no stock.
    expect(mocks.createOrder).toHaveBeenCalledTimes(5);
    // The refusal is a shape the tool's published output schema accepts.
    expect(createOrderTool.output.safeParse(refused).success).toBe(true);
  });

  it("another client keeps its own bucket", async () => {
    for (let i = 0; i < 6; i++) await callTool(IP);
    const other = await callTool("198.51.100.4");
    expect(other).toMatchObject({ ok: true });
  });

  it("an unidentified client (ip null, undefined or 'unknown') is never limited — no one shared bucket", async () => {
    for (const ip of [null, undefined, "unknown"] as const) {
      for (let i = 0; i < 8; i++) {
        const res = await callTool(ip);
        expect(res).toMatchObject({ ok: true });
      }
    }
    expect(mocks.createOrder).toHaveBeenCalledTimes(24);
    // And none of those calls drew on a bucket a known client would then hit.
    expect(placeOrderPerIpLimiter.check(IP).allowed).toBe(true);
  });

  describe("one bucket with the checkout form", () => {
    beforeEach(() => {
      // placeOrder reads trustedClientIp: on Vercel, the forwarded address.
      vi.stubEnv("VERCEL", "1");
      mocks.headers = new Headers({ "x-vercel-forwarded-for": IP });
    });

    it("3 orders in the form, then the tool places 2 and the 3rd is refused", async () => {
      for (let i = 0; i < 3; i++) {
        expect(await placeOrder(formData())).toMatchObject({ ok: true });
      }
      expect(await callTool(IP)).toMatchObject({ ok: true });
      expect(await callTool(IP)).toMatchObject({ ok: true });
      expect(await callTool(IP)).toMatchObject({ ok: false, code: "RATE_LIMITED" });
      expect(mocks.createOrder).toHaveBeenCalledTimes(5);
    });

    it("5 orders through the tool, then the form refuses the next one", async () => {
      for (let i = 0; i < 5; i++) {
        expect(await callTool(IP)).toMatchObject({ ok: true });
      }
      expect(await placeOrder(formData())).toMatchObject({ ok: false, code: "RATE_LIMITED" });
      expect(mocks.createOrder).toHaveBeenCalledTimes(5);
    });
  });
});
