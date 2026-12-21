import "server-only";

import { z } from "zod";
import { prisma } from "@/lib/db";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import {
  getCart,
  addItem,
  updateItemQuantity,
  removeItem,
} from "@/lib/cart";
import { unitPriceDkk } from "@/lib/pricing";
import { priceCart } from "@/lib/shipping/price-cart";
import { validateDiscountCode } from "@/lib/discount";
import { resolveProductImageUrls } from "@/lib/media/shim";
import { defineTool } from "@/lib/tools/types";
import { checkoutSchema } from "@/lib/validation";
import { createOrder } from "@/lib/orders/create";
import { placeOrderPerIpLimiter } from "@/lib/rate-limit";
import { placedOrderWhere } from "@/lib/orders/status";
import {
  decodeShippingCookie,
  SHIPPING_COOKIE_NAME,
} from "@/lib/shipping-cookie";

// ── Kunde-vendte tools ───────────────────────────────────────────────────────
//
// Disse tools eksponeres KUN gennem storefront-chatten (in-process via cookie-
// session) — aldrig via MCP/REST. De læser cart-state fra cookies, hvilket
// betyder de skal kaldes inden for en request-context der har dem.
//
// Sikkerhed: scope-systemet sikrer at admin-API-keys aldrig ved et uheld
// kalder disse tools eller omvendt. cart.* tools kræver "cart:write";
// catalog.* tools deler "catalog:read" med storefront-chat.

const addToCartInput = z.object({
  slug: z.string().min(1),
  quantity: z.number().int().min(1).max(10).default(1),
  // Task B: optional variant-SKU så AI kan specificere variant ved navn.
  // Hvis sat: resolve til variantId pr. lookup på (productId, sku).
  variantSku: z.string().min(1).max(80).optional(),
});

const updateQuantityInput = z.object({
  slug: z.string().min(1),
  quantity: z.number().int().min(0).max(10), // 0 = fjern
});

const removeInput = z.object({
  slug: z.string().min(1),
});

const tryDiscountInput = z.object({
  // `.trim()` BEFORE `.min(1)`. Same defect class as lib/tools/discounts.ts,
  // one step removed: the normaliser used to live at the call site, so the
  // minimum was measured on the raw string. A whitespace-only `" "` therefore
  // passed and looked up the empty code — which a shop can actually hold, the
  // pre-fix `discounts.create` minted one from `"   "`. This is the shopper-
  // facing `cart:write` tool, so that lookup returned a real discount.
  // `.toUpperCase()` lives here too so the lookup key is normalised in ONE
  // place — the schema — and every consumer of the parsed input agrees.
  code: z.string().trim().toUpperCase().min(1),
});

const lookupByEmailInput = z.object({
  email: z.string().email("Invalid email"),
});

const shippingOutput = z.strictObject({
  name: z.string(),
  address: z.string(),
  zip: z.string(),
  city: z.string(),
});

const addToCartOutput = z.strictObject({
  ok: z.literal(true),
  added: z.strictObject({
    slug: z.string(),
    name: z.string(),
    quantity: z.number().int().min(1),
    variantSku: z.string().optional(),
  }),
});

const updateCartQuantityOutput = z.union([
  z.strictObject({
    ok: z.literal(true),
    removed: z.string(),
  }),
  z.strictObject({
    ok: z.literal(true),
    updated: z.strictObject({
      slug: z.string(),
      quantity: z.number().int().min(1),
    }),
  }),
]);

const removeFromCartOutput = z.strictObject({
  ok: z.literal(true),
  removed: z.string(),
});

const cartLineOutput = z.strictObject({
  slug: z.string(),
  name: z.string(),
  quantity: z.number().int().min(1),
  unitPriceDkk: z.number().int(),
  lineTotalDkk: z.number().int(),
  firstImage: z.string().nullable(),
});

const cartSummaryOutput = z.discriminatedUnion("empty", [
  z.strictObject({
    empty: z.literal(true),
    items: z.array(cartLineOutput).length(0),
    subtotalDkk: z.literal(0),
    shippingDkk: z.literal(0),
    totalDkk: z.literal(0),
    itemCount: z.literal(0),
  }),
  z.strictObject({
    empty: z.literal(false),
    items: z.array(cartLineOutput).min(1),
    subtotalDkk: z.number().int(),
    discountDkk: z.number().int(),
    shippingDkk: z.number().int(),
    totalDkk: z.number().int(),
    itemCount: z.number().int().min(1),
  }),
]);

