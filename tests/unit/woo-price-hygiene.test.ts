import { beforeAll, describe, expect, it } from "vitest";

import { groupFp, groupNames, groupStates, type WooBaseEntry, type WooKind } from "@/lib/woo/groups";
import type { WooBaseline } from "@/lib/woo/ledger";
import { WOO_SOURCE, htmlDecoder, mapWooCatalog, priceOf, type HtmlDecode, type MappedCategory, type MappedProduct } from "@/lib/woo/map-catalog";
import { planWooCatalog, sourceVerdicts, type WooPolicy } from "@/lib/woo/plan";
import { wooPriceSource } from "@/lib/woo/price-source";
import type { WooSnapshot } from "@/lib/woo/types";
import type { WooDbRow, WooDbState } from "@/lib/woo/view";
import { wooSnapshot } from "./woo-fixture-shop";

/**
 * W21-VAR-2 — price hygiene for every Woo product (W21-VAR spec §3.B priceDkk row, VINV-7, §8 "Price 0 / rounded";
 * owner B87 a): a price of 0 is `zeroPrice`, never a create at 0; more decimals than øre with a remainder is
 * `priceNotExact`, never rounded, and holds the whole row back (L2); fewer decimals scale exactly with a warning.
 */

let decode: HtmlDecode;
beforeAll(async () => {
  decode = await htmlDecoder();
});

const DKK: WooPolicy = { currency: "DKK", pricesIncludeVat: true, sourcePricesIncludeVat: true };
const EMPTY: WooDbState = { categories: [], products: [] };

/** The fixture shop with every product simple and priced (101 under 11), product 101's price as given. */
function shop(price = "79900", minor = 2): WooSnapshot {
  const snap = wooSnapshot();
  for (const p of snap.products) {
    p.type = "simple";
    p.prices.price ||= "12500";
  }
  Object.assign(snap.products[0].prices, { price, currency_minor_unit: minor });
  return snap;
}

const woo = (row: MappedCategory | MappedProduct, prefix: string): WooDbRow =>
  ({ id: `${prefix}-${row.externalId}`, source: WOO_SOURCE, externalId: row.externalId, slug: row.slug, permalink: row.permalink, sku: "sku" in row ? row.sku : undefined, owned: row });

/** The DB an earlier import of the priced shop left: every row ours, as mapped. */
function imported(): WooDbState {
  const { categories, products } = mapWooCatalog(shop(), decode);
  return { categories: categories.map((c) => woo(c, "c")), products: products.map((p) => woo(p, "p")) };
}

/** The baseline that import recorded: every group saw = wrote = its fingerprint, so a change at the source reads as the source's. */
function baseline(): WooBaseline {
  const { categories, products } = mapWooCatalog(shop(), decode);
  const entry = (kind: WooKind, row: MappedCategory | MappedProduct, prefix: string): [string, WooBaseEntry] => [
    row.externalId,
    { rowId: `${prefix}-${row.externalId}`, groups: Object.fromEntries(groupNames(kind).map((g) => [g, { saw: groupFp(kind, g, row), wrote: groupFp(kind, g, row) }])) },
  ];
  return { categories: Object.fromEntries(categories.map((c) => entry("category", c, "c"))), products: Object.fromEntries(products.map((p) => entry("product", p, "p"))) };
}

const item = async (snap: WooSnapshot, db: WooDbState = EMPTY) =>
  (await planWooCatalog(snap, db, DKK, db === EMPTY ? {} : { baseline: baseline() })).products.find((p) => p.externalId === "101");

describe("priceOf — read exactly, refused rather than invented or rounded (VINV-7)", () => {
  it("a price of 0 is zeroPrice in any spelling and minor unit (B87 a): priceOf reads only the price, never is_purchasable", () => {
    for (const [price, minor] of [["0", 2], ["00", 2], ["0", 0], ["0000", 3]] as const) {
      expect(priceOf({ price, currency_minor_unit: minor }), `${price}/${minor}`).toMatchObject({ refused: "zeroPrice" });
    }
  });

  it("more decimals than øre: whole øre scale exactly, a remainder is priceNotExact and never rounded", () => {
    expect(priceOf({ price: "12340", currency_minor_unit: 3 })).toEqual({ ok: 1234 });
    expect(priceOf({ price: "12345", currency_minor_unit: 3 })).toEqual({ refused: "priceNotExact", detail: 'price "12345" in 3 decimals is not whole øre; it is never rounded' });
    expect(priceOf({ price: "12344", currency_minor_unit: 3 })).toMatchObject({ refused: "priceNotExact" }); // would round DOWN
    expect(priceOf({ price: "1", currency_minor_unit: 4 })).toMatchObject({ refused: "priceNotExact" }); // would round to 0
    expect(priceOf({ price: "1230000", currency_minor_unit: 6 })).toEqual({ ok: 123 });
    // In integers, not floats: a float reads this as 2147483647 øre exactly; its last digit is a remainder.
    expect(priceOf({ price: "21474836470000000001", currency_minor_unit: 12 })).toMatchObject({ refused: "priceNotExact" });
    expect(priceOf({ price: "21474836470000000000", currency_minor_unit: 12 })).toEqual({ ok: 2147483647 });
  });

  it("fewer decimals than øre scale exactly, with minorUnitBelow2 (the shop may have rounded first)", () => {
    expect(priceOf({ price: "799", currency_minor_unit: 0 })).toEqual({ ok: 79900, warn: "minorUnitBelow2" });
    expect(priceOf({ price: "7990", currency_minor_unit: 1 })).toEqual({ ok: 79900, warn: "minorUnitBelow2" });
    expect(priceOf({ price: "79900", currency_minor_unit: 2 })).toEqual({ ok: 79900 });
  });

  it("no usable price is noPrice: not digits, past an Int, or no decimal count to read it in", () => {
    for (const [price, minor] of [["", 2], ["12.50", 2], ["-1", 2], ["2147483648", 2], ["100", -1], ["100", 1.5], ["100", 19], ["100", Number.NaN]] as const) {
      expect(priceOf({ price, currency_minor_unit: minor }), `${price}/${minor}`).toMatchObject({ refused: "noPrice" });
    }
  });
});

