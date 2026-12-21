import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";
import { applyWooImport, type WooApplyDeps } from "@/lib/woo/apply";
import { mediaFp } from "@/lib/woo/media-decide";
import { parseWooImportArgs, previewWooImport, type WooImportReport } from "@/lib/woo/run-import";
import { BUILT_SHOP, builtTransport, type BuiltShop } from "./woo-shop-builder";
import type { RecordedCall } from "./woo-fixture-shop";

/**
 * WOO-MEDIA-TESTS — pins for the media lines #874's falsifier saw survive every test (lib/woo/apply.ts,
 * lib/woo/media-decide.ts): the ledger's `media.wrote` across a core write (with and without new images), a
 * product with both an image write and a refresh, `mediaEligible` on a localEdit row and on a row the chunk decides
 * not to write, the S5 read-back of each image list, and `none` for images changed here to what Woo now says.
 * Same harness as woo-apply-media-db.test.ts: a real libSQL file from the init migration, the built shop behind a
 * fake transport, a fake uploader, and a second client on the same file as the owner who edits here. A trigger on
 * the file stands in for a write the database did not take as sent. 201 Ida has a.png then b.png, 202 Bo has c.png.
 * WOO-GROUPS-REFRESH-PIN adds the groups' side of a refresh: a refresh of core keeps the price group's baseline.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
const INIT = join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql");
const sqlite = existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const APPLY = ["--apply", "--source-prices-include-vat", "yes"];
const SKIP_MEDIA = [...APPLY, "--skip-media"];
const png = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`png-${tag}`)]);
const P = (name: string) => `/wp-content/uploads/2026/12/${name}`;
const BASE = (): BuiltShop => ({
  categories: [{ id: 10, slug: "lamper" }],
  products: [
    { id: 201, slug: "ida", cats: [10], price: "79900", name: "Ida", images: [P("a.png"), P("b.png")] },
    { id: 202, slug: "bo", cats: [10], price: "45000", name: "Bo", images: [P("c.png")] },
  ],
  files: Object.fromEntries(["a", "b", "c", "d"].map((n) => [P(`${n}.png`), png(n)])),
});

let dir = "";
let url = "";
let prisma: PrismaClient;
let admin: PrismaClient;
let calls: RecordedCall[];
let shop: BuiltShop;

const deps = (more: Partial<WooApplyDeps> = {}): WooApplyDeps => ({
  db: prisma,
  dialect: "sqlite",
  policy: { currency: "DKK", pricesIncludeVat: true },
  client: { siteUrl: "https://new.example.test", auth: { user: "ck", pass: "cs" }, transport: builtTransport(() => shop, calls), assertHostPublic: async () => {}, sleep: async () => {} },
  uploader: async (pathname) => ({ url: `https://blob.example.test/${pathname}` }),
  ...more,
});
const apply = (more: Partial<WooApplyDeps> = {}, argv: readonly string[] = APPLY) => applyWooImport(parseWooImportArgs(argv), deps(more));
const preview = () => previewWooImport(parseWooImportArgs(APPLY.slice(1)), deps());
const ext = (id: string) => ({ source_externalId: { source: "woocommerce", externalId: id } });
const row = (id: string) => prisma.product.findUniqueOrThrow({ where: ext(id), include: { productMedia: { orderBy: { position: "asc" }, include: { asset: true } } } });
const shown = async (id: string) => {
  const p = await row(id);
  return { images: JSON.parse(p.images) as string[], media: p.productMedia.map((m) => `${m.position} ${m.role} ${m.asset.url}`) };
};
const urlOf = async (name: string) => (await prisma.mediaAlias.findUniqueOrThrow({ where: { sourceUrl: `${BUILT_SHOP}${P(name)}` }, include: { asset: true } })).asset.url;
type Entry = { rowId: string; groups: Record<string, { saw: string; wrote: string }>; media?: { wrote: string } };
const ledger = async () => ((await prisma.migrationProject.findFirstOrThrow()).settings as { wooImport: { products: Record<string, Entry> } }).wooImport.products;
const rowsOf = (r: WooImportReport) => r.apply?.rows.filter((x) => x.kind === "product").map((x) => `${x.externalId} ${x.outcome}${x.action ? ` ${x.action}` : ""}${x.media ? ` ${x.media}` : ""}`);
const setProduct = (id: number, more: Partial<BuiltShop["products"][number]>) => (shop.products = shop.products.map((p) => (p.id === id ? { ...p, ...more } : p)));
/** SQL run on the file itself, outside Prisma: a trigger that stands in for a write the database did not take as sent. */
const raw = async (sql: string) => {
  const c = createClient({ url });
  try {
    await c.execute(sql);
  } finally {
    c.close();
  }
};

