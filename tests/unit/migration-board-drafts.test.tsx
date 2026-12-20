/**
 * W21-HIDDEN-URL-PARITY-c — /admin/migration lists the latest url.parity run's drafts by B119 (B124 a) as a table,
 * like the WooCommerce plan's lists: at most URL_PARITY_LIST_CAP rows, escaped, with how many there are in all. The
 * row's one-line `summary.detail` stays as it was. The board reads the stored summary (`loadMigrationBoard`), which is
 * JSON: `parityDraftsOf` takes only the rows it can show.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  URL_PARITY_LIST_CAP, draftByB119, draftByB119Detail, parityDraftsOf, summarizeUrlParity, type UrlParityResult,
} from "@/lib/migration/checks/url";

const mocks = vi.hoisted(() => ({
  getFeatures: vi.fn(async () => ({ migrationDashboard: true })),
  project: null as Record<string, unknown> | null,
  runs: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/admin", () => ({ requireAdmin: vi.fn(async () => ({ user: { id: "admin-1", role: "admin" } })) }));
vi.mock("@/lib/brand", () => ({ getFeatures: mocks.getFeatures }));
vi.mock("@/lib/db", () => ({
  prisma: {
    migrationProject: { findFirst: vi.fn(async () => mocks.project) },
    migrationUrlMap: { count: vi.fn(async () => 3) },
    migrationCheckRun: { findMany: vi.fn(async () => mocks.runs) },
  },
  isPostgresDriver: () => false,
}));

const { loadMigrationBoard } = await import("@/lib/migration/store");
const { default: MigrationPage } = await import("@/app/admin/migration/page");

const SRC = "https://old.example.test";
const NEW = "https://new.example.test";
const missing = (path: string): UrlParityResult => ({
  oldUrl: `${SRC}${path}`, targetUrl: `${NEW}${path}`, finalUrl: `${NEW}${path}`, variant: false, expect: "same",
  class: "missing", status: "fail", http: 404, hops: [{ url: `${NEW}${path}`, status: 404 }],
});
/** A url.parity summary as the runner stores it: drafts listed apart, the detail line naming the first of them. */
function storedSummary(paths: string[]) {
  const s = summarizeUrlParity(paths.map((p) => draftByB119(missing(p))));
  const detail = draftByB119Detail(s.classes["draft-by-b119"] ?? 0, s.draftByB119);
  return { ...s, total: paths.length, target: NEW, ...(detail ? { detail } : {}) };
}
const parityRun = (summary: unknown, over: Record<string, unknown> = {}) => ({
  checkId: "url.parity", status: "skip", finishedAt: new Date(), bindings: { snapshotId: "s1" }, summary, ...over,
});

beforeEach(() => {
  mocks.project = { id: "p", sourceUrl: SRC, targetUrl: NEW, frozenAt: new Date(), switchedAt: null, snapshot: { id: "s1" }, settings: null, attestations: null };
  mocks.runs = [];
});

describe("parityDraftsOf reads a stored url.parity summary", () => {
  it("lists the drafts by B119, with the address asked here and what it answered", () => {
    expect(parityDraftsOf(storedSummary(["/hidden/", "/also-hidden/"]))).toEqual({
      total: 2,
      first: [
        { oldUrl: `${SRC}/hidden/`, targetUrl: `${NEW}/hidden/`, http: 404 },
        { oldUrl: `${SRC}/also-hidden/`, targetUrl: `${NEW}/also-hidden/`, http: 404 },
      ],
    });
  });

  it("is null without a draft — and for a run from before B124, or a summary that is no object", () => {
    for (const summary of [null, undefined, "x", 7, [], {}, { counts: { fail: 1 } }, { draftByB119: [], classes: { missing: 2 } }]) {
      expect(parityDraftsOf(summary), JSON.stringify(summary)).toBeNull();
    }
  });

  it("keeps at most URL_PARITY_LIST_CAP rows, and a total from the class count, never below the rows it lists", () => {
    const rows = Array.from({ length: URL_PARITY_LIST_CAP + 7 }, (_, n) => ({ oldUrl: `${SRC}/d${n}/`, targetUrl: `${NEW}/d${n}/`, http: 404 }));
    const read = parityDraftsOf({ draftByB119: rows, classes: { "draft-by-b119": 50 } });
    expect(read?.first).toHaveLength(URL_PARITY_LIST_CAP);
    expect(read?.first.at(-1)?.oldUrl).toBe(`${SRC}/d${URL_PARITY_LIST_CAP - 1}/`);
    expect(read?.total).toBe(50);
    for (const count of [undefined, 1, -4, "50", 2.5, Number.NaN]) {
      expect(parityDraftsOf({ draftByB119: rows.slice(0, 3), classes: { "draft-by-b119": count } })?.total, String(count)).toBe(3);
    }
  });

  it("leaves out a row without a string oldUrl, and reads an odd targetUrl or http as unknown", () => {
    const read = parityDraftsOf({ draftByB119: [null, 3, { oldUrl: 5 }, { oldUrl: "" }, { oldUrl: `${SRC}/ok/`, targetUrl: 9, http: "404" }] });
    expect(read).toEqual({ total: 1, first: [{ oldUrl: `${SRC}/ok/`, targetUrl: "", http: 0 }] });
  });
});

