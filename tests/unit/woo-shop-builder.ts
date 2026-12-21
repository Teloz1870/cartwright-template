import type { WooTransport } from "@/lib/woo/client";
import type { WooStock, WooStoreCategory, WooStoreProduct } from "@/lib/woo/types";
import { wooFixtures, type RecordedCall } from "./woo-fixture-shop";

/**
 * A WooCommerce shop a test writes itself, for the W21-live-2a-5 product apply: the
 * Store API's categories and products, and wc/v3's stock, from plain data. Nothing
 * is taken from a real shop; a product is the fixture's simple product 101 with its
 * own id, names, keys, price and categories. Every call is recorded.
 *
 * W21-VAR-0 adds variable products (spec 2026-12-13-w21-variants §3.A, §4): a product with `axes` is a
 * variable parent, and `variations` are its children. The shop then answers the three shapes the variant
 * import reads, as WooCommerce 11.3.2 builds them:
 * - the Store API variation listing (`wc/store/v1/products?type=variation`): `attributes` is always `[]`
 *   (a variation's attributes are strings, which `ProductSchema::get_attributes` filters out, :745-747), the
 *   pairs are in `variation` ("Størrelse: 40 cm", `wc_get_formatted_variation`) and in `permalink`
 *   (`?attribute_<key>=<value>`, `WC_Product_Variation::get_permalink`, "Any" left out). Published rows only;
 *   `stock_status` keeps the statuses asked for, else the shop's hide-out-of-stock option drops `outofstock`
 *   (`ProductQuery.php:539-545`);
 * - the parent's `variations[]`: its VISIBLE children only (published, not out of stock under
 *   hide-out-of-stock), in `menu_order`, id order, each `{ id, attributes[{ name, value }] }` with the term
 *   slug for a global axis, the text for a local one, `null` for "Any" (`ProductSchema::get_variations`);
 * - wc/v3 `products/{id}/variations`: every status (`status=any`, the default here), paged with
 *   `X-WP-Total`/`X-WP-TotalPages`, `attributes[{ id, name, slug, option }]` where `name` follows
 *   `get_attribute_taxonomy_name` (a `pa_<slug>` attribute of the parent wins over a local `<slug>` one, so a
 *   local axis can carry a global axis's label), `manage_stock` possibly `"parent"`.
 * A product without `axes`, and a shop without `variations` or `hideOutOfStock`, answer as before.
 */

export const BUILT_SHOP = "https://shop.example.test";

export type BuiltCategory = { id: number; slug: string; parent?: number; name?: string };
/** A term: a global axis's term name and slug; a local axis's option is its own slug (`slug` left out). */
export type BuiltTerm = { name: string; slug?: string };
/**
 * One attribute of a variable product. `taxonomy` ("pa_x") makes it global; without it it is local, and `key`
 * is the sanitized name Woo stores its pairs under (`attribute_<key>`), given here, never derived (that port is
 * VAR-5a's). `variation: false` is an attribute shown but not used for variations.
 */
