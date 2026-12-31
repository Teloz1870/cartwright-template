import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTool, invokeTool } from "@/lib/tools/registry";
import type { ToolCtx } from "@/lib/tools/types";
import { PARITY_CHUNK } from "@/lib/migration/runner";
import { checkPage } from "@/lib/migration/checks/page";
import {
  URL_PARITY_LIST_CAP, draftByB119, draftByB119Detail, summarizeUrlParity, withDraftVerdict, type UrlParityResult,
} from "@/lib/migration/checks/url";
import type { MigrationResponse } from "@/lib/migration/fetch";
import * as commerceSeam from "@/lib/tools/packs/commerce";
import * as commerceStatic from "@/lib/tools/packs/commerce.static";

/**
 * W21-HIDDEN-URL-PARITY (B124 a): a product WooCommerce hides is imported as a
 * draft (B119 b, #830), and a draft is not served here, so its old address
 * answers 404. url.parity names such an address "draft by B119" — counted and
 * listed apart, status `skip`, never a fail — when this site's product at the
 * path is the import's own draft AND the shop's wc/v3 `catalog_visibility`
 * says Woo keeps it out of a listing. Any other draft stays missing.
 *
 * The new host is the fetch module's `migrationFetcher`, replaced by a table;
 * the shop's wc/v3 is the global `fetch`; the database is a small fake.
 */

type Row = Record<string, unknown> & { id: string };
type ProductRow = { permalink: string | null; status: string; source: string | null; externalId: string | null; deletedAt: Date | null };

const mocks = vi.hoisted(() => {
  const state = {
    project: null as Record<string, unknown> | null,
    urls: [] as Row[],
    products: [] as ProductRow[],
    answers: new Map<string, unknown>(),
    visibility: {} as Record<string, string>,
  };
  type ProductWhere = { permalink: { in: string[] }; deletedAt?: null; status?: string; source?: string; externalId?: { not: null } };
  const write = (op: string) => vi.fn((args: unknown) => ({ op, args }));
  const prisma = {
    product: {
      findMany: vi.fn(async ({ where }: { where: ProductWhere }) =>
        state.products.filter((p) =>
          p.permalink !== null && where.permalink.in.includes(p.permalink) &&
          (where.deletedAt !== null || !p.deletedAt) &&
          (where.status === undefined || p.status === where.status) &&
          (where.source === undefined || p.source === where.source) &&
          (!where.externalId || p.externalId !== null))),
    },
    migrationProject: { findFirst: vi.fn(async () => state.project), findUnique: vi.fn(async () => state.project) },
    migrationUrlMap: {
      count: vi.fn(async () => state.urls.length),
      findMany: vi.fn(async ({ where, take }: { where: { id?: { gt: string } }; take: number }) =>
        state.urls.filter((u) => !where.id || u.id > where.id.gt).slice(0, take)),
      update: write("url.update"),
    },
    migrationCheckRun: { findUnique: vi.fn(async () => null as unknown), findMany: vi.fn(async () => []), create: write("run.create"), update: write("run.update") },
    $transaction: vi.fn(async (arg: unknown): Promise<unknown> =>
      typeof arg === "function" ? arg(prisma) : (arg as unknown[]).map((o) => (o as { args?: { data?: unknown } }).args?.data ?? o)),
  };
  return {
    state,
    prisma,
    withAudit: vi.fn(async (_meta: unknown, fn: () => Promise<unknown>) => fn()),
    fetch: vi.fn(),
    gate: vi.fn(async () => ({ available: true, features: { migrationDashboard: true } })),
  };
});

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, isPostgresDriver: () => false }));
vi.mock("@/lib/audit", () => ({ withAudit: mocks.withAudit }));
vi.mock("@/lib/brand", async (orig) => ({ ...(await orig<typeof import("@/lib/brand")>()), getFeatureGateState: mocks.gate }));
vi.mock("@/lib/import/safe-fetch", async (orig) => ({ ...(await orig<typeof import("@/lib/import/safe-fetch")>()), assertResolvedAddressesPublic: vi.fn(async () => {}) }));
vi.mock("@/lib/migration/fetch", () => ({
  migrationFetcher: () => (url: string) => mocks.fetch(url),
}));

