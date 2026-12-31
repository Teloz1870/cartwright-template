import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PrismaClient, type Prisma } from "@/app/generated/prisma/client";
import { applyWooImport, type WooApplyDeps } from "@/lib/woo/apply";
import type { WooAuth } from "@/lib/woo/client";
import { parseWooImportArgs, type WooImportReport } from "@/lib/woo/run-import";
import { BUILT_SHOP, builtTransport, type BuiltShop } from "./woo-shop-builder";
import type { RecordedCall } from "./woo-fixture-shop";

/**
 * W21-2A5B-PIN-DELETE-AFTER-COMMIT — the read after a `--apply` run (lib/woo/apply.ts,
 * `readAfterRun`) on the products, over a real libSQL file built from the init migration:
 * a product deleted here after its chunk committed and made again with the same source and
 * Woo id agrees with every group the chunk committed, so only its row id says it is not
 * the row the run wrote. The run keeps it and names it, and does not fail.
 * (A product deleted or soft-deleted after its commit: tests/unit/woo-apply-products-db.test.ts.)
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
const INIT = join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql");
const sqlite = existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const KEY: WooAuth = { user: "ck_test", pass: "cs_test" };
const APPLY = ["--apply", "--source-prices-include-vat", "yes"];
const SHOP = (): BuiltShop => ({
  categories: [{ id: 10, slug: "lamper" }, { id: 11, slug: "bordlamper", parent: 10 }, { id: 20, slug: "skaerme" }],
  products: [
    { id: 201, slug: "ida", sku: "IDA-1", cats: [11, 10], price: "79900", name: "Ida" },
    { id: 202, slug: "bo", sku: "BO-1", cats: [20], price: "45000", name: "Bo" },
  ],
});

let dir = "";
let prisma: PrismaClient;
let admin: PrismaClient;
let calls: RecordedCall[];

const deps = (more: Partial<WooApplyDeps> = {}): WooApplyDeps => ({
  db: prisma,
  dialect: "sqlite",
  policy: { currency: "DKK", pricesIncludeVat: true },
  client: { siteUrl: "https://new.example.test", auth: KEY, transport: builtTransport(SHOP, calls), assertHostPublic: async () => {}, sleep: async () => {} },
  uploader: async (pathname) => ({ url: `https://blob.example.test/${pathname}` }),
  ...more,
});
const apply = (more: Partial<WooApplyDeps> = {}) => applyWooImport(parseWooImportArgs(APPLY), deps(more));
const outcomes = (r: WooImportReport) => r.apply?.rows.filter((row) => row.kind === "product").map((row) => `${row.externalId} ${row.outcome}`);
const key = (ext: string) => ({ source_externalId: { source: "woocommerce", externalId: ext } });
const rowIdOf = async (ext: string) => ((await prisma.migrationProject.findFirstOrThrow()).settings as { wooImport: { products: Record<string, { rowId: string }> } }).wooImport.products[ext].rowId;

/** Deleted, then made again by hand with every field and category link it had, under a new id. */
async function remake(ext: string): Promise<void> {
  const { id, ...row } = await admin.product.findUniqueOrThrow({ where: key(ext) });
  const links = await admin.productCategory.findMany({ where: { productId: id }, select: { categoryId: true } });
  await admin.product.delete({ where: { id } });
  const data = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)) as Prisma.ProductUncheckedCreateInput;
  await admin.product.create({ data: { ...data, extraCategories: { create: links } } });
}

describe.skipIf(!sqlite)("applyWooImport — the read after the run, on a real file", () => {
  beforeEach(async () => {
    calls = [];
    dir = mkdtempSync(join(tmpdir(), "cw-woo-audit-"));
    const url = `file:${join(dir, "shop.db")}`;
    const raw = createClient({ url });
    await raw.executeMultiple(readFileSync(INIT, "utf8"));
    raw.close();
    prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
    admin = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
    await prisma.migrationProject.create({ data: { sourceUrl: BUILT_SHOP } });
  });
  afterEach(async () => {
    await prisma.$disconnect();
    await admin.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a product deleted and made again here with the same source and Woo id after its chunk committed is an edit the run keeps and names, not a failed run", async () => {
    // Chunk 0 is the categories, chunk 1 the products.
    const r = await apply({ hooks: { afterCommit: async (n) => void (n === 1 ? await remake("201") : undefined) } });
    expect(outcomes(r)).toEqual(["201 written", "202 written"]);
    expect(r.apply?.postconditions).toEqual({ ok: true, failures: [] });
    expect(r.apply?.editedAfterCommit).toEqual(["product 201"]);
    const now = await prisma.product.findUniqueOrThrow({ where: key("201"), include: { extraCategories: { include: { category: true } } } });
    expect(now).toMatchObject({ name: "Ida", sku: "IDA-1", priceDkk: 79900, deletedAt: null });
    expect(now.extraCategories.map((l) => l.category.externalId)).toEqual(["10"]);
    expect(now.id).not.toBe(await rowIdOf("201"));
  });

  it("the same product left as its chunk committed it is not named", async () => {
    const r = await apply();
    expect(r.apply?.postconditions).toEqual({ ok: true, failures: [] });
    expect(r.apply?.editedAfterCommit).toEqual([]);
    expect((await prisma.product.findUniqueOrThrow({ where: key("201") })).id).toBe(await rowIdOf("201"));
  });
});
