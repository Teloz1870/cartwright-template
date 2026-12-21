import { beforeEach, describe, expect, it, vi } from "vitest";

import { brand } from "@/brand.config";
import { isSelfLoop, matchRedirect, relativePathOf, stripLocaleAndQuery, type RedirectMap } from "@/lib/redirects/match";
import { buildWooRedirectCsv } from "@/lib/woo/redirects-csv";

import { wooRedirectLinks, wooSnapshot } from "./woo-fixture-shop";

/**
 * REDIRECT-DOTSEG — a destination that only lands back on its source once the
 * browser resolves `.`/`..` (`/b → /a/../b`, `/b → ./b`) is the same page as
 * `/b → /b`: refused on write, never served. A destination with `..` that
 * lands somewhere else is an ordinary redirect and is saved and served AS
 * WRITTEN (the browser resolves it; the store does not rewrite it).
 *
 * Ships in light/full scaffolds (`locales: ["en"]`): the locale prefix is the
 * tree's own default locale, never a literal.
 */

const mocks = vi.hoisted(() => ({
  prisma: {
    redirect: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/audit", () => ({
  withAudit: async (_meta: unknown, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/redirects/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/redirects/store")>()),
  syncRedirectsToRedis: async () => true,
}));

beforeEach(() => {
  mocks.prisma.redirect.findMany.mockReset().mockResolvedValue([]);
  mocks.prisma.redirect.upsert.mockReset().mockResolvedValue({});
  mocks.prisma.redirect.deleteMany.mockReset().mockResolvedValue({});
  mocks.prisma.$transaction.mockReset().mockResolvedValue([]);
});

const L: string = brand.defaultLocale;
const SAME = "Source and destination must not be the same.";
const ACTOR = { kind: "admin", userId: "u1" } as never;
const rule = (to: string): RedirectMap => ({ "/b": { to, status: 301 } });

/** Destinations that a URL parser resolves to `/b` itself. */
const LOOPS_INTO_B = [
  "/a/../b", "./b", "/./b", "/a/./../b/", "/a/%2e%2e/b", "/a/.%2E/b?utm=x", "/../b", "/x/y/../../b", "/b/.", "/b/x/..",
  // A raw `\` is a `/` to the URL parser (http/https), dot segments included.
  "/a\\..\\b", "/a\\../b", "/a/..\\b", "/b\\.", "/a\\%2e%2e\\b",
];

describe("a destination that resolves to its own source through . or ..", () => {
  it("is the same address as the URL parser reads it", () => {
    for (const to of LOOPS_INTO_B) {
      expect(new URL(to, "https://shop.test/b").pathname.replace(/\/$/, "")).toBe("/b");
      expect(isSelfLoop("/b", to), to).toBe(true);
    }
    // With the request's locale in front, as matchRedirect passes the pathname.
    expect(isSelfLoop(`/${L}/b`, "/a/../b")).toBe(true);
  });

  it("is refused on write with the same error as /b → /b", async () => {
    const { redirectInputError, createRedirect } = await import("@/lib/redirects/store");
    expect(redirectInputError("/b", "/b")).toBe(SAME);
    for (const to of LOOPS_INTO_B) expect(redirectInputError("/b", to), to).toBe(SAME);
    expect(await createRedirect("/b", "/a/../b", 301, ACTOR)).toEqual({ ok: false, error: SAME });
    expect(await createRedirect("/b", "./b", 301, ACTOR)).toEqual({ ok: false, error: SAME });
    expect(mocks.prisma.redirect.upsert).not.toHaveBeenCalled();
  });

  it("is refused by the CSV planner, line by line", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    const plan = planRedirectImport(parseRedirectCsv("/b,/a/../b\n/b2,./b2\n").rows, {});
    expect(plan.valid).toEqual([]);
    expect(plan.errors).toEqual([
      { line: 1, reason: SAME },
      { line: 2, reason: SAME },
    ]);
  });

  it("a saved row like that is not served: the address answers by itself", () => {
    for (const to of LOOPS_INTO_B) {
      expect(matchRedirect("/b", rule(to)), to).toBeNull();
      expect(matchRedirect(`/${L}/b`, rule(to)), to).toBeNull();
    }
    expect(matchRedirect(`/${L}/b`, rule("https://shop.test/a/../b"), { origin: "https://shop.test" })).toBeNull();
  });
});

describe("a raw backslash in a destination", () => {
  it("is read as the / a browser follows, with or without a dot segment", async () => {
    const { redirectInputError } = await import("@/lib/redirects/store");
    expect(new URL("/x\\b", "https://shop.test/x/b").pathname).toBe("/x/b");
    expect(isSelfLoop("/x/b", "/x\\b")).toBe(true);
    expect(redirectInputError("/x/b", "/x\\b")).toBe(SAME);
    expect(matchRedirect(`/${L}/x/b`, { "/x/b": { to: "/x\\b", status: 301 } })).toBeNull();
  });

  it("an escaped %5C is a character, not a separator", () => {
    expect(new URL("/x%5Cb", "https://shop.test/x/b").pathname).toBe("/x%5Cb");
    expect(isSelfLoop("/x/b", "/x%5Cb")).toBe(false);
    expect(isSelfLoop("/b", "/a%5C..%5Cb")).toBe(false);
  });

  it("a destination without a leading / keeps its error unless it loops", async () => {
    const { redirectInputError } = await import("@/lib/redirects/store");
    // Served as `/\b`, which a browser reads as another host, not as `/b`.
    expect(redirectInputError("/b", "\\b")).toBe("The destination must start with / or http(s)://");
  });
});

describe("a destination with .. that lands on another page", () => {
  it("is saved as written", async () => {
    const { redirectInputError, createRedirect } = await import("@/lib/redirects/store");
    expect(redirectInputError("/b", "/a/../c")).toBeNull();
    expect(await createRedirect("/b", "/a/../c", 301, ACTOR)).toEqual({ ok: true });
    expect(mocks.prisma.redirect.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { fromPath: "/b", toPath: "/a/../c", statusCode: 301 } }),
    );
    expect(isSelfLoop("/b", "/a/../c")).toBe(false);
    // A segment that only starts with dots is a name, not a dot segment.
    expect(isSelfLoop("/b", "/.b")).toBe(false);
    expect(isSelfLoop("/b", "/...b/../b2")).toBe(false);
    expect(new URL("/b/x/..x", "https://shop.test").pathname).toBe("/b/x/..x");
    expect(isSelfLoop("/b", "/b/x/..x")).toBe(false);
    expect(isSelfLoop("/b", "/b/.x")).toBe(false);
    expect(isSelfLoop("/...", "/...")).toBe(true);
  });

  it("is served as written, behind the reader's locale", () => {
    expect(matchRedirect("/b", rule("/a/../c"))).toEqual({ to: "/a/../c", status: 301 });
    expect(matchRedirect(`/${L}/b`, rule("/a/../c"))).toEqual({ to: `/${L}/a/../c`, status: 301 });
  });

  it("a destination without dot segments is judged exactly as before", async () => {
    const { redirectInputError } = await import("@/lib/redirects/store");
    expect(redirectInputError("/a", "new")).toBe("The destination must start with / or http(s)://");
    expect(redirectInputError("/b", "/c")).toBeNull();
    expect(matchRedirect("/b", rule("/c"))).toEqual({ to: "/c", status: 301 });
  });
});

