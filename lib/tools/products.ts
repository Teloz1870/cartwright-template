import "server-only";

import { z } from "zod";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { scheduleIndexNowPing } from "@/lib/indexnow";
import { parseProductImages } from "@/lib/products";
import { productWhereFor } from "@/lib/product-visibility";
import { resolveProductImageUrls } from "@/lib/media/shim";
import { defineTool } from "@/lib/tools/types";
import { matchesAllTokens, productHaystack } from "@/lib/search/lexical";
import { attributeMapSchema } from "@/lib/validation";
import { CATEGORY_SUBTREE_SELECT, categorySlugWhere } from "@/lib/category-tree";
import { findLinkedCategoryIds } from "@/lib/category-links";
// lib/search/* is imported LAZILY inside the handlers (see below) so the tool-registry
// graph does not pull in the embedding/AI-SDK modules at module load.

// ── Schemas ──────────────────────────────────────────────────────────────────
//
// Tools take øre (minor units) directly (priceDkk), not kroner. That is a deliberate
// difference from the HTML form schemas in lib/validation.ts: forms accept
// human input (priceKr), tools accept machine input (øre). Both end up
// storing øre in the DB.

const searchInput = z.object({
  q: z.string().optional(),
  categorySlug: z.string().optional(),
  brand: z.string().optional(),
  frameColor: z.string().optional(),
  lensColor: z.string().optional(),
  featured: z.boolean().optional(),
  inStock: z.boolean().optional(),
  minPriceOere: z.number().int().min(0).optional(),
  maxPriceOere: z.number().int().min(0).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Page size — maximum number of products returned."),
  offset: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .default(0)
    .describe("Pagination offset — number of matching products to skip before the page starts."),
});

const getInput = z.object({
  slug: z.string().min(1),
});

const productSummaryOutput = z.strictObject({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  brand: z.string().nullable(),
  priceDkk: z.number().int(),
  stock: z.number().int(),
  featured: z.boolean(),
  frameColor: z.string().nullable(),
  lensColor: z.string().nullable(),
  categorySlug: z.string(),
  categoryName: z.string(),
  firstImage: z.string().nullable(),
});

const productDetailOutput = z.strictObject({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  brand: z.string().nullable(),
  description: z.string(),
  priceDkk: z.number().int(),
  stock: z.number().int(),
  featured: z.boolean(),
  frameColor: z.string().nullable(),
  lensColor: z.string().nullable(),
  images: z.array(z.string()),
  category: z.strictObject({
    slug: z.string(),
    name: z.string(),
    description: z.string().nullable(),
  }),
  createdAt: z.iso.datetime(),
});

const productMutationOutput = z.strictObject({
  id: z.string(),
  slug: z.string(),
});

const productDeleteOutput = z.strictObject({
  ok: z.literal(true),
  slug: z.string(),
});

const attachImageOutput = z.union([
  z.strictObject({
    ok: z.literal(true),
    slug: z.string(),
    alreadyAttached: z.literal(true),
    totalImages: z.number().int().min(1),
  }),
  z.strictObject({
    ok: z.literal(true),
    slug: z.string(),
    attached: z.url(),
    totalImages: z.number().int().min(1),
  }),
]);