export type BuiltAxis = { label: string; taxonomy?: string; key?: string; terms: BuiltTerm[]; variation?: boolean };
export type BuiltProduct = {
  id: number;
  slug: string;
  cats: number[];
  sku?: string;
  price?: string;
  name?: string;
  type?: string;
  path?: string;
  /** Paths on the shop, hero first; none unless a test names them (the fixture's own images are left out). */
  images?: string[];
  /** Present: a variable parent. */
  axes?: BuiltAxis[];
  /** `false`: Woo has it (wc/v3 answers for it) but the Store API product listing does not list it. */
  listed?: boolean;
};
export type BuiltVariationStatus = "publish" | "private" | "draft" | "pending" | "future";
export type BuiltVariation = {
  id: number;
  parent: number;
  /** One per variation axis of the parent, in its order: a global axis's term slug, a local axis's text, `null` = "Any". */
  values: (string | null)[];
  status?: BuiltVariationStatus;
  /** Absent or "": no own SKU, and Woo reports the parent's. */
  sku?: string;
  /** The price now, in minor units as the Store API sends it; "" = none (the Store API then sends "0", wc/v3 ""). Default "10000". */
  price?: string;
  /** Default: `price`. A `regularPrice` above `price` puts the variation on sale. */
  regularPrice?: string;
  saleFrom?: string | null;
  saleTo?: string | null;
  /** What Woo (or a plugin) says; default: published and priced. */
  purchasable?: boolean;
  /**
   * `true`: the child counts its own stock. Otherwise (absent, `false`, `"parent"`) it does not, and under a parent
   * that counts stock (`shop.stock[parent].manage_stock: true`) Woo reports `"parent"` and the parent's count,
   * status and backorders; under one that does not, `false` and the child's own fields.
   */
  manageStock?: boolean | "parent";
  /** Default: 0 when managed, else null (ignored when the child inherits the parent's). */
  stockQuantity?: number | null;
  /** Default: from the count when the child counts its own stock (`countedStatus`), else "instock". */
  stockStatus?: string;
  backorders?: string;
  menuOrder?: number;
  /** Its own image. Absent or `null`: none of its own, and wc/v3 shows the parent's hero (`variationImage`). */
  image?: { id: number; src: string } | null;
};
export type BuiltShop = {
  categories: BuiltCategory[];
  products: BuiltProduct[];
  stock?: Record<number, Partial<WooStock>>;
  /** The bytes the shop serves at a path; one it lacks answers 404. */
  files?: Record<string, Uint8Array>;
  variations?: BuiltVariation[];
  /** Woo's `woocommerce_hide_out_of_stock_items`. */
  hideOutOfStock?: boolean;
};

/** A category's address: its ancestors' slugs, then its own. */
function categoryPath(shop: BuiltShop, id: number): string {
  const byId = new Map(shop.categories.map((c) => [c.id, c]));
  const slugs: string[] = [];
  for (let at = byId.get(id), n = 0; at && n < 20; at = byId.get(at.parent ?? 0), n++) slugs.unshift(at.slug);
  return `/${slugs.join("/")}/`;
}

export function storeCategories(shop: BuiltShop): WooStoreCategory[] {
  return shop.categories.map((c) => ({ id: c.id, name: c.name ?? `Category ${c.id}`, slug: c.slug, parent: c.parent ?? 0, permalink: `${BUILT_SHOP}${categoryPath(shop, c.id)}`, description: "" }));
}

/** An image as the Store API row carries it. The builder invents no attachment ids (0), so the media lookup skips it. */
const storeImage = (path: string) => ({ id: 0, src: `${BUILT_SHOP}${path}`, thumbnail: "", srcset: "", sizes: "", name: path, alt: `Alt ${path}` });

const productPermalink = (shop: BuiltShop, p: BuiltProduct) => `${BUILT_SHOP}${p.path ?? `${p.cats.length ? categoryPath(shop, p.cats[0]) : "/"}${p.slug}/`}`;

/** The product's address sits under its first category's, so that one is its primary; the rest are its secondary categories. */
export function storeProducts(shop: BuiltShop): WooStoreProduct[] {
  const template = wooFixtures().products.find((p) => p.type === "simple");
  if (!template) throw new Error("the fixture shop has no simple product");
  const link = (id: number) => ({ id, name: `Category ${id}`, slug: shop.categories.find((c) => c.id === id)?.slug ?? `c${id}`, link: `${BUILT_SHOP}${categoryPath(shop, id)}` });
  return shop.products.map((p) => {
    const row = {
      ...template,
      id: p.id,
      type: p.type ?? "simple",
      name: p.name ?? `Product ${p.id}`,
      slug: p.slug,
      sku: p.sku ?? "",
      permalink: productPermalink(shop, p),
      prices: { ...template.prices, price: p.price ?? "10000" },
      categories: p.cats.map(link),
      images: (p.images ?? []).map(storeImage),
    };
    return p.axes ? { ...row, ...variableFacts(shop, p, template.prices) } : row;
  });
}

/* ---------------------------------------------------------------- variable products */

