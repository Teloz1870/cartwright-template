import { afterEach, describe, expect, it, vi } from "vitest";
// The real request/response classes (as in url-page-post-b.test.ts):
// next-intl's middleware runs for real behind proxy.ts below.
import { NextRequest } from "next/dist/server/web/spec-extension/request";
import { NextResponse } from "next/dist/server/web/spec-extension/response";

/**
 * URL-PAGE-POST-c — a published blog post whose `permalink` is set answers at
 * that address while the blog is on (the proxy rewrites it to
 * `/<locale>/blog/<slug>`), and the sitemap names that same address through
 * one rule (`servedContentPermalinks` + `postHref`). A draft, a post that
 * shares its permalink with a product, a category or a page, and every post
 * with the blog off are not served there. With no post permalink (every shop
 * today) or the option off, nothing changes. The page's canonical, JSON-LD,
 * index links and RSS are pinned in url-page-post-c-render.test.tsx.
 *
 * The fake database applies the `where` the code sends, so a dropped filter
 * shows up as a served draft, not as a different query object.
 */

type Row = { slug: string; permalink: string | null; status?: string; deletedAt?: Date | null };
const rows = vi.hoisted(() => ({
  posts: [] as Row[],
  pages: [] as Row[],
  categories: [] as Row[],
  products: [] as Row[],
  /** BrandingSettings.featureOverridesJson; `undefined` = no row. */
  overrides: undefined as string | null | undefined,
  postReads: 0,
  postError: null as Error | null,
}));

type Where = { permalink?: { not: null }; status?: string; deletedAt?: null };
function applyWhere(list: Row[], where: Where = {}): Row[] {
  return list.filter((row) =>
    Object.entries(where).every(([key, wanted]) => {
      const value = row[key as keyof Row];
      if (key === "permalink") return value !== null && value !== undefined;
      return value === wanted;
    }),
  );
}
const pick = (list: Row[]) => list.map(({ slug, permalink }) => ({ slug, permalink }));
const UPDATED = new Date("2026-11-03T00:00:00Z");

function fakePrisma() {
  return {
    brandingSettings: {
      findUnique: async () => (rows.overrides === undefined ? null : { featureOverridesJson: rows.overrides }),
    },
    category: { findMany: async (q: { where?: Where } = {}) => pick(applyWhere(rows.categories, q.where)) },
    product: {
      findMany: async (q: { where?: Where } = {}) =>
        applyWhere(rows.products, q.where).map((r) => ({ ...pick([r])[0], createdAt: new Date("2026-11-01T00:00:00Z") })),
    },
    page: { findMany: async (q: { where?: Where } = {}) => pick(applyWhere(rows.pages, q.where)) },
    post: {
      findMany: async (q: { where?: Where } = {}) => {
        rows.postReads++;
        if (rows.postError) throw rows.postError;
        return applyWhere(rows.posts, q.where).map((r) => ({ ...pick([r])[0], updatedAt: UPDATED }));
      },
    },
    redirect: { findMany: async () => [] },
  };
}

function fixture(): void {
  rows.posts = [
    { slug: "forarsrengoring", status: "published", permalink: "/2024/04/forarsrengoring/" },
    // Stored non-ASCII, asked for percent-encoded.
    { slug: "aebletid", status: "published", permalink: "/æbletid/" },
    // Slugs the rewrite has to encode (space, æ, %): an importer is not held to [a-z0-9-].
    { slug: "æble og pære", status: "published", permalink: "/frugt/" },
    { slug: "100%-hegn", status: "published", permalink: "/hundrede/" },
    // A draft has no public page; its old address is not served.
    { slug: "udkast", status: "draft", permalink: "/kladde/" },
    // Collisions: the product, the category and the page each win.
    { slug: "type-1-nyhed", status: "published", permalink: "/hegn/type-1/" },
    { slug: "komposit-nyhed", status: "published", permalink: "/hegn/komposithegn" },
    { slug: "levering-nyhed", status: "published", permalink: "/levering-og-fragt" },
    { slug: "uden", status: "published", permalink: null },
  ];
  rows.pages = [{ slug: "levering", status: "published", permalink: "/levering-og-fragt/" }];
  rows.categories = [{ slug: "komposit", permalink: "/hegn/komposithegn/" }];
  rows.products = [{ slug: "type-1", permalink: "/hegn/type-1", status: "active", deletedAt: null }];
  // The blog is a runtime flag: on through the BrandingSettings override, as /admin/features writes it.
  rows.overrides = JSON.stringify({ blog: true });
}

const MODS = ["@/lib/db", "@/brand.config", "@/lib/brand", "@/lib/public-pages", "next/server", "next-auth", "@/lib/auth.config"];

