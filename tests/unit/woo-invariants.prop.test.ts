import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";
import { permalinkKey } from "@/lib/urls";
import { applyWooImport, type WooApplyDeps } from "@/lib/woo/apply";
import type { WooPlanItem } from "@/lib/woo/plan";
import { parseWooImportArgs, type WooImportReport } from "@/lib/woo/run-import";
import type { WooStock } from "@/lib/woo/types";
import { BUILT_SHOP, builtTransport, type BuiltShop } from "./woo-shop-builder";

/**
 * W21-live-2 INV-0, the oracle (spec 2026-10-25 §2, §6): after ANY `--apply`, also with
 * edits made here before its chunks, the tree has no loop (INV-12), every row the run
 * wrote is filed as the source says (INV-13), no address has two holders across the two
 * tables (INV-14), every edit made here before or during the run is still there (INV-7,
 * INV-8), each row the run wrote and that was changed here after its chunk committed is named in
 * `editedAfterCommit` and no other row is, the report's counts are the database's, and a run after a run with nothing new
 * writes nothing and opens no transaction (INV-22) and names each product whose status here and Woo's visibility
 * disagree (`hiddenInSource`, `visibleInSource`) and no other. 200 seeds, chunks of 3: a random tree
 * of at most 12 categories and at most 30 products with secondary categories, random
 * changes in the shop between runs, random edits here before random chunks, and random edits right after a
 * chunk commits of a row it wrote.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
const INIT = join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql");
const sqlite = existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));
const SEEDS = 200;
/**
 * FLAKE-WOO-ORACLE: alone a seed takes ~0.13 s, but with three gates running at load ~20 a test of
 * forty seeds took 130-251 s against its 120 s budget. So the oracle runs ten seeds a test (BLOCK),
 * 20 tests over the same 200 seeds, ~63 s at the worst load measured. "Not an empty oracle" still
 * holds per forty seeds (WINDOW), as before: ten seeds alone do not reach every leg (measured).
 */
const BLOCK = 10;
const WINDOW = 40;
const CHUNK = 3;
const APPLY = parseWooImportArgs(["--apply", "--source-prices-include-vat", "yes"]);
const WOO = "woocommerce";

/** mulberry32: the same seed, the same shop and the same edits. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { chance: (p: number) => next() < p, int, pick: <T,>(xs: readonly T[]): T => xs[int(xs.length)] };
}
type Random = ReturnType<typeof random>;

function stockOf(r: Random): Partial<WooStock> {
  return r.pick<Partial<WooStock>>([
    { manage_stock: true, stock_quantity: r.int(12) - 3, backorders: "no" },
    { manage_stock: true, stock_quantity: r.int(12) - 3, backorders: "notify" },
    { manage_stock: false, stock_quantity: null, stock_status: "instock" },
    { manage_stock: false, stock_quantity: null, stock_status: "outofstock" },
    { manage_stock: true, stock_quantity: 1.5, backorders: "no" },
  ]);
}

/** Mostly shown in full; "private" is none Woo documents, so a create of it is refused. */
const visibilityOf = (r: Random) => r.pick(["visible", "visible", "visible", "hidden", "catalog", "search", "private"]);

function newShop(r: Random): BuiltShop {
  const categories = Array.from({ length: 1 + r.int(12) }, (_, i) => ({ id: 100 + i, slug: `c${i}`, name: `C${i}`, parent: i > 0 && r.chance(0.6) ? 100 + r.int(i) : 0 }));
  const shop: BuiltShop = { categories, products: [], stock: {} };
  for (let j = 0; j < r.int(31); j++) addProduct(r, shop, 1000 + j);
  return shop;
}