const axesOf = (p: BuiltProduct) => (p.axes ?? []).filter((a) => a.variation !== false);
const termSlug = (t: BuiltTerm) => t.slug ?? t.name;
/** Where Woo stores a pair: `pa_x` for a global axis, the local axis's sanitized name otherwise. */
const keyOf = (a: BuiltAxis) => a.taxonomy ?? a.key ?? a.label.toLowerCase();
/** A global axis's value is a term slug; shown, it is the term's name. A local axis's value is shown as it is. */
const shownValue = (a: BuiltAxis, value: string) => (a.taxonomy ? (a.terms.find((t) => termSlug(t) === value)?.name ?? value) : value);
const statusOf = (v: BuiltVariation) => v.status ?? "publish";
/**
 * A product that counts its own stock takes its status from the count (`WC_Product::validate_props`,
 * abstract-wc-product.php:1517-1538): above 0 in stock, else on backorder when it allows backorders, else out of
 * stock. The ONE rule for a counting parent (`parentStockRow`) and a counting child (`childStock`).
 */
const countedStatus = (quantity: number | null, backorders: string) => ((quantity ?? 0) > 0 ? "instock" : backorders !== "no" ? "onbackorder" : "outofstock");
/**
 * A variation's stock as Woo answers it ('view' context). A child that does not count its own stock under a parent
 * that does reports `manage_stock: "parent"` and inherits the parent's count, status AND backorder policy
 * (`WC_Product_Variation::get_manage_stock` / `get_stock_quantity` / `get_stock_status` / `get_backorders`); its own
 * stored values are then not shown. Everywhere a child's stock is read (both listings, `variations[]`, the parent's
 * synced status, wc/v3) reads it here.
 */
function childStock(shop: BuiltShop, v: BuiltVariation): { manage: boolean | "parent"; quantity: number | null; status: string; backorders: string } {
  const own = v.manageStock === true;
  if (!own && shop.stock?.[v.parent]?.manage_stock === true) {
    const parent = parentStockRow(shop, v.parent);
    return { manage: "parent", quantity: parent.stock_quantity, status: parent.stock_status, backorders: parent.backorders };
  }
  const quantity = v.stockQuantity !== undefined ? v.stockQuantity : own ? 0 : null;
  const backorders = v.backorders ?? "no";
  return { manage: own, quantity, status: v.stockStatus ?? (own ? countedStatus(quantity, backorders) : "instock"), backorders };
}
const stockStatusOf = (shop: BuiltShop, v: BuiltVariation) => childStock(shop, v).status;
const priceOf = (v: BuiltVariation) => v.price ?? "10000";
const purchasableOf = (v: BuiltVariation) => v.purchasable ?? (statusOf(v) === "publish" && priceOf(v) !== "");
const childrenOf = (shop: BuiltShop, parent: number) => (shop.variations ?? []).filter((v) => v.parent === parent);
const byMenuOrder = (a: BuiltVariation, b: BuiltVariation) => (a.menuOrder ?? 0) - (b.menuOrder ?? 0) || a.id - b.id;

/** PHP `urlencode`, which `get_permalink` runs on every key and value: a space is `+`, only `-_.` stay as they are. */
export const phpUrlencode = (s: string) =>
  encodeURIComponent(s)
    .replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");

/** The children Woo shows: published, and not out of stock while the shop hides that (`read_children`, visible). */
export function visibleChildren(shop: BuiltShop, parent: number): BuiltVariation[] {
  return childrenOf(shop, parent)
    .filter((v) => statusOf(v) === "publish" && !(shop.hideOutOfStock && stockStatusOf(shop, v) === "outofstock"))
    .sort(byMenuOrder);
}

/** A variable parent's stock status, synced from its published and private children (`sync_stock_status`). */
function syncedStockStatus(shop: BuiltShop, parent: number): string {
  const all = childrenOf(shop, parent).filter((v) => statusOf(v) === "publish" || statusOf(v) === "private").map((v) => stockStatusOf(shop, v));
  return all.includes("instock") ? "instock" : all.includes("onbackorder") ? "onbackorder" : "outofstock";
}

/**
 * A variable parent's own stock, the ONE answer both wc/v3 (`products?include=`) and the Store API (`is_in_stock`,
 * the `stock_status` filter) read. Woo's default leaves stock to the children: `manage_stock: false`, no count, the
 * status synced from them (`WC_Product_Variable::validate_props`). `shop.stock[id]` overrides any field; a managed
 * parent without its own status takes it from its count (`WC_Product::validate_props`: above 0 in stock, else on
 * backorder when it allows backorders, else out of stock).
 */
