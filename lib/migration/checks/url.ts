import type { MigrationFetcher } from "../fetch";

/**
 * MIGD `url.parity` — does every frozen old path still land on the new host?
 * Pure over an injected fetcher (a `migrationFetcher` bound to the new host).
 *
 * Each frozen URL's path + query is requested on the new host and redirects are
 * followed by hand, at most `URL_PARITY_MAX_HOPS`, never off its origin (scheme,
 * host and port — a redirect to http or another port is off-site). Then:
 *
 *   200                         same               (pass when expect=same)
 *   308/301 → 200, only a "/"   same-modulo-slash  (warn)
 *   one redirect → 200          redirect           (pass when expect=301)
 *   two+ redirects → 200, or a loop past the hop cap   chain  (fail)
 *   … → 404 / … → 410           missing / gone     (pass only when expect=gone)
 *   000 / 5xx / 429 at any hop  inconclusive       (never a fail)
 *   anything else               error              (403, any other 2xx, an empty 200, off-origin redirect, no Location,
 *                                                   or a URL the check cannot read — it never throws)
 *
 * A query is part of the identity: a Woo variation URL (`?attribute_pa_*`) is
 * its own row, requested with its own query, and a redirect that drops the
 * query is a `redirect`, not a slash difference. Through a temporary hop
 * (302/303/307) an expected 301 is only a warn.
 *
 * B124 (a): a `missing` row the runner can explain as a product Woo hides,
 * which the import therefore created here as a draft (B119 b), is the owner's
 * choice, not a loss: `draftByB119` turns it into class `draft-by-b119`,
 * status `skip`. It is counted and listed apart, never a fail and never a
 * pass, so the page checks leave it out too (they read pass and warn only).
 */

export const URL_PARITY_MAX_HOPS = 3;
/** The most rows a summary lists, of the non-passes and of the drafts by B119 alike. */
export const URL_PARITY_LIST_CAP = 20;

export type UrlExpect = "same" | "301" | "gone";
export type UrlParityClass = "same" | "same-modulo-slash" | "redirect" | "chain" | "missing" | "gone" | "error" | "inconclusive" | "draft-by-b119";
export type UrlParityStatus = "pass" | "warn" | "fail" | "inconclusive" | "skip";
/** `oldUrl` is the frozen absolute source URL; only its path + query travel to the new host. */
export type UrlParityEntry = { oldUrl: string; expect?: UrlExpect; newPath?: string | null };
export type UrlParityResult = {
  oldUrl: string;
  targetUrl: string;
  finalUrl: string;
  variant: boolean;
  expect: UrlExpect;
  class: UrlParityClass;
  status: UrlParityStatus;
  /** The last hop's HTTP status (0 = no response) and every hop taken on the new host. */
  http: number;
  hops: { url: string; status: number }[];
  detail?: string;
};

/** A WooCommerce variation URL: global (`attribute_pa_*`) or local (`attribute_*`) attribute. */
export const isVariantQuery = (url: URL) => [...url.searchParams.keys()].some((k) => k.startsWith("attribute_"));

const stripSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** An http(s) URL, or null — never a throw. */
function httpUrl(raw: string, base?: URL): URL | null {
  const url = URL.canParse(raw, base) ? new URL(raw, base) : null;
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url : null;
}

/** The row's URLs, or why they cannot be read (a check never throws on its input). */
function readInput(entry: UrlParityEntry, targetOrigin: string): { old: URL; origin: URL } | { unreadable: string } {
  const old = httpUrl(entry.oldUrl);
  if (!old) return { unreadable: "the frozen URL is not an http(s) URL" };
  const origin = httpUrl(targetOrigin);
  if (!origin) return { unreadable: "the target origin is not an http(s) URL" };
  if (entry.newPath && !httpUrl(entry.newPath, origin)) return { unreadable: "the expected newPath is not a URL path" };
  return { old, origin };
}