/**
 * REDIRECT-DOTSEG-LOCALE — the locale rule, the CSV planner's chain check and
 * the Woo CSV judge a relative destination as the address the browser asks
 * for once it has resolved `.`/`..` and a raw `\` (`relativePathOf`), not
 * as it is spelled: `/a/../<locale>/c` is a locale-prefixed destination (it
 * would land on `/<locale>/<locale>/c`), and `/../c` is the source `/c`.
 */
const LOCALE_IN_DEST = "Write the destination without the /da or /en prefix — the redirect keeps the reader's locale.";
/** Destinations a URL parser resolves to `/<L>/c`. */
const INTO_LOCALE = [`/a/../${L}/c`, `/./${L}/c`, `/a\\..\\${L}\\c`, `/a/%2e%2e/${L}/c`, `/x/y/../../${L}/c?utm=x`];

describe("a destination whose dot segments resolve to a locale prefix", () => {
  it("is the locale-prefixed address the browser asks for", () => {
    for (const to of INTO_LOCALE) {
      expect(new URL(to, "https://shop.test/b").pathname, to).toBe(`/${L}/c`);
      expect(relativePathOf(to), to).toBe(`/${L}/c`);
    }
  });

  it("is refused on write with the locale error, like /<locale>/c", async () => {
    const { redirectInputError, createRedirect } = await import("@/lib/redirects/store");
    expect(redirectInputError("/b", `/${L}/c`)).toBe(LOCALE_IN_DEST);
    for (const to of INTO_LOCALE) expect(redirectInputError("/b", to), to).toBe(LOCALE_IN_DEST);
    expect(await createRedirect("/b", `/a/../${L}/c`, 301, ACTOR)).toEqual({ ok: false, error: LOCALE_IN_DEST });
    expect(mocks.prisma.redirect.upsert).not.toHaveBeenCalled();
  });

  it("is refused by the CSV planner with the same error", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    const plan = planRedirectImport(parseRedirectCsv(`/b,/a/../${L}/c\n/b2,/./${L}/c\n`).rows, {});
    expect(plan.valid).toEqual([]);
    expect(plan.errors).toEqual([
      { line: 1, reason: LOCALE_IN_DEST },
      { line: 2, reason: LOCALE_IN_DEST },
    ]);
  });

  it("is refused as a Woo CSV target", () => {
    expect(() =>
      buildWooRedirectCsv(wooSnapshot(), wooRedirectLinks(), { targets: { shop: `/a/../${L}/produkter` } }),
    ).toThrow(/locale prefix/);
  });
});

