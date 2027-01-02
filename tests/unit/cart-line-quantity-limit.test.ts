import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * UNPAID-ORDER-HOLD-a — one cart line holds at most MAX_CART_LINE_QUANTITY.
 *
 * Measured before the fix: `addItem` incremented a line by whatever it was
 * given and `updateItemQuantity` wrote any positive number (lib/cart.ts), so a
 * line's only ceiling was the stock — and a Stripe-mode order takes that stock
 * while it is still unpaid. The REAL lib/cart and cart actions run here; only
 * the database and the request are stand-ins. The stand-in honours the
 * `quantity: { lte }` condition the way SQLite would, so a ceiling that is not
 * in the UPDATE shows up as a wrong quantity, not as a missing mock call.
 */

type Line = { id: string; cartId: string; productId: string; variantId: string | null; quantity: number };

const db = vi.hoisted(() => ({
  lines: [] as Line[],
  nextLine: 1,
}));

const PRODUCT = {
  id: "prod-board",
  slug: "fence-board",
  name: "Fence Board",
  priceDkk: 4900,
  stock: 100_000,
  status: "active",
  deletedAt: null,
  images: "[]",
  permalink: null,
  weightGram: null,
};
const VARIANT = { id: "var-grey", productId: PRODUCT.id, sku: "FB-GREY", priceDkk: 4900, stock: 100_000, attributes: {} };

vi.mock("@/lib/db", () => {
  const find = (k: { cartId: string; productId: string; variantId: string | null }) =>
    db.lines.find((l) => l.cartId === k.cartId && l.productId === k.productId && l.variantId === k.variantId);
  const cartItem = {
    findFirst: async ({ where }: { where: { cartId: string; productId: string; variantId: null } }) =>
      find({ ...where, variantId: null }) ?? null,
    findUnique: async ({
      where,
    }: {
      where: { id?: string; cartId_productId_variantId?: { cartId: string; productId: string; variantId: string } };
    }) =>
      (where.id
        ? db.lines.find((l) => l.id === where.id)
        : find(where.cartId_productId_variantId!)) ?? null,
    create: async ({ data }: { data: Omit<Line, "id" | "variantId"> & { variantId?: string } }) => {
      const line = { id: `line-${db.nextLine++}`, variantId: null, ...data };
      db.lines.push(line);
      return line;
    },
    upsert: async ({
      where,
      create,
      update,
    }: {
      where: { cartId_productId_variantId: { cartId: string; productId: string; variantId: string } };
      create: Omit<Line, "id">;
      update: { quantity: { increment: number } };
    }) => {
      const line = find(where.cartId_productId_variantId);
      if (line) {
        line.quantity += update.quantity.increment;
        return line;
      }
      const created = { id: `line-${db.nextLine++}`, ...create };
      db.lines.push(created);
      return created;
    },
    update: async ({ where, data }: { where: { id: string }; data: { quantity: number | { increment: number } } }) => {
      const line = db.lines.find((l) => l.id === where.id)!;
      line.quantity = typeof data.quantity === "number" ? data.quantity : line.quantity + data.quantity.increment;
      return line;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; quantity?: { lte: number } };
      data: { quantity: { increment: number } };
    }) => {
      const line = db.lines.find((l) => l.id === where.id);
      if (!line || (where.quantity && !(line.quantity <= where.quantity.lte))) return { count: 0 };
      line.quantity += data.quantity.increment;
      return { count: 1 };
    },
    delete: async ({ where }: { where: { id: string } }) => {
      db.lines = db.lines.filter((l) => l.id !== where.id);
    },
  };
  const joined = () =>
    db.lines.map((l) => ({ ...l, product: PRODUCT, variant: l.variantId ? VARIANT : null }));
  return {
    prisma: {
      product: { findFirst: async ({ where }: { where: { id: string } }) => (where.id === PRODUCT.id ? { id: PRODUCT.id } : null) },
      productVariant: {
        findUnique: async ({ where }: { where: { id: string } }) => (where.id === VARIANT.id ? VARIANT : null),
      },
      cart: {
        findUnique: async () => ({ id: "cart-1", sessionId: "sess-1", userId: null, items: joined() }),
        findFirst: async () => null,
      },
      cartItem,
      shippingZone: { findMany: async () => [] },
    },
  };
});

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "cart_session" ? { value: "sess-1" } : undefined),
    set: vi.fn(),
  }),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next-intl/server", () => ({ getLocale: async () => "en" }));
