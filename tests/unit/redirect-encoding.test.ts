import { beforeEach, describe, expect, it, vi } from "vitest";

import { brand } from "@/brand.config";
import { isDottedSegment } from "@/lib/urls";
import {
  canonicalSourcePath,
  LOCALE_RE,
  isSelfLoop,
  matchRedirect,
  normalizeFromPath,
  stripLocaleAndQuery,
  type RedirectMap,
} from "@/lib/redirects/match";

/**
 * REDIRECT-ENCODING — a redirect source with æ/ø/å (or any percent-escape)
 * matches however it is written. WordPress stores a Danish slug with
 * lower-case hex (`/l%c3%a5ger/`), a browser sends upper-case hex, a merchant
 * types `/låger`: one source, one spelling (`canonicalSourcePath`), on the
 * write side and the read side.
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
  mocks.prisma.redirect.upsert.mockReset().mockImplementation((args: unknown) => ({ upsert: args }));
  mocks.prisma.redirect.deleteMany.mockReset().mockImplementation((args: unknown) => ({ deleteMany: args }));
  mocks.prisma.$transaction.mockReset().mockResolvedValue([]);
});

const L: string = brand.defaultLocale;
const RULE = { to: "/ny", status: 301 };
/** The pathname a browser sends for `address`, exactly as `req.nextUrl.pathname` holds it. */
const sent = (address: string) => new URL(address, "https://shop.test").pathname;
const hit = (pathname: string, map: RedirectMap, trailingSlash = false) =>
  matchRedirect(pathname, map, { trailingSlash });

