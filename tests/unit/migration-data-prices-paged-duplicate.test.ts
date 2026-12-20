import { describe, expect, it } from "vitest";
import { DUPLICATE_IN_SOURCE } from "@/lib/migration/checks/data";
import { judgeDataPrices } from "@/lib/migration/checks/data-prices";
import { createWooClient, type WooTransport } from "@/lib/woo/client";
import { wooPriceSource } from "@/lib/woo/price-source";
import { STORE_URL, fixtureTransport, wooFixtures } from "./woo-fixture-shop";

/**
 * MIGD-DUP-SOURCE-ROW, end to end — the shop's real read path, not a hand-made
 * row list. The client's paged walk (`listAll`) indexes rows by Woo id, so a
 * product a shifted page answers twice reached data.prices as ONE row, the
 * copy read last: the import (which writes that same copy) then compared equal
 * and the run passed on a price nobody can say is the shop's. Now the walk
 * names an id whose copies differ, the price source holds that product back
 * under `duplicateInSource`, and the run is inconclusive.
 */

const POLICY = { currency: "DKK", pricesIncludeVat: true, sourcePricesIncludeVat: true };
const taxBasis = { sourcePricesIncludeVat: true, pricesIncludeVat: true };

/** The fixture shop, but its product list answered as two pages that both hold product 101. */
function pagedTwice(secondPrice: string): WooTransport {
  const base = fixtureTransport();
  const [simple, ...rest] = wooFixtures().products;
  const copy = (price: string) => ({ ...simple, prices: { ...simple.prices, price, regular_price: price } });
  const pages: Record<string, unknown[]> = { "1": [copy("79900"), rest[0]], "2": [copy(secondPrice), rest[1]] };
  return async (raw, init) => {
    const url = new URL(raw);
    if (url.pathname !== "/wp-json/wc/store/v1/products" || url.searchParams.get("type") === "variation") return base(raw, init);
    return Response.json(pages[url.searchParams.get("page") ?? ""] ?? [], { headers: { "x-wp-total": "3", "x-wp-totalpages": "2" } });
  };
}

async function runPrices(secondPrice: string, importedPrice: number) {
  const woo = createWooClient({ storeUrl: STORE_URL, siteUrl: "https://cartwright.example.test", transport: pagedTwice(secondPrice), assertHostPublic: async () => {} });
  const snapshot = await woo.fetchSnapshot();
  const source = await wooPriceSource(snapshot, POLICY);
  return { snapshot, run: judgeDataPrices({ source, imported: [{ externalId: "101", priceDkk: importedPrice, compareAtDkk: null }], taxBasis }) };
}

describe("the client's paged walk", () => {
  it("names an id answered twice with different facts, not one answered twice the same, and keeps one row each", async () => {
    const woo = createWooClient({ storeUrl: STORE_URL, siteUrl: "https://cartwright.example.test", transport: pagedTwice("70000"), assertHostPublic: async () => {} });
    const changed = await woo.listAll<{ id: number }>("wc/store/v1/products");
    expect(changed.rows.map((r) => r.id)).toEqual([101, 102, 103]);
    expect(changed.differing).toEqual([101]);
    const same = createWooClient({ storeUrl: STORE_URL, siteUrl: "https://cartwright.example.test", transport: pagedTwice("79900"), assertHostPublic: async () => {} });
    expect((await same.listAll("wc/store/v1/products")).differing).toBeUndefined();
    expect((await same.fetchSnapshot()).differing).toBeUndefined();
  });
});

describe("data.prices over a paged shop list that answers one product twice", () => {
  it("two different prices: the product is not compared and the run is inconclusive, though the import took the copy read last", async () => {
    const { snapshot, run } = await runPrices("70000", 70_000);
    expect(snapshot.products.map((p) => p.id)).toEqual([101, 102, 103]);
    expect(snapshot.meta.products).toEqual({ complete: true, total: 3, fetched: 3 });
    expect(run).toMatchObject({ status: "inconclusive", source: 1, compared: 0, matched: 0, notCompared: 1, held: { [DUPLICATE_IN_SOURCE.code]: 1 } });
    expect(run.diffs.first).toEqual([{ externalId: "101", diff: "notCompared", field: "priceDkk", source: null, here: 70_000, code: DUPLICATE_IN_SOURCE.code, reason: DUPLICATE_IN_SOURCE.reason }]);
    expect(run.detail).toContain("1 the shop's list holds twice with different prices were not compared");
  });

  it("the same product twice, unchanged, is one product and compared: a pass", async () => {
    const { snapshot, run } = await runPrices("79900", 79_900);
    expect(snapshot.products.map((p) => p.id)).toEqual([101, 102, 103]);
    expect(run).toMatchObject({ status: "pass", source: 1, compared: 1, matched: 1, notCompared: 0 });
  });
});