const discountPreviewOutput = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(false),
    reason: z.string(),
  }),
  z.strictObject({
    ok: z.literal(true),
    code: z.string(),
    savingsOere: z.number().int(),
    newTotalOere: z.number().int(),
    shippingOere: z.number().int(),
  }),
]);

const lookupRateLimitedOutput = z.strictObject({
  error: z.string(),
  rateLimited: z.literal(true),
});

const lookupByEmailOutput = z.union([
  lookupRateLimitedOutput,
  z.strictObject({
    hasOrders: z.boolean(),
    orderCount: z.number().int().min(0),
    isRegisteredUser: z.boolean(),
    lastShipping: shippingOutput.nullable(),
  }),
]);

const lookupByPhoneOutput = z.union([
  lookupRateLimitedOutput,
  z.strictObject({
    error: z.string(),
    invalidFormat: z.literal(true),
  }),
  z.strictObject({
    hasOrders: z.boolean(),
    orderCount: z.number().int().min(0),
    isRegisteredUser: z.boolean(),
    email: z.string().nullable(),
    lastShipping: shippingOutput.nullable(),
  }),
]);

const createOrderOutput = z.union([
  z.strictObject({
    ok: z.literal(false),
    error: z.string(),
    code: z.enum([
      "VALIDATION",
      "EMPTY_CART",
      "OUT_OF_STOCK",
      "QUANTITY_LIMIT",
      "PRODUCT_UNAVAILABLE",
      "INVALID_DISCOUNT",
      "PAYMENT_INIT_FAILED",
      "SHIPPING_CHOICE",
      "RATE_LIMITED",
      "INTERNAL",
    ]),
  }),
  z.strictObject({
    ok: z.literal(true),
    orderId: z.string(),
    totalDkk: z.number().int(),
    paymentMode: z.literal("mock"),
    rememberAddress: z.boolean(),
    shippingSnapshot: shippingOutput.nullable(),
  }),
  z.strictObject({
    ok: z.literal(true),
    orderId: z.string(),
    totalDkk: z.number().int(),
    paymentMode: z.literal("stripe"),
    rememberAddress: z.boolean(),
    shippingSnapshot: shippingOutput.nullable(),
    paymentIntentClientSecret: z.string(),
    publishableKey: z.string(),
  }),
]);

const lastShippingOutput = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("session"),
    shipping: shippingOutput,
  }),
  z.strictObject({
    source: z.literal("cookie"),
    shipping: shippingOutput,
    storedAt: z.number().int().nonnegative(),
  }),
  z.strictObject({
    source: z.literal("none"),
  }),
]);

// Per-caller lookup cap (email/phone enumeration mitigation): 5 lookups per
// caller, email and phone counted together. In-memory Map; GC on next access
// when it holds more than 200 callers (LRU-ish via insertion order).
//
// CUSTOMER-LOOKUP-CAP-KEY: the key is the whole audit actor (`apikey:<id>`,
// `operator-chat:<id>`, `storefront-chat:<sid>`, …), which the route derives
// from the authenticated key or the server-issued session — never from a
// request header, so a caller cannot refill its bucket by changing address,
// and callers behind one shared or unknown address do not share one. Since
// CW-2026-013 the storefront chat and voice shop no longer reach these tools;
// the callers left are API keys with customer:read. The key used to be read
// only from a `storefront-chat:<sid>` actor, with every other actor falling
// back to one shared "anon" bucket — one key's five lookups refused every
// other key until the server restarted.
const lookupCountByActor = new Map<string, number>();
const MAX_LOOKUPS_PER_SESSION = 5;

function bumpLookupCount(actor: string): boolean {
  if (lookupCountByActor.size > 200) {
    const oldest = lookupCountByActor.keys().next().value;
    if (oldest) lookupCountByActor.delete(oldest);
  }
  const current = lookupCountByActor.get(actor) ?? 0;
  if (current >= MAX_LOOKUPS_PER_SESSION) return false;
  lookupCountByActor.set(actor, current + 1);
  return true;
}

