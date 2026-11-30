import type { WooSnapshot, WooStoreImage, WooWpMedia } from "@/lib/woo/types";

/**
 * W21-live-3a — which image files a WooCommerce import has to copy, and every old address each one answers
 * at. Pure: no network, no database, no `server-only`; it reads one snapshot and fetches nothing.
 *
 * The file to copy (`sourceUrl`) is the upload as it was before WordPress scaled it: the media post's
 * `original_image`, a basename in the directory of its `source_url` (WordPress 6.8.1
 * `wp_get_original_image_url()`), else wp/v2's `source_url`, else the Store API's `src` when wp/v2 did not
 * answer for the image. `-scaled` is never dropped from a name by guesswork: only the media post says what
 * the original is. Its size is not known here — wp/v2's `filesize` is the scaled file's — so a cap on the
 * original's bytes belongs to the fetch, which has the `-scaled` file among the aliases to fall back on.
 *
 * `aliases` are the old addresses of that one file — the original itself (`original`), the `-scaled` copy,
 * `src`, `thumbnail`, every `srcset` candidate and wp/v2's sizes (`size`) — on the shop's own host only:
 * that is the host whose `/wp-content/uploads/` paths the new site will answer for. One address belongs to
 * one file; a second file claiming it is listed in `aliasClashes` and the first keeps it.
 *
 * Refused, listed and never fetched: an address that does not parse (or a `data:` URL), one not on https,
 * one on another host than the shop's (a CDN), and an SVG (by path or by wp/v2's mime type). A refused image
 * is in no product's list, so the next one in Woo's order becomes that product's first.
 */

export type WooMediaAlias = { url: string; kind: "original" | "size"; width: number | null; height: number | null };
export type WooMediaEntry = { sourceUrl: string; wpMediaId: number | null; alt: string; aliases: WooMediaAlias[] };
export type WooMediaRefusal = { url: string; externalId: string; reason: "offHost" | "notHttps" | "svg" | "unparseable" };
/** `url` stays an alias of `keptIn`; `droppedFrom` claimed it too. */
export type WooMediaAliasClash = { url: string; keptIn: string; droppedFrom: string };
export type WooMediaManifest = {
  /** Keyed by sourceUrl, deduped across products. */
  entries: Map<string, WooMediaEntry>;
  /** Woo product id → sourceUrls in Woo's order; [0] is the hero. Every product is a key, an empty list when none is kept. */
  products: Map<string, string[]>;
  refused: WooMediaRefusal[];
  aliasClashes: WooMediaAliasClash[];
};

type Resolved = { sourceUrl: string; wpMediaId: number | null; alt: string; aliases: WooMediaAlias[] };
type Refused = { url: string; reason: WooMediaRefusal["reason"] };

/** WordPress's size suffix, `-300x300.jpg`. */
const SIZE_SUFFIX = /-(\d+)x(\d+)\.[a-z0-9]+$/i;

const normHost = (host: string) => host.trim().toLowerCase().replace(/\.$/, "");

function parse(raw: unknown, base?: string): URL | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    return new URL(raw.trim(), base);
  } catch {
    return null;
  }
}

/**
 * A bare file name: nothing that could climb out of the directory or turn into a query, fragment or scheme.
 * Whitespace and control characters are refused too — URL parsing trims the ends and drops tabs and
 * newlines, so ` ..` or `.\t.` would otherwise resolve to `..` — and so is `:` (`https:..`, `http:x.jpg`).
 * WordPress's `sanitize_file_name()` strips all of these from an upload's name, so a real one never has them.
 */
function isBasename(name: unknown): name is string {
  return typeof name === "string" && name !== "." && name !== ".." && /^[^/\\?#%:\s\p{Cc}]+$/u.test(name);
}

const dirOf = (url: URL) => url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);

/** `name` resolved in the directory of `attached`, or null unless the result is a file in that very directory. */
function originalIn(attached: URL, name: unknown): URL | null {
  if (!isBasename(name)) return null;
  const url = parse(name, attached.href);
  if (!url || url.origin !== attached.origin || url.pathname.endsWith("/") || dirOf(url) !== dirOf(attached)) return null;
  return url;
}

const dim = (n: unknown): number | null => (typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null);

function reasonFor(url: URL | null, mime: string, storeHost: string): Refused["reason"] | null {
  if (!url || url.protocol === "data:") return "unparseable";
  if (url.protocol !== "https:") return "notHttps";
  if (normHost(url.hostname) !== storeHost) return "offHost";
  if (/\.svgz?$/i.test(url.pathname) || mime === "image/svg+xml") return "svg";
  return null;
}

/** A size alias with the width and height its name carries, else the ones given. */
function sized(url: URL | null, width: number | null = null, height: number | null = null): { url: URL | null; kind: "size"; width: number | null; height: number | null } {
  const suffix = url ? SIZE_SUFFIX.exec(url.pathname) : null;
  return suffix ? { url, kind: "size", width: dim(Number(suffix[1])), height: dim(Number(suffix[2])) } : { url, kind: "size", width, height };
}

