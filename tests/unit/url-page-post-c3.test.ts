import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * URL-PAGE-POST-c3 — IndexNow names the address a CMS page is SERVED at: its
 * permalink while `urls.permalinks` is on and the page holds that key in the
 * proxy's map, else its route. The same rule the sitemap reads
 * (`servedContentPermalinks` + `pageHref`), judged from the map as the tables
 * hold it after the write. A trust page keeps its route. With the option off,
 * or a page with no permalink, the ping is today's and the Page table is not
 * read.
 *
 * INDEXNOW-TRAILING-SLASH — the route a page or post is pinged at is built by
 * the link helpers, so it follows `urls.trailingSlash` and `urls.localePrefix`
 * the way the sitemap does: before, `/{locale}/blog/<slug>` and
 * `/{locale}/info/<slug>` were written literally, an address the proxy answers
 * with a 308 on a trailing-slash shop.
 *
 * `fetch` is stubbed, `getBrand` and `after()` are mocked, and the database is
 * a fake that applies the `where` the permalink map sends: nothing here reaches
 * a network or a database.
 */

type Row = { slug: string; permalink: string | null; status?: string; deletedAt?: Date | null };
const rows = vi.hoisted(() => ({
  posts: [] as Row[],
  pages: [] as Row[],
  categories: [] as Row[],
  products: [] as Row[],
  postReads: 0,
  pageReads: 0,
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

function fakePrisma() {
  return {
    // The blog is on through the runtime override, as /admin/features writes it.
    brandingSettings: { findUnique: async () => ({ featureOverridesJson: JSON.stringify({ blog: true }) }) },
    category: { findMany: async (q: { where?: Where } = {}) => pick(applyWhere(rows.categories, q.where)) },
    product: { findMany: async (q: { where?: Where } = {}) => pick(applyWhere(rows.products, q.where)) },
    page: {
      findMany: async (q: { where?: Where } = {}) => {
        rows.pageReads++;
        return pick(applyWhere(rows.pages, q.where));
      },
    },
    post: {
      findMany: async (q: { where?: Where } = {}) => {
        rows.postReads++;
        return pick(applyWhere(rows.posts, q.where));
      },
    },
  };
}

const KEY = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
const ORIGIN = "https://shop.example";
const MODS = ["@/lib/db", "@/brand.config", "@/lib/brand", "next/server"];
const afterQueue: Array<() => unknown> = [];

afterEach(() => {
  for (const mod of MODS) vi.doUnmock(mod);
  rows.posts = [];
  rows.pages = [];
  rows.categories = [];
  rows.products = [];
  rows.postReads = 0;
  rows.pageReads = 0;
  afterQueue.length = 0;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

/** brand.config with these URL options and locales (da + en by default); the database is the fake above; the blog and IndexNow are on. */
async function setup(urls: Record<string, unknown> | undefined, locales: string[] = ["da", "en"]) {
  vi.resetModules();
  const actual = await vi.importActual<typeof import("@/brand.config")>("@/brand.config");
  vi.doMock("@/brand.config", () => ({
    ...actual,
    brand: { ...actual.brand, locales, defaultLocale: "da", urls },
  }));
  vi.doMock("@/lib/db", () => ({ prisma: fakePrisma() }));
  vi.doMock("@/lib/brand", () => ({
    getBrand: async () => ({
      features: { indexNow: true, blog: true },
      url: ORIGIN,
      locales,
      ecommerceEnabled: true,
    }),
  }));
  vi.doMock("next/server", async (importOriginal) => {
    const real = await importOriginal<typeof import("next/server")>();
    return { ...real, after: (cb: () => unknown) => void afterQueue.push(cb) };
  });
  vi.stubEnv("INDEXNOW_KEY", KEY);
  vi.stubEnv("VERCEL_ENV", "production");
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const indexnow = await import("@/lib/indexnow");
  return { ...indexnow, fetchMock, warn };
}

type Change = import("@/lib/indexnow").IndexNowChange;

/** Schedule the change the way a write path does, drain `after()`, return the URLs sent (none: `null`). */
async function pinged(urls: Record<string, unknown> | undefined, change: Change, locales?: string[]) {
  const ctx = await setup(urls, locales);
  ctx.scheduleIndexNowPing(change);
  for (const cb of afterQueue.splice(0)) await cb();
  if (ctx.fetchMock.mock.calls.length === 0) return { urlList: null, ...ctx };
  const init = ctx.fetchMock.mock.calls[0][1] as RequestInit;
  return { urlList: (JSON.parse(String(init.body)) as { urlList: string[] }).urlList, ...ctx };
}

const HEGN: Row = { slug: "hegn", status: "published", permalink: "/hegn-info/" };
const AT_PERMALINK = [`${ORIGIN}/da/hegn-info`, `${ORIGIN}/en/hegn-info`];
const AT_ROUTE = (slug: string) => [`${ORIGIN}/da/info/${slug}`, `${ORIGIN}/en/info/${slug}`];
const page = (change: Omit<Change, "kind">): Change => ({ kind: "page", ...change });

describe("a page with a served permalink is pinged at it", () => {
  it("publish: the permalink, not /info/<slug>", async () => {
    rows.pages = [HEGN];
    const { urlList } = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: false, isPublic: true, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual(AT_PERMALINK);
  });

  it("names the address the sitemap lists for the same page (one rule)", async () => {
    rows.pages = [HEGN];
    const { urlList } = await pinged({ permalinks: true, trailingSlash: true }, page({
      newSlug: "hegn", wasPublic: false, isPublic: true, permalink: HEGN.permalink,
    }));
    const { pageHref } = await import("@/lib/urls");
    const served = { slug: "hegn", permalink: HEGN.permalink };
    expect(urlList).toEqual([`${ORIGIN}${pageHref(served, "da")}`, `${ORIGIN}${pageHref(served, "en")}`]);
    expect(urlList?.[0]).toBe(`${ORIGIN}/da/hegn-info/`);
  });

  it("unpublish: the permalink that just went away", async () => {
    rows.pages = [{ ...HEGN, status: "draft" }];
    const { urlList } = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: true, isPublic: false, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual(AT_PERMALINK);
  });

  it("delete: the permalink the deleted page was served at", async () => {
    rows.pages = [];
    const { urlList } = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", wasPublic: true, isPublic: false, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual(AT_PERMALINK);
  });

  it("unpublish while a post stores the same key: the page held it until now (a page outranks a post)", async () => {
    rows.pages = [{ ...HEGN, status: "draft" }];
    rows.posts = [{ slug: "hegn-nyt", status: "published", permalink: "/hegn-info" }];
    const { urlList } = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: true, isPublic: false, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual(AT_PERMALINK);
  });
});

describe("a page that is not served at its permalink keeps its route", () => {
  it("a product holds the same key: publish and unpublish both ping /info/<slug>", async () => {
    rows.products = [{ slug: "type-1", permalink: "/hegn-info", status: "active", deletedAt: null }];
    rows.pages = [HEGN];
    const live = await pinged({ permalinks: true }, page({
      newSlug: "hegn", wasPublic: false, isPublic: true, permalink: HEGN.permalink,
    }));
    expect(live.urlList).toEqual(AT_ROUTE("hegn"));

    rows.pages = [{ ...HEGN, status: "draft" }];
    const gone = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: true, isPublic: false, permalink: HEGN.permalink,
    }));
    expect(gone.urlList).toEqual(AT_ROUTE("hegn"));
  });

  it("a category holds the same key: publish and unpublish both ping /info/<slug>", async () => {
    rows.categories = [{ slug: "hegn-kategori", permalink: "/hegn-info" }];
    rows.pages = [HEGN];
    const live = await pinged({ permalinks: true }, page({
      newSlug: "hegn", wasPublic: false, isPublic: true, permalink: HEGN.permalink,
    }));
    expect(live.urlList).toEqual(AT_ROUTE("hegn"));

    rows.pages = [{ ...HEGN, status: "draft" }];
    const gone = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: true, isPublic: false, permalink: HEGN.permalink,
    }));
    expect(gone.urlList).toEqual(AT_ROUTE("hegn"));
  });

  it("a trust page keeps its route on both sides, whatever permalink it stores", async () => {
    const about: Row = { slug: "om-os", status: "published", permalink: "/om-firmaet/" };
    rows.pages = [about];
    const edit = await pinged({ permalinks: true }, page({
      oldSlug: "om-os", newSlug: "om-os", wasPublic: true, isPublic: true, permalink: about.permalink,
    }));
    expect(edit.urlList).toEqual([`${ORIGIN}/da/about`, `${ORIGIN}/en/about`]);

    rows.pages = [];
    const gone = await pinged({ permalinks: true }, page({
      oldSlug: "om-os", wasPublic: true, isPublic: false, permalink: about.permalink,
    }));
    expect(gone.urlList).toEqual([`${ORIGIN}/da/about`, `${ORIGIN}/en/about`]);
  });
});

