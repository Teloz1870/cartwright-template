/**
 * URL5-b — a stored permalink is SERVED, not only linked.
 *
 * With `brand.urls.permalinks` on, URL5-a links a product or category at its
 * stored `permalink` (`/hegn/komposithegn/x/`). This module is the other half:
 * the proxy asks `resolvePermalinkRewrite()` whether a request path is such a
 * permalink, and if so rewrites it to the engine route that renders the entity
 * (`/da/product/<slug>`), so the address a migrated shop already ranks on
 * answers 200 at itself. Off, the proxy never calls in here: no map is loaded
 * and no request changes.
 *
 * The map `{ permalink → { kind, slug } }` is read from the `Product`,
 * `Category`, (URL-PAGE-POST-b) `Page` and (URL-PAGE-POST-c) `Post` tables and
 * cached for 60 s per server instance — one read a
 * minute, as for the redirect map (lib/redirects/load.ts). Nothing is built at
 * import: the database module is reached only inside the loader. A failed read
 * keeps the last map that loaded (empty before the first) and is retried after
 * 5 s; with no map, no permalink is served and the request falls through.
 *
 * NO `server-only` here: proxy.ts imports this module.
 */

// The lookup key lives in lib/urls.ts (pure, core, browser-safe), so the link
// helper there refuses exactly the permalinks this map can never hold.
import { brand } from "@/brand.config";
import { LOCALE_SEGMENT_RE, pageHref, permalinkInEffect, permalinkKey, resolveUrlConfig } from "@/lib/urls";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import { isTrustPageSourceSlug } from "@/lib/canonical-public-routes";
import { mergeFeatureOverrides } from "@/lib/feature-flags/resolve";
import {
  PUBLISHED_PAGE_WHERE,
  PUBLISHED_POST_WHERE,
  contentPermalinkPath,
  permalinkCollisions,
  type ContentPermalinkKind,
  type PermalinkHolder,
} from "./content";

export { permalinkKey };

export type PermalinkKind = "product" | "category";
/**
 * A page or post entry also carries its stored spelling: the link helpers
 * write that one (`pageHref`, `postHref`), as they write a product's, and the
 * key is decoded.
 */
export type PermalinkTarget =
  | { kind: PermalinkKind; slug: string }
  | { kind: ContentPermalinkKind; slug: string; permalink: string };
export type PermalinkMap = Record<string, PermalinkTarget>;

const TTL_MS = 60_000;
const RETRY_MS = 5_000;
let cache: { map: PermalinkMap; expires: number } | null = null;

/**
 * A database from before schema batch B has no `Page.permalink` /
 * `Post.permalink`: it has no such permalinks, and its product/category ones are
 * still served. Any other failure fails the read, as before (the last map is kept).
 */
function withoutMissingColumn(table: "Page" | "Post") {
  const missing = new RegExp(`no such column[^\\n]*permalink|${table}\\.permalink[^\\n]*does not exist`, "i");
  return (e: unknown): { slug: string; permalink: string | null }[] => {
    if (missing.test(String(e instanceof Error ? e.message : e))) return [];
    throw e;
  };
}

/**
 * URL-PAGE-POST-c: whether `/blog/<slug>` renders at all — `features.blog` as
 * `getBrand()` resolves it (lib/data-source/brand.ts: the brand.config default,
 * with the BrandingSettings row's runtime override merged on through the same
 * allowlist; no row, or a failed read, is the default). BlogPostPage 404s with
 * it off, so a post's old address is then not served and the Post table is
 * not read. proxy.ts cannot import lib/brand (`server-only`), hence this read.
 */
async function blogOn(prisma: typeof import("@/lib/db").prisma): Promise<boolean> {
  let overrides: string | null | undefined;
  try {
    overrides = (await prisma.brandingSettings.findUnique({ where: { id: 1 }, select: { featureOverridesJson: true } }))
      ?.featureOverridesJson;
  } catch {
    overrides = null;
  }
  return Boolean(mergeFeatureOverrides({ ...brand.features }, overrides).blog);
}