export function parentStockRow(shop: BuiltShop, id: number): Omit<WooStock, "id"> {
  const own = shop.stock?.[id] ?? {};
  const managed = own.manage_stock === true;
  const quantity = own.stock_quantity !== undefined ? own.stock_quantity : managed ? 0 : null;
  const backorders = own.backorders ?? "no";
  const status = own.stock_status ?? (managed ? countedStatus(quantity, backorders) : syncedStockStatus(shop, id));
  return { catalog_visibility: own.catalog_visibility ?? "visible", manage_stock: managed, stock_quantity: quantity, stock_status: status, backorders };
}

function variableFacts(shop: BuiltShop, p: BuiltProduct, currency: WooStoreProduct["prices"]) {
  const visible = visibleChildren(shop, p.id);
  // Woo's parent price is the lowest of its visible, priced children's; with none it has no price, which
  // the Store API sends as "0" beside `is_purchasable: false` (spec §3.B, WD-6).
  const priced = visible.filter((v) => priceOf(v) !== "");
  const prices = priced.map((v) => Number(priceOf(v)));
  const min = prices.length ? String(Math.min(...prices)) : "0";
  // Woo keeps each child's raw regular price (an empty one stays "") in `get_variation_prices`, sorts them as
  // strings (`asort`: "" before any number) and takes the first; the Store API then fills an empty one with the
  // PARENT's price (`storeMoney`). So the fallback comes after the aggregation, never per child.
  const rawRegular = priced.map((v) => v.regularPrice ?? priceOf(v));
  const lowestRegular = rawRegular.includes("") ? "" : rawRegular.length ? String(Math.min(...rawRegular.map(Number))) : "";
  const range = prices.length && Math.min(...prices) !== Math.max(...prices) ? { min_amount: min, max_amount: String(Math.max(...prices)) } : null;
  const stock = parentStockRow(shop, p.id).stock_status;
  return {
    type: "variable",
    prices: { ...currency, price: min, regular_price: storeMoney(lowestRegular, min), sale_price: min, price_range: range },
    attributes: (p.axes ?? []).map((a, i) => ({
      id: a.taxonomy ? i + 1 : 0,
      name: a.label,
      taxonomy: a.taxonomy ?? null,
      has_variations: a.variation !== false,
      terms: a.terms.map((t, j) => ({ id: a.taxonomy ? 100 * (i + 1) + j : 0, name: t.name, slug: termSlug(t), default: false })),
    })),
    variations: visible.map((v) => ({ id: v.id, attributes: axesOf(p).map((a, i) => ({ name: a.label, value: v.values[i] ?? null })) })),
    is_purchasable: priced.length > 0,
    is_in_stock: stock !== "outofstock",
    is_on_backorder: stock === "onbackorder",
  };
}

/** The parent a variation names, also one the Store API does not list; an orphan's parent may be unknown to Woo too. */
const parentOf = (shop: BuiltShop, v: BuiltVariation) => shop.products.find((p) => p.id === v.parent);

function pairsOf(p: BuiltProduct | undefined, v: BuiltVariation): { axis: BuiltAxis; value: string }[] {
  const axes = p ? axesOf(p) : [];
  return axes.flatMap((axis, i) => (v.values[i] === null || v.values[i] === undefined || v.values[i] === "" ? [] : [{ axis, value: v.values[i] as string }]));
}

function variationPermalink(shop: BuiltShop, v: BuiltVariation): string {
  const p = parentOf(shop, v);
  const base = p ? productPermalink(shop, p) : `${BUILT_SHOP}/?p=${v.parent}`;
  const query = pairsOf(p, v).map(({ axis, value }) => `${phpUrlencode(`attribute_${keyOf(axis)}`)}=${phpUrlencode(value)}`);
  // `add_query_arg` (class-wc-product-variation.php:189) adds to a query the address already has: a plain permalink
  // (`/?post_type=product&p=10`) gets `&`, never a second `?`.
  return query.length ? `${base}${base.includes("?") ? "&" : "?"}${query.join("&")}` : base;
}

/**
 * wc/v3's image for a variation: its own, else the parent's hero, as Woo's view context answers
 * (`WC_Product_Variation::get_image_id`, class-wc-product-variation.php:373-381); `null` only when the parent has none.
 */
