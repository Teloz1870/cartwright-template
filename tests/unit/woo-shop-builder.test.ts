import { describe, expect, it } from "vitest";

import { createWooClient } from "@/lib/woo/client";
import { wooFixtures, wooV3Variations } from "./woo-fixture-shop";
import { BUILT_SHOP, EDGE, builtTransport, edgeShop, type BuiltAxis, type BuiltShop, type BuiltVariation } from "./woo-shop-builder";

/**
 * W21-VAR-0 — the test shop's variable products answer the three shapes the variant import reads
 * (spec 2026-12-13-w21-variants §3.A, §4): the Store API variation listing, the parent's `variations[]`, and
 * wc/v3 `products/{id}/variations`. And the fixture shop's three files agree with each other.
 */

type Row = Record<string, unknown> & { id: number };
const SIZE: BuiltAxis = { label: "Størrelse", taxonomy: "pa_stoerrelse", terms: [{ name: "40 cm", slug: "40-cm" }, { name: "60 cm", slug: "60-cm" }] };
const FINISH: BuiltAxis = { label: "Finish", key: "finish", terms: [{ name: "Mat" }, { name: "Rå træ" }] };

async function get(shop: BuiltShop, path: string): Promise<{ status: number; rows: Row[]; total: string | null; pages: string | null }> {
  const res = await builtTransport(() => shop)(`${BUILT_SHOP}/wp-json/${path}`, { method: "GET", headers: {}, redirect: "manual" } as never);
  const body = (await res.json()) as Row[];
  return { status: res.status, rows: body, total: res.headers.get("x-wp-total"), pages: res.headers.get("x-wp-totalpages") };
}
const ids = (rows: Row[]) => rows.map((r) => r.id);

/** One parent (10) whose children each have one stock status and status, plus a hand-picked menu order. */
function stockShop(hideOutOfStock: boolean): BuiltShop {
  const child = (id: number, values: (string | null)[], more: Partial<BuiltVariation> = {}): BuiltVariation => ({ id, parent: 10, values, sku: `V${id}`, ...more });
  return {
    categories: [],
    hideOutOfStock,
    products: [{ id: 10, slug: "bo", sku: "BO", cats: [], axes: [SIZE, FINISH] }],
    variations: [
      child(11, ["40-cm", "Mat"], { menuOrder: 3 }),
      child(12, ["60-cm", "Mat"], { stockStatus: "outofstock", menuOrder: 1 }),
      child(13, ["40-cm", "Rå træ"], { stockStatus: "onbackorder", menuOrder: 2 }),
      child(14, ["60-cm", null], { menuOrder: 1, sku: "" }),
      child(15, ["60-cm", "Rå træ"], { status: "private" }),
      child(16, ["40-cm", "Mat"], { status: "draft", stockStatus: "outofstock" }),
    ],
  };
}