export async function classifyUrl(
  entry: UrlParityEntry,
  ctx: { targetOrigin: string; fetch: MigrationFetcher; maxHops?: number },
): Promise<UrlParityResult> {
  const expect = entry.expect ?? "same";
  const input = readInput(entry, ctx.targetOrigin);
  if ("unreadable" in input) {
    // Input the check cannot read is an error row, and nothing is requested.
    return {
      oldUrl: entry.oldUrl, targetUrl: "", finalUrl: "", variant: false,
      expect, class: "error", status: "fail", http: 0, hops: [], detail: input.unreadable,
    };
  }
  const { old, origin } = input;
  // Path and query are assigned, never resolved against the origin: a source
  // path `//old.example.test/a` is a network-path reference, and resolving it
  // would send the request to the SOURCE host.
  const target = new URL(origin.origin);
  target.pathname = old.pathname;
  target.search = old.search;
  const maxHops = ctx.maxHops ?? URL_PARITY_MAX_HOPS;
  const hops: UrlParityResult["hops"] = [];
  let current = target;

  const done = (cls: UrlParityClass, detail?: string): UrlParityResult => {
    const temporary = hops.slice(0, -1).some((h) => h.status !== 301 && h.status !== 308);
    const expectedFinal = entry.newPath ? new URL(entry.newPath, origin).href : null;
    const verdict = judge(cls, temporary, expect, expectedFinal, current.href);
    const why = verdict.detail ?? detail;
    const http = hops.at(-1)?.status ?? 0;
    return {
      oldUrl: entry.oldUrl, targetUrl: target.href, finalUrl: current.href, variant: isVariantQuery(old),
      expect, class: cls, status: verdict.status, http, hops, ...(why ? { detail: why } : {}),
    };
  };

  for (;;) {
    const res = await ctx.fetch(current.href);
    hops.push({ url: current.href, status: res.status });
    if (res.outcome === "inconclusive") return done("inconclusive", res.reason);
    if (res.outcome !== "answer") return done("error", res.reason);
    const s = res.status;
    if (s >= 300 && s < 400) {
      if (hops.length > maxHops) return done("chain", `still redirecting after ${maxHops} hops`);
      if (!res.location) return done("error", `HTTP ${s} without Location`);
      const next = URL.canParse(res.location, current) ? new URL(res.location, current) : null;
      if (!next) return done("error", `HTTP ${s} with an unreadable Location`);
      // The origin, not the host: an https→http downgrade or another port is not the new site.
      if (next.origin !== origin.origin) return done("error", `redirect leaves ${origin.origin} for ${next.origin}`);
      current = next;
      continue;
    }
    const redirects = hops.length - 1;
    if (s === 404) return done("missing");
    if (s === 410) return done("gone");
    if (redirects >= 2) return done("chain", `${redirects} redirects before the page`);
    if (s !== 200) return done("error", `HTTP ${s}`);
    if (redirects === 0) return done("same");
    const slashOnly =
      current.search === target.search &&
      current.pathname !== target.pathname &&
      stripSlash(current.pathname) === stripSlash(target.pathname);
    return done(slashOnly ? "same-modulo-slash" : "redirect");
  }
}

/** The row's verdict: the class judged against what the frozen row expects. */
function judge(cls: UrlParityClass, temporary: boolean, expect: UrlExpect, expectedFinal: string | null, finalUrl: string) {
  const v = (status: UrlParityStatus, detail?: string) => ({ status, detail });
  if (cls === "inconclusive") return v("inconclusive");
  if (expect === "gone") return v(cls === "missing" || cls === "gone" ? "pass" : "fail");
  if (expect === "same") return v(cls === "same" ? "pass" : cls === "same-modulo-slash" ? "warn" : "fail");
  if (cls !== "redirect" && cls !== "same-modulo-slash") return v("fail");
  if (expectedFinal && expectedFinal !== finalUrl) return v("fail", `redirects to ${finalUrl}, expected ${expectedFinal}`);
  return v(temporary ? "warn" : "pass");
}

/**
 * The only `missing` row a draft can explain: one that expects the page to stay, and whose 404 is its own address's,
 * a trailing slash aside. A 404 behind a redirect to another address is that redirect's — and, as in the classifier,
 * the query is part of the address, so a redirect that drops or changes it leads elsewhere. A row that expects a
 * redirect fails on the redirect, whatever is at its own address.
 */
export function isOwnMissing(result: UrlParityResult): boolean {
  if (result.class !== "missing" || result.status !== "fail" || result.expect !== "same") return false;
  const final = httpUrl(result.finalUrl);
  const target = httpUrl(result.targetUrl);
  return !!final && !!target && final.search === target.search && stripSlash(final.pathname) === stripSlash(target.pathname);
}

/**
 * B124 (a): a `missing` row whose old address is a product here as a draft, because Woo hides it (B119 b). The
 * caller decides that from this site's product and the shop's own catalog visibility; any other row is returned as it is.
 */
export function draftByB119(result: UrlParityResult): UrlParityResult {
  if (!isOwnMissing(result)) return result;
  const detail = `a draft by B119: Woo hides this product, so the import created it here as a draft, and its old address answers HTTP ${result.http} until it is published here`;
  return { ...result, class: "draft-by-b119", status: "skip", detail };
}

/** Why the shop could not say whether Woo hides a draft's product: no key (or half of one), a refused key, or any other failed read. */
export type DraftUnreadReason = "no key" | "refused" | "read failed";
/**
 * The draft lookup's word on one frozen path whose product here is the import's draft: Woo hides it, or why that could
 * not be read. A path it does not name — not such a draft, or one Woo shows — is not explained.
 */
