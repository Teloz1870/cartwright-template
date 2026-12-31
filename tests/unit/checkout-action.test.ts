import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getCartSessionId: vi.fn(),
  createOrder: vi.fn(),
  headers: new Headers(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/cart", () => ({ getCartSessionId: mocks.getCartSessionId }));
vi.mock("@/lib/orders/create", () => ({ createOrder: mocks.createOrder }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => mocks.headers }));

import { placeOrder } from "@/app/[locale]/checkout/actions";
import { revalidatePath } from "next/cache";
import { placeOrderPerIpLimiter } from "@/lib/rate-limit";

function makeFormData(overrides: Record<string, string> = {}) {
  const fd = new FormData();
  const defaults = {
    shippingName: "Test Testesen",
    email: "test@example.com",
    shippingAddress: "Testvej 1",
    shippingZip: "1000",
    shippingCity: "København",
    discountCode: "",
  };
  for (const [k, v] of Object.entries({ ...defaults, ...overrides })) {
    fd.append(k, v);
  }
  return fd;
}

describe("placeOrder", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    placeOrderPerIpLimiter.reset();
    mocks.headers = new Headers();
    mocks.auth.mockResolvedValue(null);
    mocks.getCartSessionId.mockResolvedValue("sess_abc");
  });

  it("returnerer mock-mode når createOrder ikke leverer Stripe-felter", async () => {
    mocks.createOrder.mockResolvedValue({
      ok: true,
      orderId: "ord_1",
      totalDkk: 999,
      paymentMode: "mock",
    });
    const res = await placeOrder(makeFormData());
    expect(res).toEqual({ ok: true, mode: "mock", orderId: "ord_1" });
  });

  it("returnerer stripe-mode når createOrder leverer clientSecret", async () => {
    mocks.createOrder.mockResolvedValue({
      ok: true,
      orderId: "ord_2",
      totalDkk: 999,
      paymentMode: "stripe",
      paymentIntentClientSecret: "pi_123_secret_xyz",
      publishableKey: "pk_test_abc",
    });
    const res = await placeOrder(makeFormData());
    expect(res).toEqual({
      ok: true,
      mode: "stripe",
      orderId: "ord_2",
      clientSecret: "pi_123_secret_xyz",
      publishableKey: "pk_test_abc",
      totalDkk: 999,
    });
  });

  it("returnerer ok:false ved validation-fejl", async () => {
    const res = await placeOrder(makeFormData({ email: "ikke-en-email" }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBeTypeOf("string");
    expect(mocks.createOrder).not.toHaveBeenCalled();
  });

  it("returnerer ok:false når createOrder fejler", async () => {
    mocks.createOrder.mockResolvedValue({
      ok: false,
      error: "Lager tomt",
      code: "OUT_OF_STOCK",
    });
    const res = await placeOrder(makeFormData());
    // placeOrder now passes createOrder's language-neutral `code` through so
    // the client can render a localized message; `error` stays English.
    expect(res).toEqual({ ok: false, error: "Lager tomt", code: "OUT_OF_STOCK" });
    // Nothing changed in the cart, so nothing is revalidated.
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("passes the names of withdrawn lines through, so the form can say which (CART-DELETED-PRODUCT)", async () => {
    mocks.createOrder.mockResolvedValue({
      ok: false,
      error: "No longer available, so removed from your cart: Withdrawn Mug. Review your order and place it again.",
      code: "PRODUCT_UNAVAILABLE",
      unavailableItems: ["Withdrawn Mug"],
      cartEmpty: true,
    });
    const res = await placeOrder(makeFormData());
    expect(res).toMatchObject({
      ok: false,
      code: "PRODUCT_UNAVAILABLE",
      unavailableItems: ["Withdrawn Mug"],
      // R1: the form needs it to keep the explanation when nothing is left.
      cartEmpty: true,
    });
  });

  it("revalidates what the cart actions revalidate once createOrder has emptied lines (CART-DELETED-PRODUCT R1)", async () => {
    mocks.createOrder.mockResolvedValue({
      ok: false,
      error: "No longer available, so removed from your cart: Withdrawn Mug. Review your order and place it again.",
      code: "PRODUCT_UNAVAILABLE",
      unavailableItems: ["Withdrawn Mug"],
      cartEmpty: false,
    });
    await placeOrder(makeFormData());
    // The same pair addToCartAction/removeCartItemAction call after a change.
    expect(revalidatePath).toHaveBeenCalledWith("/cart");
    expect(revalidatePath).toHaveBeenCalledWith("/", "layout");
  });

  describe("rate limit per client address (UNPAID-ORDER-HOLD-a)", () => {
    const placed = { ok: true, orderId: "ord_rl", totalDkk: 100, paymentMode: "mock" } as const;

    function onVercelFrom(ip: string) {
      vi.stubEnv("VERCEL", "1");
      mocks.headers = new Headers({ "x-vercel-forwarded-for": ip });
    }

    it("a known client places 5 orders in a row, the 6th is refused before createOrder", async () => {
      onVercelFrom("203.0.113.7");
      mocks.createOrder.mockResolvedValue(placed);
      for (let i = 0; i < 5; i++) {
        expect((await placeOrder(makeFormData())).ok).toBe(true);
      }
      const refused = await placeOrder(makeFormData());
      expect(refused).toMatchObject({ ok: false, code: "RATE_LIMITED" });
      // Nothing was created for the refused attempt: no order, no stock taken.
      expect(mocks.createOrder).toHaveBeenCalledTimes(5);
    });

    it("another address keeps its own budget", async () => {
      onVercelFrom("203.0.113.7");
      mocks.createOrder.mockResolvedValue(placed);
      for (let i = 0; i < 6; i++) await placeOrder(makeFormData());
      onVercelFrom("198.51.100.4");
      expect((await placeOrder(makeFormData())).ok).toBe(true);
    });

    it("the limit reads the address the platform set, not a header the client sent", async () => {
      vi.stubEnv("VERCEL", "1");
      mocks.createOrder.mockResolvedValue(placed);
      for (let i = 0; i < 6; i++) {
        // A fresh X-Forwarded-For per request, the same Vercel address.
        mocks.headers = new Headers({
          "x-vercel-forwarded-for": "203.0.113.7",
          "x-forwarded-for": `10.0.0.${i}`,
        });
        await placeOrder(makeFormData());
      }
      expect(mocks.createOrder).toHaveBeenCalledTimes(5);
    });

    it("an unknown client (self-hosted, no trusted proxy) is not limited: one shared bucket would stop every customer", async () => {
      vi.stubEnv("VERCEL", "");
      vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");
      mocks.headers = new Headers({ "x-forwarded-for": "203.0.113.7" });
      mocks.createOrder.mockResolvedValue(placed);
      for (let i = 0; i < 8; i++) {
        expect((await placeOrder(makeFormData())).ok).toBe(true);
      }
      expect(mocks.createOrder).toHaveBeenCalledTimes(8);
    });

    it("a form that fails validation costs the client nothing", async () => {
      onVercelFrom("203.0.113.7");
      mocks.createOrder.mockResolvedValue(placed);
      for (let i = 0; i < 8; i++) await placeOrder(makeFormData({ email: "not-an-email" }));
      expect((await placeOrder(makeFormData())).ok).toBe(true);
    });
  });
});