describe("matchRedirect across spellings of one source", () => {
  it("a source typed as Unicode answers the encoded request, either hex case, with a locale and a slash", () => {
    const map = { "/om-børn": RULE };
    expect(sent("/om-børn")).toBe("/om-b%C3%B8rn");
    for (const pathname of ["/om-b%C3%B8rn", "/om-b%c3%b8rn", `/${L}/om-b%C3%B8rn`]) {
      expect(hit(pathname, map), pathname).not.toBeNull();
    }
    expect(hit(`/${L}/om-b%C3%B8rn`, map)).toEqual({ to: `/${L}/ny`, status: 301 });
    expect(hit("/om-b%C3%B8rn/", map, true)).toEqual({ to: "/ny/", status: 301 });
    expect(hit(`/${L}/om-b%c3%b8rn/`, map, true)).toEqual({ to: `/${L}/ny/`, status: 301 });
  });

  it("a source saved as WordPress writes it (lower-case hex) answers upper-case hex and raw Unicode", () => {
    const map = { "/l%c3%a5ger": RULE };
    expect(hit("/l%C3%A5ger", map)).toEqual(RULE);
    expect(hit(sent("/låger"), map)).toEqual(RULE);
    expect(hit("/låger", map)).toEqual(RULE);
  });

  it("a source saved in upper-case hex answers lower-case hex", () => {
    expect(hit("/l%c3%a5ger", { "/l%C3%A5ger": RULE })).toEqual(RULE);
  });

  it("B132: NFD and NFC are two sources, as on main and as a route reads them (no Unicode normalisation)", () => {
    const nfd = "/köb"; // o + combining diaeresis
    const nfc = "/köb";
    expect(nfd).not.toBe(nfc);
    expect(normalizeFromPath(nfd)).not.toBe(normalizeFromPath(nfc));
    expect(canonicalSourcePath(sent(nfd))).toBe(nfd);
    expect(canonicalSourcePath(sent(nfc))).toBe(nfc);
    // One form never answers the other's request (main: exact keys, so no hit either).
    for (const [request, key] of [[nfc, nfd], [nfd, nfc]]) {
      expect(hit(sent(request), { [key]: RULE }), `${request} <- ${key}`).toBeNull();
      expect(hit(sent(request), { [sent(key)]: RULE }), `${request} <- ${sent(key)}`).toBeNull();
    }
    // Each form still answers its own request in every spelling of it: no new miss compared with main.
    for (const form of [nfd, nfc]) {
      for (const key of [form, sent(form), sent(form).toLowerCase()]) {
        for (const request of [sent(form), sent(form).toLowerCase(), `/${L}${sent(form)}`]) {
          expect(hit(request, { [key]: RULE }), `${request} <- ${key}`).toEqual(
            request.startsWith(`/${L}/`) ? { to: `/${L}/ny`, status: 301 } : RULE,
          );
        }
      }
    }
  });

  it("an encoded /, ?, # or % never becomes structure", () => {
    expect(hit("/a/b", { "/a%2Fb": RULE })).toBeNull();
    expect(hit("/a%2Fb", { "/a/b": RULE })).toBeNull();
    expect(hit("/a%2fb", { "/a%2Fb": RULE })).toEqual(RULE);
    expect(canonicalSourcePath("/a%2fb%3f%23x")).toBe("/a%2Fb%3F%23x");
    // `%25` stays an escape, so a double-encoded `ø` is not `ø`.
    expect(canonicalSourcePath("/x%25C3%25B8")).toBe("/x%25C3%25B8");
    expect(hit("/x%25C3%25B8", { "/xø": RULE })).toBeNull();
    expect(canonicalSourcePath("/a%5Cb")).toBe("/a%5Cb");
  });

  it("a malformed escape never throws, keeps its segment's escapes as written and still matches exactly", () => {
    for (const path of ["/50%-off", "/%zz", "/%", "/a%c3", "/%00", "/x%c3%28", `/${"%c3%b8".repeat(5000)}`, "/\ud800"]) {
      expect(() => canonicalSourcePath(path), path).not.toThrow();
      expect(() => hit(path, { "/other-ø": RULE }), path).not.toThrow();
    }
    expect(canonicalSourcePath("/50%-off/k%c3%b8b")).toBe("/50%-off/køb");
    expect(canonicalSourcePath("/%zz%c3%b8")).toBe("/%zz%c3%b8");
    expect(hit("/50%-off", { "/50%-off": RULE })).toEqual(RULE);
    // Not UTF-8 (Latin-1 `ø`): one spelling of the bytes, upper-case hex.
    expect(canonicalSourcePath("/k%f8b")).toBe("/k%F8b");
    expect(canonicalSourcePath("/%00")).toBe("/%00");
  });

  it("whitespace stays encoded, so the trim can never eat a decoded character", () => {
    expect(canonicalSourcePath("/vores%20historie")).toBe("/vores%20historie");
    expect(canonicalSourcePath("/vores historie")).toBe("/vores%20historie");
    expect(canonicalSourcePath("/vores historie-%c3%b8")).toBe("/vores%20historie-ø");
    expect(hit(sent("/vores historie-ø"), { "/vores historie-%c3%b8": RULE })).toEqual(RULE);
    expect(normalizeFromPath("/a%20")).toBe("/a%20");
    expect(normalizeFromPath(normalizeFromPath("/a%C2%A0"))).toBe("/a%C2%A0");
    expect(canonicalSourcePath("/%EF%BB%BFa")).toBe("/%EF%BB%BFa");
  });

  it("is idempotent", () => {
    for (const path of [
      "/om-b%C3%B8rn", "/l%c3%a5ger/", "/a%2fb", "/x%25C3%25B8", "/50%-off", "/k%f8b", "/vores historie",
      "/köb", "/%E2%82%AC%2F%C3%A6", "/a%c3", "/%F0%9F%8D%95-pizza", "/gammel",
    ]) {
      const once = normalizeFromPath(path);
      expect(normalizeFromPath(once), path).toBe(once);
      expect(canonicalSourcePath(canonicalSourcePath(path)), path).toBe(canonicalSourcePath(path));
    }
  });

  it("leaves an ASCII path exactly as it is, case included", () => {
    for (const path of ["/gammel", "/Gammel", "/a/b-c_d", "/da/x", "/"]) {
      expect(canonicalSourcePath(path)).toBe(path);
      expect(normalizeFromPath(path)).toBe(path);
    }
    expect(hit("/gammel", { "/Gammel": RULE })).toBeNull();
    expect(canonicalSourcePath("/%41bc")).toBe("/Abc");
  });

  it("a legacy escaped-ASCII source is hit by the plain request (REDIRECT-ENCODING-c)", () => {
    expect(hit("/abc", { "/%61bc": RULE })).toEqual(RULE);
    expect(hit(`/${L}/abc`, { "/%61bc": RULE })).toEqual({ to: `/${L}/ny`, status: 301 });
    expect(hit("/%61bc", { "/abc": RULE })).toEqual(RULE);
  });

  it("two stored spellings of one source: the canonical one wins, else the smallest key in sort order — for every spelling", () => {
    const A = { to: "/a", status: 301 };
    const B = { to: "/b", status: 301 };
    for (const request of ["/l%C3%A5ger", "/l%c3%a5ger", sent("/låger"), "/låger"]) {
      expect(hit(request, { "/l%c3%a5ger": A, "/låger": B }), request).toEqual(B);
      expect(hit(request, { "/låger": B, "/l%c3%a5ger": A }), request).toEqual(B);
      // Neither canonical: "/l%C3%A5ger" sorts before "/l%c3%a5ger", whatever the insertion order.
      expect(hit(request, { "/l%c3%a5ger": A, "/l%C3%A5ger": B }), request).toEqual(B);
      expect(hit(request, { "/l%C3%A5ger": B, "/l%c3%a5ger": A }), request).toEqual(B);
    }
  });

  it("builds the canonical map once per map object", () => {
    let reads = 0;
    const map = new Proxy({ "/om-børn": RULE, "/gammel": RULE } as RedirectMap, {
      ownKeys(target) {
        reads++;
        return Reflect.ownKeys(target);
      },
    });
    for (let i = 0; i < 5; i++) {
      expect(hit("/om-b%C3%B8rn", map)).toEqual(RULE);
      expect(hit(`/${L}/gammel`, map)).toEqual({ to: `/${L}/ny`, status: 301 });
      expect(hit("/findes-ikke-%C3%B8", map)).toBeNull();
    }
    expect(reads).toBe(1);
    // Another map object (load.ts loads a fresh one after 60 s) gets its own.
    const next = new Proxy({ "/om-børn": { to: "/nyere", status: 301 } } as RedirectMap, {
      ownKeys(target) {
        reads++;
        return Reflect.ownKeys(target);
      },
    });
    expect(hit("/om-b%C3%B8rn", next)).toEqual({ to: "/nyere", status: 301 });
    expect(reads).toBe(2);
  });

  it("an ASCII request without % gets exactly the result main gave", () => {
    // main's matcher (673c1e19 lib/redirects/match.ts), verbatim: exact keys, locale-stripped first, then the raw path.
    const strip = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") || "/" : p);
    const withSlash = (path: string) => {
      const cut = path.search(/[?#]/);
      const pathname = cut === -1 ? path : path.slice(0, cut);
      const rest = cut === -1 ? "" : path.slice(cut);
      if (pathname.endsWith("/")) return path;
      const last = pathname.slice(pathname.lastIndexOf("/") + 1);
      if (last === "" || isDottedSegment(last)) return path;
      return `${pathname}/${rest}`;
    };
    const onMain = (pathname: string, map: RedirectMap, trailingSlash: boolean) => {
      const m = pathname.match(LOCALE_RE);
      const locale = m ? m[0] : "";
      const base = locale ? pathname.slice(locale.length) || "/" : pathname;
      const rule = map[strip(base)] ?? map[strip(pathname)];
      if (!rule) return null;
      let to = rule.to;
      if (!/^https?:\/\//i.test(to)) {
        const path = to.startsWith("/") ? to : `/${to}`;
        to = `${locale}${trailingSlash ? withSlash(path) : path}`;
      }
      return { to, status: rule.status === 302 ? 302 : 301 };
    };
    const map: RedirectMap = {
      "/gammel": { to: "/ny", status: 301 },
      "/Gammel": { to: "https://other.test/x", status: 302 },
      "/a/b": { to: "/c?x=1", status: 301 },
      [`/${L}/legacy`]: { to: "/ny", status: 301 },
      // One base saved with and without the locale: main reads the locale-stripped key first.
      "/both": { to: "/from-base", status: 301 },
      [`/${L}/both`]: { to: "/from-raw", status: 302 },
      "/om-børn": { to: "/born", status: 301 },
      "/feed.xml": { to: "/blog/feed.xml", status: 301 },
    };
    expect(matchRedirect(`/${L}/both`, map)).toEqual({ to: `/${L}/from-base`, status: 301 });
    for (const trailingSlash of [false, true]) {
      for (const base of ["/gammel", "/Gammel", "/a/b", "/legacy", "/both", "/om-born", "/feed.xml", "/findes-ikke", "/"]) {
        for (const pathname of [base, `/${L}${base === "/" ? "" : base}`, `/${L}${base}`, `/xx${base}`, `${base}/`]) {
          expect(matchRedirect(pathname, map, { trailingSlash }), `${pathname} ${trailingSlash}`).toEqual(
            onMain(pathname, map, trailingSlash),
          );
        }
      }
    }
  });
});

describe("the write side stores and compares one spelling", () => {
  it("normalizeFromPath and stripLocaleAndQuery give the canonical form", () => {
    expect(normalizeFromPath("om-b%c3%b8rn/")).toBe("/om-børn");
    expect(normalizeFromPath("/om-b%C3%B8rn")).toBe("/om-børn");
    expect(stripLocaleAndQuery(`/${L}/om-b%C3%B8rn/?x=1`)).toBe("/om-børn");
  });

  it("redirectInputError refuses the same page in another spelling", async () => {
    const { redirectInputError } = await import("@/lib/redirects/store");
    const same = "Source and destination must not be the same.";
    expect(redirectInputError("/om-børn", "/om-b%C3%B8rn")).toBe(same);
    expect(redirectInputError("/om-b%c3%b8rn", "/om-børn/")).toBe(same);
    expect(redirectInputError("/om-børn", "/om-os")).toBeNull();
  });

  it("the CSV planner: two spellings of a source are a duplicate, a legacy-spelled saved row is replaced", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    const { rows } = parseRedirectCsv("from,to\n/om-børn,/a\n/om-b%C3%B8rn,/b\n/l%C3%A5ger,/c\n");
    const plan = planRedirectImport(rows, { "/l%c3%a5ger": { to: "/old", status: 301 } });
    expect(plan.errors).toEqual([{ line: 3, reason: "Duplicate source path /om-børn (also on line 2)." }]);
    expect(plan.valid.map((v) => [v.fromPath, v.replaces])).toEqual([
      ["/om-børn", false],
      ["/låger", true],
    ]);
  });

  it("the CSV planner sees a chain through a saved source in another spelling", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    const { rows } = parseRedirectCsv("/gammel,/l%C3%A5ger\n");
    const plan = planRedirectImport(rows, { "/l%c3%a5ger": { to: "/ny", status: 301 } });
    expect(plan.valid).toEqual([]);
    expect(plan.errors[0].reason).toMatch(/is itself redirected/);
  });

  it("an import replaces the saved row in another spelling, in the same transaction", async () => {
    mocks.prisma.redirect.findMany.mockResolvedValue([
      { fromPath: "/l%c3%a5ger", toPath: "/old", statusCode: 301 },
      { fromPath: "/gammel", toPath: "/x", statusCode: 301 },
    ]);
    const { importRedirects } = await import("@/lib/redirects/import");
    const r = await importRedirects("/låger,/ny\n", "user:test", { dryRun: false });
    expect(r).toMatchObject({ imported: 1, skipped: 0 });
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.$transaction.mock.calls[0][0]).toEqual([
      { deleteMany: { where: { fromPath: { in: ["/l%c3%a5ger"] } } } },
      {
        upsert: {
          where: { fromPath: "/låger" },
          update: { toPath: "/ny", statusCode: 301 },
          create: { fromPath: "/låger", toPath: "/ny", statusCode: 301 },
        },
      },
    ]);
  });

  it("createRedirect stores the canonical spelling and replaces a saved row in another spelling", async () => {
    mocks.prisma.redirect.findMany.mockResolvedValue([{ fromPath: "/l%c3%a5ger" }, { fromPath: "/gammel" }]);
    const { createRedirect } = await import("@/lib/redirects/store");
    expect(await createRedirect("/l%C3%A5ger/", "/ny", 301, "user:test")).toEqual({ ok: true });
    expect(mocks.prisma.$transaction.mock.calls[0][0]).toEqual([
      { deleteMany: { where: { fromPath: { in: ["/l%c3%a5ger"] } } } },
      {
        upsert: {
          where: { fromPath: "/låger" },
          update: { toPath: "/ny", statusCode: 301 },
          create: { fromPath: "/låger", toPath: "/ny", statusCode: 301 },
        },
      },
    ]);
  });

  it("createRedirect with no other spelling saved is the plain upsert it always was", async () => {
    mocks.prisma.redirect.findMany.mockResolvedValue([{ fromPath: "/gammel" }]);
    const { createRedirect } = await import("@/lib/redirects/store");
    expect(await createRedirect("/ny-side", "/ny", 302, "user:test")).toEqual({ ok: true });
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
    expect(mocks.prisma.redirect.deleteMany).not.toHaveBeenCalled();
    expect(mocks.prisma.redirect.upsert).toHaveBeenCalledWith({
      where: { fromPath: "/ny-side" },
      update: { toPath: "/ny", statusCode: 302 },
      create: { fromPath: "/ny-side", toPath: "/ny", statusCode: 302 },
    });
  });
});

