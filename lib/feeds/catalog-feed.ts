import "server-only";

import { prisma } from "@/lib/db";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import { getBrand } from "@/lib/brand";
import { routing } from "@/i18n/routing";
import { resolveProductImageUrls } from "@/lib/media/shim";
import { flattenPrimitiveAttributes } from "@/lib/product-attributes";
import { productHref } from "@/lib/urls";

/**
 * Neutral product feed item — one record per purchasable unit (the product, or
 * each variant when the product has variants). Serializers build on top of
 * this: the ACP feed (JSONL) today — a Google Merchant feed (XML) can reuse it.
 */
export type CatalogFeedItem = {
  /**
   * Id — the variant sku when the product has variants, otherwise the
   * product's own sku (`Product.sku`) when it can be an id (see `idSku`) AND
   * is free (see `skuIdsTaken`), otherwise the slug. Stable as long as the
   * catalogue stands still: a sku id is not reserved (see `skuIdsTaken`). Only
   * an item without variants is guaranteed an id that ACP sends back to that
   * very item, and only when ACP's trim leaves the id unchanged: a slug with
   * surrounding whitespace (only a SitePack restore writes one, see at `id`
   * below) does not, and a variant sku is unique only within its own product
   * (see the variants branch below).
   */
  id: string;
  title: string;
  description: string;
  /** Price in the smallest currency unit (øre/cents). */
  priceMinor: number;
  /** ISO-4217 currency code. */
  currency: string;
  availability: "in_stock" | "out_of_stock";
  /** Absolute product URL. */
  url: string;
  /** Absolute image URL, or null when the product has no images. */
  imageUrl: string | null;
  brand: string | null;
  category: string;
  /**
   * Flat product specifications (attribute name → value) from
   * Product.attributes (+ the variant attributes for variant items). Serialized
   * as Google `g:product_detail` (conversational attributes for AI Mode /
   * Gemini shopping). Undefined when the product has no primitive attributes.
   */
  attributes?: Record<string, string>;
};

/**
 * The feed's attribute flattening now lives in lib/product-attributes.ts, so
 * WebMCP's PDP descriptor CAN come to use exactly the same rule. On this
 * branch this feed is still the only caller: the descriptor half lives in the
 * PDP render track. The move is preparation, not parity achieved. The rule is
 * unchanged: only primitive values; nested objects/arrays are skipped
 * (tests/unit/catalog-feed-builder.test.ts holds it).
 */
const flatStringAttrs = flattenPrimitiveAttributes;

/**
 * Google's limit for an `id` in Merchant Center: 1–50 characters (product data
 * specification, "ID [id]"). A longer sku is no id; the item is listed under
 * its slug. Counted in UTF-16 units (`length`), which never counts fewer than
 * the characters: a sku with characters outside the BMP (emoji) can fall back
 * to the slug a little before 50 characters, but an id over 50 characters
 * never gets through.
 */
const GOOGLE_ID_MAX_CHARS = 50;

/**
 * The product's own sku, when it can be a feed id — otherwise null. ACP's
 * input schema (lib/acp/index.ts: lineItemSchema, `z.string().trim().min(1)`)
 * trims an item_id, so a sku with surrounding whitespace reaches the lookup as
 * a different string: " CW-MUG-01 " becomes "CW-MUG-01", which matches nothing
 * — or a different item (" cup " → the slug "cup"). Merchant Center also strips
 * whitespace around an id. A SitePack import stores a sku as it was. Empty, or
 * whitespace only, is no sku; neither is one over GOOGLE_ID_MAX_CHARS. Case is
 * left alone: Google may read two ids that differ only in capitals as the same
 * item, but a sku is not lowercased — it would then no longer be the value the
 * page and the sheet call the item. The rule lives here and not as an import
 * of the schema: the acp module depends on feeds, not the other way round
 * (scaffold/manifest.json); tests/unit/feed-acp-id-roundtrip.test.ts sends the
 * feed's ids through the real schema, so the two do not drift apart.
 */
function idSku(sku: string | null): string | null {
  return sku && sku === sku.trim() && sku.length <= GOOGLE_ID_MAX_CHARS ? sku : null;
}

/**
 * Strings that ACP's lookup of a bare item_id (lib/acp/index.ts:
 * resolveLineItem) matches BEFORE it tries an item's own sku: a live item's
 * slug and a variant sku on a live item. The query includes drafts, although
 * ACP does not order them (CART-DRAFT-FILTER): when a draft is published, the
 * lookups match its slug again, and a sku id that was already kept clear of it
 * does not move that day.
 * `Product.sku` and `slug` are each unique on their own, but not across each
 * other: item A with sku "cup" and item B with slug "cup" would otherwise give
 * two items with id "cup", and ACP (slug first) would send both to B. An item
 * whose sku is taken is listed under its slug as before. A sku id is not
 * reserved: if another item later gets that slug, or a variant that sku, the
 * item moves back to its slug — and an agent that still holds the older
 * feed's sku id then orders the other item (the line answers with its slug
 * and name). The check is case-sensitive, like the database's uniqueness: sku
 * "CUP" next to the slug "cup" is two ids here, but can be one item to
 * Merchant Center.
 *
 * Only queried when an item without variants has a sku that can be an id
 * (idSku). `Product.sku` is written by the Google Sheets sync (plugins/
 * google-workspace/lib/sheets-sync.ts — every row requires a sku, so every
 * item it has fetched has one) and by a SitePack restore; admin writes only
 * variant skus, the products.* tools no sku at all. A shop without items that
 * have their own sku pays nothing; a Sheets-synced shop pays on every feed
 * build: two extra full column reads (all non-deleted slugs, drafts included,
 * and all variant skus), bounded by the catalogue's size and without an IN
 * list. The feed routes are cached for 900 s (s-maxage).
 */
