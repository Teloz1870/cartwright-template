import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { brand } from "@/brand.config";
import { PrismaClient } from "@/app/generated/prisma/client";
import { resolveProductImageUrls } from "@/lib/media/shim";
import { applyWooImport, type WooApplyDeps } from "@/lib/woo/apply";
import type { WooRequestInit, WooTransport } from "@/lib/woo/client";
import { acquireLease } from "@/lib/woo/ledger";
import { mediaFp } from "@/lib/woo/media-decide";
import { formatReport } from "@/lib/woo/report";
import { parseWooImportArgs, previewWooImport, type WooImportReport } from "@/lib/woo/run-import";
import { BUILT_SHOP, builtTransport, type BuiltShop } from "./woo-shop-builder";
import type { RecordedCall } from "./woo-fixture-shop";

/**
 * W21-live-3c — `--apply` copies each product's images (lib/woo/apply.ts, lib/woo/media-decide.ts) on a real libSQL
 * file built from the init migration, behind the built shop's fake transport and a fake uploader; a second client
 * on the same file is the owner who edits here. 201 Ida has a.png then b.png, 202 Bo has c.png.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
const INIT = join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql");
const sqlite = existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const APPLY = ["--apply", "--source-prices-include-vat", "yes"];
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
let prisma: PrismaClient;
let admin: PrismaClient;
let calls: RecordedCall[];
let uploads: string[];
let shop: BuiltShop;

const deps = (more: Partial<WooApplyDeps> = {}): WooApplyDeps => ({
  db: prisma,
  dialect: "sqlite",
  policy: { currency: "DKK", pricesIncludeVat: true },
  client: { siteUrl: "https://new.example.test", auth: { user: "ck", pass: "cs" }, transport: builtTransport(() => shop, calls), assertHostPublic: async () => {}, sleep: async () => {} },
  uploader: async (pathname) => {
    uploads.push(pathname);
    return { url: `https://blob.example.test/${pathname}` };
  },
  ...more,
});
const apply = (more: Partial<WooApplyDeps> = {}, argv: readonly string[] = APPLY) => applyWooImport(parseWooImportArgs(argv), deps(more));
const preview = () => previewWooImport(parseWooImportArgs(APPLY.slice(1)), deps());
const imageCalls = () => calls.filter((c) => c.url.pathname.startsWith("/wp-content/")).length;
const ext = (id: string) => ({ source_externalId: { source: "woocommerce", externalId: id } });
const row = (id: string) => prisma.product.findUniqueOrThrow({ where: ext(id), include: { productMedia: { orderBy: { position: "asc" }, include: { asset: true } } } });
/** Each product's images as the storefront reads them, `Product.images` and its `ProductMedia`, with each one's role. */
const shown = async (id: string) => {
  const p = await row(id);
  return { images: JSON.parse(p.images) as string[], media: p.productMedia.map((m) => `${m.position} ${m.role} ${m.asset.url}`) };
};
const urlOf = async (name: string) => (await prisma.mediaAlias.findUniqueOrThrow({ where: { sourceUrl: `${BUILT_SHOP}${P(name)}` }, include: { asset: true } })).asset.url;
type Entry = { rowId: string; groups: Record<string, unknown>; media?: { wrote: string } };
const ledger = async () => ((await prisma.migrationProject.findFirstOrThrow()).settings as { wooImport: { products: Record<string, Entry> } }).wooImport.products;
const mediaOf = (r: WooImportReport) => r.apply?.rows.filter((x) => x.kind === "product").map((x) => `${x.externalId} ${x.outcome}${x.action ? ` ${x.action}` : ""}${x.media ? ` ${x.media}` : ""}`);
const setImages = (id: number, images: string[]) => (shop.products = shop.products.map((p) => (p.id === id ? { ...p, images } : p)));

