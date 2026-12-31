import "server-only";

import { cookies } from "next/headers";
import { prisma } from "@/lib/db";
import { auth } from "@/lib/auth";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import { MAX_CART_LINE_QUANTITY } from "@/lib/cart-limits";

// SINGLE SOURCE OF TRUTH for cart-session cookie. Phase 4 bug-fix: før
// hed denne "kurv_session" mens chat-route læste/skrev "cart_session" →
// AI bekræftede ordrer fra én session-id mens server læste kurv fra anden.
// LEGACY_COOKIE_NAME læses som fallback for kunder der havde cookie sat
// før migrationen — efter første request migreres de til cart_session.
export const COOKIE_NAME = "cart_session";
const LEGACY_COOKIE_NAME = "kurv_session";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days in seconds

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

/**
 * Read-only: returns the current session id from the cookie, or null if absent.
 * Læser cart_session først, fallback til legacy kurv_session.
 */
export async function getCartSessionId(): Promise<string | null> {
  const cookieStore = await cookies();
  return (
    cookieStore.get(COOKIE_NAME)?.value ??
    cookieStore.get(LEGACY_COOKIE_NAME)?.value ??
    null
  );
}

// ---------------------------------------------------------------------------
// Cart accessors
// ---------------------------------------------------------------------------

/**
 * CART-DELETED-PRODUCT: a line whose product the shop has deleted (soft
 * delete, `deletedAt` set) no longer belongs to the cart a customer sees, and
 * CART-DRAFT-FILTER: nor does one whose product is a draft — the same live
 * rule as the catalogue (LIVE_PRODUCT_WHERE), read off the loaded row.
 * `items` holds the live lines only — the cart page, the checkout summary, the
 * header count and every agent cart summary read it, so a withdrawn product
 * drops out of every total at once. The withdrawn lines stay in the database
 * (an `audit.revert` can restore the product) and are handed over as
 * `unavailableItems`, which `createOrder` refuses by name and then clears.
 * Split in code rather than in the query so one read serves both halves.
 */
function splitUnavailable<I extends { product: { status: string; deletedAt: Date | null } }>(
  items: I[],
) {
  const live = ({ product: p }: I) =>
    p.status === LIVE_PRODUCT_WHERE.status && p.deletedAt === LIVE_PRODUCT_WHERE.deletedAt;
  return {
    items: items.filter(live),
    unavailableItems: items.filter((i) => !live(i)),
  };
}

/**
 * Read-only: returns the cart (with items + products) for the current user
 * (if logged in) or the current session cookie (guest fallback), or null if
 * there is no cart.
 * Never sets a cookie or creates a row.
 */
export async function getCart() {
  const session = await auth();
  const userId = session?.user?.id;

  if (userId) {
    // Logged-in user: look up by userId (no @unique — use findFirst).
    const cart = await prisma.cart.findFirst({
      where: { userId },
      include: {
        items: {
          orderBy: { id: "asc" },
          include: { product: true, variant: true },
        },
      },
    });
    return cart ? { ...cart, ...splitUnavailable(cart.items) } : null;
  }

  // Guest fallback: use the session cookie.
  const sessionId = await getCartSessionId();
  if (!sessionId) return null;

  const cart = await prisma.cart.findUnique({
    where: { sessionId },
    include: {
      items: {
        orderBy: { id: "asc" },
        include: { product: true, variant: true },
      },
    },
  });

  return cart ? { ...cart, ...splitUnavailable(cart.items) } : null;
}

/**
 * Read-write: ensures a Cart row exists for the current user (if logged in)
 * or the current session cookie (guest fallback).
 * Sets the cookie (requires Server Action / Route Handler context) when
 * no guest session exists yet.
 * Returns the cart with items + products.
 */