/**
 * PERMALINK-MAP-ORDER: two rows of ONE table can store the same key (a
 * trailing-slash twin, `/hegn/` and `/hegn`: `@unique` is per spelling), and
 * the row read last wins it. So every read is ordered, and the winner no longer
 * hangs on how the database happens to scan: the newest row (`id`, a cuid,
 * sorts by creation time), and among posts the latest `publishedAt` (no date
 * first), then the newest. That is the order SQLite/libSQL scanned in before
 * (measured: rowid = insertion order; posts through the status+publishedAt
 * index), so no address served today changes owner — while Postgres, which may
 * return an updated row last, cannot hand a key to the other twin on an edit.
 */
const NEWEST_LAST = { id: "asc" } as const;

/** The map as the tables hold it now, uncached, a failure thrown: what `redirect.legacy-shadow` compares. */
export async function readPermalinkMap(): Promise<PermalinkMap> {
  const { prisma } = await import("@/lib/db");
  const [categories, products, storedPages, posts] = await Promise.all([
    prisma.category.findMany({
      where: { permalink: { not: null } },
      select: { slug: true, permalink: true },
      orderBy: NEWEST_LAST,
    }),
    prisma.product.findMany({
      // A deleted or draft product has no page, so its old address is not served.
      where: { permalink: { not: null }, ...LIVE_PRODUCT_WHERE },
      select: { slug: true, permalink: true },
      orderBy: NEWEST_LAST,
    }),
    // URL-PAGE-POST-b: a published page (a draft has no public page, so its old
    // address is not served — not even a legal page, whose /info/<slug> shows
    // the built-in text while the row is a draft).
    prisma.page
      .findMany({
        where: { permalink: { not: null }, ...PUBLISHED_PAGE_WHERE },
        select: { slug: true, permalink: true },
        orderBy: NEWEST_LAST,
      })
      .catch(withoutMissingColumn("Page")),
    // URL-PAGE-POST-c: a published post, and only while the blog is on.
    blogOn(prisma).then((on) =>
      on
        ? prisma.post
            .findMany({
              where: { permalink: { not: null }, ...PUBLISHED_POST_WHERE },
              select: { slug: true, permalink: true },
              orderBy: [{ publishedAt: { sort: "asc", nulls: "first" } }, NEWEST_LAST],
            })
            .catch(withoutMissingColumn("Post"))
        : [],
    ),
  ]);
  // A trust alias (about, om-os, contact, privacy; any case) keeps its
  // predictable route: its canonical, the sitemap and the footer all name that
  // route, so its permalink is not served. URL-PAGE-POST-b2 kept it that way: the
  // one old trust address a migration names (HF's `/om-os/`, ultraplan D1) is
  // answered by the 308 to the about page before the proxy runs
  // (lib/config-redirects.ts), so serving it would mean dropping that redirect
  // for every shop. Any other old address of a trust page needs a redirect, and
  // the log says so. A post has no alias: `/blog/about` is an ordinary post.
  const pages = storedPages.filter((row) => !isTrustPageSourceSlug(row.slug));
  warnUnservedTrustPages(storedPages);
  const map: PermalinkMap = Object.create(null);
  // Posts first, pages second, categories third, products last: should two
  // tables store the same permalink (the app check is not a constraint across
  // tables), the later one wins. The product wins — it is the page a migrated
  // shop's old URL most likely named — a catalogue entry wins over CMS content,
  // and a page (a standing address: nav, legal, about) wins over a post.
  for (const [kind, rows] of [
    ["post", posts],
    ["page", pages],
  ] as const) {
    for (const row of rows) {
      const key = row.permalink ? permalinkKey(row.permalink) : null;
      if (key && row.permalink) map[key] = { kind, slug: row.slug, permalink: row.permalink };
    }
  }
  for (const [kind, rows] of [
    ["category", categories],
    ["product", products],
  ] as const) {
    for (const row of rows) {
      const key = row.permalink ? permalinkKey(row.permalink) : null;
      if (key) map[key] = { kind, slug: row.slug };
    }
  }
  warnShadowedContent(
    [
      ...pages.map((row) => ({ table: "page" as const, ...row })),
      ...posts.map((row) => ({ table: "post" as const, ...row })),
      ...categories.map((row) => ({ table: "category" as const, ...row })),
      ...products.map((row) => ({ table: "product" as const, ...row })),
    ],
    map,
  );
  return map;
}