describe.skipIf(!sqlite)("applyWooImport — each product's images, on a real file", () => {
  beforeEach(async () => {
    calls = [];
    uploads = [];
    shop = BASE();
    dir = mkdtempSync(join(tmpdir(), "cw-woo-media-"));
    const url = `file:${join(dir, "shop.db")}`;
    const raw = createClient({ url });
    await raw.executeMultiple(readFileSync(INIT, "utf8"));
    raw.close();
    prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
    admin = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
    await prisma.migrationProject.create({ data: { sourceUrl: BUILT_SHOP } });
  }, 60_000);
  afterEach(async () => {
    await prisma.$disconnect();
    await admin.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a create links the images in Woo's order, 0 the hero, and writes the same URLs to Product.images; the dry run predicted it, and the storefront shows one list with the media library on and off", async () => {
    const before = await preview();
    expect(before.media).toMatchObject({ products: { fill: 2, replace: 0, keep: 0, none: 0 }, files: 3, known: 0, toFetch: 3, refused: [] });
    const r = await apply();
    expect(mediaOf(r)).toEqual(["201 written create fill", "202 written create fill"]);
    expect(r.media?.stored).toMatchObject({ fetched: 3, uploaded: 3, refused: [] });
    const [a, b] = [await urlOf("a.png"), await urlOf("b.png")];
    expect(await shown("201")).toEqual({ images: [a, b], media: [`0 hero ${a}`, `1 gallery ${b}`] });
    expect((await ledger())["201"].media).toEqual({ wrote: mediaFp([a, b]) });
    expect(formatReport(r)).toContain("images: products fill 2, replace 0, keep 0, none 0; files 3 (stored here already 0, to fetch 3); refused 0");
    const flags = brand.features as { mediaLibrary: boolean };
    const was = flags.mediaLibrary;
    try {
      const p = await row("201");
      flags.mediaLibrary = false;
      const off = resolveProductImageUrls(p);
      flags.mediaLibrary = true;
      expect([off, resolveProductImageUrls(p)]).toEqual([[a, b], [a, b]]);
    } finally {
      flags.mediaLibrary = was;
    }
  });

  it("a second apply fetches nothing, uploads nothing and opens no chunk (INV-22)", async () => {
    await apply();
    const before = { ida: await shown("201"), bo: await shown("202"), ledger: await ledger() };
    [calls, uploads] = [[], []];
    let chunks = 0;
    const again = await apply({ hooks: { beforeChunk: async () => void chunks++ } });
    expect([again.apply?.rows, chunks, uploads, imageCalls()]).toEqual([[], 0, [], 0]);
    expect(again.media?.products).toEqual({ fill: 0, replace: 0, keep: 0, none: 2 });
    expect({ ida: await shown("201"), bo: await shown("202"), ledger: await ledger() }).toEqual(before);
  });

  it("a product written without its images (--skip-media, as one imported before this slice) is filled by the next run, with no conflict and its groups' baseline untouched", async () => {
    const skipped = await apply({ uploader: undefined }, [...APPLY, "--skip-media"]);
    expect(mediaOf(skipped)).toEqual(["201 written create", "202 written create"]);
    expect([uploads, imageCalls(), (await row("201")).images]).toEqual([[], 0, "[]"]);
    expect(formatReport(skipped)).toContain("images: not written (--skip-media), a later run fills them;");
    const groups = Object.fromEntries(Object.entries(await ledger()).map(([id, e]) => [id, e.groups]));
    expect(Object.values(await ledger()).map((e) => e.media)).toEqual([undefined, undefined]);
    const r = await apply();
    expect(r.plan.counts.products).toMatchObject({ unchanged: 2, conflict: 0 });
    expect(mediaOf(r)).toEqual(["201 written update fill", "202 written update fill"]);
    expect(r.apply?.paths.sort()).toEqual(["/product/bo", "/product/ida", "/produkter"]);
    expect((await shown("201")).images).toEqual([await urlOf("a.png"), await urlOf("b.png")]);
    expect(Object.fromEntries(Object.entries(await ledger()).map(([id, e]) => [id, e.groups]))).toEqual(groups);
  });

  it("Woo reorders the images, then swaps one for a new file: each run replaces the list the import still owns", async () => {
    await apply();
    setImages(201, [P("b.png"), P("a.png")]);
    expect((await preview()).media?.products).toMatchObject({ replace: 1, none: 1 });
    const reordered = await apply();
    expect(mediaOf(reordered)).toEqual(["201 written update replace"]);
    expect(uploads.length).toBe(3);
    const [a, b] = [await urlOf("a.png"), await urlOf("b.png")];
    expect(await shown("201")).toEqual({ images: [b, a], media: [`0 hero ${b}`, `1 gallery ${a}`] });
    setImages(201, [P("b.png"), P("d.png")]);
    expect(mediaOf(await apply())).toEqual(["201 written update replace"]);
    const d = await urlOf("d.png");
    expect(await shown("201")).toEqual({ images: [b, d], media: [`0 hero ${b}`, `1 gallery ${d}`] });
    expect((await ledger())["201"].media).toEqual({ wrote: mediaFp([b, d]) });
  });

  it("images the owner changed here are kept, with mediaEditedHere, on this run and the next, also when the edit lands between the preview and the chunk", async () => {
    await apply();
    const b = await urlOf("b.png");
    // Here: the owner drops a.png, so b is the hero.
    const ida = await row("201");
    await admin.productMedia.deleteMany({ where: { productId: ida.id, position: 0 } });
    await admin.productMedia.updateMany({ where: { productId: ida.id }, data: { position: 0, role: "hero" } });
    await admin.product.update({ where: { id: ida.id }, data: { images: JSON.stringify([b]) } });
    setImages(201, [P("a.png"), P("d.png")]);
    for (let run = 0; run < 2; run++) {
      const r = await apply();
      expect(r.media).toMatchObject({ products: { keep: 1, none: 1 }, editedHere: ["201"] });
      expect(formatReport(r)).toContain("images changed here, and kept (mediaEditedHere): 1 product, 201");
      expect(await shown("201")).toEqual({ images: [b], media: [`0 hero ${b}`] });
    }
    // Bo is still the import's: Woo changes it, and the owner edits it after the preview, inside the run.
    setImages(202, [P("d.png")]);
    const bo = await row("202");
    const r = await apply({ hooks: { beforeChunk: async () => void (await admin.product.update({ where: { id: bo.id }, data: { images: JSON.stringify(["https://own.example.test/bo.jpg"]) } })) } });
    expect(mediaOf(r)).toEqual(["202 refused unchanged keep"]);
    expect((await shown("202")).images).toEqual(["https://own.example.test/bo.jpg"]);
  });

  it("every image removed here is an edit too: kept empty, with mediaEditedHere, on this run and the next (INV-7)", async () => {
    await apply();
    const ida = await row("201");
    await admin.productMedia.deleteMany({ where: { productId: ida.id } });
    await admin.product.update({ where: { id: ida.id }, data: { images: "[]" } });
    expect((await preview()).media).toMatchObject({ products: { fill: 0, keep: 1, none: 1 }, editedHere: ["201"] });
    for (let run = 0; run < 2; run++) {
      const r = await apply();
      expect([mediaOf(r), r.media?.editedHere]).toEqual([[], ["201"]]);
      expect(await shown("201")).toEqual({ images: [], media: [] });
    }
  });

  it("an edit to only one of the two lists is an edit too (INV-7): a gallery asset added in the media library alone, or Product.images set alone, is kept whether Woo changes or not", async () => {
    await apply();
    const [a, b, c] = [await urlOf("a.png"), await urlOf("b.png"), await urlOf("c.png")];
    // Here: the owner adds a gallery asset to Ida in the media library (attachProductMedia writes no Product.images),
    // and sets Bo's Product.images alone (the media library off).
    const own = await admin.mediaAsset.create({ data: { url: "https://own.example.test/ida-3.jpg", mime: "image/jpeg", sizeBytes: 1 } });
    await admin.productMedia.create({ data: { productId: (await row("201")).id, assetId: own.id, position: 2, role: "gallery" } });
    await admin.product.update({ where: { id: (await row("202")).id }, data: { images: JSON.stringify([c, "https://own.example.test/bo-2.jpg"]) } });
    const ida = { images: [a, b], media: [`0 hero ${a}`, `1 gallery ${b}`, `2 gallery ${own.url}`] };
    const bo = { images: [c, "https://own.example.test/bo-2.jpg"], media: [`0 hero ${c}`] };
    // Woo as it was: nothing to write, and both are named as changed here.
    expect((await preview()).media).toMatchObject({ products: { fill: 0, replace: 0, keep: 2, none: 0 }, editedHere: ["201", "202"] });
    // Woo changes both: still kept, the owner's asset and list untouched.
    setImages(201, [P("a.png"), P("d.png")]);
    setImages(202, [P("d.png")]);
    const r = await apply();
    expect([mediaOf(r), r.media?.products, r.media?.editedHere]).toEqual([[], { fill: 0, replace: 0, keep: 2, none: 0 }, ["201", "202"]]);
    expect([await shown("201"), await shown("202")]).toEqual([ida, bo]);
  });

  it("a product imported before this slice with images set here in only one of the two lists is the owner's: kept, never filled over (INV-7)", async () => {
    await apply({ uploader: undefined }, [...APPLY, "--skip-media"]);
    const own = await admin.mediaAsset.create({ data: { url: "https://own.example.test/bo.jpg", mime: "image/jpeg", sizeBytes: 1 } });
    await admin.product.update({ where: { id: (await row("201")).id }, data: { images: JSON.stringify(["https://own.example.test/ida.jpg"]) } });
    await admin.productMedia.create({ data: { productId: (await row("202")).id, assetId: own.id, position: 0, role: "hero" } });
    const r = await apply();
    expect([mediaOf(r), r.media?.products, r.media?.editedHere, uploads]).toEqual([[], { fill: 0, replace: 0, keep: 2, none: 0 }, ["201", "202"], []]);
    expect([await shown("201"), await shown("202")]).toEqual([
      { images: ["https://own.example.test/ida.jpg"], media: [] },
      { images: [], media: [`0 hero ${own.url}`] },
    ]);
  });

  it("a category with a product's Woo id, decided no write in its own write chunk, writes no images; the product's are filled", async () => {
    // Woo numbers terms and posts apart, so category 201 and product 201 are two rows.
    shop = { categories: [{ id: 201, slug: "lamper", name: "Lamper" }], products: [{ id: 201, slug: "ida", cats: [201], price: "79900", name: "Ida", images: [P("a.png")] }], files: BASE().files };
    await apply({ uploader: undefined }, [...APPLY, "--skip-media"]);
    shop = { ...shop, categories: [{ id: 201, slug: "lamper", name: "Lamper nye" }] };
    let first = true;
    // Here, after the preview: the owner makes the same change, so the category's write chunk finds nothing to write.
    const sameEdit = async () => void (first && ((first = false), await admin.category.updateMany({ where: { externalId: "201" }, data: { name: "Lamper nye" } })));
    const r = await apply({ hooks: { beforeChunk: sameEdit } });
    expect(r.apply?.stopped).toBeNull();
    expect(mediaOf(r)).toEqual(["201 written update fill"]);
    expect(await shown("201")).toEqual({ images: [await urlOf("a.png")], media: [`0 hero ${await urlOf("a.png")}`] });
  });

  it("a product whose every image is refused is written with none and no media.wrote; the next run fills it", async () => {
    shop.files = {};
    const r = await apply();
    // Nothing left to write once every file is refused: the product's own write carries no image verdict.
    expect(mediaOf(r)).toEqual(["201 written create", "202 written create"]);
    expect(r.media?.stored?.refused.map((x) => x.reason.split(":")[0])).toEqual(["httpError", "httpError", "httpError"]);
    expect([(await row("201")).images, (await row("201")).productMedia, (await ledger())["201"].media]).toEqual(["[]", [], undefined]);
    shop.files = BASE().files;
    const next = await apply();
    expect(mediaOf(next)).toEqual(["201 written update fill", "202 written update fill"]);
    expect((await shown("202")).images).toEqual([await urlOf("c.png")]);
  });

  it("a file that keeps failing to download is asked for once per run, and an unchanged product opens no chunk and is never reported refused (INV-22)", async () => {
    // b.png answers 404 on every run: Ida is written with a.png alone, and its ledger records that list.
    delete shop.files?.[P("b.png")];
    const first = await apply();
    expect(mediaOf(first)).toEqual(["201 written create fill", "202 written create fill"]);
    expect((await ledger())["201"].media).toEqual({ wrote: mediaFp([await urlOf("a.png")]) });
    const before = { ida: await shown("201"), bo: await shown("202"), ledger: await ledger() };
    // The dry run cannot know b.png fails again: it names it still to fetch, as the apply's report does.
    const dry = await preview();
    expect(dry.media).toMatchObject({ products: { fill: 0, replace: 1, keep: 0, none: 1 }, toFetch: 1 });
    [calls, uploads] = [[], []];
    let chunks = 0;
    const again = await apply({ hooks: { beforeChunk: async () => void chunks++ } });
    expect([again.apply?.rows, again.apply?.counts.refused, chunks, uploads, imageCalls()]).toEqual([[], 0, 0, [], 1]);
    expect([again.media?.products, again.media?.stored?.refused.map((x) => x.sourceUrl)]).toEqual([dry.media?.products, [`${BUILT_SHOP}${P("b.png")}`]]);
    expect({ ida: await shown("201"), bo: await shown("202"), ledger: await ledger() }).toEqual(before);
  });

  it("a product imported before this slice whose every file keeps failing has nothing to write: no chunk and no row, on every run", async () => {
    await apply({ uploader: undefined }, [...APPLY, "--skip-media"]);
    shop.files = {};
    for (let run = 0; run < 2; run++) {
      calls = [];
      let chunks = 0;
      const r = await apply({ hooks: { beforeChunk: async () => void chunks++ } });
      expect([r.media?.products.fill, r.apply?.rows, chunks, imageCalls(), uploads]).toEqual([2, [], 0, 3, []]);
    }
  });

  it("a product chunk that rolls back leaves no ProductMedia and no media baseline; the stored files stay and the next run reuses them", async () => {
    const r = await apply({ hooks: { beforeCommit: async (n) => void (n === 1 ? (() => { throw new Error("boom"); })() : undefined) } });
    expect(r.apply?.stopped).toContain("boom");
    expect([await prisma.productMedia.count(), await prisma.product.count(), (await ledger())["201"]]).toEqual([0, 0, undefined]);
    expect(await prisma.mediaAsset.count()).toBe(3);
    uploads = [];
    const next = await apply();
    expect(mediaOf(next)).toEqual(["201 written create fill", "202 written create fill"]);
    expect([uploads, await prisma.mediaAsset.count(), await prisma.productMedia.count()]).toEqual([[], 3, 3]);
  });

  // WOO-MEDIA-LEASE: storing every image can outlast the lease's 10 minutes. Only Date is faked, so the database and the
  // transport run as ever and the lease's heartbeatAt is the clock the test moves.
  type Lease = { runId: string; heartbeatAt: string } | null;
  const leaseNow = async () => ((await admin.migrationProject.findFirstOrThrow()).settings as { wooImport: { lease: Lease } }).wooImport.lease;

  it("the lease is renewed while the images are stored, at most once a minute, so a long store is never taken over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      const seen: number[] = [];
      const steps = [10_000, 120_000, 0];
      const r = await apply({
        uploader: async (pathname) => {
          seen.push(Date.parse((await leaseNow())?.heartbeatAt ?? "") - t0);
          vi.setSystemTime(Date.now() + (steps[seen.length - 1] ?? 0));
          return { url: `https://blob.example.test/${pathname}` };
        },
      });
      // Renewed before the first write; not again 10 s later; again once 2 min 10 s had passed.
      expect(seen).toEqual([0, 0, 130_000]);
      expect([r.apply?.stopped, mediaOf(r)]).toEqual([null, ["201 written create fill", "202 written create fill"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a run whose lease another run took over while it stored images writes no asset after the takeover, and stops with every chunk not attempted, the refreshes too", async () => {
    // Products imported without their images, and a category renamed here as Woo renamed it: the next run has image
    // writes for both products and a refresh chunk for the category.
    await apply({ uploader: undefined }, [...APPLY, "--skip-media"]);
    await admin.category.update({ where: ext("10"), data: { name: "Lamper" } });
    shop.categories = [{ id: 10, slug: "lamper", name: "Lamper" }];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const r = await apply({
        runId: "run-A",
        uploader: async (pathname) => {
          uploads.push(pathname);
          if (uploads.length === 1) {
            // Eleven minutes into the store, a second --apply finds the lease stale and takes it.
            vi.setSystemTime(Date.now() + 11 * 60_000);
            const { id } = await admin.migrationProject.findFirstOrThrow();
            await acquireLease({ db: admin, projectId: id }, { runId: "run-B", store: BUILT_SHOP });
          }
          return { url: `https://blob.example.test/${pathname}` };
        },
      });
      expect(r.apply?.stopped).toMatch(/^the images were not stored: LeaseLost: Import run run-A no longer holds/);
      // The file being uploaded when B took over is the last: its row is not written (the lease is renewed again
      // after the upload), and no upload and no MediaAsset come after it.
      expect([uploads.length, await prisma.mediaAsset.count()]).toEqual([1, 0]);
      // A lost lease is not a stop after which the refreshes still run: nothing more is this run's to write.
      expect(r.apply?.rows.map((x) => `${x.kind} ${x.externalId} ${x.outcome}`)).toEqual(["product 201 notAttempted", "product 202 notAttempted", "category 10 notAttempted"]);
      expect([await prisma.productMedia.count(), (await leaseNow())?.runId]).toEqual([0, "run-B"]);
    } finally {
      vi.useRealTimers();
    }
  });

  // WOO-MEDIA-FETCH-HEARTBEAT: a streak of slow or failing fetches never reaches a write, so the lease is renewed while
  // the images are fetched too. One image (201's a.png); every request for it takes `minutes` of the faked clock and
  // answers 503, so the store retries it four times, then refuses it.
  const slowFailing = (minutes: number, during: (n: number) => Promise<void>): WooTransport => {
    const inner = builtTransport(() => shop, calls);
    let n = 0;
    return async (raw: string, init: WooRequestInit) => {
      const url = new URL(raw);
      if (!url.pathname.startsWith("/wp-content/")) return inner(raw, init);
      calls.push({ url, init });
      vi.setSystemTime(Date.now() + minutes * 60_000);
      await during(++n);
      return new Response("busy", { status: 503 });
    };
  };
  const takeOver = async () => {
    const { id } = await admin.migrationProject.findFirstOrThrow();
    await acquireLease({ db: admin, projectId: id }, { runId: "run-B", store: BUILT_SHOP });
  };
  const oneImage = () => {
    setImages(201, [P("a.png")]);
    setImages(202, []);
  };

  it("a streak of slow, failing image fetches longer than the lease's 10 minutes keeps the lease: a second --apply in the middle of it is refused", async () => {
    oneImage();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const tried: string[] = [];
      const base = deps();
      const transport = slowFailing(3, async (n) => {
        // Twelve minutes into the fetches, with no write yet: renewed before each attempt, the lease is 3 minutes old.
        if (n === 4) await takeOver().then(() => tried.push("taken"), (e: Error) => tried.push(e.name));
      });
      const r = await apply({ runId: "run-A", client: { ...base.client, transport } });
      expect([imageCalls(), tried, uploads]).toEqual([4, ["LeaseHeld"], []]);
      expect(r.apply?.stopped).toBeNull();
      expect(r.media?.stored?.refused.map((x) => x.reason)).toEqual(["httpError: HTTP 503 after 4 attempts"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a run whose lease is taken over while it fetches images makes no further request and writes nothing: every chunk not attempted", async () => {
    oneImage();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const base = deps();
      // Eleven minutes into the first attempt, a second --apply finds the lease stale and takes it.
      const transport = slowFailing(11, async (n) => void (n === 1 && (await takeOver())));
      const r = await apply({ runId: "run-A", client: { ...base.client, transport } });
      expect(r.apply?.stopped).toMatch(/^the images were not stored: LeaseLost: Import run run-A no longer holds/);
      // The retry is never sent: the lease is renewed before it, and that renewal finds run-B's.
      expect([imageCalls(), uploads, await prisma.mediaAsset.count(), await prisma.product.count()]).toEqual([1, [], 0, 0]);
      expect(r.apply?.rows.map((x) => `${x.kind} ${x.externalId} ${x.outcome}`)).toEqual(["category 10 notAttempted", "product 201 notAttempted", "product 202 notAttempted"]);
      expect((await leaseNow())?.runId).toBe("run-B");
    } finally {
      vi.useRealTimers();
    }
  });

  it("with products in scope and no store for the images, --apply stops before any request, naming BLOB_READ_WRITE_TOKEN", async () => {
    await expect(apply({ uploader: undefined })).rejects.toThrow(/BLOB_READ_WRITE_TOKEN.*--skip-media/);
    expect([calls.length, await prisma.product.count()]).toEqual([0, 0]);
    await expect(apply({ uploader: undefined }, ["--apply", "--scope", "categories"])).resolves.toMatchObject({ media: null });
  });
});
