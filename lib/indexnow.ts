import "server-only";

import { after } from "next/server";
import { getBrand } from "@/lib/brand";
import { isTrustPageSourceSlug } from "@/lib/canonical-public-routes";
import { pageHref, permalinkKey, postHref, productHref, resolveUrlConfig } from "@/lib/urls";
import { PUBLISHED_PAGE_WHERE, PUBLISHED_POST_WHERE } from "@/lib/permalinks/content";
import { readPermalinkMap } from "@/lib/permalinks/resolve-request";

/**
 * IndexNow ping on publish (FEAT3-a) — tells the engines that honour the
 * protocol (Bing, Yandex, Seznam, Naver; Google does not) which URLs just
 * changed, so they recrawl now instead of at the sitemap's next visit.
 *
 * The contract every call site relies on:
 *  - `scheduleIndexNowPing(change)` — fire-and-forget, after the write. It
 *    never throws and never blocks the write that triggered it; every failure
 *    ends in ONE `console.warn`. The POST runs in `after()`, so a serverless
 *    invocation stays alive until it completes.
 *  - A change pings the URL that is public NOW (`isPublic` + `newSlug`) and
 *    the URL that WAS public before the write (`wasPublic` + `oldSlug`): a
 *    rename pings old and new, an unpublish or delete pings the URL that just
 *    went away (IndexNow takes a URL that now 404s as a change too), and a
 *    draft that stays a draft pings nothing.
 *  - Silent unless the runtime flag `indexNow` is on AND `INDEXNOW_KEY` is set
 *    AND this is a production deployment with a real public origin: https, not
 *    localhost / 127.0.0.1 / `*.localhost`. On Vercel only `VERCEL_ENV=
 *    production` pings (a `*.vercel.app` production host is fine); off Vercel
 *    only `NODE_ENV=production` does, so `pnpm dev` with the real `brand.url`
 *    never pings.
 *  - Products ping only with ecommerce on, posts only with the blog on — the
 *    gates app/sitemap.ts applies.
 *  - A page or post with a stored `permalink` pings the address the proxy
 *    serves it at (URL-PAGE-POST-c2 posts, -c3 pages): its permalink while
 *    `urls.permalinks` is on and the row holds that key, else its route — the
 *    one rule the sitemap and the feed read (`servedContentPermalinks` +
 *    `pageHref`/`postHref`). A trust page (about, om-os, contact, privacy)
 *    always keeps its route, as in the sitemap.
 *  - Every path is built by the link helpers of lib/urls.ts, so it follows
 *    `urls.trailingSlash` and `urls.localePrefix` the way the sitemap does
 *    (INDEXNOW-TRAILING-SLASH): with `brand.urls` unset it is `/{locale}/…`
 *    byte for byte.
 *  - A path is a `{locale}` template — the placeholder `hreflangFor` in
 *    `i18n/routing.ts` already uses — expanded to every configured locale, so
 *    `/da/product/x` and `/en/product/x` both reach the engine. A path without
 *    the placeholder is sent as-is.
 *
 * Who calls it: the product/page/post write handlers in lib/tools/*, the admin
 * server actions and the blog plugin's actions — after a successful write.
 * Deliberately NOT called from `content.import_site`, sitepack restore, the
 * product CSV import, the Google Sheets sync, Hoptify, seeds or
 * `reset-demo-data`: a bulk load is not a publish event, and the sitemap still
 * carries every URL for the next crawl.
 */

export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const INDEXNOW_KEY_PATH = "/.well-known/indexnow-key.txt";
/** The protocol's own limit per POST. */
export const INDEXNOW_MAX_URLS_PER_CALL = 100;
const INDEXNOW_TIMEOUT_MS = 5_000;
const LOCALE_PLACEHOLDER = "{locale}";
/**
 * The engine's placeholder `brand.url` (brand.config.ts on a fresh scaffold).
 * A self-hosted production shop with no `domain` row, no NEXT_PUBLIC_APP_URL
 * and no VERCEL_* env resolves to it and would otherwise ping the vendor host
 * with its own key. Pinned as a literal, not read from brand.config: a fork
 * that sets its real domain there must keep pinging.
 */
const VENDOR_ORIGIN = "https://cartwright.app";
/** IndexNow keys: 8–128 chars of [A-Za-z0-9-]. Anything else is treated as unset. */
const KEY_SHAPE = /^[A-Za-z0-9-]{8,128}$/;