function variationImage(p: BuiltProduct | undefined, v: BuiltVariation) {
  if (v.image) return v.image;
  const hero = p?.images?.[0];
  if (!hero) return null;
  const { id, src, name, alt } = storeImage(hero);
  return { id, src, name, alt };
}

/**
 * A Store API money field. Woo's price function reads `get_price()` when the amount it is given is empty
 * (`wc_get_price_excluding_tax`, wc-product-functions.php:1633), and `MoneyFormatter::format` turns an empty
 * price into "0" (`floatval`). So an unpriced variation is sent as "0" beside `is_purchasable: false`, never "".
 */
const storeMoney = (amount: string | undefined, price: string) => (amount === undefined || amount === "" ? price : amount) || "0";

/** One row of `wc/store/v1/products?type=variation`. */
export function storeVariation(shop: BuiltShop, v: BuiltVariation) {
  const p = parentOf(shop, v);
  const stock = stockStatusOf(shop, v);
  const price = priceOf(v);
  return {
    id: v.id,
    parent: v.parent,
    type: "variation",
    name: p?.name ?? `Product ${v.parent}`,
    variation: pairsOf(p, v)
      .map(({ axis, value }) => `${axis.label}: ${shownValue(axis, value)}`)
      .join(", "),
    permalink: variationPermalink(shop, v),
    sku: v.sku || p?.sku || "",
    prices: { price: storeMoney(price, price), regular_price: storeMoney(v.regularPrice, price), sale_price: storeMoney(price, price), currency_code: "DKK", currency_minor_unit: 2 },
    attributes: [],
    variations: [],
    is_purchasable: purchasableOf(v),
    is_in_stock: stock !== "outofstock",
    is_on_backorder: stock === "onbackorder",
  };
}

/** The Store API variation listing: published rows; `stock_status` keeps those asked for, else hide-out-of-stock drops `outofstock`. */
export function storeVariations(shop: BuiltShop, stockStatus: readonly string[] | null) {
  return (shop.variations ?? [])
    .filter((v) => statusOf(v) === "publish")
    .filter((v) => (stockStatus ? stockStatus.includes(stockStatusOf(shop, v)) : !(shop.hideOutOfStock && stockStatusOf(shop, v) === "outofstock")))
    .map((v) => storeVariation(shop, v));
}

/** wc/v3 keeps decimal major units: "45000" minor is "450". */
const major = (minor: string) => (minor === "" ? "" : String(Number(minor) / 100));

/** The label wc/v3 gives a pair (`get_attribute_taxonomy_name`): the parent's `pa_<slug>` attribute first, then a local `<slug>`. */
function wcV3Name(p: BuiltProduct, key: string): string {
  const slug = key.replace(/^pa_/, "");
  const axes = p.axes ?? [];
  const found = axes.find((a) => a.taxonomy === `pa_${slug}`) ?? axes.find((a) => !a.taxonomy && keyOf(a) === slug);
  return found ? found.label : slug;
}

/** One row of wc/v3 `products/{id}/variations`, with the fields the spec's `_fields` names. */
export function wcV3Variation(shop: BuiltShop, v: BuiltVariation) {
  const p = parentOf(shop, v);
  const price = priceOf(v);
  const regular = v.regularPrice ?? price;
  const onSale = price !== "" && regular !== "" && Number(regular) > Number(price);
  const stock = childStock(shop, v);
  return {
    id: v.id,
    parent_id: v.parent,
    status: statusOf(v),
    sku: v.sku || p?.sku || "",
    price: major(price),
    regular_price: major(regular),
    sale_price: onSale ? major(price) : "",
    on_sale: onSale,
    date_on_sale_from_gmt: v.saleFrom ?? null,
    date_on_sale_to_gmt: v.saleTo ?? null,
    attributes: p
      ? pairsOf(p, v).map(({ axis, value }) => ({
          id: axis.taxonomy ? (p.axes ?? []).indexOf(axis) + 1 : 0,
          name: wcV3Name(p, keyOf(axis)),
          slug: keyOf(axis),
          option: shownValue(axis, value),
        }))
      : [],
    manage_stock: stock.manage,
    stock_quantity: stock.quantity,
    stock_status: stock.status,
    backorders: stock.backorders,
    menu_order: v.menuOrder ?? 0,
    image: variationImage(p, v),
    permalink: variationPermalink(shop, v),
    purchasable: purchasableOf(v),
  };
}