export async function getOrCreateCart() {
  const session = await auth();
  const userId = session?.user?.id;

  if (userId) {
    // Logged-in user: find or create a cart keyed on userId.
    let cart = await prisma.cart.findFirst({
      where: { userId },
      include: {
        items: {
          orderBy: { id: "asc" },
          include: { product: true, variant: true },
        },
      },
    });

    if (!cart) {
      cart = await prisma.cart.create({
        data: { userId },
        include: {
          items: {
            orderBy: { id: "asc" },
            include: { product: true, variant: true },
          },
        },
      });
    }

    return { ...cart, ...splitUnavailable(cart.items) };
  }

  // Guest fallback: use the session cookie. Læs cart_session FØRST, fall
  // tilbage til legacy kurv_session. Hvis kun legacy findes → migrér ved
  // også at sætte cart_session (begge eksisterer indtil legacy expirer).
  const cookieStore = await cookies();
  let sessionId = cookieStore.get(COOKIE_NAME)?.value;
  const legacySessionId = cookieStore.get(LEGACY_COOKIE_NAME)?.value;

  if (!sessionId && legacySessionId) {
    // Legacy migration: brug legacy-værdien, men set også cart_session så
    // chat-route + nye writes kan finde den. Legacy-cookien expirer naturligt.
    sessionId = legacySessionId;
    cookieStore.set(COOKIE_NAME, sessionId, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: COOKIE_MAX_AGE,
    });
  } else if (!sessionId) {
    // No cookie at all — generate a new session id and set the cookie.
    sessionId = crypto.randomUUID();
    cookieStore.set(COOKIE_NAME, sessionId, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: COOKIE_MAX_AGE,
    });
  }

  // Try to find an existing cart for this session.
  let cart = await prisma.cart.findUnique({
    where: { sessionId },
    include: {
      items: {
        orderBy: { id: "asc" },
        include: { product: true, variant: true },
      },
    },
  });

  if (!cart) {
    // Edge case: cookie present but no row (e.g. DB was wiped). Create the row.
    cart = await prisma.cart.create({
      data: { sessionId },
      include: {
        items: {
          orderBy: { id: "asc" },
          include: { product: true, variant: true },
        },
      },
    });
  }

  return { ...cart, ...splitUnavailable(cart.items) };
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * Thrown by `addItem` when no live product has the id: it never existed, the
 * shop deleted it, or it is a draft. Same words as the customer tool's own
 * look-up (`Product not found: <slug>`), so every way into the cart refuses
 * alike.
 * The cart action turns it into `{ ok: false, code: "not_found" }`.
 */
export class CartProductUnavailableError extends Error {
  constructor(productId: string) {
    super(`Product not found: ${productId}`);
    this.name = "CartProductUnavailableError";
  }
}

/**
 * Thrown by `addItem` and `updateItemQuantity` when a line would hold more than
 * `MAX_CART_LINE_QUANTITY` (UNPAID-ORDER-HOLD-a, lib/cart-limits.ts). The cart
 * actions turn it into `{ ok: false, code: "quantity_limit" }`; checkout
 * re-checks the same ceiling, so a line that got past this (two adds racing)
 * is still refused before an order takes stock.
 */
export class CartQuantityLimitError extends Error {
  readonly max = MAX_CART_LINE_QUANTITY;
  constructor() {
    super(`At most ${MAX_CART_LINE_QUANTITY} of one product per cart line.`);
    this.name = "CartQuantityLimitError";
  }
}

/**
 * Add a product to the cart (or increment its quantity if already present).
 *
 * Task B variant-aware: variantId? — null/undefined betyder "produkt uden variant"
 * (eksisterende adfærd). Hvis sat, valideres at varianten tilhører produktet og
 * cart-row identificeres af (cart, product, variant)-triplet så samme produkt
 * kan have flere varianter i kurven.
 *
 * Both checks run BEFORE the cart is fetched or created, so a refused add
 * leaves no empty cart row or cookie behind.
 */
export async function addItem(
  productId: string,
  quantity = 1,
  variantId: string | null = null,
): Promise<void> {
  // CART-DELETED-PRODUCT: the product must exist and not be deleted — nor be
  // a draft (CART-DRAFT-FILTER). This is the one write path into the cart —
  // the storefront action and the customer tool both land here — so the rule
  // lives here, not in each caller.
  const product = await prisma.product.findFirst({
    where: { id: productId, ...LIVE_PRODUCT_WHERE },
    select: { id: true },
  });
  if (!product) throw new CartProductUnavailableError(productId);
  if (quantity > MAX_CART_LINE_QUANTITY) throw new CartQuantityLimitError();

  // Hvis variantId er sat: verificer at varianten tilhører produktet (anti-spoofing
  // — en angriber kunne ellers tilføje en billig variant af et dyrt produkt).
  if (variantId) {
    const variant = await prisma.productVariant.findUnique({
      where: { id: variantId },
      select: { productId: true },
    });
    if (!variant || variant.productId !== productId) {
      throw new Error("Variant does not belong to the specified product");
    }
  }

  const cart = await getOrCreateCart();

  // SQLite + Prisma quirk: composite-unique accepterer kun ikke-null værdier i
  // upsert-where, og SQLite's UNIQUE-constraint behandler NULL som distinct.
  // Vi splitter derfor: variant-rows kan bruge upsert (variantId er en konkret
  // string), null-variant-rows bruger findFirst+update-or-create pattern så vi
  // konsistent får én row pr. (cart, product) for non-variant produkter.
  //
  // UNPAID-ORDER-HOLD-a: an existing line grows only while it stays at or
  // under MAX_CART_LINE_QUANTITY — the ceiling is part of the UPDATE's WHERE,
  // so the check and the increment are one statement. Only the first add of a
  // line races (two creates at once land in the upsert's increment); checkout
  // re-checks the ceiling, so such a line is refused there.
  if (variantId) {
    const existing = await prisma.cartItem.findUnique({
      where: {
        cartId_productId_variantId: { cartId: cart.id, productId, variantId },
      },
      select: { id: true },
    });
    if (existing) {
      await incrementWithinLimit(existing.id, quantity);
    } else {
      await prisma.cartItem.upsert({
        where: {
          cartId_productId_variantId: {
            cartId: cart.id,
            productId,
            variantId,
          },
        },
        create: { cartId: cart.id, productId, variantId, quantity },
        update: { quantity: { increment: quantity } },
      });
    }
  } else {
    const existing = await prisma.cartItem.findFirst({
      where: { cartId: cart.id, productId, variantId: null },
      select: { id: true },
    });
    if (existing) {
      await incrementWithinLimit(existing.id, quantity);
    } else {
      await prisma.cartItem.create({
        data: { cartId: cart.id, productId, quantity },
      });
    }
  }
}