function addProduct(r: Random, shop: BuiltShop, id: number): void {
  const ids = shop.categories.map((c) => c.id);
  const cats = r.chance(0.05) ? [] : [...new Set(Array.from({ length: 1 + r.int(3) }, () => r.pick(ids)))];
  const sku = r.chance(0.3) ? undefined : r.chance(0.05) ? "DUP" : `S${id}`;
  shop.products.push({ id, slug: `p${id}`, name: `P${id}`, sku, cats, price: r.chance(0.05) ? "" : String(100 * (1 + r.int(900))) });
  (shop.stock ??= {})[id] = { ...stockOf(r), catalog_visibility: visibilityOf(r) };
}

/** What the shop changes between two runs. */
function changeShop(r: Random, shop: BuiltShop): void {
  for (const c of shop.categories) {
    if (r.chance(0.15)) c.name = `${c.name}'`;
    // Any parent, a later one too: the source may hold a loop, and an orphan says so.
    if (r.chance(0.1)) c.parent = r.chance(0.3) ? 0 : r.pick(shop.categories).id;
  }
  if (r.chance(0.3) && shop.categories.length < 12) shop.categories.push({ id: 100 + shop.categories.length, slug: `c${shop.categories.length}`, name: "New", parent: r.pick(shop.categories).id });
  for (const p of shop.products) {
    if (r.chance(0.15)) p.name = `${p.name}'`;
    if (r.chance(0.1)) p.price = String(100 * (1 + r.int(900)));
    if (r.chance(0.05)) p.slug = `${p.slug}-x`;
    if (r.chance(0.1)) p.cats = [...new Set([r.pick(shop.categories).id, ...p.cats])];
    if (r.chance(0.1)) (shop.stock ??= {})[p.id] = { ...shop.stock[p.id], catalog_visibility: visibilityOf(r) };
  }
  for (let k = r.int(4); k > 0; k--) addProduct(r, shop, 2000 + shop.products.length);
}

/** Edits made here, by row and field, and what must still read so after the run: a later edit of the same field replaces an earlier one, and a delete every one of its row. */
type Kept = Map<string, { what: string; check: (db: PrismaClient) => Promise<boolean> }>;
const keep = (kept: Kept, id: string, field: string, what: string, check: (db: PrismaClient) => Promise<boolean>) => kept.set(`${id} ${field}`, { what, check });

/** The rows each block's runs had to name, by why: none of a kind, and that leg of the oracle checked nothing. */
type Seen = { category: number; product: number; price: number; deleted: number; softDeleted: number };

/** Products deleted here during a run, by Woo id. */
type Deleted = { product: number; ids: Set<string> };

/**
 * Each edit made here to a row of ours (`<kind> <Woo id>`), what it changed, and before which chunk (`at`: the chunks
 * that ran before it; 0 before the run): the run must name a row it wrote whose edit came after that row's chunk.
 */
type Edit = { row: string; what: "name" | "price" | "status" | "softDelete" | "delete"; at: number };