// Base shape without refinement, so update.partial() works. We validate the
// either-or requirement on categoryId/categorySlug inside the handler code
// for the create tool (only there are both required — update may leave them
// untouched if the category is not to change).
const createShape = z.object({
  name: z.string().min(2),
  slug: z
    .string()
    .min(2)
    .regex(/^[a-z0-9-]+$/, "slug may only contain a-z, 0-9, and hyphens"),
  description: z.string().min(10),
  priceDkk: z.number().int().positive(),
  stock: z.number().int().min(0),
  frameColor: z.string().min(1).optional(),
  lensColor: z.string().min(1).optional(),
  brand: z.string().min(1).optional(),
  // Same rule as the admin form (lib/validation.ts) — text, number, true/false
  // or a list of those, reserved keys refused. This was `Record<string,string>`
  // with no key guard, so the agent surface was the ONLY write path that could
  // not store the engine's own coffee seed (`roast: 2`, `notes: [...]`).
  attributes: attributeMapSchema.optional(),
  /** AEO (answer-first) fields — shown on the PDP + emitted as FAQPage JSON-LD
   *  when brand.features.aeoContent is on. The fields are additive/lossless. */
  answerSummary: z.string().max(500).optional(),
  faq: z
    .array(z.object({ q: z.string().min(1), a: z.string().min(1) }))
    .optional(),
  useCases: z
    .array(z.object({ title: z.string().min(1), description: z.string().min(1) }))
    .optional(),
  comparisonFacts: z.record(z.string(), z.string()).optional(),
  /** Category cuid (e.g. 'cmp5z5uyr000dcaq9p1vguwk4'). Use categorySlug
   *  instead if you only have the slug ('herre', 'dame' etc.). */
  categoryId: z.string().optional(),
  /** Category slug ('herre', 'dame', 'sport', 'polariseret', 'born').
   *  The tool looks it up in the Category table to find the cuid. */
  categorySlug: z.string().optional(),
  featured: z.boolean().default(false),
  images: z.array(z.string().url()).default([]),
});

const createInput = createShape;

const updateInput = z.object({
  slug: z.string().min(1),
  patch: createShape.partial().omit({ slug: true }),
});

const deleteInput = z.object({
  slug: z.string().min(1),
  confirm: z.literal(true, {
    error: "Destructive operation - requires confirm: true",
  }),
});

// ── Tools ────────────────────────────────────────────────────────────────────

export const searchProducts = defineTool({
  name: "products.search",
  description:
    "Search products with free text and filters (category, brand, colors, price range, in-stock). Returns slug, name, brand, price (ore), stock, and whether the product is featured.",
  scope: "catalog:read",
  gate: { ecommerce: true },
  input: searchInput,
  output: z.array(productSummaryOutput),
  skipAudit: true,
  handler: async (args, ctx) => {
    // Hard filters (category/brand/colour/price/stock) bound the candidate set.
    // Free text (`q`) is NO LONGER handled here as a `where.OR` — it drives
    // hybrid relevance ranking (semantic + lexical) afterwards, so we also
    // catch semantically relevant products that do not contain the word verbatim.
    // STOREFRONT-DRAFT-FILTER: a public caller never gets a draft; the owner does.
    const where: Record<string, unknown> = { ...productWhereFor(ctx.actor) };

    if (args.categorySlug) {
      // WP2-r1′-b: a parent category matches its subcategories' products too,
      // as its category page lists them. Fail-soft to [] = the direct-only
      // filter this tool used before the tree. WP2-r2′: and the products filed
      // under it as an extra category; each still reports its primary one.
      const [tree, linked] = await Promise.all([
        prisma.category.findMany({ select: CATEGORY_SUBTREE_SELECT }).catch((err) => {
          console.error("[products.search] category tree failed, falling back to []:", err);
          return [];
        }),
        findLinkedCategoryIds("products.search"),
      ]);
      Object.assign(where, categorySlugWhere(tree, args.categorySlug, linked));
    }
    if (args.brand) where.brand = args.brand;
    if (args.frameColor) where.frameColor = args.frameColor;
    if (args.lensColor) where.lensColor = args.lensColor;
    if (args.featured !== undefined) where.featured = args.featured;
    if (args.inStock) where.stock = { gt: 0 };
    if (args.minPriceOere !== undefined || args.maxPriceOere !== undefined) {
      where.priceDkk = {
        ...(args.minPriceOere !== undefined ? { gte: args.minPriceOere } : {}),
        ...(args.maxPriceOere !== undefined ? { lte: args.maxPriceOere } : {}),
      };
    }

    const candidates = await prisma.product.findMany({
      where,
      orderBy: { name: "asc" },
      // Without free text we keep the DB limit (alphabetical top N, as before). With
      // free text the WHOLE hard-filtered set has to go into relevance ranking.
      ...(args.q
        ? ctx.actor === "system:public-agent"
          ? { take: Math.min(500, Math.max((args.limit + args.offset) * 10, 100)) }
          : {}
        : { skip: args.offset, take: args.limit }),
      include: { category: { select: { slug: true, name: true } } },
    });

    let products: typeof candidates;
    if (args.q && ctx.actor !== "system:public-agent") {
      const { hybridRankProducts } = await import("@/lib/search/semantic");
      const ranked = await hybridRankProducts(
        args.q,
        candidates.map((p) => ({
          id: p.id,
          // Same fields as the lexical path below, and as the REST route's
          // ranker. Three hand-rolled haystacks meant "which fields are
          // searchable" had three answers, one of them depending on whether
          // the catalogue happened to be embedded.
          haystack: productHaystack(p),
        })),
        args.limit + args.offset,
      );
      if (ranked) {
        const byId = new Map(candidates.map((p) => [p.id, p]));
        products = ranked
          .map((id) => byId.get(id))
          .filter((p): p is (typeof candidates)[number] => Boolean(p))
          .slice(args.offset, args.offset + args.limit);
      } else {
        // Lexical fallback — normalised AND over tokens, shared with the
        // REST route and the storefront. Used to be `.includes(query)`, which made
        // search punctuation-exact and word-order-sensitive.
        products = candidates
          .filter((p) => matchesAllTokens(productHaystack(p), args.q!))
          .slice(args.offset, args.offset + args.limit);
      }
    } else if (args.q) {
      // Anonymous search must not trigger a paid embedding provider. It keeps
      // the same filters and deterministic lexical fallback under the public
      // per-IP budget.
      products = candidates
        .filter((p) => matchesAllTokens(productHaystack(p), args.q!))
        .slice(args.offset, args.offset + args.limit);
    } else {
      products = candidates.slice(args.offset, args.offset + args.limit);
    }

    return products.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      brand: p.brand,
      priceDkk: p.priceDkk,
      stock: p.stock,
      featured: p.featured,
      frameColor: p.frameColor,
      lensColor: p.lensColor,
      categorySlug: p.category.slug,
      categoryName: p.category.name,
      firstImage: resolveProductImageUrls(p)[0] ?? null,
    }));
  },
});