/** `<url> <n>w, <url> <n>w`: each candidate, with the width its descriptor names. */
function srcsetCandidates(srcset: unknown): { url: URL | null; width: number | null }[] {
  if (typeof srcset !== "string") return [];
  return srcset
    .split(/,\s+/)
    .map((part) => part.trim().replace(/,$/, "").split(/\s+/))
    .filter(([url]) => url)
    .map(([url, descriptor]) => ({ url: parse(url), width: dim(Number(/^(\d+)w$/.exec(descriptor ?? "")?.[1])) }));
}

function resolve(image: WooStoreImage, media: WooWpMedia | undefined, storeHost: string): Resolved | Refused {
  const src = parse(image.src);
  const attached = media ? parse(media.source_url) : null;
  const details = media?.media_details;
  const original = attached ? originalIn(attached, details?.original_image) : null;
  const chosen = original ?? attached ?? src;
  const mime = typeof media?.mime_type === "string" ? media.mime_type.toLowerCase() : "";
  const reason = reasonFor(chosen, mime, storeHost);
  if (reason || !chosen) return { url: chosen?.href ?? (typeof image.src === "string" ? image.src : ""), reason: reason ?? "unparseable" };

  const attachedDims = [dim(details?.width), dim(details?.height)] as const;
  const dimsOf = (url: URL | null) => (url && attached && url.href === attached.href ? attachedDims : ([null, null] as const));
  const candidates = [
    { url: chosen, kind: "original" as const, width: dimsOf(chosen)[0], height: dimsOf(chosen)[1] },
    sized(attached, ...attachedDims),
    sized(src, ...dimsOf(src)),
    sized(parse(image.thumbnail)),
    ...srcsetCandidates(image.srcset).map((c) => sized(c.url, c.width)),
    ...Object.values(details?.sizes ?? {}).map((s) => sized(parse(s?.source_url), dim(s?.width), dim(s?.height))),
  ];
  const aliases: WooMediaAlias[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    // Only the shop's own https addresses: those are the paths the new site will answer for.
    if (!c.url || c.url.protocol !== "https:" || normHost(c.url.hostname) !== storeHost || seen.has(c.url.href)) continue;
    seen.add(c.url.href);
    aliases.push({ url: c.url.href, kind: c.kind, width: c.width, height: c.height });
  }
  const text = (s: unknown) => (typeof s === "string" ? s.trim() : "");
  return {
    sourceUrl: chosen.href,
    wpMediaId: Number.isSafeInteger(image.id) && image.id > 0 ? image.id : null,
    alt: text(image.alt) || text(media?.alt_text),
    aliases,
  };
}

export function planWooMedia(snapshot: WooSnapshot, opts: { storeHost: string }): WooMediaManifest {
  const storeHost = normHost(opts.storeHost);
  const mediaById = new Map<number, WooWpMedia>();
  for (const row of snapshot.wpMedia) if (row && !mediaById.has(row.id)) mediaById.set(row.id, row);

  const products = new Map<string, string[]>();
  const refused: WooMediaRefusal[] = [];
  const refusedSeen = new Set<string>();
  const kept: Resolved[] = [];
  for (const product of snapshot.products) {
    const externalId = String(product.id);
    const list = products.get(externalId) ?? [];
    products.set(externalId, list);
    for (const image of Array.isArray(product.images) ? product.images : []) {
      if (!image || typeof image !== "object") continue;
      const r = resolve(image, mediaById.get(image.id), storeHost);
      if ("reason" in r) {
        const key = `${externalId} ${r.url}`;
        if (!refusedSeen.has(key)) refused.push({ url: r.url, externalId, reason: r.reason });
        refusedSeen.add(key);
        continue;
      }
      kept.push(r);
      if (!list.includes(r.sourceUrl)) list.push(r.sourceUrl);
    }
  }

  // Every file owns its own address before any alias is handed out, so no size of one file can take another's original.
  const entries = new Map<string, WooMediaEntry>();
  const owner = new Map<string, string>();
  for (const r of kept) {
    const entry = entries.get(r.sourceUrl);
    if (!entry) entries.set(r.sourceUrl, { sourceUrl: r.sourceUrl, wpMediaId: r.wpMediaId, alt: r.alt, aliases: [] });
    else {
      entry.alt ||= r.alt;
      entry.wpMediaId ??= r.wpMediaId;
    }
    owner.set(r.sourceUrl, r.sourceUrl);
  }
  const aliasClashes: WooMediaAliasClash[] = [];
  const clashSeen = new Set<string>();
  const held = new Map<string, Set<string>>();
  for (const r of kept) {
    const entry = entries.get(r.sourceUrl);
    if (!entry) continue;
    const mine = held.get(r.sourceUrl) ?? new Set<string>();
    held.set(r.sourceUrl, mine);
    for (const alias of r.aliases) {
      const keptIn = owner.get(alias.url) ?? r.sourceUrl;
      if (keptIn !== r.sourceUrl) {
        const key = `${alias.url} ${r.sourceUrl}`;
        if (!clashSeen.has(key)) aliasClashes.push({ url: alias.url, keptIn, droppedFrom: r.sourceUrl });
        clashSeen.add(key);
        continue;
      }
      owner.set(alias.url, r.sourceUrl);
      if (mine.has(alias.url)) continue;
      mine.add(alias.url);
      entry.aliases.push(alias);
    }
  }
  return { entries, products, refused, aliasClashes };
}