export type IndexNowKind = "product" | "page" | "post";

/** What a finished write changed, as the call site knows it. */
export type IndexNowChange = {
  kind: IndexNowKind;
  /** The slug before the write (update, rename, delete). Omit on create. */
  oldSlug?: string | null;
  /** The slug after the write. Omit on delete. */
  newSlug?: string | null;
  /** Was the row public before the write? (`published`, not soft-deleted.) */
  wasPublic: boolean;
  /** Is the row public after the write? */
  isPublic: boolean;
  /**
   * A page's or post's stored `permalink` column (URL-PAGE-POST-c2/-c3). No
   * write that pings changes it — only the migration import fills it — so the
   * value before the write is the value after it. Whether the proxy SERVES it
   * is decided at ping time (`servedChangePermalinks`), never from the column
   * alone.
   */
  permalink?: string | null;
};

/** The configured key, or null when it is missing or not a valid IndexNow key. */
export function indexNowKey(): string | null {
  const key = process.env.INDEXNOW_KEY?.trim() ?? "";
  return KEY_SHAPE.test(key) ? key : null;
}

/**
 * The origin a ping may name, or null when this deployment must stay silent.
 * Previews and local runs would otherwise tell an engine about URLs that do
 * not exist on the public host — or exist with a different key file.
 */
