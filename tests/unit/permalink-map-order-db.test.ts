import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";

/**
 * PERMALINK-MAP-ORDER — when two rows of one table store the same permalink
 * key (a trailing-slash twin: `@unique` is per spelling), the proxy's map
 * names ONE winner, and it is fixed by stored columns, not by the order the
 * database happens to scan in: the newest row (`id`, a cuid, sorts by creation
 * time), and among posts the latest `publishedAt` (no date first), then the
 * newest.
 *
 * On a real libSQL file built from the migration baseline. SQLite scans these
 * tables in insertion (rowid) order — posts through the status+publishedAt
 * index — so rows created the ordinary way keep the winner they had before
 * the fix. Rows inserted with ids OUT of creation order stand in for a
 * database whose scan order is not the creation order (Postgres after an
 * UPDATE): without the ordered read, the row inserted last would win them.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
// A shop forked to Postgres generates a client the libSQL adapter cannot drive.
const sqlite =
  existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const S = vi.hoisted(() => ({ client: null as unknown as object }));
vi.mock("@/lib/db", () => ({
  prisma: new Proxy({}, { get: (_t, key) => Reflect.get(S.client, key) }),
}));
// The blog on, so posts join the map (no BrandingSettings row: the config default decides).
vi.mock("@/brand.config", async () => {
  const actual = await vi.importActual<typeof import("@/brand.config")>("@/brand.config");
  return { ...actual, brand: { ...actual.brand, features: { ...actual.brand.features, blog: true } } };
});

let dir = "";
let prisma: PrismaClient;

const DAY = 86_400_000;
const body = (slug: string) => ({ title: slug, body: "x" });

beforeAll(async () => {
  if (!sqlite) return;
  dir = mkdtempSync(join(tmpdir(), "cw-permalink-order-"));
  const url = `file:${join(dir, "shop.db")}`;
  const raw = createClient({ url });
  await raw.executeMultiple(readFileSync(join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql"), "utf8"));
  raw.close();
  prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
  S.client = prisma;

  // Created the ordinary way (generated ids), the twin created second is the newer one.
  await prisma.category.create({ data: { name: "a", slug: "kat-foerst", permalink: "/kat-ny/" } });
  await prisma.category.create({ data: { name: "b", slug: "kat-sidst", permalink: "/kat-ny" } });

  // Ids out of creation order: the row inserted FIRST has the higher id.
  await prisma.category.create({ data: { id: "c-zz", name: "c", slug: "kat-hoej-id", permalink: "/kat/" } });
  await prisma.category.create({ data: { id: "c-aa", name: "d", slug: "kat-lav-id", permalink: "/kat" } });
  const product = (id: string, slug: string, permalink: string) =>
    prisma.product.create({
      data: { id, slug, permalink, name: slug, description: "", priceDkk: 100, images: "[]", categoryId: "c-zz", status: "active" },
    });
  await product("p-zz", "vare-hoej-id", "/vare/");
  await product("p-aa", "vare-lav-id", "/vare");
  await prisma.page.create({ data: { id: "g-zz", slug: "side-hoej-id", status: "published", permalink: "/side/", ...body("g") } });
  await prisma.page.create({ data: { id: "g-aa", slug: "side-lav-id", status: "published", permalink: "/side", ...body("g") } });

  const at = new Date(Date.now() - DAY);
  // Same date: the newer id wins, whatever order the rows were written in.
  await prisma.post.create({ data: { id: "b-zz", slug: "indlaeg-hoej-id", status: "published", publishedAt: at, permalink: "/samme-dato/", ...body("b") } });
  await prisma.post.create({ data: { id: "b-aa", slug: "indlaeg-lav-id", status: "published", publishedAt: at, permalink: "/samme-dato", ...body("b") } });
  // The later date wins even against the newer id (SQLite's index order before the fix).
  await prisma.post.create({ data: { id: "d-aa", slug: "senest-udgivet", status: "published", publishedAt: at, permalink: "/dato/", ...body("d") } });
  await prisma.post.create({ data: { id: "d-zz", slug: "tidligst-udgivet", status: "published", publishedAt: new Date(at.getTime() - DAY), permalink: "/dato", ...body("d") } });
  // A post with no date sorts first, so a dated twin wins it — even an older one.
  await prisma.post.create({ data: { id: "n-aa", slug: "med-dato", status: "published", publishedAt: at, permalink: "/uden/", ...body("n") } });
  await prisma.post.create({ data: { id: "n-zz", slug: "uden-dato", status: "published", publishedAt: null, permalink: "/uden", ...body("n") } });
}, 60_000);

afterAll(async () => {
  await prisma?.$disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function map() {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const { readPermalinkMap } = await import("@/lib/permalinks/resolve-request");
  return readPermalinkMap();
}

describe.skipIf(!sqlite)("a key two rows of one table store: the winner is fixed by stored columns", () => {
  it("rows created the ordinary way keep the winner SQLite gave them: the one created last", async () => {
    expect((await map())["/kat-ny"]).toEqual({ kind: "category", slug: "kat-sidst" });
  });

  it("a category, a product and a page: the newest id wins, not the row the scan meets last", async () => {
    const m = await map();
    expect(m["/kat"]).toEqual({ kind: "category", slug: "kat-hoej-id" });
    expect(m["/vare"]).toEqual({ kind: "product", slug: "vare-hoej-id" });
    expect(m["/side"]).toEqual({ kind: "page", slug: "side-hoej-id", permalink: "/side/" });
  });

  it("two posts: the latest publishedAt wins, then the newest id; a dated post wins over one with no date", async () => {
    const m = await map();
    expect(m["/samme-dato"]).toEqual({ kind: "post", slug: "indlaeg-hoej-id", permalink: "/samme-dato/" });
    expect(m["/dato"]).toEqual({ kind: "post", slug: "senest-udgivet", permalink: "/dato/" });
    expect(m["/uden"]).toEqual({ kind: "post", slug: "med-dato", permalink: "/uden/" });
  });

  it("the twin that loses is the one the log names", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { readPermalinkMap } = await import("@/lib/permalinks/resolve-request");
    await readPermalinkMap();
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain('[permalinks] page "side-lav-id" is not served at /side: the page "side-hoej-id" holds it too and wins.');
    expect(lines.some((l) => l.includes('"side-hoej-id" is not served'))).toBe(false);
    warn.mockRestore();
  });
});
