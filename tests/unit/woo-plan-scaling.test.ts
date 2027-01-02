import { beforeAll, describe, expect, it, vi } from "vitest";

import type { CategoryTreeNode } from "@/lib/category-tree";
import type { MappedCategory } from "@/lib/woo/map-catalog";
import { planWooCatalog } from "@/lib/woo/plan";
import type { WooSnapshot } from "@/lib/woo/types";
import { wooSnapshot } from "./woo-fixture-shop";

/**
 * WOO-PLAN-HALFSCAN: the plan's work grows with the category tree, asserted on the
 * work itself and not on a clock. woo-plan.test.ts times 5,000 against 20,000
 * categories and wants the ratio under 8; a plan that looks each parent up with
 * `find` over the rows instead of the id index scans the rows up to the parent
 * for every row and measured a ratio of about 7.0 on a quiet machine, so it passed.
 *
 * Here the work is counted at the plan's two seams, each in its own tally so
 * either seam going dark is red on its own. The rows: the category list
 * mapWooCatalog hands the plan counts each element read, and every row on it
 * each property read (Proxies, put on through mapWooCatalog), so a `find`, an
 * `indexOf` or a loop over the rows all count. The tree walk, through
 * categoryAncestors: an id index it is handed is charged one read per node the
 * first time it is seen (building an index reads every node, so the plan's one
 * index costs N once and an index rebuilt per walk, from anything, costs N per
 * walk), and then every read of a node and every entry its iteration yields;
 * an array it is handed counts each element read. The build charge is a tally
 * of its own: it counts in the ratio but never as a read inside the walk, so the
 * walk's liveness check is only met by the walk reading nodes, not by the plan
 * having built an index (WOO-PLAN-HALFSCAN-CANARY). So a scan of the rows, a
 * scan of the index (by node or by key) and an index rebuilt per walk all show
 * in the count. A linear plan reads each row a bounded number of times, plus the
 * sort's log factor, so four times the tree is about four times the reads, at
 * any load; a plan that scans per row reads quadratically, and four times the
 * tree is far more.
 *
 * Not counted: a quadratic over a structure the plan derives and never hands to
 * either seam (a Set or Map of ids built inside sourceVerdicts). woo-plan.test.ts's
 * clock still stands for those.
 */
type Tally = "rows" | "walk";
const { counter, counted } = vi.hoisted(() => {
  const counter = { on: false, rows: 0, walk: 0, build: 0, walks: 0 };
  /** `value` with every string-keyed read counted in `tally` while the counter is on. */
  const counted = <T extends object>(value: T, tally: Tally): T =>
    new Proxy(value, {
      get(target, key, receiver) {
        if (counter.on && typeof key === "string") counter[tally]++;
        return Reflect.get(target, key, receiver);
      },
    });
  return { counter, counted };
});

vi.mock("@/lib/woo/map-catalog", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/woo/map-catalog")>();
  return {
    ...mod,
    mapWooCatalog: (...args: Parameters<typeof mod.mapWooCatalog>) => {
      const mapped = mod.mapWooCatalog(...args);
      if (!counter.on) return mapped;
      return { ...mapped, categories: counted(mapped.categories.map((row: MappedCategory) => counted(row, "rows")), "rows") };
    },
  };
});

vi.mock("@/lib/category-tree", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/category-tree")>();
  /** `items`, with one walk read per item it yields while the counter is on. */
  function* tallied<V>(items: Iterable<V>): Generator<V> {
    for (const item of items) {
      if (counter.on) counter.walk++;
      yield item;
    }
  }
  // One counted copy per index the plan builds, charged one read per node when first seen.
  const copies = new WeakMap<object, Map<string, CategoryTreeNode>>();
  const countedIndex = (index: ReadonlyMap<string, CategoryTreeNode>) => {
    const known = copies.get(index);
    if (known) return known;
    counter.build += index.size; // building an index reads every node: in the ratio, not a read inside the walk
    const copy = new Map([...index].map(([id, node]) => [id, counted(node, "walk")]));
    const entries = copy.entries.bind(copy);
    const keys = copy.keys.bind(copy);
    const values = copy.values.bind(copy);
    Object.assign(copy, {
      [Symbol.iterator]: () => tallied(entries()),
      entries: () => tallied(entries()),
      keys: () => tallied(keys()),
      values: () => tallied(values()),
      forEach: (each: (node: CategoryTreeNode, id: string, map: typeof copy) => void, self?: unknown) => {
        for (const [id, node] of tallied(entries())) each.call(self, node, id, copy);
      },
    });
    copies.set(index, copy);
    return copy;
  };
  return {
    ...mod,
    categoryAncestors: <T extends CategoryTreeNode>(rows: readonly T[] | ReadonlyMap<string, T>, id: string): T[] => {
      if (!counter.on) return mod.categoryAncestors(rows, id);
      counter.walks++;
      // An array is counted per element read (index reads on the array itself), a Map as countedIndex says.
      const seen = rows instanceof Map ? (countedIndex(rows) as unknown as ReadonlyMap<string, T>) : counted(rows as readonly T[], "walk");
      return mod.categoryAncestors(seen, id);
    },
  };
});

const DKK = { currency: "DKK", pricesIncludeVat: true, sourcePricesIncludeVat: true };
const EMPTY_DB = { categories: [], products: [] };

/** woo-plan.test.ts's wide tree: ten roots, ten children per category, 4 levels at these sizes, parents listed before their children. */
const wide = (n: number): WooSnapshot => {
  const snap = wooSnapshot();
  for (let i = 0; i < n; i++) {
    const parent = i < 10 ? 0 : 1000 + Math.floor((i - 10) / 10);
    snap.categories.push({ id: 1000 + i, name: `Kategori ${i}`, slug: `kategori-${i}`, parent, permalink: `https://shop.example.test/k/${i}/` });
  }
  snap.meta.categories = { complete: true, total: snap.categories.length, fetched: snap.categories.length };
  return snap;
};

/** The counted work of planning `snap`, per seam. */
async function readsFor(snap: WooSnapshot): Promise<{ rows: number; walk: number; build: number; walks: number; total: number }> {
  Object.assign(counter, { rows: 0, walk: 0, build: 0, walks: 0, on: true });
  try {
    await planWooCatalog(snap, EMPTY_DB, DKK);
  } finally {
    counter.on = false;
  }
  return { rows: counter.rows, walk: counter.walk, build: counter.build, walks: counter.walks, total: counter.rows + counter.walk + counter.build };
}

beforeAll(async () => {
  await planWooCatalog(wooSnapshot(), EMPTY_DB, DKK); // load the decoder outside the test's own time
});

describe("woo plan — the category tree's work, counted", () => {
  it("four times the tree is about four times the reads of the category rows, never sixteen", async () => {
    const small = await readsFor(wide(2_000));
    const large = await readsFor(wide(8_000));
    // Each seam on its own, so one going dark cannot hide behind the other's reads.
    expect(large.rows).toBeGreaterThan(8_000); // the counter sees the rows at all
    expect(large.walks).toBeGreaterThanOrEqual(8_000); // and the tree walk: one per category of the large tree
    expect(large.walk).toBeGreaterThan(8_000); // and reads inside it: node reads and iteration, never the index's build charge
    // Measured: see the mutation table in the PR (the linear plan about 4.1; every quadratic named above 11 or more).
    // The count is the same on a quiet machine and a loaded one.
    expect(large.total / small.total).toBeLessThan(6);
  });
});