/**
 * URL-PAGE-POST-b2: a trust page with a stored permalink keeps its route, and
 * the log names the redirect that keeps its old address working. Only for an
 * address the shop could otherwise serve (`permalinkInEffect`): one a
 * next.config.ts redirect already answers (`/om-os/` → the about page) is left
 * alone, and with `urls.permalinks` off nothing is said. The redirect is named
 * the way `/admin/redirects` accepts it (`redirectInputError`): the source as
 * the lookup key (path only, no trailing slash) without a locale prefix — the
 * redirect answers in every locale — and the destination without one either,
 * the redirect keeps the reader's locale. An old address that is the route
 * itself (a migrated `/about/`, a typed `/da/contact`) already answers: no
 * redirect to name, and `/admin/redirects` would refuse it as the same page.
 * The source is the old address as a browser requests it (`requestPathOf`):
 * the redirect matcher compares the pathname as sent, percent-encoded.
 */
function warnUnservedTrustPages(rows: readonly { slug: string; permalink: string | null }[]): void {
  for (const row of rows) {
    if (!isTrustPageSourceSlug(row.slug) || !permalinkInEffect(row)) continue;
    const route = pageHref(row.slug, brand.defaultLocale);
    const from = requestPathOf(row.permalink ?? "").replace(LOCALE_SEGMENT_RE, "");
    const to = route.replace(LOCALE_SEGMENT_RE, "") || "/";
    if (!from || permalinkKey(from) === permalinkKey(to)) continue;
    console.warn(
      `[permalinks] page "${row.slug}" keeps its route ${route}: its permalink ${row.permalink} is not served — add a redirect from ${from} to ${to} in /admin/redirects.`,
    );
  }
}

/**
 * A stored permalink as the pathname a browser sends for it, with no trailing
 * slash (the form `/admin/redirects` stores): the URL parser keeps an escape as
 * it is written (WordPress's lower-case `%c3%b8` stays) and encodes a raw
 * character (`ø` → `%C3%B8`, a space → `%20`), so the redirect the log names is
 * the one `matchRedirect` hits. Empty segments collapse as in `permalinkKey`; a
 * permalink with no key gives "". One the parser reads differently from
 * `permalinkKey` (`//host/x`) is named from its key, encoded.
 */