export function _resetLookupCountsForTest(): void {
  lookupCountByActor.clear();
}

// ── cart.add ────────────────────────────────────────────────────────────────

export const addToCart = defineTool({
  name: "cart.add",
  description:
    "Add a product to the cart, or increase quantity if it is already there. Identify the product by slug. Default quantity = 1. If the product has variants, a specific variant can be added with variantSku.",
  scope: "cart:write",
  gate: { ecommerce: true, surface: "storefront" },
  input: addToCartInput,
  output: addToCartOutput,
  examples: [
    {
      name: "Add a product to cart",
      body: {
        slug: "ceramic-mug",
        quantity: 2
      }
    }
  ],
  skipAudit: true, // cart-ændringer er ikke admin-audit-værdige
  handler: async (args) => {
    const product = await prisma.product.findFirst({
      // CART-DRAFT-FILTER: a draft is no more for sale than a deleted product.
      where: { slug: args.slug, ...LIVE_PRODUCT_WHERE },
      select: { id: true, name: true, stock: true, priceDkk: true },
    });
    if (!product) throw new Error(`Product not found: ${args.slug}`);

    // Task B: hvis variantSku er angivet, resolve til variant + brug variant-stock
    // i lager-check. Ellers brug product-stock (eksisterende adfærd).
    let variantId: string | null = null;
    let availableStock = product.stock;
    if (args.variantSku) {
      const variant = await prisma.productVariant.findUnique({
        where: {
          productId_sku: { productId: product.id, sku: args.variantSku },
        },
        select: { id: true, stock: true },
      });
      if (!variant) {
        throw new Error(
          `Variant '${args.variantSku}' does not exist for product '${args.slug}'`,
        );
      }
      variantId = variant.id;
      availableStock = variant.stock;
    }

    if (availableStock < args.quantity) {
      throw new Error(
        `Only ${availableStock} in stock. Cannot add ${args.quantity} to the cart`,
      );
    }

    await addItem(product.id, args.quantity, variantId);

    return {
      ok: true,
      added: {
        slug: args.slug,
        name: product.name,
        quantity: args.quantity,
        ...(args.variantSku ? { variantSku: args.variantSku } : {}),
      },
    };
  },
});

// ── cart.update_quantity ────────────────────────────────────────────────────

export const updateCartQuantity = defineTool({
  name: "cart.update_quantity",
  description:
    "Set a product's cart quantity to a specific value. quantity=0 removes it.",
  scope: "cart:write",
  gate: { ecommerce: true, surface: "storefront" },
  input: updateQuantityInput,
  output: updateCartQuantityOutput,
  skipAudit: true,
  handler: async (args) => {
    const cart = await getCart();
    if (!cart) throw new Error("Cart is empty");

    const item = cart.items.find((i) => i.product.slug === args.slug);
    if (!item) throw new Error(`'${args.slug}' is not in the cart`);

    if (args.quantity === 0) {
      await removeItem(item.id);
      return { ok: true, removed: args.slug };
    }

    await updateItemQuantity(item.id, args.quantity);
    return { ok: true, updated: { slug: args.slug, quantity: args.quantity } };
  },
});

// ── cart.remove ─────────────────────────────────────────────────────────────

export const removeFromCart = defineTool({
  name: "cart.remove",
  description: "Remove a product from the cart.",
  scope: "cart:write",
  gate: { ecommerce: true, surface: "storefront" },
  input: removeInput,
  output: removeFromCartOutput,
  skipAudit: true,
  handler: async (args) => {
    const cart = await getCart();
    if (!cart) throw new Error("Cart is empty");
    const item = cart.items.find((i) => i.product.slug === args.slug);
    if (!item) throw new Error(`'${args.slug}' is not in the cart`);
    await removeItem(item.id);
    return { ok: true, removed: args.slug };
  },
});

// ── cart.get_summary ────────────────────────────────────────────────────────