describe("two pages store one key (a trailing-slash twin)", () => {
  const TWIN: Row = { slug: "hegn-gammel", status: "published", permalink: "/hegn-info" };

  it("unpublish of the holder: the twin holds the key now, and the permalink is pinged with the route", async () => {
    rows.pages = [TWIN, { ...HEGN, status: "draft" }];
    const { urlList } = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: true, isPublic: false, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual([...AT_PERMALINK, ...AT_ROUTE("hegn")]);
  });

  it("a live edit that holds the key now: before at either address (the Page table is asked once more)", async () => {
    rows.pages = [TWIN, HEGN];
    const { urlList } = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: true, isPublic: true, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual([...AT_PERMALINK, ...AT_ROUTE("hegn")]);
    expect(rows.pageReads).toBe(2);
  });

  it("a trust page that stores the key is no twin: the map never serves its permalink", async () => {
    rows.pages = [{ slug: "about", status: "published", permalink: "/hegn-info" }, HEGN];
    const { urlList } = await pinged({ permalinks: true }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: true, isPublic: true, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual(AT_PERMALINK);
  });
});

describe("a post's rule is unchanged: a page or a category outranks it", () => {
  const NYT: Row = { slug: "hegn-nyt", status: "published", permalink: "/hegn-info/" };
  const BLOG_ROUTE = [`${ORIGIN}/da/blog/hegn-nyt`, `${ORIGIN}/en/blog/hegn-nyt`];
  const post = (change: Omit<Change, "kind">): Change => ({ kind: "post", ...change });

  it.each([
    ["a page", () => void (rows.pages = [{ slug: "hegn", status: "published", permalink: "/hegn-info" }])],
    ["a category", () => void (rows.categories = [{ slug: "hegn-kategori", permalink: "/hegn-info" }])],
  ])("%s holds the post's key: publish and unpublish both ping /blog/<slug>", async (_holder, seed) => {
    seed();
    rows.posts = [NYT];
    const live = await pinged({ permalinks: true }, post({
      newSlug: "hegn-nyt", wasPublic: false, isPublic: true, permalink: NYT.permalink,
    }));
    expect(live.urlList).toEqual(BLOG_ROUTE);

    seed();
    rows.posts = [{ ...NYT, status: "draft" }];
    const gone = await pinged({ permalinks: true }, post({
      oldSlug: "hegn-nyt", newSlug: "hegn-nyt", wasPublic: true, isPublic: false, permalink: NYT.permalink,
    }));
    expect(gone.urlList).toEqual(BLOG_ROUTE);
  });
});

describe("byte-identical without a served permalink", () => {
  it("the option off: today's /info/<slug>, and the Page table is not read", async () => {
    rows.pages = [HEGN];
    const { urlList } = await pinged({ permalinks: false }, page({
      oldSlug: "hegn", newSlug: "hegn", wasPublic: true, isPublic: true, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual(AT_ROUTE("hegn"));
    expect(rows.pageReads).toBe(0);
  });

  it("brand.urls unset: the same, and the trust routes are today's", async () => {
    rows.pages = [HEGN];
    const { urlList } = await pinged(undefined, page({
      newSlug: "hegn", wasPublic: false, isPublic: true, permalink: HEGN.permalink,
    }));
    expect(urlList).toEqual(AT_ROUTE("hegn"));
    expect(rows.pageReads).toBe(0);
    const { indexNowPath } = await setup(undefined);
    expect(["about", "om-os", "contact", "privacy", "terms"].map((slug) => indexNowPath.page(slug))).toEqual([
      "/{locale}/about",
      "/{locale}/about",
      "/{locale}/contact",
      "/{locale}/privacy",
      "/{locale}/info/terms",
    ]);
    expect(indexNowPath.post("hegn")).toBe("/{locale}/blog/hegn");
  });
});

describe("INDEXNOW-TRAILING-SLASH: the route follows brand.urls the way the sitemap does", () => {
  it("trailingSlash: a page's and a post's route carry the slash, an address the proxy serves as asked", async () => {
    const pageCall = await pinged({ trailingSlash: true }, page({ newSlug: "terms", wasPublic: false, isPublic: true }));
    expect(pageCall.urlList).toEqual([`${ORIGIN}/da/info/terms/`, `${ORIGIN}/en/info/terms/`]);
    const postCall = await pinged({ trailingSlash: true }, {
      kind: "post", newSlug: "hegn", wasPublic: false, isPublic: true,
    });
    expect(postCall.urlList).toEqual([`${ORIGIN}/da/blog/hegn/`, `${ORIGIN}/en/blog/hegn/`]);
    const trust = await pinged({ trailingSlash: true }, page({ newSlug: "om-os", wasPublic: false, isPublic: true }));
    expect(trust.urlList).toEqual([`${ORIGIN}/da/about/`, `${ORIGIN}/en/about/`]);
    // The proxy's own rule: none of these is redirected (a slash-less one would 308).
    const { trailingSlashRedirect } = await import("@/lib/urls");
    for (const url of [...pageCall.urlList!, ...postCall.urlList!, ...trust.urlList!]) {
      expect(trailingSlashRedirect(new URL(url).pathname, "GET")).toBeNull();
    }
  });

  it('localePrefix "never": the route without a locale', async () => {
    const never = { localePrefix: "never" };
    const { urlList } = await pinged(never, page({ newSlug: "terms", wasPublic: false, isPublic: true }), ["da"]);
    expect(urlList).toEqual([`${ORIGIN}/info/terms`]);
    const post = await pinged(never, { kind: "post", newSlug: "hegn", wasPublic: false, isPublic: true }, ["da"]);
    expect(post.urlList).toEqual([`${ORIGIN}/blog/hegn`]);
  });

  it("a brand.urls block the link helpers refuse ends in one warning, never a throw from the write path", async () => {
    const ctx = await setup({ localePrefix: "never" });
    expect(() => ctx.scheduleIndexNowPing(page({ newSlug: "terms", wasPublic: false, isPublic: true }))).not.toThrow();
    for (const cb of afterQueue.splice(0)) await cb();
    expect(ctx.fetchMock).not.toHaveBeenCalled();
    expect(ctx.warn).toHaveBeenCalledTimes(1);
  });
});