const P = mocks.prisma;
const S = mocks.state;
const CTX: ToolCtx = { actor: "apikey:test", requestId: "test-draft-b119" };
const SRC = "https://old-shop.example";
const NEW = "https://new-shop.example";
const V3 = "/wp-json/wc/v3/products";

const page = (url: string): MigrationResponse => ({ outcome: "answer", url, status: 200, location: null, contentType: "text/html", body: "<html>ok</html>", truncated: false });
const url = (n: number, oldPath: string): Row => ({ id: `u${String(n).padStart(4, "0")}`, oldUrl: `${SRC}${oldPath}`, oldPath, expect: "same", newPath: null });
const product = (permalink: string, externalId: string, status = "draft", over: Partial<ProductRow> = {}): ProductRow =>
  ({ permalink, status, source: "woocommerce", externalId, deletedAt: null, ...over });
const run = (args: unknown = { checkIds: ["url.parity"] }) => invokeTool("migration.run_checks", args, CTX, ["settings:read"] as never);
const runData = () => (P.migrationCheckRun.create.mock.calls[0]?.[0] as { data: Record<string, unknown> } | undefined)?.data;
const wire = (result: unknown) => getTool("migration.run_checks")!.output.safeParse(JSON.parse(JSON.stringify(result)));
let v3Calls: URL[];

/** The shop's wc/v3: each asked id with the catalog visibility the test set ("visible" unless told). */
function shop(): typeof fetch {
  return (async (raw: string | URL | Request) => {
    const u = new URL(String(raw));
    if (u.pathname !== V3) return new Response("not here", { status: 404 });
    v3Calls.push(u);
    const ids = (u.searchParams.get("include") ?? "").split(",").filter(Boolean);
    return Response.json(ids.map((id) => ({
      id: Number(id), manage_stock: false, stock_quantity: null, stock_status: "instock", backorders: "no", catalog_visibility: S.visibility[id] ?? "visible",
    })));
  }) as typeof fetch;
}

