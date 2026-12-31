/**
 * Ren redirect-matchning — INGEN prisma/server-only, så proxy.ts (edge) kan
 * importere den. Matcher en pathname mod en redirect-map (locale-uafhængigt) og
 * returnerer destinationen + status, eller null.
 */

import { LOCALE_SEGMENT_RE, isDottedSegment } from "@/lib/urls";

export type RedirectRule = { to: string; status: number };
export type RedirectMap = Record<string, RedirectRule>;

/** First segments both proxies' LEGACY_SLUG_MAP answers before the merchant redirects are read. Pinned to them by a test. */
export const ENGINE_LEGACY_SEGMENTS = ["konto", "kurv", "ordre", "kategori", "produkt", "kontakt", "anmeld"] as const;

/**
 * A configured locale segment (`brand.locales`) at the start of a path — what
 * `matchRedirect` strips before the lookup. `/da` or `/en` on the shipped config.
 */
export const LOCALE_RE = LOCALE_SEGMENT_RE;

/**
 * Options the proxy reads from `brand.urls` (URL2); absent = today's behaviour.
 * `origin` is the request's own origin (`req.nextUrl.origin`): a rule whose
 * absolute destination is the request's own address on it is a self-loop
 * (`isSelfLoop`), like a relative one.
 */
export type MatchRedirectOptions = { trailingSlash?: boolean; origin?: string };

export function matchRedirect(
  pathname: string,
  map: RedirectMap,
  options: MatchRedirectOptions = {},
): { to: string; status: number } | null {
  const localeMatch = pathname.match(LOCALE_RE);
  const locale = localeMatch ? localeMatch[0] : ""; // "/da" | "/en" | ""
  const base = locale ? pathname.slice(locale.length) || "/" : pathname;

  // Sources are stored without a trailing slash (`normalizeFromPath`), but with
  // `urls.trailingSlash` on a request may arrive in either form — so the lookup
  // reads both as one. With the option off Next strips the slash first, and the
  // key is the path unchanged.
  // Prøv locale-strippet sti først, så den rå (hvis nogen lagde locale i fromPath).
  // Both are looked up in their one spelling (`canonicalMap`): `/l%c3%a5ger`,
  // `/l%C3%A5ger` and `/låger` are one source. An ASCII path without `%` is its
  // own canonical form, so such a request finds exactly what it found before.
  const index = canonicalMap(map);
  const rule =
    index.get(canonicalSourcePath(withoutTrailingSlash(base))) ??
    index.get(canonicalSourcePath(withoutTrailingSlash(pathname)));
  if (!rule) return null;
  // A rule that sends the reader back to this address in any spelling serves
  // nothing but a loop: the address answers by itself instead.
  if (isSelfLoop(pathname, rule.to, options.origin)) return null;

  let to = rule.to;
  if (!/^https?:\/\//i.test(to)) {
    // Relativ destination → bevar locale-prefix.
    const path = to.startsWith("/") ? to : `/${to}`;
    to = `${locale}${options.trailingSlash ? withSlash(path) : path}`;
  }
  const status = rule.status === 302 ? 302 : 301;
  return { to, status };
}

/** `/a/` → `/a`; the root stays `/`. */
function withoutTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

/**
 * The form proxy.ts's trailing-slash rule would send `path` to
 * (`trailingSlashRedirect` in lib/urls.ts), so a merchant redirect lands in one
 * hop instead of 301 → 308: a slash is added when the last segment has no dot,
 * and a path that already ends in one, or whose last segment has a dot
 * (`isDottedSegment`, the same rule as the link), is left as it is. Query and
 * fragment stay after the slash.
 */
