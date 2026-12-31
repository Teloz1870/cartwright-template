/**
 * W21-live — the WooCommerce shapes the live importer reads from the PUBLIC
 * Store API (`wc/store/v1`) and `wp/v2`. Only the fields it uses are typed;
 * the rest of a response is ignored. No `server-only` anywhere in `lib/woo/`:
 * the same code runs from a script and from the tool.
 */

export type WooRef = { id: number; slug: string; name?: string; link?: string };

/** Amounts in the currency's MINOR unit: `"12500"` + 2 = 125.00, in `currency_code` (ISO 4217). */
export type WooPrices = { price: string; regular_price: string; sale_price: string; currency_code: string; currency_minor_unit: number };

/**
 * One of a product's images in the Store API: `id` is the media library's post id, `src` the file WordPress
 * serves as "full" (since 5.3 the `-scaled` copy of a big upload, never the original), `srcset` the size
 * variants as `<url> <n>w, …`.
 */
export type WooStoreImage = { id: number; src: string; thumbnail: string; srcset: string; sizes: string; name: string; alt: string };

export type WooStoreProduct = {
  id: number;
  parent: number;
  type: "simple" | "variable" | "grouped" | "external" | (string & {});
  slug: string;
  /** Where Woo serves the product — the import's URL key, never rebuilt. */
  permalink: string;
  name: string;
  sku: string;
  description: string;
  short_description: string;
  prices: WooPrices;
  categories: WooRef[];
  tags: WooRef[];
  /**
   * In the parent's order. `name` is the label the shopper sees; `taxonomy` is `pa_<slug>` for a global attribute,
   * null for one typed on the product; `has_variations` marks an axis of a variable product. A term's `slug` is
   * what a global axis's variation value names (W21-VAR spec §3.A).
   */
  attributes: { id: number; name: string; taxonomy: string | null; has_variations?: boolean; terms: WooRef[] }[];
  /**
   * A variable parent's VISIBLE children only, each with its pairs in the axes' order: `value` is the term slug on a
   * global axis, the text on a local one, null for Woo's "Any" (`ProductSchema::get_variations`).
   */
  variations?: { id: number; attributes: { name: string; value: string | null }[] }[];
  grouped_products?: number[];
  /** In Woo's order: [0] is the product image, the rest its gallery. */
  images: WooStoreImage[];
};

/**
 * `products?type=variation`: every published variation, tied to its parent only by `parent`. `attributes` is
 * always empty here (a variation's attributes are strings, which the Store API filters out); its pairs are in
 * `variation` ("Størrelse: 40 cm") and in `permalink` (`?attribute_<key>=<value>`).
 */
export type WooStoreVariation = Pick<WooStoreProduct, "id" | "parent" | "sku" | "prices" | "permalink"> & {
  type: "variation" | (string & {});
  variation?: string;
  attributes: never[];
  is_purchasable?: boolean;
};

/**
 * One row of keyed `wc/v3/products/{id}/variations`, with only the `_fields` the variant import asks for
 * (W21-VAR spec §3.A). Amounts are decimal MAJOR units ("450"), unlike the Store API's minor ones. `attributes`
 * pairs join the parent's axes on `slug` (`pa_<slug>` for a global one), never on `name`; `option` is the term's
 * name on a global axis, the text on a local one. `manage_stock` is `"parent"` when the parent's stock is pooled.
 */
export type WooV3Variation = {
  id: number;
  parent_id: number;
  status: "publish" | "private" | "draft" | "pending" | "future" | (string & {});
  sku: string;
  price: string;
  regular_price: string;
  sale_price: string;
  on_sale: boolean;
  date_on_sale_from_gmt: string | null;
  date_on_sale_to_gmt: string | null;
  attributes: { id: number; name: string; slug: string; option: string }[];
  manage_stock: boolean | "parent";
  stock_quantity: number | null;
  stock_status: "instock" | "outofstock" | "onbackorder" | (string & {});
  backorders: "no" | "notify" | "yes" | (string & {});
  menu_order: number;
  image: { id: number; src: string; alt?: string } | null;
  permalink: string;
  purchasable: boolean;
};

export type WooStoreCategory = {
  id: number;
  name: string;
  slug: string;
  /** 0 = a root. */
  parent: number;
  permalink: string;
  description?: string;
};

/** `wp/v2/product?include=…`: the post status and Yoast's SEO head. */
export type WooWpProduct = {
  id: number;
  status: string;
  yoast_head_json?: { title?: string; description?: string };
};