/** Edits made here before a chunk, or after one to a row it wrote (`only`): each says in `kept` what must hold after the run. */
async function editHere(r: Random, db: PrismaClient, shop: BuiltShop, kept: Kept, deleted: Deleted, edits: Edit[], at: number, only?: ReadonlySet<string>): Promise<void> {
  const ours = (await db.product.findMany({ where: { source: WOO }, select: { id: true, externalId: true, deletedAt: true } })).filter((p) => !only || only.has(p.id));
  const cats = (await db.category.findMany({ where: { source: WOO }, select: { id: true, externalId: true } })).filter((c) => !only || only.has(c.id));
  const edited = (row: string, what: Edit["what"]) => void edits.push({ row, what, at });
  const roll = r.int(7);
  if (roll === 0 && ours.length) {
    const { id, externalId } = r.pick(ours);
    const name = `edited ${r.int(1000)}`;
    await db.product.update({ where: { id }, data: { name } });
    edited(`product ${externalId}`, "name");
    keep(kept, id, "name", `product ${id} named ${name}`, async (d) => (await d.product.findUnique({ where: { id } }))?.name === name);
  } else if (roll === 1 && ours.length) {
    const { id, externalId } = r.pick(ours);
    const priceDkk = 1 + r.int(99_999);
    await db.product.update({ where: { id }, data: { priceDkk } });
    edited(`product ${externalId}`, "price");
    keep(kept, id, "price", `product ${id} priced ${priceDkk}`, async (d) => (await d.product.findUnique({ where: { id } }))?.priceDkk === priceDkk);
  } else if (roll === 2 && ours.length) {
    const { id, externalId, deletedAt } = r.pick(ours);
    const when = deletedAt ?? new Date(Date.UTC(2026, 10, 1 + r.int(20)));
    // What only an import writes: a soft-deleted row keeps it as it was when deleted.
    const keys = { slug: true, permalink: true, categoryId: true, sku: true } as const;
    const shown = (row: { slug: string; permalink: string | null; categoryId: string; sku: string | null }) => JSON.stringify([row.slug, row.permalink, row.categoryId, row.sku]);
    const was = shown(await db.product.update({ where: { id }, data: { deletedAt: when }, select: keys }));
    edited(`product ${externalId}`, "softDelete");
    keep(kept, id, "deletedAt", `product ${id} soft-deleted, and not written since`, async (d) => {
      const now = await d.product.findUnique({ where: { id }, select: { ...keys, deletedAt: true } });
      return now?.deletedAt?.getTime() === when.getTime() && shown(now) === was;
    });
  } else if (roll === 3 && ours.length) {
    const row = await db.product.findUniqueOrThrow({ where: { id: r.pick(ours).id }, select: { id: true, externalId: true } });
    await db.product.delete({ where: { id: row.id } });
    edited(`product ${row.externalId}`, "delete");
    deleted.product++;
    deleted.ids.add(row.externalId ?? "");
    for (const key of [...kept.keys()]) if (key.startsWith(`${row.id} `)) kept.delete(key);
    keep(kept, row.id, "deleted", `product ${row.externalId} deleted`, async (d) => (await d.product.count({ where: { source: WOO, externalId: row.externalId } })) === 0);
  } else if (roll === 4 && cats.length) {
    const { id, externalId } = r.pick(cats);
    const name = `edited ${r.int(1000)}`;
    await db.category.update({ where: { id }, data: { name } });
    edited(`category ${externalId}`, "name");
    keep(kept, id, "name", `category ${id} named ${name}`, async (d) => (await d.category.findUnique({ where: { id } }))?.name === name);
  } else if (roll === 6 && ours.length) {
    const { id, externalId } = r.pick(ours);
    const status = r.chance(0.5) ? "draft" : "active";
    await db.product.update({ where: { id }, data: { status } });
    edited(`product ${externalId}`, "status");
    keep(kept, id, "status", `product ${id} set ${status} here`, async (d) => (await d.product.findUnique({ where: { id } }))?.status === status);
  } else if (roll === 5 && !only) {
    // A hand-made row takes a key a source row wants, if nobody holds it yet. Never after a commit: that edit is of a row the chunk wrote.
    const p = r.pick<{ slug: string }>(shop.products.length ? shop.products : [{ slug: "none" }]);
    const c = r.pick(shop.categories);
    try {
      const hand = await db.category.create({ data: { name: "Hand", slug: r.chance(0.5) ? c.slug : `hand-${r.int(1e6)}` } });
      if (r.chance(0.5)) await db.product.create({ data: { name: "Hand", slug: p.slug, description: "", priceDkk: 1, images: "[]", categoryId: hand.id } });
      keep(kept, hand.id, "source", `hand-made ${hand.id}`, async (d) => (await d.category.findUnique({ where: { id: hand.id } }))?.source === null);
    } catch {
      // Taken already: nothing to claim.
    }
  }
}