describe("woo-shop-builder: variable products", () => {
  it("pages wc/v3 products/{id}/variations with X-WP-Total and X-WP-TotalPages, every status by default", async () => {
    const shop: BuiltShop = {
      categories: [],
      products: [{ id: 10, slug: "bo", cats: [], axes: [SIZE] }],
      variations: Array.from({ length: 25 }, (_, i) => ({ id: 100 + i, parent: 10, values: [i % 2 ? "60-cm" : "40-cm"], status: (["publish", "private", "draft", "future", "pending"] as const)[i % 5] })),
    };
    const first = await get(shop, "wc/v3/products/10/variations?per_page=10&page=1");
    expect([first.total, first.pages, first.rows.length]).toEqual(["25", "3", 10]);
    const last = await get(shop, "wc/v3/products/10/variations?per_page=10&page=3");
    expect(ids(last.rows)).toEqual([120, 121, 122, 123, 124]);
    expect((await get(shop, "wc/v3/products/10/variations?status=any&per_page=100")).rows).toHaveLength(25);
    const published = await get(shop, "wc/v3/products/10/variations?status=publish&per_page=100");
    expect([published.total, published.pages]).toEqual(["5", "1"]);
    expect(new Set(published.rows.map((r) => r.status))).toEqual(new Set(["publish"]));
    expect((await get(shop, "wc/v3/products/99/variations")).status).toBe(404);
  });

  it("filters the Store API variation listing on stock_status, else hides out of stock only when the shop does", async () => {
    // Published rows only: 15 (private) and 16 (draft) never appear.
    expect(ids((await get(stockShop(true), "wc/store/v1/products?type=variation&per_page=100&page=1")).rows)).toEqual([11, 13, 14]);
    expect(ids((await get(stockShop(false), "wc/store/v1/products?type=variation&per_page=100&page=1")).rows)).toEqual([11, 12, 13, 14]);
    const all = await get(stockShop(true), "wc/store/v1/products?type=variation&stock_status=instock,outofstock,onbackorder&per_page=100&page=1");
    expect([ids(all.rows), all.total]).toEqual([[11, 12, 13, 14], "4"]);
    expect(ids((await get(stockShop(false), "wc/store/v1/products?type=variation&stock_status=outofstock&per_page=100&page=1")).rows)).toEqual([12]);
  });

  it("lists only the visible children in the parent's variations[], in menu_order then id, with slug, text and null values", async () => {
    const [hidden] = (await get(stockShop(true), "wc/store/v1/products?page=1")).rows;
    expect(hidden.variations).toEqual([
      { id: 14, attributes: [{ name: "Størrelse", value: "60-cm" }, { name: "Finish", value: null }] },
      { id: 13, attributes: [{ name: "Størrelse", value: "40-cm" }, { name: "Finish", value: "Rå træ" }] },
      { id: 11, attributes: [{ name: "Størrelse", value: "40-cm" }, { name: "Finish", value: "Mat" }] },
    ]);
    const [shown] = (await get(stockShop(false), "wc/store/v1/products?page=1")).rows;
    expect(ids(shown.variations as Row[])).toEqual([12, 14, 13, 11]);
    expect(hidden.attributes).toEqual([
      { id: 1, name: "Størrelse", taxonomy: "pa_stoerrelse", has_variations: true, terms: [{ id: 100, name: "40 cm", slug: "40-cm", default: false }, { id: 101, name: "60 cm", slug: "60-cm", default: false }] },
      { id: 0, name: "Finish", taxonomy: null, has_variations: true, terms: [{ id: 0, name: "Mat", slug: "Mat", default: false }, { id: 0, name: "Rå træ", slug: "Rå træ", default: false }] },
    ]);
  });

  it("answers a Store API variation row with attributes [], the pairs in `variation` and the permalink, and the parent's SKU when it has none", async () => {
    const rows = (await get(stockShop(false), "wc/store/v1/products?type=variation&per_page=100&page=1")).rows;
    const at = (id: number) => rows.find((r) => r.id === id);
    expect(at(13)).toMatchObject({
      attributes: [],
      variation: "Størrelse: 40 cm, Finish: Rå træ",
      permalink: `${BUILT_SHOP}/bo/?attribute_pa_stoerrelse=40-cm&attribute_finish=R%C3%A5+tr%C3%A6`,
      sku: "V13",
      is_on_backorder: true,
    });
    // "Any" is in neither the string nor the query; no own SKU reports the parent's.
    expect(at(14)).toMatchObject({ variation: "Størrelse: 60 cm", permalink: `${BUILT_SHOP}/bo/?attribute_pa_stoerrelse=60-cm`, sku: "BO" });
  });

  it("names a local pair with the global label when the parent has pa_<slug> too (WD-4), joined on slug", async () => {
    const shop = { categories: [], ...EDGE.localNamedLikeGlobal(10) };
    const [row] = (await get(shop, "wc/v3/products/10/variations?per_page=100")).rows;
    expect(row.attributes).toEqual([
      { id: 1, name: "Kulør", slug: "pa_farve", option: "Rød" },
      { id: 0, name: "Kulør", slug: "farve", option: "Natur" },
    ]);
    const [store] = (await get(shop, "wc/store/v1/products?type=variation&per_page=100&page=1")).rows;
    expect(store).toMatchObject({ variation: "Kulør: Rød, Farve: Natur", permalink: `${BUILT_SHOP}/familie-10/?attribute_pa_farve=roed&attribute_farve=Natur` });
  });

  it("gives an all-out-of-stock family under hide-out-of-stock price \"0\" and !is_purchasable, listed only when stock_status asks", async () => {
    const shop = { categories: [], hideOutOfStock: true, ...EDGE.allOutOfStock(10) };
    expect((await get(shop, "wc/store/v1/products?page=1")).rows).toEqual([]);
    const [parent] = (await get(shop, "wc/store/v1/products?stock_status=instock,outofstock,onbackorder&page=1")).rows;
    expect(parent).toMatchObject({ type: "variable", prices: { price: "0" }, is_purchasable: false, is_in_stock: false, variations: [] });
  });

  it("gives a variable parent ONE stock answer on wc/v3 and the Store API: synced from its children, or its own row when the shop sets one", async () => {
    const family = EDGE.allOutOfStock(10);
    const both = async (shop: BuiltShop) => {
      const [keyed] = (await get(shop, "wc/v3/products?include=10")).rows;
      const [store] = (await get(shop, "wc/store/v1/products?stock_status=instock,outofstock,onbackorder&page=1")).rows;
      return [keyed.manage_stock, keyed.stock_quantity, keyed.stock_status, keyed.backorders, store.is_in_stock, store.is_on_backorder];
    };
    // Woo's default: the parent leaves stock to its children, so both say out of stock (never the simple default "instock", 5).
    expect(await both({ categories: [], ...family })).toEqual([false, null, "outofstock", "no", false, false]);
    // The parent counts its own stock: both read that row, and its status follows the count.
    expect(await both({ categories: [], ...family, stock: { 10: { manage_stock: true, stock_quantity: 3 } } })).toEqual([true, 3, "instock", "no", true, false]);
    expect(await both({ categories: [], ...family, stock: { 10: { manage_stock: true, stock_quantity: 0, backorders: "notify" } } })).toEqual([true, 0, "onbackorder", "notify", true, true]);
    // An explicit status wins on both.
    expect(await both({ categories: [], ...family, stock: { 10: { stock_status: "onbackorder" } } })).toEqual([false, null, "onbackorder", "no", true, true]);
    // Under hide-out-of-stock the listing follows the same answer.
    const hidden = { categories: [], hideOutOfStock: true, ...family };
    expect((await get(hidden, "wc/store/v1/products?page=1")).rows).toEqual([]);
    expect(ids((await get({ ...hidden, stock: { 10: { manage_stock: true, stock_quantity: 3 } } }, "wc/store/v1/products?page=1")).rows)).toEqual([10]);
  });

  it("gives a child that pools the parent's stock the parent's count, status and backorders, on wc/v3 and in the Store API filters", async () => {
    const pooled = (stock: BuiltShop["stock"], hideOutOfStock = false): BuiltShop => ({
      categories: [],
      hideOutOfStock,
      products: [{ id: 10, slug: "bo", cats: [], axes: [SIZE] }],
      // 11 says "parent", 12 says nothing (Woo reports "parent" for it too), 13 counts its own.
      variations: [
        { id: 11, parent: 10, values: ["40-cm"], manageStock: "parent", stockStatus: "instock" },
        { id: 12, parent: 10, values: ["60-cm"] },
        { id: 13, parent: 10, values: ["60-cm"], manageStock: true, stockQuantity: 4, stockStatus: "instock" },
      ],
      stock,
    });
    const keyed = async (shop: BuiltShop) => (await get(shop, "wc/v3/products/10/variations?per_page=100")).rows.map((r) => [r.id, r.manage_stock, r.stock_quantity, r.stock_status, r.backorders]);
    const backordered = pooled({ 10: { manage_stock: true, stock_quantity: -3, stock_status: "onbackorder", backorders: "notify" } });
    expect(await keyed(backordered)).toEqual([
      [11, "parent", -3, "onbackorder", "notify"],
      [12, "parent", -3, "onbackorder", "notify"],
      [13, true, 4, "instock", "no"],
    ]);
    const store = (await get(backordered, "wc/store/v1/products?type=variation&stock_status=onbackorder&per_page=100&page=1")).rows;
    expect(store.map((r) => [r.id, r.is_in_stock, r.is_on_backorder])).toEqual([[11, true, true], [12, true, true]]);
    // The parent at 0 with no backorders: the pooled children are out of stock, so hide-out-of-stock drops them everywhere.
    const empty = pooled({ 10: { manage_stock: true, stock_quantity: 0 } }, true);
    expect(await keyed(empty)).toEqual([
      [11, "parent", 0, "outofstock", "no"],
      [12, "parent", 0, "outofstock", "no"],
      [13, true, 4, "instock", "no"],
    ]);
    expect(ids((await get(empty, "wc/store/v1/products?type=variation&per_page=100&page=1")).rows)).toEqual([13]);
    // The parent itself is out of stock too (it counts 0), so only a stock_status filter lists it; its variations[] still hide 11 and 12.
    expect(ids((await get(empty, "wc/store/v1/products?page=1")).rows)).toEqual([]);
    expect(ids((await get(empty, "wc/store/v1/products?stock_status=outofstock&page=1")).rows[0].variations as Row[])).toEqual([13]);
    // A parent that does not count stock: nothing to pool, each child answers its own fields.
    expect(await keyed(pooled(undefined))).toEqual([
      [11, false, null, "instock", "no"],
      [12, false, null, "instock", "no"],
      [13, true, 4, "instock", "no"],
    ]);
  });

  it("takes the status of a child that counts its own stock from its count, as a counting parent does, on every reader", async () => {
    const shop: BuiltShop = {
      categories: [],
      hideOutOfStock: true,
      products: [{ id: 10, slug: "bo", cats: [], axes: [SIZE] }],
      // No stockStatus anywhere: 11 counts 0 (the documented default), 12 counts -3 and allows backorders, 13 counts 2.
      variations: [
        { id: 11, parent: 10, values: ["40-cm"], manageStock: true },
        { id: 12, parent: 10, values: ["60-cm"], manageStock: true, stockQuantity: -3, backorders: "notify" },
        { id: 13, parent: 10, values: ["60-cm"], manageStock: true, stockQuantity: 2 },
      ],
    };
    const keyed = (await get(shop, "wc/v3/products/10/variations?per_page=100")).rows;
    expect(keyed.map((r) => [r.id, r.manage_stock, r.stock_quantity, r.stock_status, r.backorders])).toEqual([
      [11, true, 0, "outofstock", "no"],
      [12, true, -3, "onbackorder", "notify"],
      [13, true, 2, "instock", "no"],
    ]);
    // Hide-out-of-stock drops 11 from the variation listing and from the parent's variations[].
    const store = (await get(shop, "wc/store/v1/products?type=variation&per_page=100&page=1")).rows;
    expect(store.map((r) => [r.id, r.is_in_stock, r.is_on_backorder])).toEqual([[12, true, true], [13, true, false]]);
    const [parent] = (await get(shop, "wc/store/v1/products?page=1")).rows;
    expect(ids(parent.variations as Row[])).toEqual([12, 13]);
    // Without 13 the parent's synced status is on backorder, as Woo syncs it; never "instock" from a default.
    const [keyedParent] = (await get({ ...shop, variations: shop.variations?.slice(0, 2) }, "wc/v3/products?include=10")).rows;
    expect(keyedParent.stock_status).toBe("onbackorder");
  });

  it("gives a wc/v3 variation without its own image the parent's hero, its own image when it has one, and null when the parent has none", async () => {
    const own = { id: 605, src: `${BUILT_SHOP}/wp-content/uploads/bo-60.jpg` };
    const shop: BuiltShop = {
      categories: [],
      products: [
        { id: 10, slug: "bo", cats: [], axes: [SIZE], images: ["/wp-content/uploads/bo.jpg", "/wp-content/uploads/bo-2.jpg"] },
        { id: 20, slug: "ida", cats: [], axes: [SIZE] },
      ],
      variations: [
        { id: 11, parent: 10, values: ["40-cm"] },
        { id: 12, parent: 10, values: ["60-cm"], image: null },
        { id: 13, parent: 10, values: ["60-cm"], image: own },
        { id: 21, parent: 20, values: ["40-cm"] },
      ],
    };
    const [hero] = (await get(shop, "wc/store/v1/products?page=1")).rows.find((r) => r.id === 10)?.images as Row[];
    expect(hero.src).toBe(`${BUILT_SHOP}/wp-content/uploads/bo.jpg`);
    const inherited = { id: hero.id, src: hero.src, name: hero.name, alt: hero.alt };
    const images = async (parent: number) => (await get(shop, `wc/v3/products/${parent}/variations?per_page=100`)).rows.map((r) => [r.id, r.image]);
    expect(await images(10)).toEqual([[11, inherited], [12, inherited], [13, own]]);
    expect(await images(20)).toEqual([[21, null]]);
  });

  it("adds a variation's pairs to a plain permalink's own query with &, on the Store API and wc/v3 alike", async () => {
    const shop: BuiltShop = {
      categories: [],
      products: [{ id: 10, slug: "bo", cats: [], axes: [SIZE, FINISH], path: "/?post_type=product&p=10" }],
      variations: [{ id: 11, parent: 10, values: ["40-cm", "Rå træ"] }],
    };
    const [store] = (await get(shop, "wc/store/v1/products?type=variation&per_page=100&page=1")).rows;
    const [keyed] = (await get(shop, "wc/v3/products/10/variations?per_page=100")).rows;
    const want = `${BUILT_SHOP}/?post_type=product&p=10&attribute_pa_stoerrelse=40-cm&attribute_finish=R%C3%A5+tr%C3%A6`;
    expect([store.permalink, keyed.permalink]).toEqual([want, want]);
    const params = new URL(String(store.permalink)).searchParams;
    expect([params.get("p"), params.get("attribute_pa_stoerrelse"), params.get("attribute_finish")]).toEqual(["10", "40-cm", "Rå træ"]);
  });

  it("sends an unpriced variation as \"0\" on the Store API and \"\" on wc/v3, and an empty regular price as the price", async () => {
    const shop: BuiltShop = {
      categories: [],
      products: [{ id: 10, slug: "bo", cats: [], axes: [SIZE] }],
      variations: [
        { id: 11, parent: 10, values: ["40-cm"], price: "" },
        { id: 12, parent: 10, values: ["40-cm"], price: "9000", regularPrice: "" },
      ],
    };
    const store = (await get(shop, "wc/store/v1/products?type=variation&per_page=100&page=1")).rows;
    expect(store.map((r) => [r.id, r.prices, r.is_purchasable])).toEqual([
      [11, { price: "0", regular_price: "0", sale_price: "0", currency_code: "DKK", currency_minor_unit: 2 }, false],
      [12, { price: "9000", regular_price: "9000", sale_price: "9000", currency_code: "DKK", currency_minor_unit: 2 }, true],
    ]);
    const [wc] = (await get(shop, "wc/v3/products/10/variations?per_page=100")).rows;
    expect(wc).toMatchObject({ price: "", regular_price: "", sale_price: "", on_sale: false, purchasable: false });
    // The parent's lowest regular price counts the empty one as its price, as the variation row does, never "0".
    const [parent] = (await get(shop, "wc/store/v1/products?page=1")).rows;
    expect(parent.prices).toMatchObject({ price: "9000", regular_price: "9000", sale_price: "9000" });
  });

  it("aggregates a variable parent's raw regular prices before the empty-price fallback, so an empty one gives the parent's price", async () => {
    // Woo sorts the raw regular prices ("" first) and takes the lowest; the Store API fills "" with the parent's
    // price (5000) — not with that child's own price (9000), which a per-child fallback would give.
    const shop: BuiltShop = {
      categories: [],
      products: [{ id: 10, slug: "bo", cats: [], axes: [SIZE] }],
      variations: [
        { id: 11, parent: 10, values: ["40-cm"], price: "9000", regularPrice: "" },
        { id: 12, parent: 10, values: ["60-cm"], price: "5000", regularPrice: "10000" },
      ],
    };
    const [parent] = (await get(shop, "wc/store/v1/products?page=1")).rows;
    expect(parent.prices).toMatchObject({ price: "5000", regular_price: "5000", price_range: { min_amount: "5000", max_amount: "9000" } });
  });

  it("prices a variable parent from its children: the lowest price and the lowest regular price, and a range when they differ", async () => {
    // EDGE.saleWithEnd: 8000 on sale from 10000, beside 10000 at full price.
    const [parent] = (await get({ categories: [], ...EDGE.saleWithEnd(10) }, "wc/store/v1/products?page=1")).rows;
    expect(parent.prices).toMatchObject({ price: "8000", regular_price: "10000", sale_price: "8000", price_range: { min_amount: "8000", max_amount: "10000" } });
    // One price for every child: no range.
    const [flat] = (await get({ categories: [], ...EDGE.noOwnSku(10) }, "wc/store/v1/products?page=1")).rows;
    expect(flat.prices).toMatchObject({ price: "10000", regular_price: "10000", price_range: null });
  });

  it("names the parent's local axis with the global label in its wc/v3 row when it has pa_<slug> too (WD-4)", async () => {
    const [row] = (await get({ categories: [], ...EDGE.localNamedLikeGlobal(10) }, "wc/v3/products?include=10")).rows;
    expect((row.attributes as Row[]).map((a) => [a.id, a.name, a.slug, a.options])).toEqual([
      [1, "Kulør", "pa_farve", ["Rød", "Blå"]],
      [0, "Kulør", "farve", ["Natur", "Sort"]],
    ]);
  });

  it("serves every edge family through all three shapes", async () => {
    const shop = edgeShop();
    const parents = shop.products.map((p) => p.id);
    const wc = await Promise.all(parents.map((id) => get(shop, `wc/v3/products/${id}/variations?per_page=100`)));
    expect(wc.flatMap((answer) => ids(answer.rows)).sort()).toEqual((shop.variations ?? []).map((v) => v.id).sort());
    const listed = ids((await get(shop, "wc/store/v1/products?stock_status=instock,outofstock,onbackorder&page=1")).rows);
    expect(listed).toEqual(parents.filter((id) => id !== 5700)); // the orphan's parent is not listed
    const store = (await get(shop, "wc/store/v1/products?type=variation&stock_status=instock,outofstock,onbackorder&per_page=100&page=1")).rows;
    expect(store.find((r) => r.id === 5701)).toMatchObject({ parent: 5700, permalink: `${BUILT_SHOP}/udgaaet/?attribute_pa_farve=roed` });
    const pooled = wc[parents.indexOf(5500)].rows;
    expect(pooled.map((r) => [r.manage_stock, r.stock_quantity, r.stock_status])).toEqual([
      ["parent", 5, "instock"],
      [true, -3, "onbackorder"],
    ]);
    const sale = wc[parents.indexOf(5900)].rows[0];
    expect(sale).toMatchObject({ on_sale: true, price: "80", regular_price: "100", sale_price: "80", date_on_sale_to_gmt: "2027-01-31T22:59:59" });
  });

  it("pages the Store API variation listing the way the client reads it", async () => {
    const shop: BuiltShop = {
      categories: [],
      products: [{ id: 10, slug: "bo", cats: [], axes: [SIZE] }],
      variations: Array.from({ length: 150 }, (_, i) => ({ id: 1000 + i, parent: 10, values: ["40-cm"] })),
    };
    const client = createWooClient({ storeUrl: BUILT_SHOP, siteUrl: "https://new.example.test", transport: builtTransport(() => shop), assertHostPublic: async () => {}, sleep: async () => {} });
    const snap = await client.fetchSnapshot();
    expect(snap.variations).toHaveLength(150);
    expect(snap.meta.variations).toEqual({ complete: true, total: 150, fetched: 150 });
  });
});