/**
 * `wp/v2/media?include=…`: the media post behind a product image. `source_url` is the attached file (the
 * `-scaled` copy when WordPress made one); `media_details` is the attachment metadata, where `original_image`
 * is the BASENAME of the upload before scaling, in the same directory (WordPress 6.8.1
 * `wp-includes/post.php` `wp_get_original_image_url()`: `path_join( dirname( $image_url ), $image_meta['original_image'] )`),
 * and `filesize`, `width` and `height` describe the attached file, not the original
 * (`wp-admin/includes/image.php` `_wp_image_meta_replace_original()`). `sizes[*].source_url` is added by the REST
 * controller, `sizes.full` among them.
 */
export type WooWpMedia = {
  id: number;
  source_url: string;
  alt_text: string;
  mime_type: string;
  media_details?: {
    file?: string;
    original_image?: string;
    filesize?: number;
    width?: number;
    height?: number;
    sizes?: Record<string, { source_url: string; width: number; height: number; filesize?: number }>;
  };
};

/**
 * `wc/v3/products` (keyed): the exact stock and the policy around it, and the catalog visibility. `stock_quantity`
 * is null while `manage_stock` is off. `backorders`, `stock_status` and `catalog_visibility` are typed as Woo
 * documents them, but hold what the shop sent: a value outside these is a fact `decide()` refuses, never read as a
 * default. `catalog_visibility` (wc/v3's product schema, WooCommerce 11.3.1
 * `includes/rest-api/Controllers/Version3/class-wc-rest-products-controller.php:1266-1272`) is where Woo shows a
 * published product: "visible" in the shop and in search, "catalog" in the shop only, "search" in search results
 * only, "hidden" in neither (`includes/wc-product-functions.php:1362-1372`). The Store API's product carries no such
 * field, and lists a hidden product all the same (`src/StoreApi/Utilities/ProductQuery.php:218-233`).
 */
export type WooStock = {
  id: number;
  manage_stock: boolean;
  stock_quantity: number | null;
  stock_status: "instock" | "outofstock" | "onbackorder" | (string & {});
  backorders: "no" | "notify" | "yes" | (string & {});
  catalog_visibility: "visible" | "catalog" | "search" | "hidden" | (string & {});
};

/**
 * `complete` only when every page was fetched AND the rows equal `X-WP-Total`;
 * without that header nothing proves the list is whole. Only a complete
 * collection may report a row as missing in the source.
 */
export type WooCollectionMeta = { complete: boolean; total: number | null; fetched: number };

/**
 * A Store API listing read twice and united by id (W21-VAR-3, spec 2026-12-13-w21-variants §3.A): once as
 * always, once with `stock_status=instock,outofstock,onbackorder`. `onlyFiltered` counts the rows only the
 * filtered read saw (out of stock under the shop's hide-out-of-stock option), `onlyUnfiltered` those only the
 * plain read saw (a plugin's own status, or no stock lookup row while the hide option is off).
 * `unfiltered`/`filtered` are each read's own meta; the united list's meta is complete only when both are.
 * With the hide option on, a row with no stock lookup row, in stock or not, is in neither read and in neither
 * `X-WP-Total`: `complete` cannot see it.
 */
export type WooHiddenRead = { onlyUnfiltered: number; onlyFiltered: number; unfiltered: WooCollectionMeta; filtered: WooCollectionMeta };

/** One snapshot per run, so the dry-run plan and the run read the same data. */
export type WooSnapshot = {
  storeUrl: string;
  fetchedAt: string;
  categories: WooStoreCategory[];
  products: WooStoreProduct[];
  variations: WooStoreVariation[];
  wpProducts: WooWpProduct[];
  /** The media posts of the images the products reference, and no other: the library is never listed. */
  wpMedia: WooWpMedia[];
  /**
   * `wpProducts`: how many of the products wp/v2 answered for; `wpMedia`: how many of the distinct image ids
   * it answered for. Both are optional, see client.ts.
   */
  meta: Record<"categories" | "products" | "variations" | "wpProducts" | "wpMedia", WooCollectionMeta> & {
    /** Only with `includeHidden` (client.ts `fetchSnapshot`): how the second, `stock_status`-filtered read of each Store API listing differed from the first. */
    hiddenRead?: Record<"products" | "variations", WooHiddenRead>;
  };
  /**
   * Woo ids the paged read answered more than once with different facts (client.ts `listAll`), and with
   * `includeHidden` an id the two reads answered with different facts; absent when none.
   */
  differing?: Partial<Record<"categories" | "products" | "variations", number[]>>;
};