/** Add `quantity` to a line unless that takes it past MAX_CART_LINE_QUANTITY. */
async function incrementWithinLimit(cartItemId: string, quantity: number): Promise<void> {
  if (!(await tryIncrementWithinLimit(cartItemId, quantity))) throw new CartQuantityLimitError();
}

/** One statement: grow the line by `quantity` if it stays at or under the ceiling. */
async function tryIncrementWithinLimit(cartItemId: string, quantity: number): Promise<boolean> {
  const { count } = await prisma.cartItem.updateMany({
    where: { id: cartItemId, quantity: { lte: MAX_CART_LINE_QUANTITY - quantity } },
    data: { quantity: { increment: quantity } },
  });
  return count > 0;
}

/**
 * CART-MERGE-CEILING: add a guest line's `quantity` to an existing account
 * line, but never past MAX_CART_LINE_QUANTITY — a sign-in must not throw, so
 * where `addItem` refuses, the merge fills the line up to the ceiling and the
 * rest of the guest quantity is dropped (the customer sees a 999 line, the
 * most checkout accepts). Both writes carry their condition in the WHERE:
 * the increment only while the sum fits, the fill only while the sum would
 * cross the ceiling and the line is still under it. A line at or above the
 * ceiling is left as it is. If the line changed between the two statements
 * so that neither matches, it is read again and the merge retried once.
 *
 * Returns whether the guest quantity was placed (added, filled up to the
 * ceiling, or dropped because the line already sits at it). It returns false
 * when the account line vanished or kept changing under both attempts
 * (CART-MERGE-CEILING-RETRY-LOSS): the caller then keeps the guest line
 * instead of deleting it.
 */
async function mergeIntoLineWithinLimit(cartItemId: string, quantity: number): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await tryIncrementWithinLimit(cartItemId, quantity)) return true;
    const { count } = await prisma.cartItem.updateMany({
      where: {
        id: cartItemId,
        quantity: { gt: MAX_CART_LINE_QUANTITY - quantity, lt: MAX_CART_LINE_QUANTITY },
      },
      data: { quantity: MAX_CART_LINE_QUANTITY },
    });
    if (count > 0) return true;
    const line = await prisma.cartItem.findUnique({
      where: { id: cartItemId },
      select: { quantity: true },
    });
    if (!line) return false;
    if (line.quantity >= MAX_CART_LINE_QUANTITY) return true;
  }
  return false;
}

/**
 * Set the quantity of a specific cart item. Pass quantity <= 0 to delete it.
 * No-ops silently if the item doesn't belong to the current session's cart.
 * Throws `CartQuantityLimitError` above MAX_CART_LINE_QUANTITY.
 */
export async function updateItemQuantity(
  cartItemId: string,
  quantity: number
): Promise<void> {
  if (quantity > MAX_CART_LINE_QUANTITY) throw new CartQuantityLimitError();
  const cart = await getCart();
  if (!cart) return;

  const item = await prisma.cartItem.findUnique({ where: { id: cartItemId } });
  if (!item || item.cartId !== cart.id) return; // ownership mismatch — no-op

  if (quantity <= 0) {
    await prisma.cartItem.delete({ where: { id: cartItemId } });
  } else {
    await prisma.cartItem.update({
      where: { id: cartItemId },
      data: { quantity },
    });
  }
}

/**
 * Remove a cart item. No-ops silently if the item doesn't belong to the
 * current session's cart.
 */