describe("mapProduct — a refused price is null, with the refusal's warning", () => {
  const mapped = (price: string, minor = 2) => mapWooCatalog(shop(price, minor), decode);

  it.each([
    ["0", 2, "zeroPrice"],
    ["12345", 3, "priceNotExact"],
    ["", 2, "noPrice"],
  ] as const)("price %s in %i decimals → priceDkk null, %s", (price, minor, code) => {
    const { products, warnings } = mapped(price, minor);
    expect(products[0]).toMatchObject({ priceDkk: null, priceRefused: code });
    expect(groupStates("product", products[0]).price).toBe("unknown");
    expect(warnings.filter((w) => w.externalId === "101").map((w) => w.code)).toContain(code);
  });

  it("a price is written exactly, warned when the shop sent fewer decimals than øre", () => {
    expect(mapped("12340", 3).products[0]).toMatchObject({ priceDkk: 1234 });
    expect(mapped("12340", 3).products[0]).not.toHaveProperty("priceRefused");
    const whole = mapped("799", 0);
    expect(whole.products[0].priceDkk).toBe(79900);
    expect(whole.warnings).toContainEqual(expect.objectContaining({ code: "minorUnitBelow2", externalId: "101" }));
    expect(mapped("79900").warnings.map((w) => w.code)).not.toContain("minorUnitBelow2");
  });
});

describe("plan — zeroPrice gates a create; priceNotExact holds the whole row back (L2)", () => {
  it('a simple product priced "0" is blocked zeroPrice, never a create at 0', async () => {
    expect(await item(shop("0"))).toMatchObject({ action: "blocked", reason: expect.stringMatching(/^zeroPrice:/) });
    expect(sourceVerdicts(shop("0"), mapWooCatalog(shop("0"), decode), DKK).products.has("101")).toBe(false); // an L4 gate, not L2
  });

  it("zeroPrice on an imported product behaves as noPrice: the update writes core, and keeps the price here", async () => {
    const snap = shop("0");
    snap.products[0].name = "Ida II";
    expect(await item(snap, imported())).toMatchObject({ action: "update", groups: ["core"] });
    expect(await item(shop("0"), imported())).toMatchObject({ action: "unchanged" }); // the 79900 here stays
  });

  it("a price in 3 decimals with a remainder is blocked priceNotExact; whole øre is created at the exact price", async () => {
    expect(await item(shop("12345", 3))).toMatchObject({ action: "blocked", reason: 'priceNotExact: price "12345" in 3 decimals is not whole øre; it is never rounded' });
    expect(await item(shop("12340", 3))).toMatchObject({ action: "create" });
    expect(mapWooCatalog(shop("12340", 3), decode).products[0].priceDkk).toBe(1234);
  });

  it("priceNotExact is never a core-only update: with the price group unknown, the rest of the row would be written", async () => {
    const snap = shop("12345", 3);
    snap.products[0].name = "Ida II";
    expect(await item(snap, imported())).toMatchObject({ action: "blocked", reason: expect.stringMatching(/^priceNotExact:/) });
  });

  it("another currency or tax basis still names itself first", async () => {
    const snap = shop("12345", 3);
    snap.products[0].prices.currency_code = "EUR";
    expect(await item(snap)).toMatchObject({ action: "blocked", reason: expect.stringMatching(/^currencyMismatch:/) });
  });
});

describe("data.prices — the shop's side reads prices through the same priceOf", () => {
  it("a priceNotExact row is held with the plan's reason; a zeroPrice row has no price", async () => {
    const inexact = (await wooPriceSource(shop("12345", 3), DKK)).rows.find((r) => r.externalId === "101");
    expect(inexact).toMatchObject({ priceDkk: null, held: { code: "priceNotExact" } });
    const zero = (await wooPriceSource(shop("0"), DKK)).rows.find((r) => r.externalId === "101");
    expect(zero).toMatchObject({ priceDkk: null });
  });

  it("a regular price the import would have to round, or of 0, is no regular price", async () => {
    for (const regular of ["999005", "0"]) {
      const snap = shop("799000", 3);
      snap.products[0].prices.regular_price = regular;
      expect((await wooPriceSource(snap, DKK)).rows.find((r) => r.externalId === "101"), regular).toMatchObject({ priceDkk: 79900, regularDkk: null });
    }
    const snap = shop("799000", 3);
    snap.products[0].prices.regular_price = "999000";
    expect((await wooPriceSource(snap, DKK)).rows.find((r) => r.externalId === "101")).toMatchObject({ priceDkk: 79900, regularDkk: 99900 });
  });
});