export const getCartSummary = defineTool({
  name: "cart.get_summary",
  description:
    "Get the current cart: items (slug, name, quantity, price), subtotal, shipping, and total. The AI should call this before suggesting checkout or giving price estimates.",
  scope: "cart:write",
  gate: { ecommerce: true, surface: "storefront" },
  input: z.object({}),
  output: cartSummaryOutput,
  skipAudit: true,
  handler: async () => {
    const cart = await getCart();
    if (!cart || cart.items.length === 0) {
      return {
        empty: true,
        items: [],
        subtotalDkk: 0,
        shippingDkk: 0,
        totalDkk: 0,
        itemCount: 0,
      };
    }

    const lines = cart.items.map((i) => ({
      slug: i.product.slug,
      name: i.product.name,
      quantity: i.quantity,
      unitPriceDkk: unitPriceDkk(i),
      lineTotalDkk: unitPriceDkk(i) * i.quantity,
      firstImage: resolveProductImageUrls(i.product)[0] ?? null,
    }));

    const { shippingRateName: _rate, shippingRate: _quote, ...breakdown } = await priceCart(
      cart.items.map((i) => ({ unitPriceDkk: unitPriceDkk(i), quantity: i.quantity, weightGram: i.product.weightGram })),
      null,
    );

    return {
      empty: false,
      items: lines,
      ...breakdown,
      itemCount: lines.reduce((sum, l) => sum + l.quantity, 0),
    };
  },
});

// ── discounts.try_apply (read-only preview) ─────────────────────────────────

export const tryApplyDiscount = defineTool({
  name: "discounts.try_apply",
  description:
    "Validate a discount code against the current cart without applying it. Returns a new total if the code is valid, or an error message. The AI can use this to show the customer their savings.",
  scope: "cart:write",
  gate: { ecommerce: true, surface: "storefront" },
  input: tryDiscountInput,
  output: discountPreviewOutput,
  skipAudit: true,
  handler: async (args) => {
    const cart = await getCart();
    if (!cart || cart.items.length === 0) {
      throw new Error("Cart is empty. Add something before trying a discount code");
    }

    // The schema already trimmed + uppercased — parse output IS the lookup key.
    const code = await prisma.discountCode.findUnique({
      where: { code: args.code },
    });
    // Narrow Prisma's `string` type til union ("percent"|"fixed") som
    // validateDiscountCode kræver. DB-laget kan i princippet have andre
    // værdier; her behandler vi dem som ugyldige (ikke ok).
    const typedCode =
      code && (code.type === "percent" || code.type === "fixed")
        ? { ...code, type: code.type as "percent" | "fixed" }
        : null;
    const validation = validateDiscountCode(typedCode, new Date());
    if (!validation.ok) {
      return { ok: false, reason: validation.reason };
    }

    const lines = cart.items.map((i) => ({
      unitPriceDkk: unitPriceDkk(i),
      quantity: i.quantity,
      weightGram: i.product.weightGram,
    }));
    const withoutDiscount = await priceCart(lines, null);
    const withDiscount = await priceCart(lines, {
      type: validation.type,
      value: validation.value,
    });

    return {
      ok: true,
      code: code!.code,
      savingsOere: withoutDiscount.totalDkk - withDiscount.totalDkk,
      newTotalOere: withDiscount.totalDkk,
      shippingOere: withDiscount.shippingDkk,
    };
  },
});

// ── customer.lookup_by_phone (Phase 4 — mobil-lookup) ────────────────────

const lookupByPhoneInput = z.object({
  phone: z.string().min(8).max(20),
});

/**
 * Normaliser DK-mobil til konsistent format. Accepterer:
 *  - "+45 12 34 56 78" → "+4512345678"
 *  - "12345678" → "+4512345678" (DK-default)
 *  - "+4512345678" → "+4512345678"
 */
function normalizeDkPhone(raw: string): string | null {
  const stripped = raw.replace(/[\s\-()]/g, "");
  if (/^\+\d{8,15}$/.test(stripped)) return stripped;
  if (/^\d{8}$/.test(stripped)) return `+45${stripped}`;
  if (/^00\d{8,13}$/.test(stripped)) return `+${stripped.slice(2)}`;
  return null;
}