/** wc/v3's parent attributes, which VAR-4 reads by widening the keyed stock call for variable ids. */
function wcV3ParentFacts(p: BuiltProduct) {
  return {
    type: "variable",
    attributes: (p.axes ?? []).map((a, i) => ({
      id: a.taxonomy ? i + 1 : 0,
      name: a.taxonomy ? a.label : wcV3Name(p, keyOf(a)),
      slug: keyOf(a),
      position: i,
      visible: true,
      variation: a.variation !== false,
      options: a.terms.map((t) => t.name),
    })),
    default_attributes: [],
  };
}

/** A page of `rows` and WordPress's totals: `per_page` (default `perPage`, at most 100) and `page` (default 1). */
function paged(rows: unknown[], url: URL, perPage: number): Response {
  const per = Math.min(100, Math.max(1, Number(url.searchParams.get("per_page") ?? perPage) || perPage));
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
  return Response.json(rows.slice((page - 1) * per, page * per), {
    headers: { "x-wp-total": String(rows.length), "x-wp-totalpages": String(Math.ceil(rows.length / per)) },
  });
}

/** wc/v3's default for a SIMPLE product the test says nothing of: Woo counts 5 and sells no more (a variable parent: `parentStockRow`). */
export const DEFAULT_STOCK = { manage_stock: true, stock_quantity: 5, stock_status: "instock", backorders: "no", catalog_visibility: "visible" } as const;

const listOf = (raw: string | null) => (raw === null ? null : raw.split(",").filter(Boolean));