export const getProduct = defineTool({
  name: "products.get",
  description:
    "Get a single product by slug. Returns all fields including description, all images, and category.",
  scope: "catalog:read",
  gate: { ecommerce: true },
  input: getInput,
  output: productDetailOutput,
  skipAudit: true,
  handler: async (args, ctx) => {
    const product = await prisma.product.findFirst({
      // A draft is "not found" to a public caller, as its PDP is a 404.
      where: { slug: args.slug, ...productWhereFor(ctx.actor) },
      include: { category: { select: { slug: true, name: true, description: true } } },
    });
    if (!product) throw new Error(`Product not found: ${args.slug}`);

    return {
      id: product.id,
      slug: product.slug,
      name: product.name,
      brand: product.brand,
      description: product.description,
      priceDkk: product.priceDkk,
      stock: product.stock,
      featured: product.featured,
      frameColor: product.frameColor,
      lensColor: product.lensColor,
      images: resolveProductImageUrls(product),
      category: product.category,
      createdAt: product.createdAt,
    };
  },
});

export const createProduct = defineTool({
  name: "products.create",
  description:
    "Create a new product. Takes price in ore (not kroner). Category can be provided as either categoryId (cuid) or categorySlug ('men'/'women'/etc.). images is a list of URLs.",
  scope: "products:write",
  gate: { ecommerce: true },
  input: createInput,
  output: productMutationOutput,
  examples: [
    {
      name: "Create a basic generic product",
      body: {
        name: "Ceramic Mug",
        slug: "ceramic-mug",
        description: "A simple handmade stoneware mug. Holds 300ml.",
        priceDkk: 24900,
        stock: 12,
        brand: "Cartwright Ceramics",
        categorySlug: "products",
        featured: false,
        images: [],
        attributes: {
          material: "Stoneware",
          color: "White",
          capacityMl: 300,
          dishwasherSafe: true,
          glazes: ["white", "sand"]
        }
      }
    }
  ],
  handler: async (args, ctx) => {
    return withAudit({ actor: ctx.actor, tool: "products.create", args, ip: ctx.ip, userAgent: ctx.userAgent }, async () => {
      // Resolve the category — robust against AIs that confuse id and slug:
      // try as id first, then as slug. No match → a clear error message
      // the AI can act on (instead of a Prisma FK violation).
      const candidate = args.categoryId ?? args.categorySlug;
      if (!candidate) {
        throw new Error("categoryId or categorySlug is required");
      }
      const category = await prisma.category.findFirst({
        where: { OR: [{ id: candidate }, { slug: candidate }] },
        select: { id: true, slug: true },
      });
      if (!category) {
        throw new Error(
          `Category not found: '${candidate}'. Use categories.list to see valid categories - for example 'men', 'women', 'sport', 'polarized', 'children'.`,
        );
      }
      const categoryId = category.id;

      const product = await prisma.product.create({
        data: {
          name: args.name,
          slug: args.slug,
          description: args.description,
          priceDkk: args.priceDkk,
          stock: args.stock,
          frameColor: args.frameColor,
          lensColor: args.lensColor,
          brand: args.brand,
          categoryId,
          featured: args.featured,
          attributes: args.attributes ? (args.attributes as Prisma.InputJsonValue) : undefined,
          // AEO-felter: faq → JSON-streng (String-kolonne); useCases/comparisonFacts → Json.
          answerSummary: args.answerSummary,
          faq: args.faq ? JSON.stringify(args.faq) : undefined,
          useCases: args.useCases ? (args.useCases as Prisma.InputJsonValue) : undefined,
          comparisonFacts: args.comparisonFacts
            ? (args.comparisonFacts as Prisma.InputJsonValue)
            : undefined,
          images: JSON.stringify(args.images),
        },
      });
      // Best-effort semantic indexing (fire-and-forget — lexical search
      // covers until the embedding is ready; the backfill script picks up any backlog).
      // .catch on the WHOLE chain so a failing dynamic import does not cause an
      // unhandled rejection.
      void import("@/lib/search/product-embeddings")
        .then((m) => m.upsertProductEmbedding(product.id))
        .catch((err) =>
          console.error("[products.create] embedding-hook fejlede:", err),
        );
      // `isPublic: true`: nothing can set `Product.status` to "draft" yet (GAP6 #595; the storefront hides a draft since STOREFRONT-DRAFT-FILTER) — feed it here the day the form or a tool can.
      scheduleIndexNowPing({ kind: "product", newSlug: product.slug, wasPublic: false, isPublic: true });
      return { id: product.id, slug: product.slug };
    });
  },
});