/** What a chunk can write of each row of ours, by row id: a row that reads otherwise after a chunk than before it is one the chunk wrote. */
async function look(db: PrismaClient): Promise<Map<string, string>> {
  const categories = await db.category.findMany({ where: { source: WOO }, select: { id: true, slug: true, name: true, permalink: true, parentId: true, description: true } });
  const products = await db.product.findMany({ where: { source: WOO }, select: { id: true, slug: true, name: true, permalink: true, sku: true, categoryId: true, description: true, priceDkk: true, deletedAt: true } });
  return new Map([...categories, ...products].map((row) => [row.id, JSON.stringify(row)]));
}

/** Each product's status before a run, by row id: a run writes a status on create only (B119 b). */
type Statuses = Map<string, string>;
const statusesOf = async (db: PrismaClient): Promise<Statuses> => new Map((await db.product.findMany({ select: { id: true, status: true } })).map((p) => [p.id, p.status]));

/**
 * The chunk each row of the report ran in, cut as `applyWooImport` cuts them (lib/woo/apply.ts, `chunks`): the writes of
 * the plan's categories, then of its products, then the refreshes of each, `size` at a time. Each chunk reports one row per
 * item in that order, so the cut is held against the report's own rows; a string says where the two part.
 */
function chunksOf(report: WooImportReport, size: number): Map<string, number> | string {
  const writes = (item: WooPlanItem) => item.action === "create" || item.action === "update";
  const { categories, products } = report.plan;
  const runs = [["category", categories.filter(writes)], ["product", products.filter(writes)], ["category", categories.filter((x) => x.refresh && !writes(x))], ["product", products.filter((x) => x.refresh && !writes(x))]] as const;
  const order: [string, number][] = [];
  let n = 0;
  for (const [kind, items] of runs) for (let i = 0; i < items.length; i += size, n++) for (const item of items.slice(i, i + size)) order.push([`${kind} ${item.externalId}`, n]);
  const rows = report.apply?.rows.map((x) => `${x.kind} ${x.externalId}`) ?? [];
  const at = rows.findIndex((row, i) => order[i]?.[0] !== row);
  if (at >= 0 || rows.length !== order.length) return `the chunks cut from the plan part from the report at row ${at >= 0 ? at : Math.min(rows.length, order.length)}`;
  return new Map(order);
}