describe("self-loops: one shared predicate, inactive everywhere", () => {
  it("isSelfLoop reads both sides as the matcher does", () => {
    expect(isSelfLoop("/l%c3%a5ger", "/låger")).toBe(true);
    expect(isSelfLoop(`/${L}/l%C3%A5ger/`, "/l%c3%a5ger?utm=x#top")).toBe(true);
    expect(isSelfLoop("/låger", `/${L}/l%C3%A5ger`)).toBe(true);
    expect(isSelfLoop("/låger", "/lager")).toBe(false);
    expect(isSelfLoop("/låger", "https://shop.test/l%C3%A5ger")).toBe(false); // no origin known: another site, for all it knows
    expect(isSelfLoop("/låger", "https://shop.test/l%C3%A5ger", "https://shop.test")).toBe(true);
    expect(isSelfLoop("/låger", "https://shop.test.evil/låger", "https://shop.test")).toBe(false);
    expect(isSelfLoop("/a%2Fb", "/a/b")).toBe(false);
    expect(() => isSelfLoop("/x", "https://[bad", "https://shop.test")).not.toThrow();
  });

  it("R1: a legacy row between two spellings of one page answers no spelling with a redirect", () => {
    // What the Woo plan could emit before sources had one spelling.
    for (const to of ["/låger", "/l%C3%A5ger", "/låger?utm=x#top"]) {
      const map = { "/l%c3%a5ger": { to, status: 301 } };
      for (const pathname of ["/l%c3%a5ger", "/l%C3%A5ger", sent("/låger"), `/${L}${sent("/låger")}`]) {
        expect(hit(pathname, map), `${pathname} → ${to}`).toBeNull();
      }
      expect(hit(sent("/låger/"), map, true), to).toBeNull();
    }
    // A redirect to another page still redirects, from every spelling.
    expect(hit("/l%c3%a5ger", { "/l%c3%a5ger": RULE })).toEqual(RULE);
  });

  it("R2: an absolute destination on the request's own origin is a self-loop like a relative one", () => {
    const map = { "/l%c3%a5ger": { to: "https://shop.test/låger", status: 301 } };
    const own = (pathname: string, trailingSlash = false) =>
      matchRedirect(pathname, map, { trailingSlash, origin: "https://shop.test" });
    for (const pathname of ["/l%c3%a5ger", "/l%C3%A5ger", `/${L}${sent("/låger")}`]) expect(own(pathname), pathname).toBeNull();
    expect(own(sent("/låger/"), true)).toBeNull();
    // Another origin is another site, and the origin is compared as a URL origin, not a string prefix.
    expect(matchRedirect("/l%C3%A5ger", map, { origin: "https://other.test" })).toEqual(map["/l%c3%a5ger"]);
    const lookalike = { "/l%c3%a5ger": { to: "https://shop.test.evil/låger", status: 301 } };
    expect(matchRedirect("/l%C3%A5ger", lookalike, { origin: "https://shop.test" })).toEqual(lookalike["/l%c3%a5ger"]);
  });

  it("R3: a re-saved source redirects past a legacy row, and the address it lands on answers by itself", () => {
    const map: RedirectMap = {
      "/gammel-ø": { to: "/l%C3%A5ger", status: 301 },
      "/l%c3%a5ger": { to: "/låger", status: 301 },
    };
    expect(hit(sent("/gammel-ø"), map)).toEqual({ to: "/l%C3%A5ger", status: 301 });
    expect(hit("/gammel-%c3%b8", map)).toEqual({ to: "/l%C3%A5ger", status: 301 });
    expect(hit(`/${L}${sent("/gammel-ø")}`, map)).toEqual({ to: `/${L}/l%C3%A5ger`, status: 301 });
    expect(hit(sent("/gammel-ø/"), map, true)).toEqual({ to: "/l%C3%A5ger/", status: 301 });
    expect(hit("/l%C3%A5ger", map)).toBeNull();
    expect(hit(`/${L}/l%C3%A5ger`, map)).toBeNull();
    // The same with the legacy row pasted as an absolute URL on the request's own origin.
    const absolute: RedirectMap = { ...map, "/l%c3%a5ger": { to: "https://shop.test/låger", status: 301 } };
    const own = (pathname: string) => matchRedirect(pathname, absolute, { origin: "https://shop.test" });
    expect(own(sent("/gammel-ø"))).toEqual({ to: "/l%C3%A5ger", status: 301 });
    expect(own("/l%C3%A5ger")).toBeNull();
  });

  it("triad R1: NFD → NFC is a repair, not a self-loop — a route does not normalise Unicode", () => {
    // `app/[locale]/product/[slug]/page.tsx` decodes the slug and looks it up
    // exactly, so the NFD address does not find a product saved as NFC `köb`.
    const nfd = "/product/ko%CC%88b";
    const map = { [nfd]: { to: "/product/k%C3%B6b", status: 301 } };
    expect(isSelfLoop(nfd, "/product/k%C3%B6b")).toBe(false);
    expect(hit(nfd, map)).toEqual({ to: "/product/k%C3%B6b", status: 301 });
    expect(hit(`/${L}${nfd}`, map)).toEqual({ to: `/${L}/product/k%C3%B6b`, status: 301 });
    // The NFC address it lands on is the destination itself: it answers, no loop.
    expect(hit("/product/k%C3%B6b", map)).toBeNull();
  });

  it("B132: an NFD -> NFC repair is saved, served in one 301 and not a self-loop; the CSV planner judges it as on main", async () => {
    const nfd = "/product/ko%CC%88b";
    const nfc = "/product/k%C3%B6b";
    expect(normalizeFromPath(nfd)).toBe("/product/köb");
    // The store and the CSV accept the repair, as main did; the NFC spelling of the destination is still refused.
    mocks.prisma.redirect.findMany.mockResolvedValue([]);
    const { createRedirect } = await import("@/lib/redirects/store");
    expect(await createRedirect(nfd, nfc, 301, "user:test")).toEqual({ ok: true });
    expect(mocks.prisma.redirect.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { fromPath: "/product/köb" } }),
    );
    expect(await createRedirect("/product/köb", nfc, 301, "user:test")).toEqual({
      ok: false,
      error: "Source and destination must not be the same.",
    });
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    expect(planRedirectImport(parseRedirectCsv(`${nfd},${nfc}\n`).rows, {}).errors).toEqual([]);
    // Saved under its key, the repair redirects the NFD address (any hex case, any locale) once:
    // the NFC address it lands on has no rule, so it answers.
    const stored = { [normalizeFromPath(nfd)]: { to: nfc, status: 301 } };
    for (const request of [nfd, nfd.toLowerCase()]) expect(hit(request, stored)).toEqual({ to: nfc, status: 301 });
    expect(hit(`/${L}${nfd}`, stored)).toEqual({ to: `/${L}${nfc}`, status: 301 });
    expect(hit(nfc, stored)).toBeNull();
    expect(hit(`/${L}${nfc}`, stored)).toBeNull();
    // Codex R3 case 1: with `/old -> NFC` saved, the repair into that same NFC address is no chain (main accepted it).
    const repair = planRedirectImport(parseRedirectCsv(`${nfd},${nfc}\n`).rows, { "/old": { to: nfc, status: 301 } });
    expect(repair.errors).toEqual([]);
    expect(repair.valid.map((v) => v.fromPath)).toEqual(["/product/köb"]);
    // Codex R3 case 2: a row into the NFD address is a chain through a saved repair, however that repair
    // was saved (its key, as written, or with a legacy locale prefix); into the NFC address it is not.
    for (const saved of [stored, { [nfd]: { to: nfc, status: 301 } }, { [`/${L}${nfd}`]: { to: nfc, status: 301 } }]) {
      const chain = planRedirectImport(parseRedirectCsv(`/old,${nfd}\n`).rows, saved);
      expect(chain.valid, JSON.stringify(saved)).toEqual([]);
      expect(chain.errors[0].reason).toMatch(/is itself redirected/);
      expect(planRedirectImport(parseRedirectCsv(`/old,${nfc}\n`).rows, saved).errors).toEqual([]);
    }
    expect(planRedirectImport(parseRedirectCsv(`${nfd},${nfc}\n/old,${nfd}\n`).rows, {}).errors).toEqual([
      { line: 2, reason: `/product/köb is itself redirected (to ${nfc}); chains are not allowed; point directly at the final destination.` },
    ]);
    expect(planRedirectImport(parseRedirectCsv(`${nfd},${nfc}\n/old,${nfc}\n`).rows, {}).errors).toEqual([]);
  });

  const OTHER = brand.locales.find((l) => l !== L);
  it.skipIf(!OTHER)("triad R1: an absolute destination in another locale is that locale's page, not a self-loop", () => {
    const own = { origin: "https://shop.test" };
    const to = `https://shop.test/${OTHER}/old`;
    // A legacy prefixed source (saved before RED3), and one a merchant can save today.
    const legacy = { [`/${L}/old`]: { to, status: 301 } };
    expect(matchRedirect(`/${L}/old`, legacy, own)).toEqual({ to, status: 301 });
    const plain = { "/old": { to, status: 301 } };
    expect(matchRedirect(`/${L}/old`, plain, own)).toEqual({ to, status: 301 });
    expect(matchRedirect("/old", plain, own)).toEqual({ to, status: 301 });
    // That locale's own address is the destination itself: it answers, no loop.
    expect(matchRedirect(`/${OTHER}/old`, plain, own)).toBeNull();
    // A destination without a locale is every locale's address: still a self-loop.
    expect(matchRedirect(`/${L}/old`, { "/old": { to: "https://shop.test/old", status: 301 } }, own)).toBeNull();
  });

  it("the store refuses a self-loop in any spelling, with the matcher's predicate", async () => {
    const { redirectInputError } = await import("@/lib/redirects/store");
    const same = "Source and destination must not be the same.";
    expect(redirectInputError(normalizeFromPath("/l%c3%a5ger"), "/l%C3%A5ger?utm=x")).toBe(same);
    expect(redirectInputError(normalizeFromPath("/l%c3%a5ger"), "/lager")).toBeNull();
  });

  it("R5: the CSV planner does not count a saved self-loop row as a source, but replaces it", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    const legacy = { "/l%c3%a5ger": { to: "/låger", status: 301 } };
    const into = planRedirectImport(parseRedirectCsv("/old,/låger\n").rows, legacy);
    expect(into.errors).toEqual([]);
    expect(into.valid.map((v) => [v.fromPath, v.toPath, v.replaces])).toEqual([["/old", "/låger", false]]);
    // A row for that source in the file replaces the legacy row.
    const resaved = planRedirectImport(parseRedirectCsv("/låger,/ny\n").rows, legacy);
    expect(resaved.errors).toEqual([]);
    expect(resaved.valid.map((v) => [v.fromPath, v.replaces])).toEqual([["/låger", true]]);
    // A real chain into an ACTIVE row in another spelling is still refused.
    const chain = planRedirectImport(parseRedirectCsv("/old,/låger\n").rows, { "/l%c3%a5ger": { to: "/ny", status: 301 } });
    expect(chain.valid).toEqual([]);
    expect(chain.errors[0].reason).toMatch(/is itself redirected/);
  });

  it("R5: a saved self-loop still stops the chain lookup, as the matcher stops at it (no fall-back to a locale-prefixed row)", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    // `/x → /x?ref=1` serves nothing (a self-loop), but the matcher finds it first and
    // never reads the `/${L}/x` row behind it — so `/y → /x` is no chain into `/z`.
    const saved: RedirectMap = { "/x": { to: "/x?ref=1", status: 301 }, [`/${L}/x`]: { to: "/z", status: 301 } };
    expect(hit(`/${L}/x`, saved)).toBeNull();
    expect(hit("/x", saved)).toBeNull();
    const plan = planRedirectImport(parseRedirectCsv("/y,/x\n").rows, saved);
    expect(plan.errors).toEqual([]);
    expect(plan.valid.map((v) => [v.fromPath, v.toPath, v.replaces])).toEqual([["/y", "/x", false]]);
  });

  it("R2: chains across spellings are refused at write time, in both directions", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    // A saved row lands on a source in the file, written in another spelling.
    const upstream = planRedirectImport(parseRedirectCsv("/låger,/ny\n").rows, { "/gammel": { to: "/l%C3%A5ger", status: 301 } });
    expect(upstream.valid).toEqual([]);
    expect(upstream.errors[0].reason).toMatch(/\/gammel already redirects to \/låger/);
    // A loop across spellings inside the file.
    const loop = planRedirectImport(parseRedirectCsv("/låger,/x\n/x,/l%c3%a5ger\n").rows, {});
    expect(loop.valid).toEqual([]);
    expect(loop.errors.map((e) => e.reason)).toEqual([
      "Redirect loop: /låger → /x → /låger.",
      "Redirect loop: /x → /låger → /x.",
    ]);
  });

  it("the CSV planner sees the spelling the matcher serves, and only that one", async () => {
    const { parseRedirectCsv, planRedirectImport } = await import("@/lib/redirects/import");
    // Two saved spellings: `/låger` is canonical and wins; `/l%C3%A5ger → /x` is never served.
    const saved = { "/l%C3%A5ger": { to: "/x", status: 301 }, "/låger": { to: "/y", status: 301 } };
    expect(hit("/l%C3%A5ger", saved)).toEqual({ to: "/y", status: 301 });
    const intoY = planRedirectImport(parseRedirectCsv("/y,/z\n").rows, saved);
    expect(intoY.valid).toEqual([]);
    expect(intoY.errors[0].reason).toMatch(/\/låger already redirects to \/y/);
    expect(planRedirectImport(parseRedirectCsv("/x,/z\n").rows, saved).errors).toEqual([]);
    // A row in the file for that source replaces both spellings, so the chain check lets it go.
    const fixed = planRedirectImport(parseRedirectCsv("/låger,/z\n/y,/z\n").rows, saved);
    expect(fixed.errors).toEqual([]);
    expect(fixed.valid.map((v) => v.fromPath)).toEqual(["/låger", "/y"]);
  });
});