describe("loadMigrationBoard hands the board the latest url.parity run's drafts", () => {
  it("reads them from the url.parity run's own summary, next to its detail", async () => {
    const summary = storedSummary(["/hidden/"]);
    mocks.runs = [parityRun(summary), { checkId: "dns.web", status: "pass", finishedAt: new Date(), bindings: null, summary: { draftByB119: [{ oldUrl: "x" }] } }];
    const board = await loadMigrationBoard();
    expect(board.parityDrafts).toEqual({ total: 1, first: [{ oldUrl: `${SRC}/hidden/`, targetUrl: `${NEW}/hidden/`, http: 404 }] });
    expect(board.latest.get("url.parity")?.detail).toBe(summary.detail);
  });

  it("is null without a url.parity run, without a draft in it, or without a project", async () => {
    mocks.runs = [{ checkId: "dns.web", status: "pass", finishedAt: new Date(), bindings: null, summary: storedSummary(["/hidden/"]) }];
    expect((await loadMigrationBoard()).parityDrafts).toBeNull();
    mocks.runs = [parityRun({ counts: { pass: 2 }, classes: { same: 2 }, draftByB119: [] }, { status: "pass" })];
    expect((await loadMigrationBoard()).parityDrafts).toBeNull();
    mocks.project = null;
    expect((await loadMigrationBoard()).parityDrafts).toBeNull();
  });
});

describe("/admin/migration renders the drafts by B119 as a table", () => {
  it("lists each draft's old address, the address asked here and the HTTP status, and keeps the row's detail line", async () => {
    const summary = storedSummary(["/hidden/", "/also-hidden/"]);
    mocks.runs = [parityRun(summary)];
    const html = renderToStaticMarkup(await MigrationPage());
    const table = html.slice(html.indexOf("Old addresses that are drafts here (B119)"));
    expect(table).toContain(">Old address</th>");
    expect(table).toContain(">Asked here</th>");
    for (const path of ["/hidden/", "/also-hidden/"]) {
      expect(table).toContain(`<code class="break-all">${SRC}${path}</code>`);
      expect(table).toContain(`<code class="break-all">${NEW}${path}</code>`);
    }
    expect(table.match(/>404</g)).toHaveLength(2);
    expect(table).not.toContain("the first");
    // The row's own line is the detail the runner wrote, unchanged.
    expect(summary.detail).toMatch(/^2 old addresses are products Woo hides/);
    expect(html).toContain(summary.detail!);
  });

  it("shows at most URL_PARITY_LIST_CAP rows and says how many there are in all", async () => {
    const rows = Array.from({ length: 30 }, (_, n) => ({ oldUrl: `${SRC}/d${n}/`, targetUrl: `${NEW}/d${n}/`, http: 404 }));
    mocks.runs = [parityRun({ draftByB119: rows, classes: { "draft-by-b119": 75 } })];
    const html = renderToStaticMarkup(await MigrationPage());
    expect(html).toContain(`${SRC}/d${URL_PARITY_LIST_CAP - 1}/`);
    expect(html).not.toContain(`${SRC}/d${URL_PARITY_LIST_CAP}/`);
    expect(html).toContain(`the first ${URL_PARITY_LIST_CAP} of 75 old addresses that are drafts here.`);
  });

  it("escapes what the stored summary holds — an old address is text, never markup", async () => {
    mocks.runs = [parityRun({ draftByB119: [{ oldUrl: `${SRC}/<script>alert(1)</script>/`, targetUrl: `${NEW}/"><img src=x onerror=alert(1)>`, http: 404 }] })];
    const html = renderToStaticMarkup(await MigrationPage());
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("renders no table without a draft, so a board without one reads as before", async () => {
    mocks.runs = [parityRun({ counts: { pass: 2 }, classes: { same: 2 }, draftByB119: [] }, { status: "pass" })];
    expect(renderToStaticMarkup(await MigrationPage())).not.toContain("drafts here (B119)");
    mocks.project = null;
    expect(renderToStaticMarkup(await MigrationPage())).not.toContain("drafts here (B119)");
  });
});
