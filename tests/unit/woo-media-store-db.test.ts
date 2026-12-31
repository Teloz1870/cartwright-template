import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";
import type { WooRequestInit, WooTransport } from "@/lib/woo/client";
import { HEARTBEAT_EVERY_MS, storeWooMedia, type WooMediaFetch, type WooMediaStoreDeps, type WooStoredMedia } from "@/lib/woo/media-store";

/**
 * W21-live-3b — `storeWooMedia` (lib/woo/media-store.ts) on a real libSQL file
 * built from the init migration. No network and no Blob: the transport answers
 * from a table, and the uploader records what it was handed.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
const INIT = join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql");
const sqlite = existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const HOST = "shop.example.test";
const U = (name: string) => `https://${HOST}/wp-content/uploads/2026/10/${name}`;
const png = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`png-${tag}`)]);
const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${tag}`)]);
const GIF = Buffer.from("GIF89a-an-animated-one");
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypavif-rest")]);
const SVG = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

type Answer = () => Response;
type Call = { url: string; init: WooRequestInit };

let dir = "";
let prisma: PrismaClient;
let calls: Call[];
let uploads: { pathname: string; bytes: number; contentType: string }[];
let sleeps: number[];
let shop: Map<string, Answer[] | Answer>;

const ok = (bytes: Buffer, type = "image/png"): Answer => () => new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": type } });

const transport: WooTransport = async (url, init) => {
  calls.push({ url, init });
  const entry = shop.get(url);
  const answer = Array.isArray(entry) ? entry.shift() : entry;
  if (!answer) return new Response("not here", { status: 404 });
  return answer();
};

function deps(more: Partial<WooMediaStoreDeps> = {}): WooMediaStoreDeps {
  return {
    db: prisma,
    transport,
    assertHostPublic: async () => {},
    uploader: async (pathname, bytes, contentType) => {
      uploads.push({ pathname, bytes: bytes.length, contentType });
      await new Promise((r) => setTimeout(r, 5)); // a store takes a while: two writers would overlap here
      return { url: `https://blob.example.test/${pathname}` };
    },
    storeHost: HOST,
    siteUrl: "https://new.example.test",
    maxBytes: 1_000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    altField: "altDa",
    ...more,
  };
}

const item = (name: string, extra: string[] = [], alt = ""): WooMediaFetch => ({
  sourceUrl: U(name),
  alt,
  aliases: [
    { url: U(name), kind: "original", width: 1200, height: 800 },
    ...extra.map((e) => ({ url: U(e), kind: "size" as const, width: 300, height: 200 })),
  ],
});

const stored = (r: WooStoredMedia) => {
  if ("refused" in r) throw new Error(`refused ${r.refused}: ${r.detail}`);
  return r;
};
const counts = async () => ({ assets: await prisma.mediaAsset.count(), aliases: await prisma.mediaAlias.count() });

async function seedAsset(sha: string, url: string, aliases: string[] = []) {
  const asset = await prisma.mediaAsset.create({ data: { url: `https://blob.example.test/${sha}`, mime: "image/png", sizeBytes: 1, sha256: sha } });
  for (const a of aliases) await prisma.mediaAlias.create({ data: { sourceUrl: a, assetId: asset.id, kind: "original" } });
  return asset;
}

describe.skipIf(!sqlite)("storeWooMedia — copy each image once, keep every old address", () => {
  beforeEach(async () => {
    calls = [];
    uploads = [];
    sleeps = [];
    shop = new Map();
    dir = mkdtempSync(join(tmpdir(), "cw-woo-media-"));
    const url = `file:${join(dir, "shop.db")}`;
    const raw = createClient({ url });
    await raw.executeMultiple(readFileSync(INIT, "utf8"));
    raw.close();
    prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
  });
  afterEach(async () => {
    await prisma.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a new image is fetched once with GET and no redirect, uploaded under its sha256, and every address is an alias row", async () => {
    shop.set(U("lamp.jpg"), ok(jpeg("lamp"), "application/octet-stream"));
    const [r] = await storeWooMedia([item("lamp.jpg", ["lamp-300x200.jpg"], "A brass lamp")], deps());
    const s = stored(r);
    expect(s).toMatchObject({ fetched: true, uploaded: true, mime: "image/jpeg", aliasTaken: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0].init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(calls[0].init.headers["user-agent"]).toBe("cartwright-woo-import/1.0 (+https://new.example.test)");
    expect(uploads).toEqual([{ pathname: expect.stringMatching(/^woo-import\/[0-9a-f]{64}\.jpg$/), bytes: jpeg("lamp").length, contentType: "image/jpeg" }]);
    const asset = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: s.assetId } });
    expect(asset).toMatchObject({ uploadedBy: "system:woo-import", aiStatus: "pending", altDa: "A brass lamp", altEn: null, width: 1200, height: 800, mime: "image/jpeg" });
    expect(asset.blobPathname).toBe(uploads[0].pathname);
    expect(asset.blobPathname).toBe(`woo-import/${asset.sha256}.jpg`);
    const aliases = await prisma.mediaAlias.findMany({ orderBy: { sourceUrl: "asc" } });
    expect(aliases.map((a) => [a.sourceUrl, a.assetId, a.kind, a.width])).toEqual([
      [U("lamp-300x200.jpg"), s.assetId, "size", 300],
      [U("lamp.jpg"), s.assetId, "original", 1200],
    ]);
  });

  it("a known alias reuses its asset with 0 requests and 0 uploads, and adds only the alias rows it lacked", async () => {
    const asset = await seedAsset("a".repeat(64), U("known.png"), [U("known.png")]);
    shop.set(U("known.png"), ok(png("would-be-fetched")));
    const [r] = await storeWooMedia([item("known.png", ["known-150x150.png"], "Known")], deps());
    expect(stored(r)).toMatchObject({ assetId: asset.id, fetched: false, uploaded: false, bytes: 0 });
    expect(calls).toHaveLength(0);
    expect(uploads).toHaveLength(0);
    expect((await prisma.mediaAlias.findUniqueOrThrow({ where: { sourceUrl: U("known-150x150.png") } })).assetId).toBe(asset.id);
    expect((await prisma.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).altDa).toBe("Known");
  });

  it("a size alias that is known counts as known too: 0 requests", async () => {
    const asset = await seedAsset("b".repeat(64), U("other.png"), [U("thumb-150x150.png")]);
    shop.set(U("fresh.png"), ok(png("fresh")));
    const [r] = await storeWooMedia([item("fresh.png", ["thumb-150x150.png"])], deps());
    expect(stored(r)).toMatchObject({ assetId: asset.id, fetched: false });
    expect(calls).toHaveLength(0);
  });

  it("the same bytes under two addresses are one asset with both aliases and one upload, even fetched side by side", async () => {
    shop.set(U("a.png"), ok(png("same")));
    shop.set(U("b.png"), ok(png("same")));
    const out = (await storeWooMedia([item("a.png"), item("b.png")], deps({ concurrency: 4 }))).map(stored);
    expect(uploads).toHaveLength(1);
    expect(out[0].assetId).toBe(out[1].assetId);
    expect(out.map((o) => o.uploaded).sort()).toEqual([false, true]);
    expect(await counts()).toEqual({ assets: 1, aliases: 2 });
  });

  it("bytes an asset already has (an admin upload) are reused with no upload", async () => {
    const { createHash } = await import("node:crypto");
    const bytes = png("admin");
    const asset = await seedAsset(createHash("sha256").update(bytes).digest("hex"), "https://blob.example.test/admin.png");
    shop.set(U("admin.png"), ok(bytes));
    const [r] = await storeWooMedia([item("admin.png")], deps());
    expect(stored(r)).toMatchObject({ assetId: asset.id, fetched: true, uploaded: false, bytes: bytes.length });
    expect(uploads).toHaveLength(0);
    expect(await counts()).toEqual({ assets: 1, aliases: 1 });
  });

  it("a second run makes 0 requests, 0 uploads and 0 new rows", async () => {
    const items = [item("one.png", ["one-300x200.png"]), item("two.jpg"), item("three.gif")];
    shop.set(U("one.png"), ok(png("one")));
    shop.set(U("two.jpg"), ok(jpeg("two")));
    shop.set(U("three.gif"), ok(GIF));
    const first = await storeWooMedia(items, deps());
    expect(first.map((r) => stored(r).uploaded)).toEqual([true, true, true]);
    const before = await counts();
    calls = [];
    uploads = [];
    const second = await storeWooMedia(items, deps());
    expect(calls).toHaveLength(0);
    expect(uploads).toHaveLength(0);
    expect(await counts()).toEqual(before);
    expect(second.map((r) => stored(r).assetId)).toEqual(first.map((r) => stored(r).assetId));
  });

  it("a redirect is refused and named, and its Location is never requested", async () => {
    shop.set(U("moved.png"), () => new Response(null, { status: 301, headers: { location: "https://cdn.elsewhere.test/moved.png" } }));
    shop.set("https://cdn.elsewhere.test/moved.png", ok(png("moved")));
    const [r] = await storeWooMedia([item("moved.png")], deps());
    expect(r).toMatchObject({ refused: "redirected", detail: expect.stringContaining("https://cdn.elsewhere.test/moved.png") });
    expect(calls.map((c) => c.url)).toEqual([U("moved.png")]);
    expect(await counts()).toEqual({ assets: 0, aliases: 0 });
  });

  it("another host, plain http, a port or a private host is refused with 0 requests", async () => {
    const off = { sourceUrl: "https://evil.example.test/x.png", alt: "", aliases: [] };
    const http = { sourceUrl: `http://${HOST}/x.png`, alt: "", aliases: [] };
    const port = { sourceUrl: `https://${HOST}:8443/x.png`, alt: "", aliases: [] };
    const out = await storeWooMedia([off, http, port, { sourceUrl: "not a url", alt: "", aliases: [] }], deps());
    expect(out.map((r) => ("refused" in r ? r.refused : "stored"))).toEqual(["offHost", "notHttps", "offHost", "unparseable"]);
    const priv = await storeWooMedia([item("x.png")], deps({ assertHostPublic: async () => Promise.reject(new Error("resolves to 10.0.0.1")) }));
    expect(priv[0]).toMatchObject({ refused: "notPublic" });
    expect(calls).toHaveLength(0);
    expect(await counts()).toEqual({ assets: 0, aliases: 0 });
  });

  it("the shop's host matches without regard to case or a trailing dot", async () => {
    shop.set(U("case.png"), ok(png("case")));
    const [r] = await storeWooMedia([item("case.png")], deps({ storeHost: "SHOP.Example.test." }));
    expect(stored(r).uploaded).toBe(true);
  });

  it("SVG bytes served as image/png are refused; html is refused as unsupported; gif and avif are stored", async () => {
    shop.set(U("logo.png"), ok(SVG, "image/png"));
    shop.set(U("page.png"), ok(Buffer.from("<!doctype html><p>hi</p>"), "image/png"));
    shop.set(U("anim.gif"), ok(GIF, "image/gif"));
    shop.set(U("new.avif"), ok(AVIF, "image/avif"));
    const out = await storeWooMedia([item("logo.png"), item("page.png"), item("anim.gif"), item("new.avif")], deps());
    expect(out[0]).toMatchObject({ refused: "svg" });
    expect(out[1]).toMatchObject({ refused: "unsupportedType" });
    expect(stored(out[2]).mime).toBe("image/gif");
    expect(stored(out[3]).mime).toBe("image/avif");
    expect(uploads.map((u) => u.pathname.split(".").pop()).sort()).toEqual(["avif", "gif"]);
  });

  it("over the cap is refused, by Content-Length before the body and while it streams", async () => {
    shop.set(U("huge.png"), () => new Response(new Uint8Array(png("x")), { status: 200, headers: { "content-length": "5000" } }));
    let pulled = 0;
    shop.set(U("stream.png"), () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(pulled === 1 ? new Uint8Array(png("s")) : new Uint8Array(600));
          if (pulled > 10) controller.close();
        },
      });
      return new Response(body, { status: 200 });
    });
    const out = await storeWooMedia([item("huge.png"), item("stream.png")], deps());
    expect(out[0]).toMatchObject({ refused: "tooLarge", detail: expect.stringContaining("Content-Length") });
    expect(out[1]).toMatchObject({ refused: "tooLarge", detail: expect.stringContaining("while it was read") });
    expect(pulled).toBeLessThan(5);
    expect(uploads).toHaveLength(0);
  });

  it("429 then 200 is stored after one retry; a 404 is refused at once; a dead network gives up after four tries", async () => {
    shop.set(U("busy.png"), [() => new Response(null, { status: 429, headers: { "retry-after": "2" } }), ok(png("busy"))]);
    shop.set(U("down.png"), () => {
      throw new TypeError("fetch failed");
    });
    const out = await storeWooMedia([item("busy.png"), item("gone.png"), item("down.png")], deps({ concurrency: 1 }));
    expect(stored(out[0]).uploaded).toBe(true);
    expect(out[1]).toMatchObject({ refused: "httpError", detail: "HTTP 404" });
    expect(out[2]).toMatchObject({ refused: "fetchFailed", detail: "fetch failed" });
    expect(calls.filter((c) => c.url === U("busy.png"))).toHaveLength(2);
    expect(calls.filter((c) => c.url === U("gone.png"))).toHaveLength(1);
    expect(calls.filter((c) => c.url === U("down.png"))).toHaveLength(4);
    expect(sleeps).toEqual([2000, 500, 1000, 2000]);
  });

  it("an upload that throws refuses that item with no asset row, and the others are stored", async () => {
    shop.set(U("bad.png"), ok(png("bad")));
    shop.set(U("good.png"), ok(png("good")));
    const base = deps();
    const out = await storeWooMedia([item("bad.png"), item("good.png")], {
      ...base,
      uploader: async (pathname, bytes, type) => {
        if (bytes.includes(Buffer.from("png-bad"))) throw new Error("store refused the write");
        return base.uploader(pathname, bytes, type);
      },
    });
    expect(out[0]).toMatchObject({ refused: "uploadFailed", detail: "store refused the write" });
    expect(stored(out[1]).uploaded).toBe(true);
    expect(await counts()).toEqual({ assets: 1, aliases: 1 });
    expect(await prisma.mediaAlias.findUnique({ where: { sourceUrl: U("bad.png") } })).toBeNull();
  });

  it("an alias address another asset holds is reported as aliasTaken and is not re-pointed", async () => {
    const other = await seedAsset("c".repeat(64), "https://blob.example.test/other", [U("shared-300x200.png")]);
    const mine = await seedAsset("d".repeat(64), "https://blob.example.test/mine", [U("mine.png")]);
    const [r] = await storeWooMedia([item("mine.png", ["shared-300x200.png", "mine-100x100.png"])], deps());
    expect(stored(r)).toMatchObject({ assetId: mine.id, aliasTaken: [U("shared-300x200.png")] });
    expect((await prisma.mediaAlias.findUniqueOrThrow({ where: { sourceUrl: U("shared-300x200.png") } })).assetId).toBe(other.id);
    expect((await prisma.mediaAlias.findUniqueOrThrow({ where: { sourceUrl: U("mine-100x100.png") } })).assetId).toBe(mine.id);
  });

  it("a database failure throws instead of being reported as a refusal", async () => {
    shop.set(U("db.png"), ok(png("db")));
    const broken = new Proxy(prisma, {
      get: (target, key) => (key === "$transaction" ? async () => Promise.reject(new Error("disk I/O error")) : Reflect.get(target, key, target)),
    });
    await expect(storeWooMedia([item("db.png")], deps({ db: broken }))).rejects.toThrow("disk I/O error");
  });

  it("a database failure rejects only after every item already started has settled: no upload or row is written after it", async () => {
    // The caller releases the import lease in a `finally`; a write after the rejection would run outside the lease.
    for (const name of ["first.png", "b.png", "c.png", "d.png"]) shop.set(U(name), ok(png(name)));
    const slow: WooTransport = async (url, init) => {
      if (url !== U("first.png")) await new Promise((r) => setTimeout(r, 100));
      return transport(url, init);
    };
    let tx = 0;
    const db = new Proxy(prisma, {
      get: (target, key) =>
        key === "$transaction"
          ? (...args: unknown[]) => (tx++ === 0 ? Promise.reject(new Error("SQLITE_BUSY")) : (target.$transaction as (...a: unknown[]) => unknown)(...args))
          : Reflect.get(target, key, target),
    });
    const run = storeWooMedia([item("first.png"), item("b.png"), item("c.png"), item("d.png")], deps({ db, transport: slow, concurrency: 4 }));
    await expect(run).rejects.toThrow("SQLITE_BUSY");
    const atReject = { uploads: uploads.length, ...(await counts()) };
    await new Promise((r) => setTimeout(r, 300));
    expect({ uploads: uploads.length, ...(await counts()) }).toEqual(atReject);
    expect(atReject.assets).toBe(3); // the three already started still finished, inside the call
  });

  it("WOO-MEDIA-FETCH-HEARTBEAT: workers that find the lease due at once share one renewal, never two side by side", async () => {
    // Only Date is faked: every request takes 61 s of it, so the lease is due again at each worker's next attempt.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const beats: number[] = [];
      let inFlight = 0;
      let most = 0;
      const heartbeat = async () => {
        beats.push(Date.now());
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 5)); // a renewal is a database round trip: others would overlap here
        inFlight--;
      };
      const busy: WooTransport = async (url) => {
        calls.push({ url, init: {} as never });
        vi.setSystemTime(Date.now() + 61_000);
        return new Response("busy", { status: 503 });
      };
      const names = ["w.png", "x.png", "y.png", "z.png"];
      const results = await storeWooMedia(names.map((n) => item(n)), deps({ transport: busy, concurrency: 4, heartbeat }));
      expect(results.map((r) => ("refused" in r ? r.refused : "stored"))).toEqual(["httpError", "httpError", "httpError", "httpError"]);
      expect(calls).toHaveLength(16);
      expect(most).toBe(1);
      expect(beats.length).toBeGreaterThanOrEqual(4); // renewed while nothing was written: every attempt round found it due
      for (let i = 1; i < beats.length; i++) expect(beats[i] - beats[i - 1]).toBeGreaterThanOrEqual(HEARTBEAT_EVERY_MS);
    } finally {
      vi.useRealTimers();
    }
  });
});