export function indexNowOrigin(publicUrl: string): string | null {
  const vercelEnv = process.env.VERCEL_ENV?.trim();
  // On Vercel only the production deployment pings. Off Vercel only a
  // production build does — `pnpm dev` with the real brand.url, a key and the
  // flag on would otherwise ping the live site's URLs from a laptop.
  const production = vercelEnv ? vercelEnv === "production" : process.env.NODE_ENV === "production";
  if (!production) return null;
  let parsed: URL;
  try {
    parsed = new URL(publicUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost")) {
    return null;
  }
  // A shop whose production host IS `*.vercel.app` may ping; anything else
  // naming that host (a local build, a self-hosted copy) must not.
  if (host.endsWith(".vercel.app") && vercelEnv !== "production") return null;
  // The unconfigured fallback is the vendor's host, never this shop's.
  if (parsed.origin === VENDOR_ORIGIN) return null;
  return parsed.origin;
}

/** `{locale}` path templates for the three entity kinds that ping. */
export const indexNowPath = {
  // URL5: a change knows only the slug, so the ping names the pattern address
  // (backlog URL5-a2).
  product: (slug: string): string => productHref({ slug, permalink: null }, LOCALE_PLACEHOLDER),
  /**
   * Trust slugs (`about`, `om-os`, `contact`, `privacy`) resolve to their
   * canonical route, whatever permalink they store (the proxy never serves it).
   * URL-PAGE-POST-c3: pass only a permalink the proxy serves for THIS page
   * (`servedChangePermalinks`), never the raw column. Without one the address
   * is the route `pageHref` and the sitemap name.
   */
  page: (slug: string, servedPermalink?: string | null): string =>
    pageHref({ slug, permalink: isTrustPageSourceSlug(slug) ? null : servedPermalink ?? null }, LOCALE_PLACEHOLDER),
  /**
   * URL-PAGE-POST-c2: pass only a permalink the proxy serves for THIS post
   * (`servedChangePermalinks`), never the raw column. Without one — every shop
   * with `urls.permalinks` off — the address is the route `postHref` and the
   * sitemap name.
   */
  post: (slug: string, servedPermalink?: string | null): string =>
    postHref({ slug, permalink: servedPermalink ?? null }, LOCALE_PLACEHOLDER),
};

/**
 * A page's or post's served permalink on each side of the write; `null` = that
 * side is at its route. `beforeAlsoRoute`: the map after the write cannot tell
 * which of the two addresses the side before was at, so both are pinged.
 */
export type ServedPermalinks = { before: string | null; after: string | null; beforeAlsoRoute?: boolean };

/**
 * The kinds whose hold on a key outranks this kind's in the permalink map
 * (`readPermalinkMap`: post < page < category < product).
 */
const OUTRANKED_BY: Record<"page" | "post", readonly string[]> = {
  post: ["page", "category", "product"],
  page: ["category", "product"],
};

/**
 * URL-PAGE-POST-c2 (posts) / -c3 (pages) — which side of a page or post change
 * the proxy serves at the row's permalink, judged from the map as the tables
 * hold it AFTER the write (`readPermalinkMap`, uncached: the proxy's 60 s
 * cache may predate it).
 *  - After: public now and the row holds the key — the rule the sitemap uses.
 *  - Before: the row held the key (still does, renamed), or nobody that
 *    outranks it holds it now — it just let go of it (unpublish, delete), and
 *    the other tables did not change with this write, so nobody else held it
 *    then either; a post holding a page's key now is one the page outranked
 *    until it let go. A key a kind that outranks this one holds now (a
 *    product, a category; a page over a post) was theirs before too: the row
 *    was at its route.
 *  - Before, when ANOTHER post stores the same key (two posts, a trailing-slash
 *    twin; `@unique` is per spelling): which of the two held it before the
 *    write is not in the map after it — the write may have handed the key over
 *    (unpublish, delete, publish) or moved the tie-break (the map orders two
 *    posts by `publishedAt`, then by age — PERMALINK-MAP-ORDER — so an edit
 *    that changes the date can move the key). So the side before pings both
 *    the permalink and the route; a ping of an unchanged address is harmless.
 *    It is the same map the proxy serves from, so the two agree on the
 *    winner by construction. A twin is known without
 *    a read when it holds the key now; when THIS post holds it, the published
 *    posts are read once more to ask (`anotherPostStores`) — only for a post
 *    that was public before, after every gate has passed.
 * A page twin is judged the same way (`anotherPageStores`).
 * `undefined` when there is nothing to judge (a product, no permalink, the
 * option off): the caller keeps the route paths.
 */
export async function servedChangePermalinks(change: IndexNowChange): Promise<ServedPermalinks | undefined> {
  const permalink = change.permalink?.trim();
  if (change.kind === "product" || !permalink || !resolveUrlConfig().permalinks) return undefined;
  const kind = change.kind;
  const key = permalinkKey(permalink);
  if (!key) return undefined;
  const holder = (await readPermalinkMap())[key];
  // Every write path passes the row's slug after the write as `newSlug`; the
  // slug before is free after a rename, so only `newSlug` can name this row.
  const heldByThis =
    change.isPublic && holder?.kind === kind && Boolean(change.newSlug) && holder.slug === change.newSlug;
  const anotherStores = kind === "post" ? anotherPostStores : anotherPageStores;
  const twin =
    holder?.kind === kind && (!heldByThis || (change.wasPublic && (await anotherStores(key, holder.slug))));
  return {
    after: heldByThis ? permalink : null,
    before: !holder || !OUTRANKED_BY[kind].includes(holder.kind) ? permalink : null,
    beforeAlsoRoute: twin,
  };
}

/** Does a published post other than `slug` store a permalink with this key? */
async function anotherPostStores(key: string, slug: string): Promise<boolean> {
  const { prisma } = await import("@/lib/db");
  const rows = await prisma.post.findMany({
    where: { permalink: { not: null }, ...PUBLISHED_POST_WHERE },
    select: { slug: true, permalink: true },
  });
  return rows.some((row) => row.slug !== slug && Boolean(row.permalink) && permalinkKey(row.permalink ?? "") === key);
}

/**
 * Does a published page other than `slug` store a permalink with this key? A
 * trust page is no twin: the map never serves its permalink.
 */
async function anotherPageStores(key: string, slug: string): Promise<boolean> {
  const { prisma } = await import("@/lib/db");
  const rows = await prisma.page.findMany({
    where: { permalink: { not: null }, ...PUBLISHED_PAGE_WHERE },
    select: { slug: true, permalink: true },
  });
  return rows.some(
    (row) =>
      row.slug !== slug &&
      !isTrustPageSourceSlug(row.slug) &&
      Boolean(row.permalink) &&
      permalinkKey(row.permalink ?? "") === key,
  );
}

/**
 * Pure: the `{locale}` path templates a change should ping — the URL public
 * now and the URL public before the write, deduped; `[]` when neither exists
 * (a draft edited, a draft deleted, a row created as a draft).
 */
export function indexNowPathsForChange(change: IndexNowChange, served?: ServedPermalinks): string[] {
  const toPath = (slug: string, permalink: string | null | undefined): string =>
    change.kind === "product" ? indexNowPath.product(slug) : indexNowPath[change.kind](slug, permalink);
  const paths = new Set<string>();
  if (change.isPublic && change.newSlug) paths.add(toPath(change.newSlug, served?.after));
  if (change.wasPublic && change.oldSlug) {
    paths.add(toPath(change.oldSlug, served?.before));
    if (served?.beforeAlsoRoute) paths.add(toPath(change.oldSlug, null));
  }
  return [...paths];
}

/** Expands templates against `locales`, prefixes `origin`, dedupes, keeps order. */
export function indexNowUrlList(
  paths: readonly string[],
  locales: readonly string[],
  origin: string,
): string[] {
  const urls = new Set<string>();
  for (const path of paths) {
    if (!path.startsWith("/")) continue;
    if (path.includes(LOCALE_PLACEHOLDER)) {
      for (const locale of locales) urls.add(`${origin}${path.replaceAll(LOCALE_PLACEHOLDER, locale)}`);
    } else {
      urls.add(`${origin}${path}`);
    }
  }
  return [...urls];
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Mirrors app/sitemap.ts: a product URL exists only with ecommerce on, a post
 * URL only with the blog on. Pages always exist.
 */
function kindIsServed(
  brand: { ecommerceEnabled: boolean; features: { blog?: boolean } },
  kind: IndexNowKind | undefined,
): boolean {
  if (kind === "product") return brand.ecommerceEnabled;
  if (kind === "post") return Boolean(brand.features.blog);
  return true;
}

/**
 * Schedule the ping for a finished write without touching the response.
 * `after()` runs the callback once the response is sent and keeps the
 * serverless function alive until it finishes; outside a request scope
 * (unit tests, scripts) it throws and we fall back to a loose promise —
 * `pingIndexNow` never throws. Same recipe as `scheduleRegistryHit`
 * (lib/registry-stats.ts) and `scheduleLeadTriage` (app/api/inquiries).
 */
export function scheduleIndexNowPing(change: IndexNowChange): void {
  let paths: string[];
  try {
    // The paths come from the link helpers of lib/urls.ts, which throw on a
    // `brand.urls` block they refuse; the write that called us must not.
    paths = indexNowPathsForChange(change);
  } catch (err) {
    console.warn("[indexnow] ping skipped:", err instanceof Error ? err.message : err);
    return;
  }
  if (paths.length === 0) return;
  try {
    after(() => pingIndexNow(paths, change.kind, change));
  } catch {
    void pingIndexNow(paths, change.kind, change);
  }
}

/**
 * Submit the given `{locale}` path templates to IndexNow. Resolves without
 * throwing in every case. Write paths go through `scheduleIndexNowPing`, which
 * passes the `change` too: a page or post change re-derives its paths from
 * the permalink map once every gate has passed (a silent shop reads nothing).
 */
export async function pingIndexNow(
  paths: readonly string[],
  kind?: IndexNowKind,
  change?: IndexNowChange,
): Promise<void> {
  try {
    if (paths.length === 0) return;
    const key = indexNowKey();
    if (!key) return;
    const brand = await getBrand();
    if (!brand.features.indexNow) return;
    if (!kindIsServed(brand, kind)) return;
    const origin = indexNowOrigin(brand.url);
    if (!origin) return;

    const served = change ? await servedChangePermalinks(change) : undefined;
    const servedPaths = change && served ? indexNowPathsForChange(change, served) : paths;
    const urlList = indexNowUrlList(servedPaths, brand.locales, origin);
    if (urlList.length === 0) return;
    // The protocol's `host` is a hostname — never a port.
    const host = new URL(origin).hostname;
    const keyLocation = `${origin}${INDEXNOW_KEY_PATH}`;

    const results = await Promise.allSettled(
      chunk(urlList, INDEXNOW_MAX_URLS_PER_CALL).map(async (urls) => {
        const res = await fetch(INDEXNOW_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ host, key, keyLocation, urlList: urls }),
          signal: AbortSignal.timeout(INDEXNOW_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }),
    );
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failures.length > 0) {
      const first = failures[0].reason;
      console.warn(
        `[indexnow] ${failures.length} of ${results.length} ping(s) failed:`,
        first instanceof Error ? first.message : first,
      );
    }
  } catch (err) {
    console.warn("[indexnow] ping skipped:", err instanceof Error ? err.message : err);
  }
}