function withSlash(path: string): string {
  const cut = path.search(/[?#]/);
  const pathname = cut === -1 ? path : path.slice(0, cut);
  const rest = cut === -1 ? "" : path.slice(cut);
  if (pathname.endsWith("/")) return path;
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  if (last === "" || isDottedSegment(last)) return path;
  return `${pathname}/${rest}`;
}

/**
 * Normalisér en bruger-indtastet fromPath: leading slash, ingen trailing slash,
 * and one spelling for an encoded character (`canonicalSourcePath`), so
 * `/om-børn`, `/om-b%C3%B8rn` and WordPress's `/om-b%c3%b8rn` are stored and
 * compared as one source.
 */
export function normalizeFromPath(input: string): string {
  let p = input.trim();
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return canonicalSourcePath(p);
}

/**
 * Characters that stay (or become) a percent-escape in a canonical path: the
 * ones that would change the path's structure or meaning if written raw (`/`,
 * `?`, `#`, `%`, and `\`, which a URL parser reads as `/`), and whitespace and
 * control characters, which `normalizeFromPath`'s trim would eat or a URL
 * parser encodes anyway.
 */
const KEEP_ENCODED = /[\s\x00-\x1f\x7f%/?#\\]/u;
const ESCAPE_RUN = /(?:%[0-9a-f]{2})+/gi;
const MALFORMED_ESCAPE = /%(?![0-9a-f]{2})/i;
const RAW_TO_ENCODE = /[\s\x00-\x1f\x7f]/gu;
const encodeChar = (ch: string) => encodeURIComponent(ch);

function canonicalSegment(segment: string): string {
  // A `%` that starts no escape (`50%-off`, `%zz`): the segment's escapes are
  // left as they are written, so nothing can turn into an escape it was not.
  // Raw whitespace is still encoded, as the URL parser does to a request.
  if (!segment.includes("%") || MALFORMED_ESCAPE.test(segment)) return segment.replace(RAW_TO_ENCODE, encodeChar);
  // ignoreBOM: a leading U+FEFF is a character of the path, not a marker to drop.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return segment
    .replace(RAW_TO_ENCODE, encodeChar)
    .replace(ESCAPE_RUN, (run) => {
      const bytes = new Uint8Array(run.length / 3);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
      let text: string;
      try {
        text = decoder.decode(bytes);
      } catch {
        return run.toUpperCase(); // not UTF-8 (a Latin-1 `%F8`): one spelling of the bytes
      }
      return Array.from(text, (ch) => (KEEP_ENCODED.test(ch) ? encodeChar(ch) : ch)).join("");
    });
}

/**
 * The one spelling of a source path that the store keeps and the matcher
 * compares: per `/`-segment, every percent-escape that is UTF-8 is decoded to
 * its character, except the characters in `KEEP_ENCODED`, which stay escapes
 * in upper-case hex (so a stored `/a%2Fb` never becomes `/a/b`, and `%25`
 * never starts a new escape); escapes that are not UTF-8 are upper-cased; raw
 * whitespace/control characters are encoded. There is NO Unicode
 * normalisation: the result is the code points a route reads from the address
 * (`decodeURIComponent` does not normalise either), so an NFD `/ko%CC%88b` and
 * an NFC `/k%C3%B6b` are two sources, as they are two addresses — the NFD one
 * does not find a product saved as `köb`, and an NFD → NFC redirect is a real
 * redirect. Decoded Unicode was chosen over an encoded form because it is what
 * the merchant typed and reads in `/admin/redirects`. A segment with a
 * malformed escape keeps its escapes as written. ASCII letters keep their case
 * (paths stay case-sensitive). Idempotent:
 * `canonicalSourcePath(canonicalSourcePath(x)) === canonicalSourcePath(x)`.
 * Never throws.
 */
export function canonicalSourcePath(path: string): string {
  if (isPlainAscii(path)) return path;
  return path.split("/").map(canonicalSegment).join("/");
}

/** No escape and no character outside printable ASCII: the canonical form is the path itself. */
function isPlainAscii(path: string): boolean {
  return !/[^\x21-\x24\x26-\x7e/]/.test(path);
}

const canonicalMaps = new WeakMap<RedirectMap, Map<string, RedirectRule>>();

/**
 * The map keyed by each stored source's one spelling (`canonicalSourcePath`),
 * built once per map object (load.ts keeps one for 60 s). Two stored spellings
 * of one source — rows saved before sources had one spelling — resolve the
 * same way every time: the key already in canonical form wins, else the
 * smallest stored key in sort order. The losing row is never served, and the
 * next save of that source replaces it (`otherSpellingsOf`).
 */
export function canonicalMap(map: RedirectMap): Map<string, RedirectRule> {
  let index = canonicalMaps.get(map);
  if (index) return index;
  index = new Map();
  for (const key of Object.keys(map).sort()) {
    const canonical = canonicalSourcePath(key);
    if (key === canonical || !index.has(canonical)) index.set(canonical, map[key]);
  }
  canonicalMaps.set(map, index);
  return index;
}

/**
 * True when a redirect from `source` to `to` sends the reader back to `source`
 * itself, in any spelling: the destination's pathname — relative, or absolute
 * on `origin` (the request's own), its query off — compared with the source as
 * a route reads both (trailing slash off, escapes decoded; locale segment off,
 * except that an absolute destination in ANOTHER locale is that locale's page,
 * not this one). Both sides are compared in their one spelling
 * (`canonicalSourcePath`, which is how a route reads them). A
 * row like that serves nothing but a loop, so it is inactive everywhere: the
 * matcher answers the address by itself, `/admin/redirects` and the CSV import
 * refuse to write one, and the CSV planner does not count a saved one as a
 * source. A legacy `/l%c3%a5ger → /låger` (one page in two spellings) is one.
 */
export function isSelfLoop(source: string, to: string, origin?: string): boolean {
  const into = landingAddress(to, origin);
  if (into === null) return false;
  const from = addressOf(source);
  const intoLocale = /^https?:\/\//i.test(to) ? localeOf(into) : "";
  if (intoLocale !== "" && intoLocale !== localeOf(from)) return false;
  return (into.replace(LOCALE_RE, "") || "/") === (from.replace(LOCALE_RE, "") || "/");
}

const localeOf = (path: string) => path.match(LOCALE_RE)?.[0] ?? "";

/**
 * A path as a route reads it: query/hash off, leading slash, a raw `\` read
 * as `/` (a URL parser does that for http(s), so `/a\..\b` and `/x\b` are
 * followed to `/b` and `/x/b`; an escaped `%5C` stays a character), escapes
 * decoded (`canonicalSourcePath`), `.`/`..` segments resolved
 * (`withoutDotSegments`), no trailing slash.
 */
function addressOf(path: string): string {
  let p = path.replace(/[?#].*$/, "").trim();
  if (!p.startsWith("/")) p = `/${p}`;
  p = p.replace(/\\/g, "/");
  return withoutTrailingSlash(withoutDotSegments(canonicalSourcePath(withoutTrailingSlash(p))));
}

/**
 * Resolves `.` and `..` segments in a rooted path the way a URL parser does
 * (`new URL("/a/../b", base).pathname` is `/b`), so `/b → /a/../b` or
 * `/b → ./b` is the same page as `/b → /b`: the browser follows such a
 * Location to the source itself. Runs on the canonical form, where an encoded
 * `%2e` is already `.`, as the URL parser also reads it. `..` above the root
 * stays at the root. The trailing slash a final `.` or `..` leaves is not
 * kept: `addressOf` drops it anyway.
 */
function withoutDotSegments(path: string): string {
  if (!/(^|\/)\.\.?(\/|$)/.test(path)) return path;
  const out: string[] = [];
  for (const segment of path.split("/").slice(1)) {
    if (segment === "..") out.pop();
    else if (segment !== ".") out.push(segment);
  }
  return `/${out.join("/")}`;
}

/** The address a destination lands on on this site; null for another origin, or an unknown one. */
function landingAddress(to: string, origin: string | undefined): string | null {
  if (!/^https?:\/\//i.test(to)) return addressOf(to);
  if (origin === undefined) return null;
  try {
    const url = new URL(to);
    return url.origin === new URL(origin).origin ? addressOf(url.pathname) : null;
  } catch {
    return null;
  }
}

/**
 * The saved sources that are another spelling of a source being written (a
 * legacy row saved as `/l%c3%a5ger` before sources had one spelling, when
 * `/låger` is written): the write replaces them, so one source is one row.
 */
export function otherSpellingsOf(sources: Iterable<string>, saved: Iterable<string>): string[] {
  const written = new Set(sources);
  return [...saved].filter((key) => !written.has(key) && written.has(normalizeFromPath(key)));
}

/**
 * The source path a RELATIVE destination is looked up under when the reader
 * follows it: the query/hash is not part of the pathname, `matchRedirect`
 * strips the locale prefix before the lookup, and `normalizeFromPath` is how
 * every source is stored. The CSV planner (./import.ts) and the single-create
 * rule (./store.ts) go through this so "is a source" means the same thing at
 * plan time as at request time.
 */
export function stripLocaleAndQuery(path: string): string {
  return relativePathOf(path).replace(LOCALE_RE, "") || "/";
}

/**
 * A relative destination as the router sees it once the browser has followed
 * it: query/hash off, a raw `\` read as `/`, normalised like a stored source,
 * and `.`/`..` segments resolved (`withoutDotSegments`, the same resolver as
 * `addressOf`) — so `/a/../en/c` is judged as the `/en/c` the browser asks
 * for, and `/../c` as `/c`. A path without `\` or a dot segment comes out
 * exactly as `normalizeFromPath` gives it.
 */
export function relativePathOf(path: string): string {
  const normalized = normalizeFromPath(path.replace(/[?#].*$/, "").replace(/\\/g, "/"));
  return withoutTrailingSlash(withoutDotSegments(normalized));
}