async function checkInvariants(db: PrismaClient, shop: BuiltShop, report: WooImportReport, kept: Kept, before: { categories: number; products: number; statuses: Statuses }, deleted: Deleted, edits: readonly Edit[], seen: Seen): Promise<string[]> {
  const failures: string[] = [];
  const apply = report.apply;
  if (!apply) return ["no apply"];
  if (apply.stopped !== null) failures.push(`stopped: ${apply.stopped}`);
  // Every failure counts: an edit here after a row's chunk committed is an edit the run keeps (`editedAfterCommit`), not a failed run.
  if (!apply.postconditions.ok) failures.push(`postconditions: ${apply.postconditions.failures.join("; ")}`);
  // `editedAfterCommit` names each row this run wrote that was changed here after its chunk committed, and no other.
  const wrote = new Set(apply.rows.filter((x) => x.outcome === "written").map((x) => `${x.kind} ${x.externalId}`));
  const created = new Set(apply.rows.filter((x) => x.outcome === "written" && x.action === "create").map((x) => `${x.kind} ${x.externalId}`));
  const chunk = chunksOf(report, CHUNK);
  if (typeof chunk === "string") failures.push(chunk);
  else {
    const after = edits.filter((e) => wrote.has(e.row) && (chunk.get(e.row) ?? Infinity) < e.at);
    // Named for sure, and why: a delete, soft too, and a new name or price on a row whose group the chunk wrote (a category's one group, both of a create's).
    const why = (e: Edit): keyof Seen | null =>
      e.what === "delete" ? "deleted"
      : e.what === "softDelete" ? "softDeleted"
      : e.what === "name" && e.row.startsWith("category ") ? "category"
      : e.what === "name" && created.has(e.row) ? "product"
      : e.what === "price" && created.has(e.row) ? "price"
      : null;
    const must = new Set<string>();
    // Counted by the edit that makes the row a must, so an edit beside it (a price on a deleted row) counts for nothing.
    for (const e of after) {
      const reason = why(e);
      if (reason === null) continue;
      must.add(e.row);
      seen[reason]++;
    }
    // Named perhaps: a name or a price on an update, as the groups it wrote say. A status is in no group, so never.
    const may = new Set(after.filter((e) => e.what !== "status").map((e) => e.row));
    const named = new Set(apply.editedAfterCommit);
    if (named.size !== apply.editedAfterCommit.length) failures.push(`editedAfterCommit names a row twice: ${apply.editedAfterCommit.join(", ")}`);
    for (const row of named) if (!may.has(row)) failures.push(`${row} is named as edited after its commit, and nothing here changed what it wrote after its chunk`);
    for (const row of must) if (!named.has(row)) failures.push(`${row} was ${after.filter((e) => e.row === row).map((e) => e.what).join(", ")} here after its chunk committed, and the run does not name it`);
  }
  const categories = await db.category.findMany();
  const products = await db.product.findMany({ include: { category: true, extraCategories: { include: { category: true } } } });
  // INV-12
  const parent = new Map(categories.map((c) => [c.id, c.parentId]));
  for (const c of categories) {
    const seen = new Set<string>();
    for (let at: string | null = c.id; at !== null; at = parent.get(at) ?? null) {
      if (seen.has(at)) {
        failures.push(`category ${c.externalId ?? c.id} loops`);
        break;
      }
      seen.add(at);
    }
  }
  // INV-14
  const keys = [...categories, ...products].flatMap((row) => (row.permalink ? [permalinkKey(row.permalink)] : []));
  for (const key of new Set(keys)) if (keys.filter((k) => k === key).length > 1) failures.push(`permalink ${key} has two holders`);
  // INV-13, for the rows this run wrote
  const ext = new Map(categories.map((c) => [c.id, c.source === WOO ? c.externalId : null]));
  for (const row of apply.rows.filter((x) => x.outcome === "written")) {
    if (row.kind === "category") {
      const src = shop.categories.find((c) => String(c.id) === row.externalId);
      const here = categories.find((c) => c.source === WOO && c.externalId === row.externalId);
      const parentExt = here?.parentId ? ext.get(here.parentId) : null;
      if (!src || !here || (parentExt ?? "0") !== String(src.parent ?? 0)) failures.push(`category ${row.externalId} is not filed as the source says`);
    } else {
      const src = shop.products.find((p) => String(p.id) === row.externalId);
      const here = products.find((p) => p.source === WOO && p.externalId === row.externalId);
      if (!here && deleted.ids.has(row.externalId)) continue;
      const extras = here?.extraCategories.map((l) => Number(l.category.externalId)) ?? [];
      if (!src || !here || here.category.externalId !== String(src.cats[0]) || extras.some((id) => !src.cats.slice(1).includes(id))) failures.push(`product ${row.externalId} is not filed as the source says`);
      // B119 (b): a create is active only when Woo shows it in full, else a draft; a status set here after its chunk is kept (INV-7).
      const shown = shop.stock?.[Number(row.externalId)]?.catalog_visibility === "visible";
      if (here && row.action === "create" && !kept.has(`${here.id} status`) && here.status !== (shown ? "active" : "draft")) failures.push(`product ${row.externalId} created ${here.status}, and Woo marks it ${shop.stock?.[Number(row.externalId)]?.catalog_visibility}`);
    }
  }
  // No run changes the status of a product that was here before it; an edit made here is kept (INV-7 below).
  for (const p of products) {
    const was = before.statuses.get(p.id);
    if (was !== undefined && p.status !== was && !kept.has(`${p.id} status`)) failures.push(`product ${p.externalId ?? p.id}: the run changed its status from ${was} to ${p.status}`);
  }
  // INV-7, INV-8
  for (const k of kept.values()) if (!(await k.check(db))) failures.push(`an edit here was not kept: ${k.what}`);
  // The report's counts are the database's: the run deletes nothing, so what it created is what was added.
  const made = (kind: string) => [...created].filter((row) => row.startsWith(`${kind} `)).length;
  const ours = { categories: categories.filter((c) => c.source === WOO).length, products: products.filter((p) => p.source === WOO).length };
  if (ours.categories - before.categories !== made("category")) failures.push(`categories: ${made("category")} created, ${ours.categories - before.categories} added`);
  if (ours.products - before.products + deleted.product !== made("product")) failures.push(`products: ${made("product")} created, ${ours.products - before.products + deleted.product} added`);
  return failures;
}

