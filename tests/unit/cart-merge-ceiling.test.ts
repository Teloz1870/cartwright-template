import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CART-MERGE-CEILING — signing in merges the guest cart into the account cart,
 * and no merged line may end above MAX_CART_LINE_QUANTITY (999).
 *
 * Measured before the fix: `mergeGuestCartIntoUser` (lib/cart.ts) added the
 * guest quantity with a plain `increment` on both branches (variant upsert,
 * non-variant update), so 600 in the guest cart + 600 in the account cart
 * became one 1,200 line that checkout then refused (QUANTITY_LIMIT). The REAL
 * lib/cart runs here; only the database and the request are stand-ins. The
 * stand-in honours `quantity: { lte, gt, lt }` the way SQLite would, so a
 * ceiling that is not in the UPDATE shows up as a wrong quantity.
 */

type Line = { id: string; cartId: string; productId: string; variantId: string | null; quantity: number };

const GUEST = "cart-guest";
const USER = "cart-user";

const db = vi.hoisted(() => ({
  lines: [] as Line[],
  carts: [] as string[],
  nextLine: 1,
  /** Runs once after the next `updateMany` that matched nothing (a concurrent edit). */
  afterMiss: null as null | (() => void),
  failUpdateMany: false,
}));

vi.mock("@/lib/db", () => {
  type Cond = { lte?: number; gt?: number; lt?: number };
  const matches = (q: number, c?: Cond) =>
    !c ||
    ((c.lte === undefined || q <= c.lte) && (c.gt === undefined || q > c.gt) && (c.lt === undefined || q < c.lt));
  const find = (k: { cartId: string; productId: string; variantId: string | null }) =>
    db.lines.find((l) => l.cartId === k.cartId && l.productId === k.productId && l.variantId === k.variantId);
  const cartItem = {
    findFirst: async ({ where }: { where: { cartId: string; productId: string; variantId: null } }) =>
      find({ ...where, variantId: null }) ?? null,
    findUnique: async ({
      where,
    }: {
      where: { id?: string; cartId_productId_variantId?: { cartId: string; productId: string; variantId: string } };
    }) => (where.id ? db.lines.find((l) => l.id === where.id) : find(where.cartId_productId_variantId!)) ?? null,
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
      where: { id: string; quantity?: Cond };
      data: { quantity: number | { increment: number } };
    }) => {
      if (db.failUpdateMany) throw new Error("database unavailable");
      const line = db.lines.find((l) => l.id === where.id);
      if (!line || !matches(line.quantity, where.quantity)) {
        const hook = db.afterMiss;
        db.afterMiss = null;
        hook?.();
        return { count: 0 };
      }
      line.quantity = typeof data.quantity === "number" ? data.quantity : line.quantity + data.quantity.increment;
      return { count: 1 };
    },
    deleteMany: async ({ where }: { where: { cartId: string; id?: { in: string[] } } }) => {
      db.lines = db.lines.filter((l) => l.cartId !== where.cartId || (where.id !== undefined && !where.id.in.includes(l.id)));
    },
  };
  return {
    prisma: {
      cart: {
        findUnique: async () =>
          db.carts.includes(GUEST)
            ? { id: GUEST, sessionId: "sess-1", userId: null, items: db.lines.filter((l) => l.cartId === GUEST) }
            : null,
        findFirst: async () => (db.carts.includes(USER) ? { id: USER, sessionId: null, userId: "user-1" } : null),
        create: async () => {
          db.carts.push(USER);
          return { id: USER, sessionId: null, userId: "user-1" };
        },
        delete: async ({ where }: { where: { id: string } }) => {
          db.carts = db.carts.filter((c) => c !== where.id);
        },
      },
      cartItem,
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

const { mergeGuestCartIntoUser } = await import("@/lib/cart");

const P = "prod-board";
const V = "var-grey";

function line(cartId: string, quantity: number, variantId: string | null = null) {
  db.lines.push({ id: `line-${db.nextLine++}`, cartId, productId: P, variantId, quantity });
}
const userQuantities = () => db.lines.filter((l) => l.cartId === USER).map((l) => l.quantity);
const guestQuantities = () => db.lines.filter((l) => l.cartId === GUEST).map((l) => l.quantity);
/** Every guest line reached the account cart, so the guest cart row and its lines are gone. */
function expectGuestCartCleared() {
  expect(db.carts).not.toContain(GUEST);
  expect(guestQuantities()).toEqual([]);
}

beforeEach(() => {
  db.lines = [];
  db.carts = [GUEST, USER];
  db.nextLine = 1;
  db.afterMiss = null;
  db.failUpdateMany = false;
});

describe.each([
  ["a line without a variant", null],
  ["a variant line", V],
] as const)("merging the guest cart at sign-in — %s (CART-MERGE-CEILING)", (_label, variantId) => {
  it("600 + 600 fills the account line to 999, not 1,200", async () => {
    line(USER, 600, variantId);
    line(GUEST, 600, variantId);
    await mergeGuestCartIntoUser("user-1");
    expect(userQuantities()).toEqual([999]);
    expectGuestCartCleared();
  });

  it("998 + 5 fills the account line to 999", async () => {
    line(USER, 998, variantId);
    line(GUEST, 5, variantId);
    await mergeGuestCartIntoUser("user-1");
    expect(userQuantities()).toEqual([999]);
    expectGuestCartCleared();
  });

  it("3 + 4 is 7, as before", async () => {
    line(USER, 3, variantId);
    line(GUEST, 4, variantId);
    await mergeGuestCartIntoUser("user-1");
    expect(userQuantities()).toEqual([7]);
    expectGuestCartCleared();
  });

  it("a guest-only line at 999 arrives as 999", async () => {
    line(GUEST, 999, variantId);
    await mergeGuestCartIntoUser("user-1");
    expect(userQuantities()).toEqual([999]);
    expectGuestCartCleared();
  });

  it("a guest line that raced past the ceiling arrives capped at 999", async () => {
    line(GUEST, 1200, variantId);
    await mergeGuestCartIntoUser("user-1");
    expect(userQuantities()).toEqual([999]);
    expectGuestCartCleared();
  });

  it("an account line already at 999 stays 999", async () => {
    line(USER, 999, variantId);
    line(GUEST, 5, variantId);
    await mergeGuestCartIntoUser("user-1");
    expect(userQuantities()).toEqual([999]);
    expectGuestCartCleared();
  });

  it("an account line already above 999 is never lowered by the merge", async () => {
    line(USER, 1200, variantId);
    line(GUEST, 5, variantId);
    await mergeGuestCartIntoUser("user-1");
    expect(userQuantities()).toEqual([1200]);
    expectGuestCartCleared();
  });

  it("a line that shrank between the two writes is merged by its new quantity, not filled to 999", async () => {
    line(USER, 600, variantId);
    line(GUEST, 600, variantId);
    // The customer lowers the line to 5 in another tab while the merge runs.
    db.afterMiss = () => {
      db.lines.find((l) => l.cartId === USER)!.quantity = 5;
    };
    await mergeGuestCartIntoUser("user-1");
    expect(userQuantities()).toEqual([605]);
    expectGuestCartCleared();
  });

  // CART-MERGE-CEILING-RETRY-LOSS: the merge must never delete a guest line
  // whose quantity did not reach the account cart.
  it("a line that keeps changing under both attempts keeps its guest line for the next sign-in", async () => {
    line(USER, 600, variantId);
    line(GUEST, 600, variantId);
    // Another tab flips the account line 600 → 5 → 600 → … after every miss,
    // so neither conditional write ever matches.
    const flip = () => {
      const account = db.lines.find((l) => l.cartId === USER)!;
      account.quantity = account.quantity === 600 ? 5 : 600;
      db.afterMiss = flip;
    };
    db.afterMiss = flip;
    await mergeGuestCartIntoUser("user-1");
    db.afterMiss = null;
    expect(db.carts).toContain(GUEST);
    expect(guestQuantities()).toEqual([600]);
    expect(userQuantities()).toEqual([600]);
  });

  it("a line removed from the account cart mid-merge keeps its guest line", async () => {
    line(USER, 600, variantId);
    line(GUEST, 600, variantId);
    db.afterMiss = () => {
      db.lines = db.lines.filter((l) => l.cartId !== USER);
    };
    await mergeGuestCartIntoUser("user-1");
    expect(db.carts).toContain(GUEST);
    expect(guestQuantities()).toEqual([600]);
  });

  it("only the guest lines that reached the account cart are removed", async () => {
    db.lines.push({ id: `line-${db.nextLine++}`, cartId: GUEST, productId: "prod-other", variantId, quantity: 2 });
    line(USER, 600, variantId);
    line(GUEST, 600, variantId);
    const flip = () => {
      const account = db.lines.find((l) => l.cartId === USER && l.productId === P)!;
      account.quantity = account.quantity === 600 ? 5 : 600;
      db.afterMiss = flip;
    };
    db.afterMiss = flip;
    await mergeGuestCartIntoUser("user-1");
    db.afterMiss = null;
    expect(db.carts).toContain(GUEST);
    expect(db.lines.filter((l) => l.cartId === GUEST).map((l) => [l.productId, l.quantity])).toEqual([[P, 600]]);
    expect(db.lines.filter((l) => l.cartId === USER && l.productId === "prod-other").map((l) => l.quantity)).toEqual([
      2,
    ]);
  });
});

describe("the guest cart outlives a failed merge", () => {
  it("keeps the guest lines when writing the account line fails", async () => {
    line(USER, 600);
    line(GUEST, 600);
    db.failUpdateMany = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(mergeGuestCartIntoUser("user-1")).resolves.toBeUndefined();
    expect(db.carts).toContain(GUEST);
    expect(db.lines.filter((l) => l.cartId === GUEST).map((l) => l.quantity)).toEqual([600]);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("removes the guest cart once the merge has written", async () => {
    line(GUEST, 4);
    await mergeGuestCartIntoUser("user-1");
    expect(db.carts).not.toContain(GUEST);
    expect(userQuantities()).toEqual([4]);
  });
});