export const updateProduct = defineTool({
  name: "products.update",
  description:
    "Partially update a product. Slug identifies the product and CANNOT be changed (create a new one instead if the slug must change). priceDkk is in ore.",
  scope: "products:write",
  gate: { ecommerce: true },
  input: updateInput,
  output: productMutationOutput,
  examples: [
    {
      name: "Update product price and stock",
      body: {
        slug: "ceramic-mug",
        patch: {
          priceDkk: 19900,
          stock: 45
        }
      }
    }
  ],
  handler: async (args, ctx) => {
    return withAudit(
      {
        actor: ctx.actor,
        tool: "products.update",
        args,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        before: () =>
          prisma.product.findFirst({
            where: { slug: args.slug, deletedAt: null },
          }),
      },
      async () => {
        const existing = await prisma.product.findFirst({
          where: { slug: args.slug, deletedAt: null },
          select: { id: true },
        });
        if (!existing) throw new Error(`Product not found: ${args.slug}`);

        const data: Record<string, unknown> = { ...args.patch };
        // images is an array in the input but a JSON string in the DB
        if (Array.isArray(args.patch.images)) {
          data.images = JSON.stringify(args.patch.images);
        }
        // faq: an array in the input but a JSON string in the DB (like Category.faq). useCases +
        // comparisonFacts are Json columns and can flow straight through the spread.
        if (args.patch.faq !== undefined) {
          data.faq = JSON.stringify(args.patch.faq);
        }

        const updated = await prisma.product.update({
          where: { id: existing.id },
          data,
        });
        // Re-embed best-effort (name/description/attributes may have changed).
        void import("@/lib/search/product-embeddings")
          .then((m) => m.upsertProductEmbedding(updated.id))
          .catch((err) =>
            console.error("[products.update] embedding-hook fejlede:", err),
          );
        // The patch cannot carry a slug (updateInput omits it): old and new are one URL.
        // `wasPublic`/`isPublic: true`: nothing can set `Product.status` to "draft" yet (GAP6 #595; the storefront hides a draft since STOREFRONT-DRAFT-FILTER) — feed it here the day the form or a tool can.
        scheduleIndexNowPing({ kind: "product", oldSlug: args.slug, newSlug: updated.slug, wasPublic: true, isPublic: true });
        return { id: updated.id, slug: updated.slug };
      },
    );
  },
});