async function skuIdsTaken(
  products: Array<{ sku: string | null; variants: unknown[] }>,
): Promise<Set<string>> {
  if (!products.some((p) => p.variants.length === 0 && idSku(p.sku))) return new Set();
  const [slugs, variants] = await Promise.all([
    prisma.product.findMany({ where: { deletedAt: null }, select: { slug: true } }),
    prisma.productVariant.findMany({
      where: { product: { deletedAt: null } },
      select: { sku: true },
    }),
  ]);
  return new Set([...slugs.map((r) => r.slug), ...variants.map((v) => v.sku)]);
}

/**
 * Fetches the whole public catalogue as a neutral feed. Soft-deleted products
 * (`deletedAt`) and drafts (`status: "draft"`) are left out — the same
 * public-catalogue rule as the sitemap; a draft is not a public item.
 * Sold-out products STAY in the feed (availability: out_of_stock). Domain +
 * currency come from getBrand(), so the feed follows the operator's runtime
 * domain. Used by /api/acp/feed and /feed/google.xml.
 */
export async function getCatalogFeed(): Promise<CatalogFeedItem[]> {
  const [merged, products] = await Promise.all([
    getBrand(),
    prisma.product.findMany({
      where: LIVE_PRODUCT_WHERE,
      include: { category: true, variants: { orderBy: { sku: "asc" } } },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const taken = await skuIdsTaken(products);
  const base = merged.url.replace(/\/+$/, "");
  const currency = merged.policies.currency;
  const absolute = (img: string | undefined): string | null => {
    if (!img) return null;
    if (img.startsWith("http://") || img.startsWith("https://")) return img;
    return `${base}${img.startsWith("/") ? "" : "/"}${img}`;
  };

  const items: CatalogFeedItem[] = [];
  for (const p of products) {
    const imageUrl = absolute(resolveProductImageUrls(p)[0]);
    // The PDP lives under a locale; a bare `/product/x` costs every feed
    // consumer a 307. The feed's text is the base column, written in the
    // compile-time default locale. (The proxy may redirect `/` elsewhere when
    // an admin override is set; this link still answers 200, it is a locale
    // the shop serves. lib/request-locale.ts says why getBrand()'s value is
    // not trusted for this.)
    const url = `${base}${productHref({ slug: p.slug, permalink: p.permalink }, routing.defaultLocale)}`;
    const productAttrs = flatStringAttrs(p.attributes);
    if (p.variants.length > 0) {
      for (const v of p.variants) {
        // Variant item: product specs + the variant's own axes (variant wins).
        // The id is the variant's sku, which is unique only within its own
        // product (@@unique([productId, sku])): two products' variants can
        // share one, and a variant sku can be another item's slug. Then the id
        // appears twice, and ACP sends both to one item. A variant sku over
        // Google's 50 characters is also listed as it is. Older than FEED-SKU;
        // not fixed here.
        const combined = { ...(productAttrs ?? {}), ...(flatStringAttrs(v.attributes) ?? {}) };
        items.push({
          id: v.sku,
          title: p.name,
          description: p.description,
          priceMinor: v.priceDkk,
          currency,
          availability: v.stock > 0 ? "in_stock" : "out_of_stock",
          url,
          imageUrl,
          brand: p.brand,
          category: p.category.name,
          attributes: Object.keys(combined).length ? combined : undefined,
        });
      }
    } else {
      const sku = idSku(p.sku);
      items.push({
        // The same identity as the PDP's Product JSON-LD (`product.sku || …`),
        // so Merchant Center / ACP and the page agree on the item — when the
        // sku is free (skuIdsTaken); otherwise the slug. Either way ACP finds
        // exactly this item by the id, when ACP's trim leaves it unchanged, and
        // a sku id is shared by no other item (a variant sku can share a slug,
        // see above). An empty sku, one ACP would trim, or one over 50
        // characters (idSku) counts as none. Slug for an item without a sku —
        // there the page says the database id, which the feed has never used.
        // The slug is listed as it is: admin, the products.* tools, CSV,
        // Sheets, scrape and hoptify write only [a-z0-9-], but a SitePack
        // restore keeps a slug as it was, so "cup " reaches ACP as "cup" — a
        // different item, or none (older than FEED-SKU; SITEPACK-SLUG-VALIDATE).
        // Nor is the slug held under Google's 50 characters (also older).
        id: sku && !taken.has(sku) ? sku : p.slug,
        title: p.name,
        description: p.description,
        priceMinor: p.priceDkk,
        currency,
        availability: p.stock > 0 ? "in_stock" : "out_of_stock",
        url,
        imageUrl,
        brand: p.brand,
        category: p.category.name,
        attributes: productAttrs,
      });
    }
  }
  return items;
}