describe("a destination with .. above the root", () => {
  it("is judged as the source the browser lands on", () => {
    expect(new URL("/../c", "https://shop.test/b").pathname).toBe("/c");
    expect(stripLocaleAndQuery("/../c")).toBe("/c");
    expect(stripLocaleAndQuery(`/../${L}/c/`)).toBe("/c");
  });

  it("chains through a saved /c in the CSV planner, as /c itself does", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    const saved: RedirectMap = { "/c": { to: "/d", status: 301 } };
    const reason = "/c is itself redirected (to /d); chains are not allowed; point directly at the final destination.";
    // `/c//x/..` resolves to `/c//`: the matcher strips trailing slashes before the lookup, so that is `/c`.
    expect(new URL("/c//x/..", "https://shop.test/b").pathname).toBe("/c//");
    expect(matchRedirect("/c//", saved)).toEqual({ to: "/d", status: 301 });
    for (const to of ["/c", "/../c", "/x/../c", "/x\\..\\c", "/c//x/.."]) {
      const plan = planRedirectImport(parseRedirectCsv(`/b,${to}\n`).rows, saved);
      expect(plan.errors, to).toEqual([{ line: 1, reason }]);
    }
    // The other direction: a saved /a → /x/../b makes /b the second hop.
    const upstream = planRedirectImport(parseRedirectCsv("/b,/e\n").rows, { "/a": { to: "/x/../b", status: 301 } });
    expect(upstream.errors[0]?.reason).toMatch(/^\/a already redirects to \/b; chains are not allowed/);
  });

  it("a Woo CSV target spelled with .. is the engine's own address, never a source", () => {
    const r = buildWooRedirectCsv(wooSnapshot(), wooRedirectLinks(), { targets: { shop: "/x/../kasse" } });
    expect(r.skipped).toContainEqual({ path: "/kasse/", kind: "system-page", reason: "engine-serves" });
    expect(r.rows.some((row) => row.from === "/kasse/")).toBe(false);
  });
});

describe("a destination without dot segments or backslashes", () => {
  it("is judged, stored and served byte-identically", async () => {
    const { redirectInputError, createRedirect } = await import("@/lib/redirects/store");
    expect(relativePathOf("/x/y")).toBe("/x/y");
    expect(relativePathOf("/x/y/?q=1#h")).toBe("/x/y");
    expect(stripLocaleAndQuery(`/${L}/x/y`)).toBe("/x/y");
    expect(redirectInputError("/b", "/x/y")).toBeNull();
    expect(await createRedirect("/b", "/x/y", 301, ACTOR)).toEqual({ ok: true });
    expect(mocks.prisma.redirect.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { fromPath: "/b", toPath: "/x/y", statusCode: 301 } }),
    );
    expect(matchRedirect(`/${L}/b`, rule("/x/y"))).toEqual({ to: `/${L}/x/y`, status: 301 });
    // A dotted destination that lands elsewhere is still stored and served as written.
    expect(matchRedirect(`/${L}/b`, rule("/../c"))).toEqual({ to: `/${L}/../c`, status: 301 });
  });
});