export const deleteProduct = defineTool({
  name: "products.delete",
  description:
    "Soft-delete a product (sets deletedAt). The product disappears from the catalog but can be restored via audit.revert. Requires confirm: true.",
  scope: "products:write",
  gate: { ecommerce: true },
  input: deleteInput,
  output: productDeleteOutput,
  revertible: true,
  handler: async (args, ctx) => {
    return withAudit(
      {
        actor: ctx.actor,
        tool: "products.delete",
        args,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        before: () =>
          prisma.product.findFirst({
            where: { slug: args.slug, deletedAt: null },
          }),
      },
      async () => {
        const existing = await prisma.product.findFirst({
          where: { slug: args.slug, deletedAt: null },
          select: { id: true },
        });
        if (!existing) throw new Error(`Product not found (or already deleted): ${args.slug}`);

        await prisma.product.update({
          where: { id: existing.id },
          data: { deletedAt: new Date() },
        });
        // The URL now 404s — IndexNow takes "deleted" as a change too.
        scheduleIndexNowPing({ kind: "product", oldSlug: args.slug, wasPublic: true, isPublic: false });
        return { ok: true, slug: args.slug };
      },
    );
  },
});

// ── products.attach_image ────────────────────────────────────────────────────
//
// Append-only: adds an image URL to the product's existing images array.
// NOT in CONFIRM_REQUIRED — additive = low risk. Audit-logged via withAudit.
// The sourceId field stores the Unsplash photo id for attribution.

const attachImageInput = z.object({
  slug: z.string().min(1),
  imageUrl: z.string().url(),
  /** Valgfri alt-text — opbevares i argsJson for senere migration */
  alt: z.string().max(200).optional(),
  /** Source id for attribution (e.g. the Unsplash photo id). Audit-logged. */
  sourceId: z.string().optional(),
});

export const attachImage = defineTool({
  name: "products.attach_image",
  description:
    "Add an image URL to an existing product. Append-only - does not overwrite. Call this after images.search_unsplash when the admin has chosen an image. Confirmation is NOT required (additive). URL must be https.",
  scope: "products:write",
  gate: { ecommerce: true },
  input: attachImageInput,
  output: attachImageOutput,
  handler: async (args, ctx) => {
    return withAudit(
      {
        actor: ctx.actor,
        tool: "products.attach_image",
        args,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
      },
      async () => {
        const product = await prisma.product.findFirst({
          where: { slug: args.slug, deletedAt: null },
          select: { id: true, images: true },
        });
        if (!product) throw new Error(`Product not found: ${args.slug}`);

        const existing = parseProductImages(product.images);
        // Skip if the image is already there (dedupe)
        if (existing.includes(args.imageUrl)) {
          return {
            ok: true,
            slug: args.slug,
            alreadyAttached: true,
            totalImages: existing.length,
          };
        }

        const next = [...existing, args.imageUrl];
        await prisma.product.update({
          where: { id: product.id },
          data: { images: JSON.stringify(next) },
        });

        return {
          ok: true,
          slug: args.slug,
          attached: args.imageUrl,
          totalImages: next.length,
        };
      },
    );
  },
});

export const productsTools = [
  searchProducts,
  getProduct,
  createProduct,
  updateProduct,
  deleteProduct,
  attachImage,
];