beforeEach(() => {
  vi.clearAllMocks();
  S.project = {
    id: "proj-1", sourceUrl: SRC, targetUrl: NEW, sourceKind: "woocommerce", frozenAt: new Date("2026-10-24T08:00:00Z"), switchedAt: null,
    snapshot: { id: "snap-1" }, settings: null, attestations: null, equivalenceCases: null,
    createdAt: new Date("2026-10-20T08:00:00Z"), updatedAt: new Date("2026-10-24T08:00:00Z"),
  };
  S.urls = [];
  S.products = [];
  S.answers.clear();
  S.visibility = {};
  v3Calls = [];
  vi.stubGlobal("fetch", shop());
  vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "");
  vi.stubEnv("WOO_AUTH_USER", "ck_test_draft");
  vi.stubEnv("WOO_AUTH_PASS", "cs_test_draft");
  mocks.fetch.mockImplementation(async (u: string) =>
    S.answers.get(u) ?? { outcome: "answer", url: u, status: 404, location: null, contentType: "text/html", body: "", truncated: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("url.parity — a product Woo hides, imported as a draft (B124 a)", () => {
  it("its 404 is a draft by B119: listed apart, status skip, and the run is not red for it", async () => {
    S.urls = [url(1, "/a/"), url(2, "/hidden/")];
    S.answers.set(`${NEW}/a/`, page(`${NEW}/a/`));
    S.products = [product("/hidden/", "501")];
    S.visibility = { "501": "hidden" };
    const r = await run();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result).toMatchObject({
      checkId: "url.parity", status: "pass", finished: true, processed: 2, total: 2,
      counts: { pass: 1, warn: 0, fail: 0, inconclusive: 0, skip: 1 },
      classes: { same: 1, "draft-by-b119": 1 },
      firstErrors: [],
    });
    const result = r.result as { draftByB119: UrlParityResult[]; detail?: string };
    expect(result.draftByB119).toHaveLength(1);
    expect(result.draftByB119[0]).toMatchObject({ oldUrl: `${SRC}/hidden/`, class: "draft-by-b119", status: "skip", http: 404 });
    expect(result.draftByB119[0].detail).toMatch(/draft by B119.*answers HTTP 404 until it is published here/);
    expect(result.detail).toBe(`1 old address is a product Woo hides, imported here as a draft (B119), so it does not answer until published here — not counted as missing: ${SRC}/hidden/`);
    expect(wire(r.result).success).toBe(true);
    // The row's last result is a skip, so url.content and the SEO checks leave it out; the run is a pass, with the line the board shows.
    expect(P.migrationUrlMap.update.mock.calls[1][0]).toMatchObject({ where: { id: "u0002" }, data: { lastStatus: "skip", lastHttp: 404, lastDetail: { class: "draft-by-b119" } } });
    expect(runData()).toMatchObject({ status: "pass", summary: { detail: result.detail } });
    // The shop was asked about the one draft only, with the key, by its Woo id.
    expect(v3Calls).toHaveLength(1);
    expect(v3Calls[0].searchParams.get("include")).toBe("501");
  });

  it("every visibility Woo keeps out of a listing counts — catalog and search too, as the importer's statusOf says", async () => {
    S.urls = [url(1, "/c/"), url(2, "/s/")];
    S.products = [product("/c/", "601"), product("/s/", "602")];
    S.visibility = { "601": "catalog", "602": "search" };
    const r = await run();
    expect(r).toMatchObject({ ok: true, result: { status: "pass", counts: { fail: 0, skip: 2 }, classes: { "draft-by-b119": 2 } } });
  });

  it("the same address as a plain draft the owner made (Woo shows the product) stays missing, and the run fails", async () => {
    S.urls = [url(1, "/hidden/")];
    S.products = [product("/hidden/", "501")];
    S.visibility = { "501": "visible" };
    const r = await run();
    expect(r).toMatchObject({ ok: true, result: { status: "fail", counts: { fail: 1, skip: 0 }, classes: { missing: 1 }, draftByB119: [] } });
    if (r.ok) expect((r.result as { detail?: string }).detail).toBeUndefined();
    expect(P.migrationUrlMap.update.mock.calls[0][0]).toMatchObject({ data: { lastStatus: "fail", lastDetail: { class: "missing" } } });
  });

  it("in one chunk, only the hidden draft is explained: an owner-made draft and a plain 404 beside it stay missing", async () => {
    // One explained draft must not explain its neighbours — not in the runner (per row), not in the lookup (per product).
    S.urls = [url(1, "/gone/"), url(2, "/hidden/"), url(3, "/owner/")];
    S.products = [product("/hidden/", "511"), product("/owner/", "512")];
    S.visibility = { "511": "hidden", "512": "visible" };
    const r = await run();
    expect(r).toMatchObject({
      ok: true,
      result: { status: "fail", counts: { pass: 0, fail: 2, skip: 1 }, classes: { missing: 2, "draft-by-b119": 1 } },
    });
    if (!r.ok) return;
    const result = r.result as { draftByB119: UrlParityResult[]; firstErrors: UrlParityResult[]; detail?: string };
    expect(result.draftByB119.map((d) => d.oldUrl)).toEqual([`${SRC}/hidden/`]);
    expect(result.firstErrors.map((e) => [e.oldUrl, e.class])).toEqual([[`${SRC}/gone/`, "missing"], [`${SRC}/owner/`, "missing"]]);
    expect(result.detail).toMatch(/^1 old address is a product Woo hides.*: https:\/\/old-shop\.example\/hidden\/$/);
    const updates = P.migrationUrlMap.update.mock.calls.map((c) => c[0] as { where: { id: string }; data: { lastStatus: string } });
    expect(updates.map((u) => [u.where.id, u.data.lastStatus])).toEqual([["u0001", "fail"], ["u0002", "skip"], ["u0003", "fail"]]);
    // The shop was asked about both drafts in one read; only the one it hides is explained.
    expect(v3Calls).toHaveLength(1);
    expect(v3Calls[0].searchParams.get("include")?.split(",").sort()).toEqual(["511", "512"]);
  });

  it("a draft that is not the import's, or a product the shop cannot be asked about, stays missing", async () => {
    S.urls = [url(1, "/own/"), url(2, "/csv/"), url(3, "/gone-here/"), url(4, "/active/")];
    S.products = [
      product("/own/", "701", "draft", { source: null, externalId: null }), // made here, not imported
      product("/csv/", "702", "draft", { source: "csv" }), // another importer's
      product("/gone-here/", "703", "draft", { deletedAt: new Date() }), // deleted here
      product("/active/", "704", "active"), // active here, so its 404 is a real loss, whatever Woo shows
    ];
    S.visibility = { "701": "hidden", "702": "hidden", "703": "hidden", "704": "hidden" };
    expect(await run()).toMatchObject({ ok: true, result: { status: "fail", counts: { fail: 4, skip: 0 }, classes: { missing: 4 } } });
    expect(v3Calls).toHaveLength(0);
  });

  it("without the wc/v3 key, or with a shop that refuses it, a hidden draft is not explained: it stays missing", async () => {
    S.urls = [url(1, "/hidden/")];
    S.products = [product("/hidden/", "501")];
    S.visibility = { "501": "hidden" };
    vi.stubEnv("WOO_AUTH_USER", "");
    vi.stubEnv("WOO_AUTH_PASS", "");
    expect(await run()).toMatchObject({ ok: true, result: { status: "fail", classes: { missing: 1 } } });
    expect(v3Calls).toHaveLength(0);

    vi.clearAllMocks();
    vi.stubEnv("WOO_AUTH_USER", "ck_test_draft");
    vi.stubEnv("WOO_AUTH_PASS", "cs_test_draft");
    vi.stubGlobal("fetch", (async () => new Response("refused", { status: 401 })) as typeof fetch);
    expect(await run()).toMatchObject({ ok: true, result: { status: "fail", classes: { missing: 1 } } });
  });

  describe("W21-HIDDEN-URL-PARITY-b — a draft the shop cannot be asked about says why, and still fails", () => {
    const unread = (reason: string) => `a draft here; whether Woo hides it could not be read (${reason})`;
    /** The one row's result, as the run returns it and as its last result is stored. */
    async function oneRow() {
      const r = await run();
      expect(r).toMatchObject({ ok: true, result: { status: "fail", counts: { fail: 1, skip: 0 }, classes: { missing: 1 }, draftByB119: [] } });
      if (!r.ok) throw new Error("run failed");
      const result = r.result as { firstErrors: UrlParityResult[]; detail?: string };
      expect(result.detail).toBeUndefined(); // the board's drafts line is for drafts by B119 only
      expect(wire(r.result).success).toBe(true);
      const stored = (P.migrationUrlMap.update.mock.calls[0][0] as { data: { lastStatus: string; lastDetail: { class: string; detail?: string } } }).data;
      expect(stored).toMatchObject({ lastStatus: "fail", lastDetail: { class: "missing" } });
      expect(result.firstErrors).toHaveLength(1);
      expect(result.firstErrors[0]).toMatchObject({ class: "missing", status: "fail" });
      expect(stored.lastDetail.detail).toBe(result.firstErrors[0].detail);
      return result.firstErrors[0].detail;
    }

    beforeEach(() => {
      S.urls = [url(1, "/hidden/")];
      S.products = [product("/hidden/", "501")];
      S.visibility = { "501": "hidden" };
    });

    it("no key: neither half set", async () => {
      vi.stubEnv("WOO_AUTH_USER", "");
      vi.stubEnv("WOO_AUTH_PASS", "");
      expect(await oneRow()).toBe(unread("no key"));
      expect(v3Calls).toHaveLength(0);
    });

    it("no key: only WOO_AUTH_USER set, half a key reads nothing", async () => {
      vi.stubEnv("WOO_AUTH_PASS", "");
      expect(await oneRow()).toBe(unread("no key"));
      expect(v3Calls).toHaveLength(0);
    });

    it("refused: the shop's wc/v3 answers 401", async () => {
      vi.stubGlobal("fetch", (async () => new Response("refused", { status: 401 })) as typeof fetch);
      expect(await oneRow()).toBe(unread("refused"));
    });

    it("read failed: the shop no longer has the product, or wc/v3 answers 404", async () => {
      vi.stubGlobal("fetch", (async () => Response.json([])) as typeof fetch); // no row for the asked id
      expect(await oneRow()).toBe(unread("read failed"));
      vi.clearAllMocks();
      vi.stubGlobal("fetch", (async () => new Response("no route", { status: 404 })) as typeof fetch);
      expect(await oneRow()).toBe(unread("read failed"));
    });

    it("read failed: wc/v3 answers the product with no catalog_visibility, or one the importer does not know", async () => {
      // The importer's statusOf refuses both, so whether Woo hides the product was not read: never a bare missing.
      S.visibility = { "501": "private" };
      expect(await oneRow()).toBe(unread("read failed"));
      expect(v3Calls).toHaveLength(1);
      vi.clearAllMocks();
      vi.stubGlobal("fetch", (async () =>
        Response.json([{ id: 501, manage_stock: false, stock_quantity: null, stock_status: "instock", backorders: "no" }])) as typeof fetch);
      expect(await oneRow()).toBe(unread("read failed"));
    });

    it("only the import's drafts are named: a plain 404 and an owner's draft of a product Woo shows keep a bare missing", async () => {
      S.urls = [url(1, "/gone/"), url(2, "/hidden/"), url(3, "/owner/"), url(4, "/active/")];
      S.products = [product("/hidden/", "501"), product("/active/", "502", "active")];
      vi.stubEnv("WOO_AUTH_PASS", "");
      const r = await run();
      expect(r).toMatchObject({ ok: true, result: { status: "fail", counts: { fail: 4, skip: 0 }, classes: { missing: 4 } } });
      if (!r.ok) return;
      const rows = (r.result as { firstErrors: UrlParityResult[] }).firstErrors.map((e) => [e.oldUrl, e.detail]);
      expect(rows).toEqual([[`${SRC}/gone/`, undefined], [`${SRC}/hidden/`, unread("no key")], [`${SRC}/owner/`, undefined], [`${SRC}/active/`, undefined]]);

      vi.clearAllMocks();
      vi.stubEnv("WOO_AUTH_PASS", "cs_test_draft");
      S.urls = [url(1, "/owner/")];
      S.products = [product("/owner/", "512")];
      S.visibility = { "512": "visible" };
      expect(await oneRow()).toBeUndefined();
    });

    it("a draft whose Woo id is not a number is not asked about and not named", async () => {
      S.products = [product("/hidden/", "501abc")];
      expect(await oneRow()).toBeUndefined();
      expect(v3Calls).toHaveLength(0);
      vi.clearAllMocks();
      vi.stubEnv("WOO_AUTH_PASS", "");
      expect(await oneRow()).toBeUndefined(); // not the import's draft, so no reason even without a key
    });
  });

  it("a 404 behind a redirect to another address, or on a row that expects a redirect, is that redirect's: it stays missing", async () => {
    const hop = (from: string, to: string, status = 301): MigrationResponse =>
      ({ outcome: "answer", url: from, status, location: to, contentType: "text/html", body: "", truncated: false });
    // /r301/ expects a 301 to /replacement/ but goes to /typo/, which 404s; /rsame/ goes to /elsewhere/, which 404s;
    // /plain301/ expects a 301 and answers 404 itself — its redirect is missing, whatever the product is.
    S.urls = [{ ...url(1, "/r301/"), expect: "301", newPath: "/replacement/" }, url(2, "/rsame/"), { ...url(3, "/plain301/"), expect: "301", newPath: "/replacement/" }];
    S.answers.set(`${NEW}/r301/`, hop(`${NEW}/r301/`, "/typo/"));
    S.answers.set(`${NEW}/rsame/`, hop(`${NEW}/rsame/`, "/elsewhere/"));
    S.products = [product("/r301/", "901"), product("/rsame/", "902"), product("/plain301/", "903")];
    S.visibility = { "901": "hidden", "902": "hidden", "903": "hidden" };
    expect(await run()).toMatchObject({ ok: true, result: { status: "fail", counts: { fail: 3, skip: 0 }, classes: { missing: 3 }, draftByB119: [] } });
    expect(v3Calls).toHaveLength(0);
  });

  it("a trailing-slash hop to the draft's own address still names it, the 404 is the draft's", async () => {
    S.urls = [url(1, "/slash/")];
    S.answers.set(`${NEW}/slash/`, { outcome: "answer", url: `${NEW}/slash/`, status: 308, location: "/slash", contentType: "text/html", body: "", truncated: false });
    S.products = [product("/slash/", "904")];
    S.visibility = { "904": "hidden" };
    expect(await run()).toMatchObject({ ok: true, result: { status: "pass", counts: { fail: 0, skip: 1 }, classes: { "draft-by-b119": 1 } } });
  });

  it("a frozen address with a query, or spelled with other escapes, meets its draft at the permalink the import keeps", async () => {
    // The freeze keeps path + query (a variant URL is a row of its own); the import keeps Woo's pathname only.
    S.urls = [url(1, "/hidden/?attribute_pa_color=red"), url(2, "/h%C3%A6k/"), url(3, "/hidden/")];
    S.products = [product("/hidden/", "905"), product("/h%c3%a6k/", "906")];
    S.visibility = { "905": "hidden", "906": "catalog" };
    const r = await run();
    expect(r).toMatchObject({ ok: true, result: { status: "pass", counts: { fail: 0, skip: 3 }, classes: { "draft-by-b119": 3 } } });
    expect(v3Calls).toHaveLength(1);
    expect(v3Calls[0].searchParams.get("include")?.split(",").sort()).toEqual(["905", "906"]);
  });

  it("a published product that answers is unchanged, and the shop is not asked at all", async () => {
    S.urls = [url(1, "/live/")];
    S.answers.set(`${NEW}/live/`, page(`${NEW}/live/`));
    S.products = [product("/live/", "801", "active")];
    S.visibility = { "801": "hidden" };
    expect(await run()).toMatchObject({ ok: true, result: { status: "pass", counts: { pass: 1, skip: 0 }, classes: { same: 1 }, draftByB119: [] } });
    expect(P.product.findMany).not.toHaveBeenCalled();
    expect(v3Calls).toHaveLength(0);
  });

  it(`a run over two chunks keeps the total and lists at most ${URL_PARITY_LIST_CAP}, naming how many more`, async () => {
    const n = PARITY_CHUNK + 1;
    S.urls = Array.from({ length: n }, (_, i) => url(i + 1, `/h${i + 1}/`));
    S.products = S.urls.map((u, i) => product(String(u.oldPath), String(1000 + i)));
    S.visibility = Object.fromEntries(S.products.map((p) => [p.externalId!, "hidden"]));
    const first = await run();
    expect(first).toMatchObject({ ok: true, result: { finished: false, status: "inconclusive", counts: { skip: PARITY_CHUNK } } });
    if (!first.ok) return;
    const { nextCursor } = first.result as { nextCursor: string };
    P.migrationCheckRun.findUnique.mockResolvedValueOnce({ ...runData(), projectId: "proj-1" });
    const second = await run({ checkIds: ["url.parity"], cursor: nextCursor });
    expect(second).toMatchObject({ ok: true, result: { finished: true, status: "pass", processed: n, counts: { fail: 0, skip: n }, classes: { "draft-by-b119": n } } });
    if (!second.ok) return;
    const result = second.result as { draftByB119: UrlParityResult[]; detail: string };
    expect(result.draftByB119).toHaveLength(URL_PARITY_LIST_CAP);
    expect(result.detail).toMatch(new RegExp(`^${n} old addresses are products Woo hides.*, and ${n - URL_PARITY_LIST_CAP} more$`));
    expect(wire(second.result).success).toBe(true);
  });
});

describe("url.parity's draft by B119 — the pure parts", () => {
  const row = (over: Partial<UrlParityResult> = {}): UrlParityResult => ({
    oldUrl: `${SRC}/x/`, targetUrl: `${NEW}/x/`, finalUrl: `${NEW}/x/`, variant: false, expect: "same",
    class: "missing", status: "fail", http: 404, hops: [{ url: `${NEW}/x/`, status: 404 }], ...over,
  });

  it("only a missing fail becomes one; every other row is returned as it is", () => {
    expect(draftByB119(row())).toMatchObject({ class: "draft-by-b119", status: "skip" });
    for (const other of [row({ class: "gone", status: "fail" }), row({ class: "error", status: "fail", http: 403 }), row({ class: "missing", status: "pass", expect: "gone" }), row({ class: "same", status: "pass", http: 200 }), row({ finalUrl: `${NEW}/other/` }), row({ expect: "301" }), row({ finalUrl: "" })]) {
      expect(draftByB119(other)).toBe(other);
    }
    expect(draftByB119(row({ finalUrl: `${NEW}/x` }))).toMatchObject({ class: "draft-by-b119" }); // a trailing slash aside
  });

  it("the summary counts drafts as skip, outside the non-passes, and lists them apart, capped", () => {
    const drafts = Array.from({ length: URL_PARITY_LIST_CAP + 5 }, (_, i) => draftByB119(row({ oldUrl: `${SRC}/d${i}/` })));
    const s = summarizeUrlParity([...drafts, row({ class: "same", status: "pass", http: 200 })]);
    expect(s).toMatchObject({ status: "pass", counts: { pass: 1, skip: URL_PARITY_LIST_CAP + 5, fail: 0 }, firstErrors: [] });
    expect(s.draftByB119).toHaveLength(URL_PARITY_LIST_CAP);
    expect(summarizeUrlParity([drafts[0], row()]).status).toBe("fail");
    expect(draftByB119Detail(0, [])).toBeUndefined();
    expect(draftByB119Detail(3, drafts.slice(0, 2))).toMatch(/^3 old addresses are products .*\/d0\/, .*\/d1\/, and 1 more$/);
  });

  it("url.content and the SEO checks leave a draft by B119 out: url.parity did not find it on the new site", async () => {
    const never = vi.fn();
    const r = await checkPage("url.content", { oldUrl: `${SRC}/x/`, parityStatus: "skip", finalUrl: `${NEW}/x/` }, {
      targetOrigin: NEW, expectedHost: "old-shop.example", source: never, target: never, notFound: null, currency: "DKK",
    });
    expect(r.status).toBe("skip");
    expect(never).not.toHaveBeenCalled();
  });

  it("a site without the webshop explains no draft, through the same arguments as the real lookup", async () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
    const sameParameters: Same<Parameters<typeof commerceSeam.draftByB119Paths>, Parameters<typeof commerceStatic.draftByB119Paths>> = true;
    expect(sameParameters).toBe(true);
    expect(commerceStatic.draftByB119Paths.length).toBe(commerceSeam.draftByB119Paths.length);
    const sameReturn: Same<Awaited<ReturnType<typeof commerceSeam.draftByB119Paths>>, Awaited<ReturnType<typeof commerceStatic.draftByB119Paths>>> = true;
    expect(sameReturn).toBe(true);
    await expect(commerceStatic.draftByB119Paths(["/a/"], Date.now() + 1000)).resolves.toEqual(new Map());
  });

  it("a verdict changes only an own-address missing row: hidden skips it, an unread reason keeps it a fail with why", () => {
    expect(withDraftVerdict(row(), undefined)).toEqual(row());
    expect(withDraftVerdict(row(), "hidden")).toMatchObject({ class: "draft-by-b119", status: "skip" });
    for (const reason of ["no key", "refused", "read failed"] as const) {
      expect(withDraftVerdict(row(), reason)).toEqual({ ...row(), detail: `a draft here; whether Woo hides it could not be read (${reason})` });
      for (const other of [row({ class: "same", status: "pass", http: 200 }), row({ finalUrl: `${NEW}/other/` }), row({ expect: "301" })]) {
        expect(withDraftVerdict(other, reason)).toBe(other);
      }
    }
  });
});
