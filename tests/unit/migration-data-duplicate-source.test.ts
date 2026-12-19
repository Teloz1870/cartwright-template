import { describe, expect, it } from "vitest";
import { DUPLICATE_IN_SOURCE, indexSourceRows } from "@/lib/migration/checks/data";
import { judgeDataPrices, type PriceSourceRow } from "@/lib/migration/checks/data-prices";
import { judgeDataStock, type StockSourceRow } from "@/lib/migration/checks/data-stock";

/**
 * MIGD-DUP-SOURCE-ROW — a paged read of the shop can return one Woo id twice
 * (a page shifted between two requests). data.prices and data.stock used to
 * index the rows with `new Map(rows.map(...))`, which keeps the LAST one read:
 * the verdict depended on read order. Now the same facts twice are one row,
 * counted once, and different facts are `notCompared` (inconclusive) under
 * their own code, whichever order they came in.
 */

const taxBasis = { sourcePricesIncludeVat: true, pricesIncludeVat: true };
const price = (externalId: string, priceDkk: number | null, regularDkk: number | null = null): PriceSourceRow => ({ externalId, priceDkk, regularDkk });
const prices = (rows: PriceSourceRow[], imported = [{ externalId: "7", priceDkk: 10_000, compareAtDkk: null }]) =>
  judgeDataPrices({ source: { complete: true, total: rows.length, rows }, imported, taxBasis });

const tracked = (externalId: string, count: number): StockSourceRow => ({ externalId, policy: "tracked", count });
const stock = (rows: StockSourceRow[], imported = [{ externalId: "7", stock: 5, stockPolicy: "tracked" }]) =>
  judgeDataStock({ source: { complete: true, total: rows.length, listed: rows.length, rows }, imported });

describe("indexSourceRows", () => {
  it("keeps the first of identical duplicates, whatever order their keys were built in, and names none", () => {
    const a = { externalId: "7", priceDkk: 1, regularDkk: null };
    const b = { regularDkk: null, priceDkk: 1, externalId: "7" };
    const { byId, conflicting } = indexSourceRows([a, b]);
    expect(byId.size).toBe(1);
    expect(byId.get("7")).toBe(a);
    expect([...conflicting]).toEqual([]);
  });

  it("names an id whose duplicates differ, at any depth", () => {
    const { conflicting } = indexSourceRows([
      { externalId: "7", refused: { code: "x", reason: "one" } },
      { externalId: "7", refused: { code: "x", reason: "two" } },
      { externalId: "8", refused: { code: "x", reason: "same" } },
      { externalId: "8", refused: { reason: "same", code: "x" } },
    ]);
    expect([...conflicting]).toEqual(["7"]);
  });
});

describe("data.prices with a Woo id the shop's list holds twice", () => {
  it("the same price twice is one product, compared once: a pass", () => {
    const run = prices([price("7", 10_000), price("7", 10_000)]);
    expect(run).toMatchObject({ status: "pass", source: 1, compared: 1, matched: 1, notCompared: 0 });
  });

  it.each([
    ["the matching price read last", [price("7", 9_000), price("7", 10_000)]],
    ["the matching price read first", [price("7", 10_000), price("7", 9_000)]],
  ])("two different prices are not compared, and the run is inconclusive (%s)", (_name, rows) => {
    const run = prices(rows);
    expect(run).toMatchObject({ status: "inconclusive", source: 1, compared: 0, matched: 0, mispriced: 0, notCompared: 1, held: { [DUPLICATE_IN_SOURCE.code]: 1 } });
    expect(run.diffs.first).toEqual([{ externalId: "7", diff: "notCompared", field: "priceDkk", source: null, here: 10_000, code: DUPLICATE_IN_SOURCE.code, reason: DUPLICATE_IN_SOURCE.reason }]);
    expect(run.detail).toContain("1 the shop's list holds twice with different prices were not compared");
    expect(run.detail).not.toContain("the import holds back");
  });

  it("a duplicate does not hide a real misprice on another product", () => {
    const run = prices([price("7", 1), price("7", 2), price("8", 500)], [
      { externalId: "7", priceDkk: 1, compareAtDkk: null },
      { externalId: "8", priceDkk: 600, compareAtDkk: null },
    ]);
    expect(run).toMatchObject({ status: "fail", source: 2, mispriced: 1, notCompared: 1 });
  });
});

describe("data.stock with a Woo id the shop's list holds twice", () => {
  it("the same count twice is one product, compared once: a pass", () => {
    expect(stock([tracked("7", 5), tracked("7", 5)])).toMatchObject({ status: "pass", source: 1, compared: 1, matched: 1, notCompared: 0 });
  });

  it.each([
    ["the matching count read last", [tracked("7", 4), tracked("7", 5)]],
    ["the matching count read first", [tracked("7", 5), tracked("7", 4)]],
  ])("two different counts are not compared, and the run is inconclusive (%s)", (_name, rows) => {
    const run = stock(rows);
    expect(run).toMatchObject({ status: "inconclusive", source: 1, compared: 0, matched: 0, stockDiffers: 0, notCompared: 1, policies: {}, held: { [DUPLICATE_IN_SOURCE.code]: 1 } });
    expect(run.diffs.first).toEqual([{ externalId: "7", diff: "notCompared", field: "stockPolicy", source: null, here: "tracked", code: DUPLICATE_IN_SOURCE.code, reason: DUPLICATE_IN_SOURCE.reason }]);
    expect(run.detail).toContain("1 the shop's list holds twice with different stock facts were not compared");
    expect(run.detail).not.toContain("the import refuses");
  });

  it("a refused row and a counted row under one id are not compared either", () => {
    const run = stock([{ externalId: "7", refused: { code: "noFacts", reason: "no facts" } }, tracked("7", 5)]);
    expect(run).toMatchObject({ status: "inconclusive", notCompared: 1, held: { [DUPLICATE_IN_SOURCE.code]: 1 } });
  });
});