afterEach(() => {
  for (const mod of MODS) vi.doUnmock(mod);
  rows.posts = [];
  rows.pages = [];
  rows.categories = [];
  rows.products = [];
  rows.overrides = undefined;
  rows.postReads = 0;
  rows.postError = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetModules();
});

const ORIGIN = "https://shop.example";

/** brand.config with these URL options, locales da + en and the blog's config default; the database is the fake above. */
async function setup(urls: Record<string, unknown>, blogDefault = false) {
  vi.resetModules();
  const actual = await vi.importActual<typeof import("@/brand.config")>("@/brand.config");
  vi.doMock("@/brand.config", () => ({
    ...actual,
    brand: {
      ...actual.brand,
      locales: ["da", "en"],
      defaultLocale: "da",
      urls,
      features: { ...actual.brand.features, blog: blogDefault },
    },
  }));
  vi.doMock("@/lib/db", () => ({ prisma: fakePrisma() }));
}

describe("the map: published posts join it while the blog is on; everything else wins a shared key", () => {
  it("reads published posts with their stored spelling; a post that loses is logged", async () => {
    fixture();
    await setup({ permalinks: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { readPermalinkMap, servedContentPermalinks, servedPagePermalinks } = await import("@/lib/permalinks/resolve-request");
    const map = await readPermalinkMap();
    expect({ ...map }).toEqual({
      "/2024/04/forarsrengoring": { kind: "post", slug: "forarsrengoring", permalink: "/2024/04/forarsrengoring/" },
      "/æbletid": { kind: "post", slug: "aebletid", permalink: "/æbletid/" },
      "/frugt": { kind: "post", slug: "æble og pære", permalink: "/frugt/" },
      "/hundrede": { kind: "post", slug: "100%-hegn", permalink: "/hundrede/" },
      "/levering-og-fragt": { kind: "page", slug: "levering", permalink: "/levering-og-fragt/" },
      "/hegn/komposithegn": { kind: "category", slug: "komposit" },
      "/hegn/type-1": { kind: "product", slug: "type-1" },
    });
    expect([...servedContentPermalinks(map, "post")]).toEqual([
      ["forarsrengoring", "/2024/04/forarsrengoring/"],
      ["aebletid", "/æbletid/"],
      ["æble og pære", "/frugt/"],
      ["100%-hegn", "/hundrede/"],
    ]);
    // The page rule is unchanged: a post never shows up as a page.
    expect([...servedPagePermalinks(map)]).toEqual([["levering", "/levering-og-fragt/"]]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      '[permalinks] post "levering-nyhed" is not served at /levering-og-fragt: the page "levering" holds it too and wins.',
      '[permalinks] post "type-1-nyhed" is not served at /hegn/type-1: the product "type-1" holds it too and wins.',
      '[permalinks] post "komposit-nyhed" is not served at /hegn/komposithegn: the category "komposit" holds it too and wins.',
    ]);
  });

  it("blog off: the Post table is never read and no post is in the map — by default, by override, or with no row", async () => {
    for (const [blogDefault, overrides] of [
      [false, undefined],
      [false, JSON.stringify({})],
      [true, JSON.stringify({ blog: false })],
    ] as const) {
      fixture();
      rows.overrides = overrides;
      rows.postReads = 0;
      await setup({ permalinks: true }, blogDefault);
      const { readPermalinkMap, loadServedPostPermalinks } = await import("@/lib/permalinks/resolve-request");
      const map = await readPermalinkMap();
      expect(Object.values(map).some((t) => t.kind === "post"), `${blogDefault} ${overrides}`).toBe(false);
      expect((await loadServedPostPermalinks()).size).toBe(0);
      expect(rows.postReads, `${blogDefault} ${overrides}`).toBe(0);
    }
  });

  it("the blog on by its config default (no override row) reads the posts too", async () => {
    fixture();
    rows.overrides = undefined;
    await setup({ permalinks: true }, true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { readPermalinkMap } = await import("@/lib/permalinks/resolve-request");
    expect((await readPermalinkMap())["/frugt"]).toEqual({ kind: "post", slug: "æble og pære", permalink: "/frugt/" });
  });

  it("with no post permalink the map is the page/product/category map, and nothing is logged", async () => {
    fixture();
    rows.posts = rows.posts.map((p) => ({ ...p, permalink: null }));
    await setup({ permalinks: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { readPermalinkMap } = await import("@/lib/permalinks/resolve-request");
    expect(Object.keys(await readPermalinkMap())).toEqual(["/levering-og-fragt", "/hegn/komposithegn", "/hegn/type-1"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a database without Post.permalink still serves its other permalinks; any other failure fails the read", async () => {
    fixture();
    await setup({ permalinks: true });
    rows.postError = new Error("SQLITE_ERROR: no such column: main.Post.permalink");
    const { readPermalinkMap } = await import("@/lib/permalinks/resolve-request");
    expect(Object.keys(await readPermalinkMap())).toEqual(["/levering-og-fragt", "/hegn/komposithegn", "/hegn/type-1"]);
    rows.postError = new Error("connection reset");
    await expect(readPermalinkMap()).rejects.toThrow("connection reset");
  });
});

describe("resolvePermalinkRewrite: a post lands on /<locale>/blog/<encoded slug>", () => {
  const routing = { locales: ["da", "en"], defaultLocale: "da" } as const;

  it.each(["da", "en"])("in %s, every slug encoded (space, æ, percent sign)", async (locale) => {
    const { resolvePermalinkRewrite } = await import("@/lib/permalinks/resolve-request");
    const map = {
      "/a": { kind: "post" as const, slug: "forarsrengoring", permalink: "/a/" },
      "/b": { kind: "post" as const, slug: "æble og pære", permalink: "/b/" },
      "/c": { kind: "post" as const, slug: "100%-hegn", permalink: "/c/" },
    };
    expect(resolvePermalinkRewrite(`/${locale}/a/`, map, routing)).toEqual({ path: `/${locale}/blog/forarsrengoring`, locale });
    expect(resolvePermalinkRewrite(`/${locale}/b`, map, routing)).toEqual({
      path: `/${locale}/blog/%C3%A6ble%20og%20p%C3%A6re`,
      locale,
    });
    expect(resolvePermalinkRewrite(`/${locale}/c`, map, routing)).toEqual({ path: `/${locale}/blog/100%25-hegn`, locale });
  });

  // URL5-b-ENCODE-PIN: the product/category rewrite's encodeURIComponent, the `%` case
  // (url-page-post-b.test.ts pins space, æ, ? and #).
  it("a product's and a category's slug with % is encoded too", async () => {
    const { resolvePermalinkRewrite } = await import("@/lib/permalinks/resolve-request");
    const map = {
      "/p": { kind: "product" as const, slug: "50%-rabat" },
      "/k": { kind: "category" as const, slug: "100% komposit" },
    };
    expect(resolvePermalinkRewrite("/da/p", map, routing)).toEqual({ path: "/da/product/50%25-rabat", locale: "da" });
    expect(resolvePermalinkRewrite("/en/k/", map, routing)).toEqual({ path: "/en/category/100%25%20komposit", locale: "en" });
  });
});

type Handler = (req: NextRequest) => Promise<Response> | Response;

async function loadProxy(urls: Record<string, unknown>): Promise<Handler> {
  await setup(urls);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const shim = await vi.importActual<Record<string, unknown>>("next/server");
  vi.doMock("next/server", () => ({ ...shim, NextRequest, NextResponse }));
  vi.doMock("next-auth", () => ({ default: () => ({ auth: (handler: unknown) => handler }) }));
  vi.doMock("@/lib/auth.config", () => ({ default: {} }));
  return (await import("@/proxy")).default as unknown as Handler;
}

const call = (proxy: Handler, path: string) =>
  proxy(Object.assign(new NextRequest(new URL(path, ORIGIN)), { auth: null }));
const rewriteOf = (res: Response) => res.headers.get("x-middleware-rewrite")?.replace(ORIGIN, "") ?? null;
const localeOf = (res: Response) => res.headers.get("x-middleware-request-x-next-intl-locale");

describe("the proxy serves a published post at its permalink", () => {
  it("in both locales, with and without the slash, and a percent-encoded request too", async () => {
    fixture();
    const proxy = await loadProxy({ permalinks: true });
    const en = await call(proxy, "/en/2024/04/forarsrengoring/");
    expect(rewriteOf(en)).toBe("/en/blog/forarsrengoring");
    expect(localeOf(en)).toBe("en");
    expect(rewriteOf(await call(proxy, "/da/2024/04/forarsrengoring"))).toBe("/da/blog/forarsrengoring");
    expect(rewriteOf(await call(proxy, `/da/${encodeURIComponent("æbletid")}/`))).toBe("/da/blog/aebletid");
    expect(rewriteOf(await call(proxy, "/en/frugt/"))).toBe(`/en/blog/${encodeURIComponent("æble og pære")}`);
  });

  it("not a draft's; a shared key goes to the product, the category or the page", async () => {
    fixture();
    const proxy = await loadProxy({ permalinks: true });
    expect(rewriteOf(await call(proxy, "/da/kladde/"))).toBeNull();
    expect(rewriteOf(await call(proxy, "/da/hegn/type-1/"))).toBe("/da/product/type-1");
    expect(rewriteOf(await call(proxy, "/da/hegn/komposithegn/"))).toBe("/da/category/komposit");
    expect(rewriteOf(await call(proxy, "/da/levering-og-fragt/"))).toBe("/da/info/levering");
  });

  it("blog off: no post permalink is rewritten and the Post table is never read", async () => {
    fixture();
    rows.overrides = JSON.stringify({ blog: false });
    const proxy = await loadProxy({ permalinks: true });
    expect(rewriteOf(await call(proxy, "/da/2024/04/forarsrengoring/"))).toBeNull();
    expect(rewriteOf(await call(proxy, "/da/levering-og-fragt/"))).toBe("/da/info/levering");
    expect(rows.postReads).toBe(0);
  });

  it("option off: nothing is read and nothing is rewritten", async () => {
    fixture();
    const proxy = await loadProxy({ permalinks: false });
    expect(rewriteOf(await call(proxy, "/da/2024/04/forarsrengoring/"))).toBeNull();
    const { loadServedPostPermalinks } = await import("@/lib/permalinks/resolve-request");
    expect((await loadServedPostPermalinks()).size).toBe(0);
    expect(rows.postReads).toBe(0);
  });
});

describe("postHref: the address a post is linked at", () => {
  it("with no permalink, the object form is the string form byte for byte, on or off", async () => {
    for (const urls of [{ permalinks: false }, { permalinks: true }, { permalinks: true, trailingSlash: true }]) {
      await setup(urls);
      const { postHref } = await import("@/lib/urls");
      for (const locale of ["da", "en", "{locale}"]) {
        for (const slug of ["forarsrengoring", encodeURIComponent("æble og pære"), "æble og pære", "constructor"]) {
          expect(postHref({ slug, permalink: null }, locale), `${slug} ${locale} ${JSON.stringify(urls)}`).toBe(postHref(slug, locale));
        }
      }
    }
  });

  it("a served permalink is linked with the option on, the pattern with it off", async () => {
    await setup({ permalinks: true });
    const on = await import("@/lib/urls");
    const post = { slug: "forarsrengoring", permalink: "/2024/04/forarsrengoring/" };
    expect(on.postHref(post, "en")).toBe("/en/2024/04/forarsrengoring");
    expect(on.postHref(post, "{locale}")).toBe("/{locale}/2024/04/forarsrengoring");
    await setup({ permalinks: false });
    const off = await import("@/lib/urls");
    expect(off.postHref(post, "da")).toBe("/da/blog/forarsrengoring");
  });
});

const BRAND = {
  url: `${ORIGIN}/`,
  locales: ["da", "en"],
  ecommerceEnabled: true,
  features: { blog: true, mcpPublic: false },
  website: { showAuditFeed: false },
  storeName: "Shop",
};

async function sitemapUrls(urls: Record<string, unknown>) {
  await setup(urls);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
  vi.doMock("@/lib/brand", () => ({ getBrand: async () => BRAND }));
  vi.doMock("@/lib/public-pages", () => ({ listPublishedPageSummaries: async () => [] }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { default: sitemap } = await import("@/app/sitemap");
  return sitemap();
}

describe("the sitemap lists a served post at its permalink", () => {
  it("in both locales; a draft is absent, a shadowed or permalink-less post keeps /blog/<slug>", async () => {
    fixture();
    const urls = (await sitemapUrls({ permalinks: true })).map((e) => e.url);
    for (const locale of ["da", "en"]) {
      expect(urls).toContain(`${ORIGIN}/${locale}/2024/04/forarsrengoring`);
      expect(urls).not.toContain(`${ORIGIN}/${locale}/blog/forarsrengoring`);
      expect(urls).toContain(`${ORIGIN}/${locale}/æbletid`);
      expect(urls).toContain(`${ORIGIN}/${locale}/frugt`);
      expect(urls).toContain(`${ORIGIN}/${locale}/hundrede`);
      expect(urls).toContain(`${ORIGIN}/${locale}/blog/type-1-nyhed`);
      expect(urls).toContain(`${ORIGIN}/${locale}/blog/komposit-nyhed`);
      expect(urls).toContain(`${ORIGIN}/${locale}/blog/levering-nyhed`);
      expect(urls).toContain(`${ORIGIN}/${locale}/blog/uden`);
    }
    expect(urls.some((u) => u.includes("kladde") || u.includes("udkast"))).toBe(false);
  });

  it("with no post permalink stored, the sitemap is the option-off sitemap entry for entry", async () => {
    fixture();
    for (const list of [rows.posts, rows.pages, rows.categories, rows.products]) {
      for (const row of list) row.permalink = null;
    }
    const on = await sitemapUrls({ permalinks: true });
    const off = await sitemapUrls({ permalinks: false });
    expect(on).toEqual(off);
    expect(off.map((e) => e.url)).toContain(`${ORIGIN}/da/blog/forarsrengoring`);
  });
});