describe("woo fixture shop: the variation files agree", () => {
  it("has Store API variation rows with attributes [] whose permalink and variation string match the parent and wc/v3", () => {
    const f = wooFixtures();
    const v3 = wooV3Variations();
    const parent = f.products.find((p) => p.id === 102) as unknown as { attributes: { name: string; taxonomy: string; terms: { name: string; slug: string }[] }[]; variations: { id: number; attributes: { name: string; value: string }[] }[] };
    for (const row of f.variations.filter((v) => v.parent === 102) as unknown as { id: number; attributes: unknown[]; variation: string; permalink: string }[]) {
      expect(row.attributes).toEqual([]);
      const [pair] = parent.variations.find((v) => v.id === row.id)?.attributes ?? [];
      const axis = parent.attributes.find((a) => a.name === pair.name);
      const term = axis?.terms.find((t) => t.slug === pair.value);
      expect(new URL(row.permalink).searchParams.get(`attribute_${axis?.taxonomy}`)).toBe(pair.value);
      expect(row.variation).toBe(`${pair.name}: ${term?.name}`);
      const keyed = v3["102"].find((v) => v.id === row.id);
      expect(keyed?.attributes).toEqual([{ id: 2, name: pair.name, slug: axis?.taxonomy, option: term?.name }]);
      expect(keyed?.permalink).toBe(row.permalink);
      // Woo's view context gives a variation without its own image the parent's hero: never null under a parent with images.
      expect(keyed?.image).not.toBeNull();
    }
    // 201 has no image of its own, so wc/v3 shows parent 102's hero (604).
    const hero = (f.products.find((p) => p.id === 102) as unknown as { images: { id: number; src: string }[] }).images[0];
    expect(v3["102"].find((v) => v.id === 201)?.image).toMatchObject({ id: hero.id, src: hero.src });
  });
});