describe.skipIf(!sqlite)("applyWooImport — the media lines #874's mutations left unpinned, on a real file", () => {
  beforeEach(async () => {
    calls = [];
    shop = BASE();
    dir = mkdtempSync(join(tmpdir(), "cw-woo-media-pins-"));
    url = `file:${join(dir, "shop.db")}`;
    const c = createClient({ url });
    try {
      await c.executeMultiple(readFileSync(INIT, "utf8"));
    } finally {
      c.close();
    }
    prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
    admin = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
    await prisma.migrationProject.create({ data: { sourceUrl: BUILT_SHOP } });
  }, 60_000);
  afterEach(async () => {
    try {
      await Promise.all([prisma?.$disconnect(), admin?.$disconnect()]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a core-only update keeps the media.wrote an earlier run recorded, so a later Woo swap still replaces the images the import owns", async () => {
    await apply();
    const [a, b] = [await urlOf("a.png"), await urlOf("b.png")];
    const first = await ledger();
    expect(first["201"].media).toEqual({ wrote: mediaFp([a, b]) });
    // Woo renames Ida, its images as they were: the core write runs, and no image write comes with it.
    setProduct(201, { name: "Ida ny" });
    const renamed = await apply();
    expect(rowsOf(renamed)).toEqual(["201 written update"]);
    expect((await row("201")).name).toBe("Ida ny");
    const after = await ledger();
    expect(after["201"].groups.core.wrote).not.toBe(first["201"].groups.core.wrote);
    expect(after["201"].media).toEqual({ wrote: mediaFp([a, b]) });
    // The images are still the import's: Woo's swap reaches the shop.
    setProduct(201, { images: [P("b.png"), P("d.png")] });
    const swapped = await apply();
    const d = await urlOf("d.png");
    expect([rowsOf(swapped), swapped.media?.editedHere]).toEqual([["201 written update replace"], []]);
    expect(await shown("201")).toEqual({ images: [b, d], media: [`0 hero ${b}`, `1 gallery ${d}`] });
  });

  it("a core update that swaps the images in the same run records the new list's media.wrote, not the earlier run's", async () => {
    await apply();
    const [a, b] = [await urlOf("a.png"), await urlOf("b.png")];
    setProduct(201, { name: "Ida ny", images: [P("b.png"), P("d.png")] });
    const r = await apply();
    const d = await urlOf("d.png");
    expect(rowsOf(r)).toEqual(["201 written update replace"]);
    expect((await row("201")).name).toBe("Ida ny");
    expect((await ledger())["201"].media).toEqual({ wrote: mediaFp([b, d]) });
    expect(mediaFp([b, d])).not.toBe(mediaFp([a, b]));
    // Woo goes back to a.png then b.png: the list the import wrote is still its own, so it is replaced, never kept.
    setProduct(201, { images: [P("a.png"), P("b.png")] });
    const back = await apply();
    expect([rowsOf(back), back.media?.editedHere]).toEqual([["201 written update replace"], []]);
    expect((await shown("201")).images).toEqual([a, b]);
  });

  it("a product with a refresh and an image write is written once, in its write chunk, with no second refresh row", async () => {
    await apply({ uploader: undefined }, SKIP_MEDIA);
    // Woo renames Ida, and the owner makes the same rename here: core agrees, its baseline is stale (a refresh), and the images are still to fill.
    setProduct(201, { name: "Ida ny" });
    await admin.product.update({ where: ext("201"), data: { name: "Ida ny" } });
    const before = await ledger();
    const plan = (await preview()).plan.products.find((p) => p.externalId === "201");
    expect([plan?.action, plan?.refresh]).toEqual(["unchanged", ["core"]]);
    const r = await apply();
    expect(rowsOf(r)).toEqual(["201 written update fill", "202 written update fill"]);
    expect(r.apply?.counts).toMatchObject({ written: 2, refreshed: 0, refused: 0, notAttempted: 0 });
    expect(r.apply?.rows.find((x) => x.externalId === "201")?.refreshed).toEqual(["core"]);
    const after = await ledger();
    expect(after["201"].groups.core.wrote).not.toBe(before["201"].groups.core.wrote);
    expect(after["201"].media).toEqual({ wrote: mediaFp([await urlOf("a.png"), await urlOf("b.png")]) });
  });

  it("a refresh-only run keeps the media.wrote an earlier run recorded, so a later Woo swap still replaces the images", async () => {
    await apply();
    const [a, b] = [await urlOf("a.png"), await urlOf("b.png")];
    // Woo renames Ida, and the owner makes the same rename here: core agrees, its baseline is stale, the images are as written.
    setProduct(201, { name: "Ida ny" });
    await admin.product.update({ where: ext("201"), data: { name: "Ida ny" } });
    const before = await ledger();
    const plan = (await preview()).plan.products.find((p) => p.externalId === "201");
    expect([plan?.action, plan?.refresh]).toEqual(["unchanged", ["core"]]);
    const refreshed = await apply();
    // A refresh chunk only: no write, and the core baseline is recorded again.
    expect(rowsOf(refreshed)).toEqual(["201 refreshed unchanged"]);
    expect(refreshed.apply?.counts).toMatchObject({ written: 0, refreshed: 1 });
    const after = await ledger();
    expect(after["201"].groups.core.wrote).not.toBe(before["201"].groups.core.wrote);
    expect(after["201"].media).toEqual({ wrote: mediaFp([a, b]) });
    // The images are still the import's: Woo's swap replaces them, it is not kept as edited here.
    setProduct(201, { images: [P("b.png"), P("d.png")] });
    const swapped = await apply();
    expect([rowsOf(swapped), swapped.media?.editedHere]).toEqual([["201 written update replace"], []]);
    const d = await urlOf("d.png");
    expect(await shown("201")).toEqual({ images: [b, d], media: [`0 hero ${b}`, `1 gallery ${d}`] });
  });

  it("a refresh-only run on core keeps the price group's baseline, so a later Woo price change is written, not a noBaseline conflict", async () => {
    await apply();
    // Woo renames Ida, and the owner makes the same rename here: core agrees, its baseline is stale, the price is as written.
    setProduct(201, { name: "Ida ny" });
    await admin.product.update({ where: ext("201"), data: { name: "Ida ny" } });
    const before = await ledger();
    expect(before["201"].groups.price).toBeDefined();
    const refreshed = await apply();
    expect(rowsOf(refreshed)).toEqual(["201 refreshed unchanged"]);
    const after = await ledger();
    expect(after["201"].groups.core.wrote).not.toBe(before["201"].groups.core.wrote);
    // Only core was refreshed: the price group's baseline is the one the first run recorded.
    expect(after["201"].groups.price).toEqual(before["201"].groups.price);
    // Woo changes the price: the price here is still the one the import wrote, so the change is the source's and is written.
    const price = (await row("201")).priceDkk;
    setProduct(201, { price: "89900" });
    const repriced = await apply();
    expect(rowsOf(repriced)).toEqual(["201 written update"]);
    expect((await row("201")).priceDkk).not.toBe(price);
    expect((await row("201")).name).toBe("Ida ny");
  });

  it("a product edited here (localEdit) still has its images filled, and the edit is kept", async () => {
    await apply({ uploader: undefined }, SKIP_MEDIA);
    await admin.product.update({ where: ext("201"), data: { name: "Ida, vores navn" } });
    const dry = await preview();
    expect(dry.plan.products.find((p) => p.externalId === "201")?.reason).toMatch(/^localEdit/);
    expect(dry.media?.products).toMatchObject({ fill: 2 });
    const r = await apply();
    expect(rowsOf(r)).toEqual(["201 written update fill", "202 written update fill"]);
    expect((await row("201")).name).toBe("Ida, vores navn");
    expect(await shown("201")).toEqual({ images: [await urlOf("a.png"), await urlOf("b.png")], media: [`0 hero ${await urlOf("a.png")}`, `1 gallery ${await urlOf("b.png")}`] });
  });

  it("a product deleted here after the preview gets no images: the chunk decides deletedHere, and the gate on the media-only write holds", async () => {
    await apply({ uploader: undefined }, SKIP_MEDIA);
    expect((await preview()).media?.products).toMatchObject({ fill: 2 });
    const ida = await row("201");
    // The owner deletes Ida here between the preview and the chunk.
    const r = await apply({ hooks: { beforeChunk: async () => void (await admin.product.update({ where: { id: ida.id }, data: { deletedAt: new Date() } })) } });
    const idaRow = r.apply?.rows.find((x) => x.externalId === "201");
    expect([idaRow?.outcome, idaRow?.action, idaRow?.reason?.split(":")[0], idaRow?.media]).toEqual(["refused", "skip", "deletedHere", undefined]);
    expect(rowsOf(r)).toContain("202 written update fill");
    expect([(await row("201")).images, await prisma.productMedia.count({ where: { productId: ida.id } }), (await ledger())["201"].media]).toEqual(["[]", 0, undefined]);
  });

  it("Product.images that does not read back as written rolls the chunk back (S5)", async () => {
    await raw(`CREATE TRIGGER woo_pin_images AFTER UPDATE OF images ON "Product" WHEN NEW.images <> '[]' AND NEW.images <> '["https://tampered.example.test/x.png"]' BEGIN UPDATE "Product" SET images = '["https://tampered.example.test/x.png"]' WHERE id = NEW.id; END`);
    const r = await apply();
    expect(r.apply?.stopped).toMatch(/PostconditionFailed: product 201: its images read back other than they were written/);
    // The category chunk committed first; the product chunk, both products in it, is the one rolled back.
    expect(rowsOf(r)).toEqual(["201 rolledBack", "202 rolledBack"]);
    expect([await prisma.product.count(), await prisma.productMedia.count(), (await ledger())["201"]]).toEqual([0, 0, undefined]);
  });

  it("a ProductMedia link that does not read back as written rolls the chunk back (S5)", async () => {
    // The gallery link is dropped as it is inserted: Product.images reads back as written, ProductMedia does not.
    await raw(`CREATE TRIGGER woo_pin_media AFTER INSERT ON "ProductMedia" WHEN NEW.position = 1 BEGIN DELETE FROM "ProductMedia" WHERE "productId" = NEW."productId" AND "assetId" = NEW."assetId"; END`);
    const r = await apply();
    expect(r.apply?.stopped).toMatch(/PostconditionFailed: product 201: its images read back other than they were written/);
    // The category chunk committed first; the product chunk, both products in it, is the one rolled back.
    expect(rowsOf(r)).toEqual(["201 rolledBack", "202 rolledBack"]);
    expect([await prisma.product.count(), await prisma.productMedia.count(), (await ledger())["201"]]).toEqual([0, 0, undefined]);
  });

  it("both lists reading back alike, but not as written, roll the chunk back too: each is compared with what was written", async () => {
    // Ida's gallery link is dropped, and her Product.images cut to the hero: the two lists agree, on a list that was not written.
    await raw(`CREATE TRIGGER woo_pin_media AFTER INSERT ON "ProductMedia" WHEN NEW.position = 1 BEGIN DELETE FROM "ProductMedia" WHERE "productId" = NEW."productId" AND "assetId" = NEW."assetId"; END`);
    await raw(`CREATE TRIGGER woo_pin_images AFTER UPDATE OF images ON "Product" WHEN json_array_length(NEW.images) > 1 BEGIN UPDATE "Product" SET images = json_array(json_extract(NEW.images, '$[0]')) WHERE id = NEW.id; END`);
    const r = await apply();
    expect(r.apply?.stopped).toMatch(/PostconditionFailed: product 201: its images read back other than they were written/);
    expect(rowsOf(r)).toEqual(["201 rolledBack", "202 rolledBack"]);
    expect([await prisma.product.count(), await prisma.productMedia.count(), (await ledger())["201"]]).toEqual([0, 0, undefined]);
  });

  it("the same ProductMedia links in another order roll the chunk back: the read-back compares the order, not the set", async () => {
    // Ida's gallery link is moved in front of the hero as it is inserted: same rows, same count, b.png before a.png.
    await raw(`CREATE TRIGGER woo_pin_order AFTER INSERT ON "ProductMedia" WHEN NEW.position = 1 BEGIN UPDATE "ProductMedia" SET position = -1 WHERE "productId" = NEW."productId" AND "assetId" = NEW."assetId"; END`);
    const r = await apply();
    expect(r.apply?.stopped).toMatch(/PostconditionFailed: product 201: its images read back other than they were written/);
    expect(rowsOf(r)).toEqual(["201 rolledBack", "202 rolledBack"]);
    expect([await prisma.product.count(), await prisma.productMedia.count(), (await ledger())["201"]]).toEqual([0, 0, undefined]);
  });

  it("the same Product.images in another order roll the chunk back: the read-back compares the order, not the set", async () => {
    // Ida's two images are swapped as they are written, while the hero link stays a.png. The WHEN stops after one swap.
    await raw(`CREATE TRIGGER woo_pin_images_order AFTER UPDATE OF images ON "Product" WHEN json_array_length(NEW.images) = 2 AND json_extract(NEW.images, '$[0]') = (SELECT a.url FROM "ProductMedia" pm JOIN "MediaAsset" a ON a.id = pm."assetId" WHERE pm."productId" = NEW.id AND pm.position = 0) BEGIN UPDATE "Product" SET images = json_array(json_extract(NEW.images, '$[1]'), json_extract(NEW.images, '$[0]')) WHERE id = NEW.id; END`);
    const r = await apply();
    expect(r.apply?.stopped).toMatch(/PostconditionFailed: product 201: its images read back other than they were written/);
    expect(rowsOf(r)).toEqual(["201 rolledBack", "202 rolledBack"]);
    expect([await prisma.product.count(), await prisma.productMedia.count(), (await ledger())["201"]]).toEqual([0, 0, undefined]);
  });

  it("images changed here to exactly what Woo now says are none, not an edit: nothing written, no mediaEditedHere", async () => {
    await apply();
    const [a, b] = [await urlOf("a.png"), await urlOf("b.png")];
    // Woo puts b.png first, and the owner already did the same here, in both lists.
    setProduct(201, { images: [P("b.png"), P("a.png")] });
    const ida = await row("201");
    await admin.$transaction([
      admin.productMedia.updateMany({ where: { productId: ida.id }, data: { position: 9 } }),
      admin.productMedia.updateMany({ where: { productId: ida.id, asset: { url: b } }, data: { position: 0, role: "hero" } }),
      admin.productMedia.updateMany({ where: { productId: ida.id, asset: { url: a } }, data: { position: 1, role: "gallery" } }),
      admin.product.update({ where: { id: ida.id }, data: { images: JSON.stringify([b, a]) } }),
    ]);
    const dry = await preview();
    expect([dry.media?.products, dry.media?.editedHere]).toEqual([{ fill: 0, replace: 0, keep: 0, none: 2 }, []]);
    let chunks = 0;
    const r = await apply({ hooks: { beforeChunk: async () => void chunks++ } });
    expect([r.apply?.rows, chunks, r.media?.editedHere]).toEqual([[], 0, []]);
    expect(await shown("201")).toEqual({ images: [b, a], media: [`0 hero ${b}`, `1 gallery ${a}`] });
  });
});