export async function removeItem(cartItemId: string): Promise<void> {
  const cart = await getCart();
  if (!cart) return;

  const item = await prisma.cartItem.findUnique({ where: { id: cartItemId } });
  if (!item || item.cartId !== cart.id) return; // ownership mismatch — no-op

  await prisma.cartItem.delete({ where: { id: cartItemId } });
}

// ---------------------------------------------------------------------------
// Derived data
// ---------------------------------------------------------------------------

/**
 * Read-only: returns the total number of items (sum of quantities) in the
 * current cart, or 0 if there is no cart.
 */
export async function getCartCount(): Promise<number> {
  const cart = await getCart();
  if (!cart) return 0;

  return cart.items.reduce((sum, item) => sum + item.quantity, 0);
}

// ---------------------------------------------------------------------------
// Guest-cart merge
// ---------------------------------------------------------------------------

/**
 * Merge the guest (session-cookie) cart into the given user's cart.
 * Called during the sign-in event; must not throw — errors are caught and
 * logged so they never break the login flow.
 */
export async function mergeGuestCartIntoUser(userId: string): Promise<void> {
  try {
    // Read the guest session id from the cookie.
    const sessionId = await getCartSessionId();
    if (!sessionId) return;

    // Find the guest cart.
    const guestCart = await prisma.cart.findUnique({
      where: { sessionId },
      include: { items: true },
    });
    if (!guestCart || guestCart.items.length === 0) return;

    // Find or create the user's cart.
    let userCart = await prisma.cart.findFirst({ where: { userId } });
    if (!userCart) {
      userCart = await prisma.cart.create({ data: { userId } });
    }

    // Edge case: guest cart and user cart are the same row (shouldn't happen).
    if (guestCart.id === userCart.id) return;

    // Merge each guest item into the user's cart. Samme NULL-vs-konkret split
    // som addItem() — upsert kun for variant-rows (composite-unique kræver
    // ikke-null), manuel find-or-create for non-variant rows.
    //
    // CART-MERGE-CEILING: no merged line ends above MAX_CART_LINE_QUANTITY.
    // An existing account line grows through mergeIntoLineWithinLimit; a new
    // line starts at the guest quantity, itself capped (a guest line that
    // raced past the ceiling is not carried over as it was). As in addItem,
    // only the first write of a new line races — a line created between the
    // look-up and the upsert lands in its increment — and checkout re-checks
    // the ceiling.
    const placed: string[] = [];
    for (const item of guestCart.items) {
      const quantity = Math.min(item.quantity, MAX_CART_LINE_QUANTITY);
      if (item.variantId) {
        const existing = await prisma.cartItem.findUnique({
          where: {
            cartId_productId_variantId: {
              cartId: userCart.id,
              productId: item.productId,
              variantId: item.variantId,
            },
          },
          select: { id: true },
        });
        if (existing) {
          if (!(await mergeIntoLineWithinLimit(existing.id, quantity))) continue;
        } else {
          await prisma.cartItem.upsert({
            where: {
              cartId_productId_variantId: {
                cartId: userCart.id,
                productId: item.productId,
                variantId: item.variantId,
              },
            },
            create: {
              cartId: userCart.id,
              productId: item.productId,
              variantId: item.variantId,
              quantity,
            },
            update: { quantity: { increment: quantity } },
          });
        }
      } else {
        const existing = await prisma.cartItem.findFirst({
          where: {
            cartId: userCart.id,
            productId: item.productId,
            variantId: null,
          },
          select: { id: true },
        });
        if (existing) {
          if (!(await mergeIntoLineWithinLimit(existing.id, quantity))) continue;
        } else {
          await prisma.cartItem.create({
            data: {
              cartId: userCart.id,
              productId: item.productId,
              quantity,
            },
          });
        }
      }
      placed.push(item.id);
    }

    // CART-MERGE-CEILING-RETRY-LOSS: a guest line whose quantity did not
    // reach the account cart (its account line vanished or kept changing
    // under the merge) is never deleted: only the placed lines go, and the
    // guest cart stays with the rest for the next sign-in.
    if (placed.length < guestCart.items.length) {
      await prisma.cartItem.deleteMany({ where: { cartId: guestCart.id, id: { in: placed } } });
      return;
    }

    // Clean up the guest cart's items (and optionally the cart row itself).
    await prisma.cartItem.deleteMany({ where: { cartId: guestCart.id } });
    // Optionally delete the now-empty guest Cart row to keep the DB tidy.
    await prisma.cart.delete({ where: { id: guestCart.id } });
  } catch (err) {
    console.error("[mergeGuestCartIntoUser] Failed to merge guest cart:", err);
  }
}