/** `shop` is read at every request, so a test may change it between runs. */
export function builtTransport(shop: () => BuiltShop, calls: RecordedCall[] = []): WooTransport {
  return async (raw, init) => {
    const url = new URL(raw);
    calls.push({ url, init });
    const route = url.pathname.replace(/^\/wp-json\//, "");
    const now = shop();
    if (url.pathname.startsWith("/wp-content/")) {
      const bytes = now.files?.[url.pathname];
      return bytes ? new Response(new Uint8Array(bytes), { headers: { "content-length": String(bytes.byteLength) } }) : new Response("missing", { status: 404 });
    }
    if (route === "wc/v3/products") {
      const ids = (url.searchParams.get("include") ?? "").split(",").filter(Boolean).map(Number);
      return Response.json(
        ids.map((id) => {
          const variable = now.products.find((p) => p.id === id && p.axes);
          // A variable parent answers its own stock row, as the Store API does; never the simple-product default.
          return variable ? { id, ...parentStockRow(now, id), ...wcV3ParentFacts(variable) } : { id, ...DEFAULT_STOCK, ...now.stock?.[id] };
        }),
      );
    }
    const family = /^wc\/v3\/products\/(\d+)\/variations$/.exec(route);
    if (family) {
      const parent = now.products.find((p) => p.id === Number(family[1]));
      if (!parent) return Response.json({ code: "woocommerce_rest_product_invalid_id" }, { status: 404 });
      const status = url.searchParams.get("status") ?? "any";
      const rows = childrenOf(now, parent.id).filter((v) => status === "any" || statusOf(v) === status);
      return paged(
        rows.map((v) => wcV3Variation(now, v)),
        url,
        10,
      );
    }
    if (route === "wc/store/v1/products" && url.searchParams.get("type") === "variation") {
      return paged(storeVariations(now, listOf(url.searchParams.get("stock_status"))), url, 10);
    }
    const rows =
      route === "wc/store/v1/products/categories" ? storeCategories(now)
        : route === "wc/store/v1/products" ? listedProducts(now, listOf(url.searchParams.get("stock_status")))
          : route === "wp/v2/product" ? []
            : null;
    if (!rows) return new Response("[]", { status: 404 });
    const body = url.searchParams.get("page") === "1" || route === "wp/v2/product" ? rows : [];
    return Response.json(body, { headers: { "x-wp-total": String(rows.length), "x-wp-totalpages": "1" } });
  };
}

/** The Store API product listing: the listed products, filtered on stock status as the variation listing is. */
function listedProducts(shop: BuiltShop, stockStatus: readonly string[] | null): WooStoreProduct[] {
  const statusOfProduct = (p: BuiltProduct) => (p.axes ? parentStockRow(shop, p.id).stock_status : (shop.stock?.[p.id]?.stock_status ?? DEFAULT_STOCK.stock_status));
  const keep = new Set(
    shop.products
      .filter((p) => p.listed !== false)
      .filter((p) => (stockStatus ? stockStatus.includes(statusOfProduct(p)) : !(shop.hideOutOfStock && statusOfProduct(p) === "outofstock")))
      .map((p) => p.id),
  );
  return storeProducts(shop).filter((p) => keep.has(p.id));
}

/* ---------------------------------------------------------------- edge families (named, for later slices) */

/** `stock`: the parents' own stock rows, where a family needs one (spread into a shop, it is the shop's `stock`). */
export type BuiltFamily = { products: BuiltProduct[]; variations: BuiltVariation[]; stock?: Record<number, Partial<WooStock>> };

const SIZE: BuiltAxis = { label: "Størrelse", taxonomy: "pa_stoerrelse", terms: [{ name: "40 cm", slug: "40-cm" }, { name: "60 cm", slug: "60-cm" }] };
const COLOUR: BuiltAxis = { label: "Farve", taxonomy: "pa_farve", terms: [{ name: "Rød", slug: "roed" }, { name: "Blå", slug: "blaa" }] };
const parentAt = (id: number, axes: BuiltAxis[], more: Partial<BuiltProduct> = {}): BuiltProduct => ({ id, slug: `familie-${id}`, name: `Familie ${id}`, sku: `F${id}`, cats: [], axes, ...more });
const childAt = (id: number, parent: number, values: (string | null)[], more: Partial<BuiltVariation> = {}): BuiltVariation => ({ id, parent, values, sku: `F${parent}-${id}`, price: "10000", ...more });

/**
 * Edge families the builder can produce (spec §4's shop-builder bullets, brief W21-VAR-0 item 5). Each takes the
 * parent's id and numbers its children `id + 1…`. Unused until VAR-4+; `edgeShop()` puts them all in one shop.
 */
export const EDGE = {
  /** A global axis (da_DK slugs: `pa_stoerrelse`, `roed`) and a local one ("Finish", raw text). */
  globalAndLocal: (id: number): BuiltFamily => ({
    products: [parentAt(id, [SIZE, COLOUR, { label: "Finish", key: "finish", terms: [{ name: "Mat" }, { name: "Blank" }] }])],
    variations: [childAt(id + 1, id, ["40-cm", "roed", "Mat"]), childAt(id + 2, id, ["60-cm", "blaa", "Blank"])],
  }),
  /** WD-4: the parent has global `pa_farve` labelled "Kulør" and a local "Farve" (key `farve`); wc/v3 names both pairs "Kulør". */
  localNamedLikeGlobal: (id: number): BuiltFamily => ({
    products: [parentAt(id, [{ ...COLOUR, label: "Kulør" }, { label: "Farve", key: "farve", terms: [{ name: "Natur" }, { name: "Sort" }] }])],
    variations: [childAt(id + 1, id, ["roed", "Natur"]), childAt(id + 2, id, ["blaa", "Sort"])],
  }),
  /** A child with no own SKU: Woo reports the parent's. */
  noOwnSku: (id: number): BuiltFamily => ({ products: [parentAt(id, [SIZE])], variations: [childAt(id + 1, id, ["40-cm"], { sku: "" }), childAt(id + 2, id, ["60-cm"])] }),
  /** `"0"` sold for nothing, and `"0"` Woo refuses to sell. */
  zeroPrice: (id: number): BuiltFamily => ({
    products: [parentAt(id, [SIZE])],
    variations: [childAt(id + 1, id, ["40-cm"], { price: "0", purchasable: true }), childAt(id + 2, id, ["60-cm"], { price: "0", purchasable: false })],
  }),
  /** "Any" on the size axis. */
  anyValue: (id: number): BuiltFamily => ({ products: [parentAt(id, [SIZE, COLOUR])], variations: [childAt(id + 1, id, [null, "roed"]), childAt(id + 2, id, ["60-cm", "blaa"])] }),
  /** `manage_stock: "parent"` under a stock-managing parent (5 in stock), and a managed child at negative stock on backorder. */
  pooledAndBackordered: (id: number): BuiltFamily => ({
    products: [parentAt(id, [SIZE])],
    stock: { [id]: { manage_stock: true, stock_quantity: 5, backorders: "no" } },
    variations: [
      childAt(id + 1, id, ["40-cm"], { manageStock: "parent" }),
      childAt(id + 2, id, ["60-cm"], { manageStock: true, stockQuantity: -3, stockStatus: "onbackorder", backorders: "notify" }),
    ],
  }),
  /** One published child beside a private, a draft and a future one (all with sizes the parent has). */
  statuses: (id: number): BuiltFamily => ({
    products: [parentAt(id, [{ ...SIZE, terms: [...SIZE.terms, { name: "80 cm", slug: "80-cm" }, { name: "100 cm", slug: "100-cm" }] }])],
    variations: [
      childAt(id + 1, id, ["40-cm"]),
      childAt(id + 2, id, ["60-cm"], { status: "private" }),
      childAt(id + 3, id, ["80-cm"], { status: "draft" }),
      childAt(id + 4, id, ["100-cm"], { status: "future" }),
    ],
  }),
  /** A child whose parent the Store API does not list (da_DK slugs `udgaaet`, `roed`). */
  orphan: (id: number): BuiltFamily => ({
    products: [parentAt(id, [COLOUR], { slug: "udgaaet", listed: false })],
    variations: [childAt(id + 1, id, ["roed"])],
  }),
  /** Every child out of stock: under hide-out-of-stock the parent shows price "0" and `!is_purchasable`. */
  allOutOfStock: (id: number): BuiltFamily => ({
    products: [parentAt(id, [SIZE])],
    variations: [childAt(id + 1, id, ["40-cm"], { stockStatus: "outofstock" }), childAt(id + 2, id, ["60-cm"], { stockStatus: "outofstock" })],
  }),
  /** On sale until a set date. */
  saleWithEnd: (id: number): BuiltFamily => ({
    products: [parentAt(id, [SIZE])],
    variations: [childAt(id + 1, id, ["40-cm"], { price: "8000", regularPrice: "10000", saleTo: "2027-01-31T22:59:59" }), childAt(id + 2, id, ["60-cm"])],
  }),
  /** Catalog mode: every priced child `!is_purchasable`. */
  catalogMode: (id: number): BuiltFamily => ({
    products: [parentAt(id, [SIZE])],
    variations: [childAt(id + 1, id, ["40-cm"], { purchasable: false }), childAt(id + 2, id, ["60-cm"], { purchasable: false })],
  }),
  /** Two children with one slug combination: Woo sells the first by `menu_order`, id. */
  sameCombination: (id: number): BuiltFamily => ({
    products: [parentAt(id, [SIZE])],
    variations: [childAt(id + 1, id, ["40-cm"], { menuOrder: 2 }), childAt(id + 2, id, ["40-cm"], { menuOrder: 1 })],
  }),
  /** Two terms with one name and different slugs: distinct in Woo, indistinguishable by name. */
  sameTermName: (id: number): BuiltFamily => ({
    products: [parentAt(id, [{ label: "Farve", taxonomy: "pa_farve", terms: [{ name: "Rød", slug: "roed" }, { name: "Rød", slug: "roed-2" }] }])],
    variations: [childAt(id + 1, id, ["roed"]), childAt(id + 2, id, ["roed-2"])],
  }),
} satisfies Record<string, (id: number) => BuiltFamily>;

/** Every edge family in one shop, parents at 5000, 5100, …; `hideOutOfStock` on, so `allOutOfStock` shows its hidden price. */
export function edgeShop(): BuiltShop {
  const families = Object.values(EDGE).map((make, i) => make(5000 + 100 * i));
  return {
    categories: [],
    products: families.flatMap((f) => f.products),
    variations: families.flatMap((f) => f.variations),
    stock: Object.assign({}, ...families.map((f) => f.stock ?? {})),
    hideOutOfStock: true,
  };
}