export const lookupByPhoneTool = defineTool({
  name: "customer.lookup_by_phone",
  description:
    "Look up whether the customer has shopped with us before based on mobile number. Returns the same shape as customer.lookup_by_email, with no order history. Use when the customer provides a phone number to offer a saved address from their latest purchase. There is no external lookup service; this only works for returning customers.",
  scope: "customer:read",
  gate: { ecommerce: true },
  input: lookupByPhoneInput,
  output: lookupByPhoneOutput,
  handler: async (args, ctx) => {
    if (!bumpLookupCount(ctx.actor)) {
      return {
        error:
          "Too many lookups in this session. Continue with manual fields.",
        rateLimited: true,
      };
    }

    const normalized = normalizeDkPhone(args.phone);
    if (!normalized) {
      return {
        error:
          "That does not look like a valid mobile number.",
        invalidFormat: true,
      };
    }

    const [latestOrder, orderCount, user] = await Promise.all([
      prisma.order.findFirst({
        where: { phoneNumber: normalized, ...placedOrderWhere() },
        orderBy: { createdAt: "desc" },
        select: {
          email: true,
          shippingName: true,
          shippingAddress: true,
          shippingZip: true,
          shippingCity: true,
        },
      }),
      prisma.order.count({ where: { phoneNumber: normalized, ...placedOrderWhere() } }),
      prisma.user.findFirst({
        where: { phoneNumber: normalized },
        select: { id: true },
      }),
    ]);

    return {
      hasOrders: orderCount > 0,
      orderCount,
      isRegisteredUser: !!user,
      email: latestOrder?.email ?? null, // AI kan tilbyde at sende kvittering til samme email
      lastShipping: latestOrder
        ? {
            name: latestOrder.shippingName,
            address: latestOrder.shippingAddress,
            zip: latestOrder.shippingZip,
            city: latestOrder.shippingCity,
          }
        : null,
    };
  },
});

// ── customer.lookup_by_email ────────────────────────────────────────────────

export const lookupByEmailTool = defineTool({
  name: "customer.lookup_by_email",
  description:
    "Look up whether the customer has shopped with us before based on email. Returns only anonymized info: {hasOrders, lastShipping?, orderCount, isRegisteredUser}, with no order history or phone number. Use this early in checkout to offer returning customers a saved address.",
  scope: "customer:read",
  gate: { ecommerce: true },
  input: lookupByEmailInput,
  output: lookupByEmailOutput,
  handler: async (args, ctx) => {
    if (!bumpLookupCount(ctx.actor)) {
      return {
        error:
          "Too many lookups in this session. Continue with manual fields.",
        rateLimited: true,
      };
    }

    const email = args.email.toLowerCase().trim();

    const [latestOrder, orderCount, user] = await Promise.all([
      prisma.order.findFirst({
        where: { email, ...placedOrderWhere() },
        orderBy: { createdAt: "desc" },
        select: {
          shippingName: true,
          shippingAddress: true,
          shippingZip: true,
          shippingCity: true,
        },
      }),
      prisma.order.count({ where: { email, ...placedOrderWhere() } }),
      prisma.user.findUnique({ where: { email }, select: { id: true } }),
    ]);

    return {
      hasOrders: orderCount > 0,
      orderCount,
      isRegisteredUser: !!user,
      lastShipping: latestOrder
        ? {
            name: latestOrder.shippingName,
            address: latestOrder.shippingAddress,
            zip: latestOrder.shippingZip,
            city: latestOrder.shippingCity,
          }
        : null,
    };
  },
});

// ── orders.create ───────────────────────────────────────────────────────────

// Wrapper-schema der tilføjer rememberAddress til den eksisterende
// checkoutSchema. checkoutSchema selv bevares uændret fordi den OGSÅ
// bruges af form-checkout server-action (lib/validation.ts).
const createOrderToolInput = checkoutSchema.extend({
  rememberAddress: z.boolean().optional().default(false),
});