export type DraftVerdict = "hidden" | DraftUnreadReason;

/**
 * A `missing` row with the lookup's verdict applied: hidden is a draft by B119; an unread verdict keeps the row
 * missing (a fail, never a pass or a skip) and says why it could not be checked; no verdict returns it as it is.
 */
export function withDraftVerdict(result: UrlParityResult, verdict: DraftVerdict | undefined): UrlParityResult {
  if (verdict === undefined) return result;
  if (verdict === "hidden") return draftByB119(result);
  if (!isOwnMissing(result)) return result;
  return { ...result, detail: `a draft here; whether Woo hides it could not be read (${verdict})` };
}

export type UrlParitySummary = {
  status: UrlParityStatus;
  counts: Record<UrlParityStatus, number>;
  classes: Partial<Record<UrlParityClass, number>>;
  processed: number;
  /** At most `URL_PARITY_LIST_CAP` non-pass rows: fails, then inconclusive, then warns. A draft by B119 is not one of them. */
  firstErrors: UrlParityResult[];
  /** At most `URL_PARITY_LIST_CAP` rows of class `draft-by-b119`: they do not answer, by the owner's choice (B124 a). */
  draftByB119: UrlParityResult[];
};

/** The order the summary weighs and lists non-passes in. A `skip` row (a draft by B119) is none of them. */
export const URL_PARITY_ORDER = ["fail", "inconclusive", "warn"] as const;

export function summarizeUrlParity(results: readonly UrlParityResult[]): UrlParitySummary {
  const counts: Record<UrlParityStatus, number> = { pass: 0, warn: 0, fail: 0, inconclusive: 0, skip: 0 };
  const classes: Partial<Record<UrlParityClass, number>> = {};
  for (const r of results) {
    counts[r.status]++;
    classes[r.class] = (classes[r.class] ?? 0) + 1;
  }
  const status = results.length === 0 ? "skip" : (URL_PARITY_ORDER.find((s) => counts[s] > 0) ?? "pass");
  const firstErrors = URL_PARITY_ORDER.flatMap((s) => results.filter((r) => r.status === s)).slice(0, URL_PARITY_LIST_CAP);
  const drafts = results.filter((r) => r.class === "draft-by-b119").slice(0, URL_PARITY_LIST_CAP);
  return { status, counts, classes, processed: results.length, firstErrors, draftByB119: drafts };
}

/** One draft by B119 as the board's table lists it: the old address, the address asked here, and what it answered. */
export type ParityDraftRow = { oldUrl: string; targetUrl: string; http: number };
export type ParityDrafts = { total: number; first: ParityDraftRow[] };

/**
 * The drafts by B119 a stored url.parity summary keeps (`draftByB119`, counted in `classes["draft-by-b119"]`), read
 * for the board's table: at most `URL_PARITY_LIST_CAP` rows, a row without a string `oldUrl` left out, and a total
 * never below the rows listed. Null without one — a run from before B124 (a) included. The summary is stored JSON, so
 * nothing in it is trusted to have the shape the runner wrote.
 */
export function parityDraftsOf(summary: unknown): ParityDrafts | null {
  if (!summary || typeof summary !== "object") return null;
  const { draftByB119: rows, classes } = summary as { draftByB119?: unknown; classes?: unknown };
  const first: ParityDraftRow[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (first.length === URL_PARITY_LIST_CAP) break;
    const { oldUrl, targetUrl, http } = (row ?? {}) as { oldUrl?: unknown; targetUrl?: unknown; http?: unknown };
    if (typeof oldUrl !== "string" || !oldUrl) continue;
    first.push({ oldUrl, targetUrl: typeof targetUrl === "string" ? targetUrl : "", http: Number.isInteger(http) ? (http as number) : 0 });
  }
  const counted = (classes as Record<string, unknown> | null | undefined)?.["draft-by-b119"];
  const total = Math.max(first.length, Number.isSafeInteger(counted) ? (counted as number) : 0);
  return total === 0 ? null : { total, first };
}

/** The board's line for a run with drafts by B119: how many, and the first of them. Nothing to say without one. */
export function draftByB119Detail(total: number, listed: readonly UrlParityResult[]): string | undefined {
  if (total === 0) return undefined;
  const shown = listed.map((r) => r.oldUrl).join(", ");
  const more = total > listed.length ? `, and ${total - listed.length} more` : "";
  const noun = total === 1 ? "old address is a product" : "old addresses are products";
  return `${total} ${noun} Woo hides, imported here as a draft (B119), so ${total === 1 ? "it does" : "they do"} not answer until published here — not counted as missing: ${shown}${more}`;
}