function requestPathOf(permalink: string): string {
  const key = permalinkKey(permalink);
  if (!key) return "";
  let path: string;
  try {
    path = new URL(permalink.trim(), "http://x").pathname.replace(/\/{2,}/g, "/");
  } catch {
    path = "";
  }
  if (permalinkKey(path) !== key) path = new URL(key, "http://x").pathname;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** A page or post that lost its permalink to another row is named in the log, not dropped silently. */
function warnShadowedContent(holders: readonly PermalinkHolder[], map: PermalinkMap): void {
  if (!holders.some((h) => h.table === "page" || h.table === "post")) return;
  for (const { key, holders: held } of permalinkCollisions(holders)) {
    const served = map[key];
    for (const loser of held) {
      if (loser.table !== "page" && loser.table !== "post") continue;
      if (served.kind === loser.table && served.slug === loser.slug) continue;
      console.warn(`[permalinks] ${loser.table} "${loser.slug}" is not served at ${key}: the ${served.kind} "${served.slug}" holds it too and wins.`);
    }
  }
}

/**
 * The page (or post) permalinks the proxy serves with this map, as `slug →
 * stored spelling`: only a row that won its key. The one rule the sitemap, the
 * canonical, the feed and the links read, so none of them names an address the
 * proxy hands to another row.
 */
export function servedContentPermalinks(map: PermalinkMap, kind: ContentPermalinkKind): ReadonlyMap<string, string> {
  const served = new Map<string, string>();
  for (const target of Object.values(map)) {
    if (target.kind === kind) served.set(target.slug, target.permalink);
  }
  return served;
}

/** `servedContentPermalinks(map, "page")`. */
export function servedPagePermalinks(map: PermalinkMap): ReadonlyMap<string, string> {
  return servedContentPermalinks(map, "page");
}

/** The permalink map; cached for 60 s, empty on any failure. */
export async function loadPermalinkMap(): Promise<PermalinkMap> {
  if (cache && cache.expires > Date.now()) return cache.map;
  try {
    cache = { map: await readPermalinkMap(), expires: Date.now() + TTL_MS };
  } catch (e) {
    console.warn("[Proxy] permalink map load failed:", e);
    // Keep serving the last map that loaded (a migrated shop's addresses do
    // not vanish on one failed read), and ask again soon rather than in 60 s.
    cache = { map: cache?.map ?? Object.create(null), expires: Date.now() + RETRY_MS };
  }
  return cache.map;
}

/**
 * With `urls.permalinks` on, the page (or post) permalinks the proxy serves (the
 * cached map, `servedContentPermalinks`); off, an empty map and no read — so a
 * shop with the option off renders every page and post link exactly as before.
 * A post is in the map only while the blog is on (`readPermalinkMap`).
 */
export async function loadServedContentPermalinks(kind: ContentPermalinkKind): Promise<ReadonlyMap<string, string>> {
  if (!resolveUrlConfig().permalinks) return new Map();
  return servedContentPermalinks(await loadPermalinkMap(), kind);
}

/** `loadServedContentPermalinks("page")`. */
export function loadServedPagePermalinks(): Promise<ReadonlyMap<string, string>> {
  return loadServedContentPermalinks("page");
}

/** `loadServedContentPermalinks("post")`. */
export function loadServedPostPermalinks(): Promise<ReadonlyMap<string, string>> {
  return loadServedContentPermalinks("post");
}

/** Test seam: forget the cached map. */
export function resetPermalinkMapCache(): void {
  cache = null;
}

export type PermalinkRouting = {
  locales: readonly string[];
  defaultLocale: string;
  localePrefix?: "never";
};

/**
 * Where a request path is served from when it is a stored permalink, or `null`.
 *
 * Under the default `localePrefix` the path carries its locale (`/en/hegn/x/`)
 * and the permalink is the rest — a stored permalink never has the locale in
 * it (lib/urls.ts). A permalink asked for WITHOUT a locale (`/hegn/x/`, the
 * shape an old inbound link has) is answered `{ unprefixed: true }`: the proxy
 * then skips its older redirect rules and lets next-intl send it to the
 * reader's locale form, which is served on the next request. Under `"never"`
 * (one locale) the whole path is the permalink and the locale is the shop's
 * only one.
 */
export function resolvePermalinkRewrite(
  pathname: string,
  map: PermalinkMap,
  routing: PermalinkRouting,
): { path: string; locale: string } | { unprefixed: true } | null {
  let locale: string;
  let rest: string;
  if (routing.localePrefix === "never") {
    locale = routing.defaultLocale;
    rest = pathname;
  } else {
    const head = pathname.split("/")[1] ?? "";
    if (!routing.locales.includes(head)) {
      const key = permalinkKey(pathname);
      return key && map[key] ? { unprefixed: true } : null;
    }
    locale = head;
    rest = pathname.slice(head.length + 1);
  }
  const key = permalinkKey(rest);
  if (!key) return null;
  // A key always starts with `/`, so it can never name an inherited property.
  const hit = map[key];
  if (!hit) return null;
  if (hit.kind === "page" || hit.kind === "post") return { path: contentPermalinkPath(hit, locale), locale };
  return { path: `/${locale}/${hit.kind}/${encodeURIComponent(hit.slug)}`, locale };
}