export const createOrderTool = defineTool({
  name: "orders.create",
  description:
    "Create an order from the customer's current cart with shipping details. Call only after confirming all fields with the customer in one combined summary. The server always returns requiresConfirmation first; the customer clicks 'Buy now' in the PlanCard. You must never self-confirm. Set rememberAddress: true only if the customer explicitly asked to remember the address for next time; default is false.",
  scope: "orders:write",
  gate: { ecommerce: true, surface: "storefront" },
  input: createOrderToolInput,
  output: createOrderOutput,
  examples: [
    {
      name: "Create a checkout session",
      body: {
        email: "test@example.com",
        phoneNumber: "+4512345678",
        shippingName: "Test Person",
        shippingAddress: "Testvej 1",
        shippingZip: "1000",
        shippingCity: "København",
        rememberAddress: false
      }
    }
  ],
  handler: async (args, ctx) => {
    const { rememberAddress, ...orderInput } = args;
    // ORDERS-CREATE-TOOL-RATELIMIT: the checkout form's brake, not a second
    // one — an order placed here holds stock and a limited discount's use
    // exactly like one placed in the form, so both draw on the one
    // placeOrderPerIpLimiter bucket per client, and a refusal comes before
    // createOrder so it takes nothing. ctx.ip is auditClientIp (both the chat
    // and the voice route): trustedClientIp, or null when the client cannot be
    // identified, and then there is no per-client limit, as in placeOrder —
    // one shared bucket would stop every customer of the shop at once.
    const clientIp = ctx.ip && ctx.ip !== "unknown" ? ctx.ip : null;
    if (clientIp) {
      const limit = placeOrderPerIpLimiter.check(clientIp);
      if (!limit.allowed) {
        return {
          ok: false,
          error: `Too many orders from this address. Try again in ${limit.retryAfterSec} seconds.`,
          code: "RATE_LIMITED",
        };
      }
    }
    const result = await createOrder(orderInput, { actor: ctx.actor });
    if (!result.ok) {
      return { ok: false, error: result.error, code: result.code };
    }
    // Stripe-mode: returnér clientSecret + publishableKey så frontend kan
    // rendere Stripe Payment Element. Mock-mode: kun base-felter.
    const base = {
      ok: true as const,
      orderId: result.orderId,
      totalDkk: result.totalDkk,
      paymentMode: result.paymentMode,
      // Route bruger disse til at sætte last_shipping cookie (kun hvis
      // rememberAddress: true). AI ser dem bare som metadata.
      rememberAddress: !!rememberAddress,
      shippingSnapshot: rememberAddress
        ? {
            name: orderInput.shippingName,
            address: orderInput.shippingAddress,
            zip: orderInput.shippingZip,
            city: orderInput.shippingCity,
          }
        : null,
    };
    if (result.paymentMode === "stripe") {
      return {
        ...base,
        paymentIntentClientSecret: result.paymentIntentClientSecret,
        publishableKey: result.publishableKey,
      };
    }
    return base;
  },
});

// ── user.get_last_shipping ──────────────────────────────────────────────────

export const getLastShippingTool = defineTool({
  name: "user.get_last_shipping",
  description:
    "Get the customer's latest delivery address. Returns source='session' if the customer is logged in, source='cookie' if the customer is not logged in but has a remember-address cookie, or source='none' if nothing is saved. Use this at checkout start to avoid asking for the address again.",
  scope: "customer:read",
  gate: { ecommerce: true, surface: "storefront" },
  input: z.object({}),
  output: lastShippingOutput,
  skipAudit: true, // read-only, ingen mutation
  handler: async (_args, ctx) => {
    // 1. Hvis logget ind: hent fra User
    if (ctx.userId) {
      const user = await prisma.user.findUnique({
        where: { id: ctx.userId },
        select: {
          shippingName: true,
          shippingAddress: true,
          shippingZip: true,
          shippingCity: true,
        },
      });
      if (
        user?.shippingName &&
        user.shippingAddress &&
        user.shippingZip &&
        user.shippingCity
      ) {
        return {
          source: "session" as const,
          shipping: {
            name: user.shippingName,
            address: user.shippingAddress,
            zip: user.shippingZip,
            city: user.shippingCity,
          },
        };
      }
    }

    // 2. Ellers: prøv last_shipping-cookie (krypteret, sat efter ordre med
    //    rememberAddress: true)
    const cookieValue = ctx.cookies?.get(SHIPPING_COOKIE_NAME);
    const decoded = decodeShippingCookie(cookieValue);
    if (decoded) {
      return {
        source: "cookie" as const,
        shipping: {
          name: decoded.name,
          address: decoded.address,
          zip: decoded.zip,
          city: decoded.city,
        },
        storedAt: decoded.storedAt,
      };
    }

    return { source: "none" as const };
  },
});

export const customerTools = [
  addToCart,
  updateCartQuantity,
  removeFromCart,
  getCartSummary,
  tryApplyDiscount,
  lookupByEmailTool,
  lookupByPhoneTool,
  createOrderTool,
  getLastShippingTool,
];
