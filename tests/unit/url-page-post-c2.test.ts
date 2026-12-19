import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * URL-PAGE-POST-c2 — IndexNow names the address a blog post is SERVED at: its
 * permalink while `urls.permalinks` is on and the post holds that key in the
 * proxy's map, else today's `/<locale>/blog/<slug>`. The same rule the sitemap
 * and the feed read (`servedContentPermalinks` + `postHref`), judged from the
 * map as the tables hold it after the write. With the option off, or a post
 * with no permalink, the ping is today's and the Post table is not read.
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

function fakePrisma() {
  return {
    // The blog is on through the runtime override, as /admin/features writes it.
    brandingSettings: { findUnique: async () => ({ featureOverridesJson: JSON.stringify({ blog: true }) }) },
    category: { findMany: async (q: { where?: Where } = {}) => pick(applyWhere(rows.categories, q.where)) },
    product: { findMany: async (q: { where?: Where } = {}) => pick(applyWhere(rows.products, q.where)) },
    page: { findMany: async (q: { where?: Where } = {}) => pick(applyWhere(rows.pages, q.where)) },
    post: {
      findMany: async (q: { where?: Where } = {}) => {
        rows.postReads++;
        if (rows.postError) throw rows.postError;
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
  rows.postError = null;
  afterQueue.length = 0;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

/** brand.config with these URL options and locales da + en; the database is the fake above; the blog and IndexNow are on. */
async function setup(urls: Record<string, unknown> | undefined) {
  vi.resetModules();
  const actual = await vi.importActual<typeof import("@/brand.config")>("@/brand.config");
  vi.doMock("@/brand.config", () => ({
    ...actual,
    brand: { ...actual.brand, locales: ["da", "en"], defaultLocale: "da", urls },
  }));
  vi.doMock("@/lib/db", () => ({ prisma: fakePrisma() }));
  vi.doMock("@/lib/brand", () => ({
    getBrand: async () => ({
      features: { indexNow: true, blog: true },
      url: ORIGIN,
      locales: ["da", "en"],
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
async function pinged(urls: Record<string, unknown> | undefined, change: Change) {
  const ctx = await setup(urls);
  ctx.scheduleIndexNowPing(change);
  for (const cb of afterQueue.splice(0)) await cb();
  if (ctx.fetchMock.mock.calls.length === 0) return { urlList: null, ...ctx };
  const init = ctx.fetchMock.mock.calls[0][1] as RequestInit;
  return { urlList: (JSON.parse(String(init.body)) as { urlList: string[] }).urlList, ...ctx };
}

const SPRING: Row = { slug: "spring", status: "published", permalink: "/2024/04/spring/" };
const AT_PERMALINK = [`${ORIGIN}/da/2024/04/spring`, `${ORIGIN}/en/2024/04/spring`];
const AT_ROUTE = (slug: string) => [`${ORIGIN}/da/blog/${slug}`, `${ORIGIN}/en/blog/${slug}`];

describe("a post with a served permalink is pinged at it", () => {
  it("publish: the permalink, not /blog/<slug>", async () => {
    rows.posts = [SPRING];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring", wasPublic: false, isPublic: true, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual(AT_PERMALINK);
  });

  it("names the address the sitemap lists for the same post (one rule)", async () => {
    rows.posts = [SPRING];
    const { urlList } = await pinged({ permalinks: true, trailingSlash: true }, {
      kind: "post", newSlug: "spring", wasPublic: false, isPublic: true, permalink: SPRING.permalink,
    });
    const { postHref } = await import("@/lib/urls");
    const served = { slug: "spring", permalink: SPRING.permalink };
    expect(urlList).toEqual([`${ORIGIN}${postHref(served, "da")}`, `${ORIGIN}${postHref(served, "en")}`]);
    expect(urlList?.[0]).toBe(`${ORIGIN}/da/2024/04/spring/`);
  });

  it("unpublish: the permalink that just went away (the post let go of its key)", async () => {
    rows.posts = [{ ...SPRING, status: "draft" }];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring", wasPublic: true, isPublic: false, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual(AT_PERMALINK);
  });

  it("delete: the permalink the deleted post was served at", async () => {
    rows.posts = [];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", wasPublic: true, isPublic: false, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual(AT_PERMALINK);
  });

  it("rename while live: the post keeps its permalink, so that one address is pinged once", async () => {
    rows.posts = [{ ...SPRING, slug: "spring-2026" }];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring-2026", wasPublic: true, isPublic: true, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual(AT_PERMALINK);
  });
});

describe("two posts store one key (a trailing-slash twin): the map after the write cannot say who held it", () => {
  // The map gives a shared key to the later post row; `@unique` is per spelling, so both rows can exist.
  const TWIN: Row = { slug: "spring-old", status: "published", permalink: "/2024/04/spring" };

  it("unpublish of the holder: the twin holds the key now, and the permalink is still pinged (with the route)", async () => {
    rows.posts = [TWIN, { ...SPRING, status: "draft" }];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring", wasPublic: true, isPublic: false, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual([...AT_PERMALINK, ...AT_ROUTE("spring")]);
  });

  it("delete of the holder: the same", async () => {
    rows.posts = [TWIN];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", wasPublic: true, isPublic: false, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual([...AT_PERMALINK, ...AT_ROUTE("spring")]);
  });

  it("unpublish of the post that never held it: its route, and the twin's permalink (unchanged, harmless)", async () => {
    rows.posts = [{ ...TWIN, status: "draft" }, SPRING];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring-old", newSlug: "spring-old", wasPublic: true, isPublic: false, permalink: TWIN.permalink,
    });
    expect(urlList).toEqual([...AT_PERMALINK, ...AT_ROUTE("spring-old")]);
  });

  it("a live edit of the post the twin outranks: now at its route, before at either address", async () => {
    rows.posts = [{ ...SPRING, slug: "spring-2026" }, TWIN];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring-2026", wasPublic: true, isPublic: true, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual([...AT_ROUTE("spring-2026"), ...AT_PERMALINK, ...AT_ROUTE("spring")]);
  });

  // Triad R2: the mirror. The map has no order between two posts, so a database
  // that moves an updated row (Postgres) can hand the key to the post just
  // edited; before the write the twin held it and this post was at its route.
  it("a live rename that wins the tie-break: at the permalink now, before at either address", async () => {
    rows.posts = [TWIN, { ...SPRING, slug: "spring-2026" }];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring-2026", wasPublic: true, isPublic: true, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual([...AT_PERMALINK, ...AT_ROUTE("spring")]);
  });

  it("a live edit in place that wins the tie-break: the same", async () => {
    rows.posts = [TWIN, SPRING];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring", wasPublic: true, isPublic: true, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual([...AT_PERMALINK, ...AT_ROUTE("spring")]);
  });

  it("a post alone with its key is not its own twin, and a publish asks nothing more", async () => {
    // Another published post with another key is no twin either.
    rows.posts = [{ slug: "autumn", status: "published", permalink: "/2024/10/autumn/" }, SPRING];
    const edit = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring", wasPublic: true, isPublic: true, permalink: SPRING.permalink,
    });
    expect(edit.urlList).toEqual(AT_PERMALINK);
    expect(rows.postReads).toBe(2);

    rows.postReads = 0;
    const publish = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: "spring", newSlug: "spring", wasPublic: false, isPublic: true, permalink: SPRING.permalink,
    });
    expect(publish.urlList).toEqual(AT_PERMALINK);
    expect(rows.postReads).toBe(1);
  });
});

describe("a post that is not served at its permalink keeps its route", () => {
  it("a product holds the same key: publish and unpublish both ping /blog/<slug>", async () => {
    const post: Row = { slug: "type-1-nyhed", status: "published", permalink: "/hegn/type-1/" };
    rows.products = [{ slug: "type-1", permalink: "/hegn/type-1", status: "active", deletedAt: null }];
    rows.posts = [post];
    const live = await pinged({ permalinks: true }, {
      kind: "post", newSlug: post.slug, wasPublic: false, isPublic: true, permalink: post.permalink,
    });
    expect(live.urlList).toEqual(AT_ROUTE("type-1-nyhed"));

    rows.posts = [{ ...post, status: "draft" }];
    const gone = await pinged({ permalinks: true }, {
      kind: "post", oldSlug: post.slug, newSlug: post.slug, wasPublic: true, isPublic: false, permalink: post.permalink,
    });
    expect(gone.urlList).toEqual(AT_ROUTE("type-1-nyhed"));
  });

  it("a permalink the proxy cannot serve (a dot in it) keeps the route", async () => {
    const post: Row = { slug: "hegn", status: "published", permalink: "/hegn.html" };
    rows.posts = [post];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", newSlug: "hegn", wasPublic: false, isPublic: true, permalink: post.permalink,
    });
    expect(urlList).toEqual(AT_ROUTE("hegn"));
  });
});

describe("byte-identical without a served permalink", () => {
  it("the option off: today's /blog/<slug>, and the Post table is not read", async () => {
    rows.posts = [SPRING];
    const { urlList } = await pinged({ permalinks: false }, {
      kind: "post", oldSlug: "spring", newSlug: "spring", wasPublic: true, isPublic: true, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual(AT_ROUTE("spring"));
    expect(rows.postReads).toBe(0);
  });

  it("brand.urls unset: the same", async () => {
    rows.posts = [SPRING];
    const { urlList } = await pinged(undefined, {
      kind: "post", newSlug: "spring", wasPublic: false, isPublic: true, permalink: SPRING.permalink,
    });
    expect(urlList).toEqual(AT_ROUTE("spring"));
    expect(rows.postReads).toBe(0);
  });

  it("the option on but no permalink stored: today's address, no read", async () => {
    rows.posts = [{ ...SPRING, permalink: null }];
    const { urlList } = await pinged({ permalinks: true }, {
      kind: "post", newSlug: "spring", wasPublic: false, isPublic: true, permalink: null,
    });
    expect(urlList).toEqual(AT_ROUTE("spring"));
    expect(rows.postReads).toBe(0);
  });

  it("a silent shop (no key) never reads the map", async () => {
    rows.posts = [SPRING];
    const ctx = await setup({ permalinks: true });
    vi.stubEnv("INDEXNOW_KEY", "");
    await ctx.pingIndexNow(["/{locale}/blog/spring"], "post", {
      kind: "post", newSlug: "spring", wasPublic: false, isPublic: true, permalink: SPRING.permalink,
    });
    expect(ctx.fetchMock).not.toHaveBeenCalled();
    expect(rows.postReads).toBe(0);
  });

  it("a failed map read ends in one warning and no ping, never a throw", async () => {
    rows.posts = [SPRING];
    rows.postError = new Error("db down");
    const { urlList, warn } = await pinged({ permalinks: true }, {
      kind: "post", newSlug: "spring", wasPublic: false, isPublic: true, permalink: SPRING.permalink,
    });
    expect(urlList).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("indexNowPathsForChange with the served side", () => {
  it("each side uses its own answer: a permalink only where it is served", async () => {
    const { indexNowPathsForChange } = await setup({ permalinks: true });
    const change: Change = { kind: "post", oldSlug: "a", newSlug: "b", wasPublic: true, isPublic: true, permalink: "/x/" };
    expect(indexNowPathsForChange(change, { before: "/x/", after: null })).toEqual(["/{locale}/blog/b", "/{locale}/x"]);
    expect(indexNowPathsForChange(change, { before: null, after: "/x/" })).toEqual(["/{locale}/x", "/{locale}/blog/a"]);
    expect(indexNowPathsForChange(change)).toEqual(["/{locale}/blog/b", "/{locale}/blog/a"]);
  });
});