vi.mock("@/lib/currency-server", () => ({ getCheckoutCurrency: async () => undefined }));

const { addItem, updateItemQuantity, CartQuantityLimitError } = await import("@/lib/cart");
const { addToCartAction, updateCartItemAction } = await import("@/app/[locale]/cart/actions");
const { MAX_CART_LINE_QUANTITY } = await import("@/lib/cart-limits");

const quantityOf = () => db.lines.map((l) => l.quantity);

beforeEach(() => {
  db.lines = [];
  db.nextLine = 1;
});

describe("one cart line holds at most MAX_CART_LINE_QUANTITY (UNPAID-ORDER-HOLD-a)", () => {
  it("is 999", () => {
    expect(MAX_CART_LINE_QUANTITY).toBe(999);
  });

  it("adds up to the ceiling in one go, refuses one more without writing", async () => {
    await addItem(PRODUCT.id, MAX_CART_LINE_QUANTITY);
    expect(quantityOf()).toEqual([999]);
    await expect(addItem(PRODUCT.id, 1)).rejects.toBeInstanceOf(CartQuantityLimitError);
    expect(quantityOf()).toEqual([999]);
  });

  it("refuses a first add above the ceiling and creates no line", async () => {
    await expect(addItem(PRODUCT.id, MAX_CART_LINE_QUANTITY + 1)).rejects.toBeInstanceOf(
      CartQuantityLimitError,
    );
    expect(db.lines).toEqual([]);
  });

  it("refuses an add that would carry an existing line past the ceiling, and keeps the line as it was", async () => {
    await addItem(PRODUCT.id, 990);
    await expect(addItem(PRODUCT.id, 10)).rejects.toBeInstanceOf(CartQuantityLimitError);
    expect(quantityOf()).toEqual([990]);
    await addItem(PRODUCT.id, 9);
    expect(quantityOf()).toEqual([999]);
  });

  it("holds a variant line to the same ceiling", async () => {
    await addItem(PRODUCT.id, 999, VARIANT.id);
    await expect(addItem(PRODUCT.id, 1, VARIANT.id)).rejects.toBeInstanceOf(CartQuantityLimitError);
    expect(quantityOf()).toEqual([999]);
  });

  it("refuses to set a line above the ceiling", async () => {
    await addItem(PRODUCT.id, 5);
    const id = db.lines[0]!.id;
    await expect(updateItemQuantity(id, MAX_CART_LINE_QUANTITY + 1)).rejects.toBeInstanceOf(
      CartQuantityLimitError,
    );
    expect(quantityOf()).toEqual([5]);
    await updateItemQuantity(id, MAX_CART_LINE_QUANTITY);
    expect(quantityOf()).toEqual([999]);
  });

  it("the add action answers quantity_limit, a domain answer the add button can show", async () => {
    await addItem(PRODUCT.id, 999);
    const res = await addToCartAction(PRODUCT.id, null, 1);
    expect(res).toMatchObject({ ok: false, code: "quantity_limit" });
    expect(quantityOf()).toEqual([999]);
  });

  it("the update action refuses above the ceiling as invalid input, before anything is written", async () => {
    await addItem(PRODUCT.id, 5);
    const res = await updateCartItemAction(db.lines[0]!.id, MAX_CART_LINE_QUANTITY + 1);
    expect(res).toMatchObject({ ok: false, code: "invalid_input" });
    expect(quantityOf()).toEqual([5]);
  });

  it("the update action still lets the storefront step above 99 (bulk lines)", async () => {
    await addItem(PRODUCT.id, 99);
    const res = await updateCartItemAction(db.lines[0]!.id, 100);
    expect(res.ok).toBe(true);
    expect(quantityOf()).toEqual([100]);
  });
});
