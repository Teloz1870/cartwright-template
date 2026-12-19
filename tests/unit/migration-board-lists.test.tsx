/**
 * MIGD-BOARD-LISTS: /admin/migration and migration.status show a run's `detail` only, so
 * `redirect.legacy-shadow` and `redirect.active` name their first rows in it, as
 * `redirect.permalink-collision` does: at most 5, each path clipped at 120 characters,
 * then "and N more" with where the rest are listed (migration.run_checks, the first 20).
 * The board renders the detail as text, so a path the old site froze cannot become markup.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { judgeLegacyShadow, judgeRedirectActive, type RedirectProbe, type SavedRedirect } from "@/lib/migration/checks/redirect";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => ({ user: { id: "admin-1", role: "admin" } })),
  getFeatures: vi.fn(async () => ({ migrationDashboard: true })),
  loadMigrationBoard: vi.fn(),
}));
vi.mock("@/lib/admin", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/brand", () => ({ getFeatures: mocks.getFeatures }));
vi.mock("@/lib/migration/store", () => ({ loadMigrationBoard: mocks.loadMigrationBoard }));

const shadow = (paths: string[]) => judgeLegacyShadow({ paths, permalinks: null });
const row = (fromPath: string, toPath = "/new"): SavedRedirect => ({ fromPath, toPath, statusCode: 301 }) as SavedRedirect;

describe("redirect.legacy-shadow names its first rows in the detail", () => {
  it("a short list is named whole, with no \"more\"", () => {
    // No locale-prefixed path here: the scaffold market runs with locales ["en"], where "/da/…" is not a frozen path.
    const r = shadow(["/hegn/", "/produkt/a/", "/produkt/b/", "/kurv"]);
    expect(r.detail).toBe("3 frozen paths sit under a legacy slug the engine redirects first, and the permalink branch (brand.urls.permalinks) is off: /produkt/a/, /produkt/b/ and /kurv.");
  });

  it("names the first 5 and says how many more, and where they are listed", () => {
    expect(shadow(Array.from({ length: 30 }, (_, i) => `/produkt/p${i}/`)).detail)
      .toContain(": /produkt/p0/, /produkt/p1/, /produkt/p2/, /produkt/p3/, /produkt/p4/ and 25 more (migration.run_checks lists the first 20).");
    const seven = shadow(Array.from({ length: 7 }, (_, i) => `/produkt/p${i}/`)).detail;
    expect(seven).toContain("/produkt/p4/ and 2 more (migration.run_checks lists every one).");
    expect(seven).not.toContain("/produkt/p5/");
  });

  it("clips a long path at 120 characters", () => {
    const long = `/produkt/${"x".repeat(300)}/`;
    const detail = shadow([long]).detail;
    expect(detail).toContain(`: ${long.slice(0, 119)}….`);
    expect(detail).not.toContain(long);
  });
});

describe("redirect.active names its first rows in the detail, each with why", () => {
  const saved = [row("/old"), row("/b", "/c"), row("/d", "/e")];
  const probes: RedirectProbe[] = [{ row: saved[2], answer: "not-served", detail: "answers HTTP 404; saved: 301 to /e" }];

  it("not in the store, another rule in the store, and not answering", () => {
    const r = judgeRedirectActive({ saved, store: "redis", served: { "/b": { to: "/stale", status: 301 }, "/d": { to: "/e", status: 301 } }, probes, sample: 1 });
    expect(r.detail).toContain("3 of 3 saved redirects are saved but not active: /old → /new (not in the Redis map), /b → /c (the store has 301 to /stale) and /d → /e (answers HTTP 404; saved: 301 to /e). This site's proxy reads the Redis map");
    const db = judgeRedirectActive({ saved, store: "database", served: { "/old": { to: "/new", status: 301 }, "/b": { to: "/c", status: 301 }, "/d": { to: "/e", status: 301 } }, probes, sample: 1 });
    expect(db.detail).toContain("1 of 3 saved redirects are saved but not active: /d → /e (answers HTTP 404; saved: 301 to /e). Without Upstash");
  });

  it("with the store unreadable it names the rows the site did not answer", () => {
    const r = judgeRedirectActive({ saved, store: "redis", served: null, probes, sample: 1 });
    expect(r.detail).toContain("1 of the 1 saved redirects asked are saved but not active: /d → /e (answers HTTP 404; saved: 301 to /e). The Redis map could not be read");
  });

  it("names the first 5 of many and says how many more", () => {
    const many = Array.from({ length: 30 }, (_, i) => row(`/p${i}`));
    const r = judgeRedirectActive({ saved: many, store: "database", served: {}, probes: [], sample: 0 });
    expect(r.detail).toContain("/p4 → /new (not in the Redirect table) and 25 more (migration.run_checks lists the first 20).");
    expect(r.detail).not.toContain("/p5 ");
  });
});

describe("the board shows the named rows as text", () => {
  it("a frozen path holding markup is escaped, never rendered", async () => {
    const { default: MigrationPage } = await import("@/app/admin/migration/page");
    const { detail, status } = shadow(["/produkt/<img src=x onerror=alert(1)>/"]);
    const project = { id: "p", sourceUrl: "https://old.example.test", targetUrl: "https://b.example.test", frozenAt: new Date(), switchedAt: null, snapshotId: "s1" };
    const latest = new Map([["redirect.legacy-shadow", { checkId: "redirect.legacy-shadow", status, finishedAt: new Date(), bindings: { snapshotId: "s1" }, detail }]]);
    mocks.loadMigrationBoard.mockResolvedValue({ project, urlCount: 1, latest, current: { snapshotId: "s1" } });
    const html = renderToStaticMarkup(await MigrationPage());
    expect(html).toContain("is off: /produkt/&lt;img src=x onerror=alert(1)&gt;/.");
    expect(html).not.toContain("<img");
  });
});