describe.skipIf(!sqlite)("INV-0 — the oracle, over seeded shops and edits made here", () => {
  let dir = "";
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "cw-woo-prop-"))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);
  // What each forty seeds' blocks showed, filled by the blocks and asserted after the last of them.
  const windows = Array.from({ length: SEEDS / WINDOW }, () => ({ blocks: 0, shownDrafts: 0, seen: { category: 0, product: 0, price: 0, deleted: 0, softDeleted: 0 } as Seen }));
  // BLOCK seeds a test, so a slow machine meets one test's timeout and not all 200's.
  it.each(Array.from({ length: SEEDS / BLOCK }, (_, i) => [seeds[i * BLOCK], seeds[i * BLOCK + BLOCK - 1], seeds.slice(i * BLOCK, i * BLOCK + BLOCK)] as const))("seeds %i to %i", async (first, _last, block) => {
    const failed: string[] = [];
    const window = windows[Math.floor((first - 1) / WINDOW)];
    const seen = window.seen;
    let shownDrafts = 0;
    for (const seed of block) {
      const r = random(seed);
      const later = random(seed + 0x5eed);
      const url = `file:${join(dir, `s${seed}.db`)}`;
      const raw = createClient({ url });
      await raw.executeMultiple(readFileSync(INIT, "utf8"));
      raw.close();
      const db = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
      const admin = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
      try {
        await db.migrationProject.create({ data: { sourceUrl: BUILT_SHOP } });
        const shop = newShop(r);
        const deps = (hooks?: WooApplyDeps["hooks"]): WooApplyDeps => ({
          db,
          dialect: "sqlite",
          policy: { currency: "DKK", pricesIncludeVat: true },
          client: { siteUrl: "https://new.example.test", auth: { user: "ck", pass: "cs" }, transport: builtTransport(() => shop), assertHostPublic: async () => {}, sleep: async () => {} },
          uploader: async (pathname) => ({ url: `https://blob.example.test/${pathname}` }),
          chunkSize: CHUNK,
          ...(hooks && { hooks }),
        });
        const count = async () => ({ categories: await db.category.count({ where: { source: WOO } }), products: await db.product.count({ where: { source: WOO } }) });
        const fails: string[] = [];
        // Run 1 on an empty catalogue; run 2 after the shop changed, with edits here before random chunks; run 3 with nothing new.
        for (const [run, editing] of [[1, false], [2, true], [3, false]] as const) {
          if (run === 2) changeShop(r, shop);
          const kept: Kept = new Map();
          const deleted: Deleted = { product: 0, ids: new Set() };
          const edits: Edit[] = [];
          const before = { ...(await count()), statuses: await statusesOf(db) };
          if (editing && r.chance(0.5)) await editHere(r, admin, shop, kept, deleted, edits, 0);
          // Right after a chunk commits, at times an edit of a row it wrote (`later`, a stream of its own, so the shop and the edits before chunks draw as they did).
          let last = new Map<string, string>();
          const hooks = editing
            ? {
                beforeChunk: async (n: number) => {
                  if (r.chance(0.3)) await editHere(r, admin, shop, kept, deleted, edits, n);
                  last = await look(admin);
                },
                afterCommit: async (n: number) => {
                  const wrote = new Set([...(await look(admin))].filter(([id, row]) => last.get(id) !== row).map(([id]) => id));
                  if (wrote.size > 0 && later.chance(0.8)) await editHere(later, admin, shop, kept, deleted, edits, n + 1, wrote);
                  last = await look(admin);
                },
              }
            : undefined;
          const report = await applyWooImport(APPLY, deps(hooks));
          fails.push(...(await checkInvariants(db, shop, report, kept, before, deleted, edits, seen)).map((f) => `run ${run}: ${f}`));
        }
        // INV-22: after a run with nothing new, one more opens no transaction and writes nothing.
        let chunks = 0;
        const last = await applyWooImport(APPLY, deps({ beforeChunk: async () => void chunks++ }));
        if (chunks !== 0 || last.apply?.rows.length !== 0) fails.push(`idempotent: ${chunks} chunks, rows ${JSON.stringify(last.apply?.rows.slice(0, 3))}`);
        // B119 (b), B123 (a): that run names each product here whose status and Woo's visibility disagree, and no other.
        const here = await db.product.findMany({ where: { source: WOO, deletedAt: null }, select: { externalId: true, status: true } });
        const expected = here
          .flatMap(({ externalId, status }) => {
            const shown = shop.stock?.[Number(externalId)]?.catalog_visibility === "visible";
            return status === "draft" && shown ? [`visibleInSource ${externalId}`] : status === "active" && !shown ? [`hiddenInSource ${externalId}`] : [];
          })
          .sort();
        const named = last.plan.warnings.filter((w) => w.code === "visibleInSource" || w.code === "hiddenInSource").map((w) => `${w.code} ${w.externalId}`).sort();
        if (JSON.stringify(named) !== JSON.stringify(expected)) fails.push(`status warnings ${JSON.stringify(named)}, and the rows here and Woo's visibility say ${JSON.stringify(expected)}`);
        shownDrafts += expected.filter((e) => e.startsWith("visibleInSource ")).length;
        failed.push(...fails.map((f) => `seed ${seed} ${f}`));
      } finally {
        await db.$disconnect();
        await admin.$disconnect();
        rmSync(join(dir, `s${seed}.db`), { force: true });
      }
    }
    window.shownDrafts += shownDrafts;
    window.blocks += 1;
    expect(failed).toEqual([]);
  }, 120_000);

  // Not an empty oracle: in every forty seeds a category renamed, a product deleted, one soft-deleted, a created one renamed and a
  // created one priced after its chunk are rows the run must name. Each leg on its own, so one that names nothing is red while the others still name rows.
  it("every forty seeds name a row in each leg", () => {
    const failed = windows.flatMap(({ blocks, shownDrafts, seen }, w) => {
      const at = `seeds ${w * WINDOW + 1} to ${w * WINDOW + WINDOW}`;
      if (blocks !== WINDOW / BLOCK) return [`${at}: ${blocks} of ${WINDOW / BLOCK} blocks finished, so the legs were not all counted`];
      return [
        ...(seen.category === 0 || seen.deleted === 0 ? [`${at}: no row the run must name: ${JSON.stringify(seen)}`] : []),
        ...(seen.softDeleted === 0 ? [`${at}: no row soft-deleted here after its chunk, so that leg checked nothing: ${JSON.stringify(seen)}`] : []),
        ...(seen.product === 0 ? [`${at}: no created row renamed here after its chunk, so that leg checked nothing: ${JSON.stringify(seen)}`] : []),
        ...(seen.price === 0 ? [`${at}: no created row priced here after its chunk, so that leg checked nothing: ${JSON.stringify(seen)}`] : []),
        ...(shownDrafts === 0 ? [`${at}: no draft here that Woo shows, so the visibleInSource leg checked nothing`] : []),
      ];
    });
    expect(failed).toEqual([]);
  });
});
