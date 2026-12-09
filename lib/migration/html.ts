/**
 * MIGD-4a — what the page checks read from one HTML document, old or new.
 * Pure and regex-based on purpose: a parity check compares a handful of fields
 * on up to 20,000 pages, and a DOM (jsdom) per page is neither needed nor
 * cheap. It reads, never renders: no script runs, nothing is fetched.
 *
 * Text is compared through `norm` (entities decoded, whitespace collapsed,
 * NFKC, lower case), so a page that only re-encodes "–" as `&#8211;` or
 * re-wraps a heading is the same page. Counts are taken inside the first
 * `<main>` (else `<body>`), so the new design's header and footer do not move them —
 * after React's streamed Suspense content is put back where it renders (`inlineStreamed`).
 *
 * Paragraphs, links and images count once each however often the page repeats
 * them (MIGD-WARN-DIFF-a): a WooCommerce theme prints a product's description
 * twice, as a desktop tab and a mobile accordion, and the new page prints it
 * once. A paragraph is its `norm`ed text, a link its resolved href, an image
 * the sorted set of resolved URLs it can load (a lazy loader's `data-src`/
 * `data-lazy-src`/`data-original` before `src`, plus its srcset's candidates and
 * a `<picture>`'s `<source>` ones, so a placeholder file every image shares does
 * not make them one — `imageKey`); an image with no URL but a `data:`
 * placeholder counts every time. Tables
 * are still counted per `<table>`. Both pages are counted by the same rule.
 */

export type PageExtract = {
  /** The document's first `<title>` outside any inline `<svg>` (a streamed one sits in the body). */
  title: string;
  description: string | null;
  /** Absolute, resolved against the page URL. */
  canonical: string | null;
  /** A `noindex`/`none` directive in a robots or googlebot meta tag, or in the X-Robots-Tag header. */
  noindex: boolean;
  ogImage: string | null;
  h1: string;
  /** The first `sku` in the page's JSON-LD, JSON-decoded. */
  sku: string | null;
  counts: { paragraphs: number; tables: number; links: number; images: number };
};

/**
 * HTML 4.01's 252 named entities, plus HTML5's upper-case AMP/LT/GT/QUOT/COPY/REG
 * — every name PHP's htmlentities() (so WordPress and WooCommerce) emits. Latin-1
 * by position from U+00A0; the rest as name:hex. A name outside the set stays
 * as written on both sides, so it still compares equal to itself.
 */
const LATIN1 =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot " +
  "cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml " +
  "Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
  "agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute " +
  "ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const OTHER =
  "quot:22 amp:26 lt:3c gt:3e apos:27 QUOT:22 AMP:26 LT:3c GT:3e COPY:a9 REG:ae OElig:152 oelig:153 Scaron:160 scaron:161 Yuml:178 " +
  "circ:2c6 tilde:2dc ensp:2002 emsp:2003 thinsp:2009 zwnj:200c zwj:200d lrm:200e rlm:200f ndash:2013 mdash:2014 lsquo:2018 " +
  "rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e dagger:2020 Dagger:2021 permil:2030 lsaquo:2039 rsaquo:203a euro:20ac " +
  "fnof:192 Alpha:391 Beta:392 Gamma:393 Delta:394 Epsilon:395 Zeta:396 Eta:397 Theta:398 Iota:399 Kappa:39a Lambda:39b Mu:39c " +
  "Nu:39d Xi:39e Omicron:39f Pi:3a0 Rho:3a1 Sigma:3a3 Tau:3a4 Upsilon:3a5 Phi:3a6 Chi:3a7 Psi:3a8 Omega:3a9 alpha:3b1 beta:3b2 " +
  "gamma:3b3 delta:3b4 epsilon:3b5 zeta:3b6 eta:3b7 theta:3b8 iota:3b9 kappa:3ba lambda:3bb mu:3bc nu:3bd xi:3be omicron:3bf " +
  "pi:3c0 rho:3c1 sigmaf:3c2 sigma:3c3 tau:3c4 upsilon:3c5 phi:3c6 chi:3c7 psi:3c8 omega:3c9 thetasym:3d1 upsih:3d2 piv:3d6 " +
  "bull:2022 hellip:2026 prime:2032 Prime:2033 oline:203e frasl:2044 weierp:2118 image:2111 real:211c trade:2122 alefsym:2135 " +
  "larr:2190 uarr:2191 rarr:2192 darr:2193 harr:2194 crarr:21b5 lArr:21d0 uArr:21d1 rArr:21d2 dArr:21d3 hArr:21d4 forall:2200 " +
  "part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220b prod:220f sum:2211 minus:2212 lowast:2217 radic:221a " +
  "prop:221d infin:221e ang:2220 and:2227 or:2228 cap:2229 cup:222a int:222b there4:2234 sim:223c cong:2245 asymp:2248 ne:2260 " +
  "equiv:2261 le:2264 ge:2265 sub:2282 sup:2283 nsub:2284 sube:2286 supe:2287 oplus:2295 otimes:2297 perp:22a5 sdot:22c5 " +
  "lceil:2308 rceil:2309 lfloor:230a rfloor:230b lang:27e8 rang:27e9 loz:25ca spades:2660 clubs:2663 hearts:2665 diams:2666";

let named: Map<string, string> | null = null;
function namedEntities(): Map<string, string> {
  if (named) return named;
  const map = new Map(LATIN1.split(" ").map((n, i) => [n, String.fromCodePoint(0xa0 + i)] as const));
  for (const pair of OTHER.split(" ")) {
    const [n, hex] = pair.split(":");
    map.set(n, String.fromCodePoint(parseInt(hex, 16)));
  }
  return (named = map);
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, e: string) => {
    if (e[0] !== "#") return namedEntities().get(e) ?? whole;
    const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The rest of a tag after its name: a quoted value may hold ">" (`content="over > 500 kr."`). */
const ATTRS = String.raw`(?:[^>"']|"[^"]*"|'[^']*')*`;
/** Where a tag name ends — never at a hyphen, so `<table-wrapper>` is not a `<table>`. */
const END = String.raw`(?=[\s/>])`;

/**
 * A tag regex in two parts: `head` finds where a tag may open (its `<` and name), `full` is
 * the whole match from there. MIGD-SCAN-UNTERMINATED: one global regex over ATTRS reads a
 * start tag that never closes to the end of the page, once per such tag — 20,000 `<img `
 * with no `>` took 2.4 s, and a source page may be 3 MB. `tagReader` asks `closer` first
 * and runs `full` only on a tag that closes, so every match is the one the global regex finds.
 * `close`, for a pattern whose match must end in a closing tag (`<p …>…</p>`), names that
 * closing tag's regex for the name `head` captured (null: none needed); a `bare` pattern has
 * no ">" after its head (an `<svg` read to its `</svg>`).
 */
type TagPattern = { head: RegExp; full: RegExp; close?: (name: string) => string | null; bare?: boolean };
const closeTag = (name: string) => String.raw`<\/${name}\s*>`;
const pattern = (head: string, rest = "", close?: string): TagPattern => ({
  head: new RegExp(head, "gi"),
  full: new RegExp(`${head}${ATTRS}>${rest}`, "iy"),
  ...(close ? { close: () => close } : {}),
});

/** A read longer than this is remembered; a shorter one costs no more than remembering it would. */
const LONG_READ = 64;
/**
 * Where a tag whose attributes start at `at` closes: its first ">" outside a quoted value
 * (what ATTRS + ">" matches), or -1 when the text ends first or a quote never closes. The
 * answer from a place in the text is the same whichever tag reads it, so a read that fails
 * or runs long marks every place it stood outside a quote with its answer, and a later read
 * that reaches one stops there with it: the text is read about once however many of its
 * tags never close, or close only at one far ">".
 */
function closer(html: string): (at: number) => number {
  /** The answer + 2 for each place a remembered read stood on; 0: not read. */
  let seen: Int32Array | null = null;
  const read = (at: number, answer?: number): number => {
    for (let i = at; i < html.length; ) {
      if (seen?.[i]) return answer ?? seen[i] - 2;
      if (answer !== undefined) seen![i] = answer + 2;
      const c = html[i];
      if (c === ">") return i;
      if (c === '"' || c === "'") {
        const shut = html.indexOf(c, i + 1);
        if (shut < 0) return -1;
        i = shut + 1;
      } else i++;
    }
    return -1;
  };
  return (at) => {
    const gt = read(at);
    if (gt < 0 || gt - at > LONG_READ) {
      seen ??= new Int32Array(html.length + 1);
      read(at, gt);
    }
    return gt;
  };
}

/**
 * `next(p, from)`: `p`'s first match in `html` at or after `from`, as its global regex finds it.
 * A comment head needs no ">". `full` runs only where it matches: its tag closes, and its closing
 * tag (if any) starts after that — no `</script>` after a `<script …>` means no match, found without
 * reading the rest of the page once per `<script`.
 */
function tagReader(html: string): (p: TagPattern, from: number) => RegExpExecArray | null {
  const closes = closer(html);
  const lastAt = new Map<string, number>();
  /** Where the last match of the closing-tag regex `src` starts, -1 for none (they never overlap). */
  const lastClose = (src: string): number => {
    let at = lastAt.get(src);
    if (at === undefined) {
      at = -1;
      const re = new RegExp(src, "gi");
      for (let m; (m = re.exec(html)); ) at = m.index;
      lastAt.set(src, at);
    }
    return at;
  };
  return ({ head, full, close, bare }, from) => {
    for (head.lastIndex = from; ; ) {
      const h = head.exec(html);
      if (!h) return null;
      const src = close?.((h[1] ?? "").toLowerCase()) ?? null;
      const last = src === null ? html.length : lastClose(src);
      // Where what follows the tag starts: right after the head for a comment or a bare pattern, else past its ">".
      const rest = last < head.lastIndex ? -1 : h[0] === "<!--" || bare ? head.lastIndex : closes(head.lastIndex) + 1;
      full.lastIndex = h.index;
      const m = rest > 0 && last >= rest ? full.exec(html) : null;
      if (m) return m;
      head.lastIndex = h.index + 1;
    }
  };
}
/** Every match of `p` in `html`, in order (what `matchAll` gave). */
function tagsIn(html: string, p: TagPattern): RegExpExecArray[] {
  const next = tagReader(html);
  const out: RegExpExecArray[] = [];
  for (let m = next(p, 0); m; m = next(p, m.index + m[0].length)) out.push(m);
  return out;
}
/** `html` with every match of `p` replaced by `fn(match)` (what `replace` gave). */
function replaceTags(html: string, p: TagPattern, fn: (m: RegExpExecArray) => string): string {
  let out = "";
  let at = 0;
  for (const m of tagsIn(html, p)) {
    out += html.slice(at, m.index) + fn(m);
    at = m.index + m[0].length;
  }
  return out + html.slice(at);
}

const startTag = (name: string) => pattern(`<${name}${END}`);
const element = (name: string) => pattern(`<${name}${END}`, `([\\s\\S]*?)${closeTag(name)}`, closeTag(name));
const ANY_TAG = pattern(`<\\/?([a-z][a-z0-9-]*)`);
/** Phrasing elements: their tags sit inside a word (`H<sub>2</sub>O` reads "H2O"); any other tag breaks it. */
const INLINE = new Set("a abbr b bdi bdo cite code data dfn em font i img kbd mark q s samp small span strong sub sup time tt u var wbr del ins".split(" "));
const SVG: TagPattern = {
  head: new RegExp(`<svg${END}`, "gi"),
  full: new RegExp(`<svg${END}[\\s\\S]*?${closeTag("svg")}`, "iy"),
  close: () => closeTag("svg"),
  bare: true,
};

/** Tag-free, decoded, collapsed text. */
export const textOf = (html: string) =>
  decodeEntities(replaceTags(html, ANY_TAG, (m) => (INLINE.has(m[1].toLowerCase()) ? "" : " "))).replace(/\s+/g, " ").trim();
/** The comparison form of a text. */
export const norm = (s: string | null | undefined) => (s ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
/**
 * Comments and raw-text elements, whichever opens first: a commented-out
 * `<script>` is a comment, a "<!--" inside a script string is script.
 */
const NOT_CONTENT: TagPattern = {
  head: new RegExp(String.raw`<!--|<(script|style|noscript|template)${END}`, "gi"),
  full: new RegExp(String.raw`<!--[\s\S]*?(?:-->|$)|<(script|style|noscript|template)${END}(${ATTRS})>([\s\S]*?)<\/\1\s*>`, "iy"),
  close: (name) => (name ? closeTag(name) : null),
};
const DIV_TAG = pattern(`<(\\/?)div${END}`);

/** The `</div>` closing the `<div` at `from`, past nested ones: [its start, its end]. */
function closeDiv(html: string, from: number): [number, number] | null {
  const next = tagReader(html);
  let depth = 0;
  for (let t = next(DIV_TAG, from); t; t = next(DIV_TAG, t.index + t[0].length)) {
    depth += t[1] ? -1 : 1;
    if (depth === 0) return [t.index, t.index + t[0].length];
  }
  return null;
}

/** Where a Suspense fallback ends: at its own `<!--/$-->`, past any nested boundary's markers. */
function fallbackEnd(html: string, from: number): number {
  const marks = /<!--(\/?)[$&][?!~]?-->/g;
  marks.lastIndex = from;
  let depth = 0;
  for (let m; (m = marks.exec(html)); ) {
    if (!m[1]) depth++;
    else if (depth-- === 0) return m.index;
  }
  return -1;
}

/**
 * React streams a Suspense boundary that resolves after the shell (Next.js
 * product and category pages, a streamed `generateMetadata`) as a hidden
 * `<div hidden id="S:n">` near `</body>`, then `$RC("B:m","S:n")` swaps it in
 * for the boundary's fallback (`$RS("S:n","P:m")` for a placeholder). Make the
 * swaps here, in order, so the content sits where a browser shows it — inside
 * `<main>`, not after it. A swap it cannot place leaves the page as sent.
 */
export function inlineStreamed(html: string): string {
  let doc = html;
  for (const [, kind, a, b] of html.matchAll(/\$R([CRS])\("([^"]+)","([^"]+)"/g)) {
    const [segmentId, targetId] = kind === "S" ? [a, b] : [b, a];
    const open = `<div hidden id="${segmentId}">`;
    const start = doc.indexOf(open);
    const close = start < 0 ? null : closeDiv(doc, start);
    if (!close) continue;
    const cut = doc.slice(0, start) + doc.slice(close[1]);
    const marker = `<template id="${targetId}"></template>`;
    const at = cut.indexOf(marker);
    const end = at < 0 ? -1 : kind === "S" ? at + marker.length : fallbackEnd(cut, at + marker.length);
    if (end >= 0) doc = cut.slice(0, at) + doc.slice(start + open.length, close[0]) + cut.slice(end);
  }
  return doc;
}

/** A tag's attributes, names lower-cased, values decoded. */
function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] ??= decodeEntities(m[3] ?? m[4] ?? m[5] ?? "").trim();
  }
  return out;
}

const first = (html: string, p: TagPattern) => tagReader(html)(p, 0)?.[1] ?? null;
const absolute = (raw: string | null | undefined, base: string) => (raw && URL.canParse(raw, base) ? new URL(raw, base).href : null);
/** A JSON string literal's body, decoded as JSON ("HF-Ø" is "HF-Ø"); a broken one keeps its characters. */
const jsonString = (raw: string): string => {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\(.)/g, "$1");
  }
};

/**
 * A robots value says noindex: a `noindex` or `none` directive, alone or for a
 * user agent (`googlebot: noindex`) — never the `none` of `max-image-preview:none`.
 */
export function robotsNoindex(value: string): boolean {
  return value.split(",").some((part) => {
    const directive = part.trim().toLowerCase().replace(/^(?!max-|unavailable_after)[a-z0-9_-]+\s*:\s*/, "");
    return directive === "noindex" || directive === "none";
  });
}

const isJsonLd = (tag?: string, tagAttrs?: string) =>
  tag?.toLowerCase() === "script" && (attrs(tagAttrs ?? "").type ?? "").split(";")[0].trim().toLowerCase() === "application/ld+json";

/**
 * Every `application/ld+json` body on the page, in document order, unparsed. A
 * block React streamed sits in its hidden `<div>` and counts just the same; a
 * commented-out one, or one cut off at the size cap, is not read.
 */
export const jsonLdBlocks = (html: string): string[] => tagsIn(html, NOT_CONTENT).filter((m) => isJsonLd(m[1], m[2])).map((m) => m[3]);

/** How many different keys; a null key is never the same as another, so it always counts. */
const distinct = (keys: Iterable<string | null>): number => {
  const seen = new Set<string>();
  let unkeyed = 0;
  for (const key of keys) {
    if (key === null) unkeyed++;
    else seen.add(key);
  }
  return seen.size + unkeyed;
};
/** Where lazy loaders keep an image's real URL: `data-src` (a3, lazysizes, Smush), `data-lazy-src` (WP Rocket, Jetpack), `data-original` (jQuery lazyload). */
const LAZY_SRC = /^data-(?:[\w-]+-)?src$|^data-original$/;
/** …and its real srcset: `data-srcset` (lazysizes, a3), `data-lazy-srcset` (WP Rocket). */
const LAZY_SRCSET = /^data-(?:[\w-]+-)?srcset$/;
const isUrl = (v: string | undefined): v is string => !!v && !/^data:/i.test(v);
const resolve = (raw: string, base: string) => absolute(raw, base) ?? raw;
const lazyFirst = (a: Record<string, string>, lazy: RegExp, plain: string) => [
  ...Object.keys(a).filter((name) => lazy.test(name)).sort().map((name) => a[name]),
  a[plain],
];
/**
 * A srcset's candidate URLs by the HTML grammar: a URL runs to whitespace (a
 * CDN's `w_300,h_200` keeps its comma) and drops trailing commas; its
 * descriptors (`640w`, `2x`) run to the next comma.
 */
function srcsetUrls(value: string): string[] {
  const urls: string[] = [];
  for (let i = 0; i < value.length; ) {
    while (i < value.length && /[\s,]/.test(value[i])) i++;
    const start = i;
    while (i < value.length && !/\s/.test(value[i])) i++;
    const url = value.slice(start, i);
    if (!url.endsWith(",")) while (i < value.length && value[i] !== ",") i++;
    const bare = url.replace(/,+$/, "");
    if (bare) urls.push(bare);
  }
  return urls;
}
/** The real URLs of a srcset attribute set: the first of a lazy loader's or `srcset` that names one; `data:` candidates are never a URL. */
const srcsetOf = (a: Record<string, string>): string[] => {
  for (const v of lazyFirst(a, LAZY_SRCSET, "srcset")) {
    const urls = v ? srcsetUrls(v).filter(isUrl) : [];
    if (urls.length) return urls;
  }
  return [];
};
/**
 * An image's identity: the set of URLs it can load — its URL (a lazy loader's
 * real one before `src`, whose placeholder may be one file every image shares),
 * every candidate of its real srcset, and inside a `<picture>` of each
 * `<source>`'s — sorted, so candidate order, widths and spelling do not make
 * another image. Images that share a fallback `src` but differ in a srcset are
 * two; the same srcset printed twice is one. No URL at all: null, counted every time.
 */
const imageKey = (a: Record<string, string>, sources: string[], base: string): string | null => {
  const own = lazyFirst(a, LAZY_SRC, "src").find(isUrl);
  const urls = new Set([...(own ? [own] : []), ...srcsetOf(a), ...sources].map((u) => resolve(u, base)));
  return urls.size ? JSON.stringify([...urls].sort()) : null;
};
/** A `<picture>` or an `<img>` start tag. */
const PICTURE_OR_IMG = pattern(`<(picture|img)${END}`);
/** …and an `<img>` alone, once no `</picture>` is left: every `<picture>` after that point is no picture. */
const LONE_IMG = pattern(`<(img)${END}`);
const PICTURE_CLOSE = /<\/picture\s*>/gi;
/**
 * Each `<img>`'s key, in document order. A `<picture>` runs to the first
 * `</picture>` after it (its `<img>`s then share its `<source>` sets); one with
 * no `</picture>` after it is no picture, and its `<img>`s count as lone ones.
 * Linear: once no `</picture>` is left after one point, none is left after any
 * later one, so a page of unclosed `<picture>`s is not searched to its end each time.
 */
const imageKeys = (main: string, base: string): (string | null)[] => {
  const keys: (string | null)[] = [];
  const next = tagReader(main);
  const close = new RegExp(PICTURE_CLOSE);
  let closeLeft = true;
  for (let m = next(PICTURE_OR_IMG, 0); m; ) {
    const after = m.index + m[0].length;
    if (m[1].toLowerCase() === "img") {
      keys.push(imageKey(attrs(m[0]), [], base));
      m = next(closeLeft ? PICTURE_OR_IMG : LONE_IMG, after);
      continue;
    }
    close.lastIndex = after;
    const end = closeLeft ? close.exec(main) : null;
    if (!end) {
      closeLeft = false;
      m = next(LONE_IMG, m.index + 1);
      continue;
    }
    const body = main.slice(after, end.index);
    const sources = tagsIn(body, startTag("source")).flatMap((s) => srcsetOf(attrs(s[0])));
    for (const i of tagsIn(body, startTag("img"))) keys.push(imageKey(attrs(i[0]), sources, base));
    m = next(PICTURE_OR_IMG, close.lastIndex);
  }
  return keys;
};

export function extractPage(html: string, opts: { url: string; xRobotsTag?: string | null }): PageExtract {
  const jsonLd: string[] = [];
  // Script, style, noscript and template bodies are not content, and may hold "<h1>" in a string.
  const doc = replaceTags(inlineStreamed(html), NOT_CONTENT, (m) => {
    if (isJsonLd(m[1], m[2])) jsonLd.push(m[3] ?? "");
    return " ";
  });
  const skuMatch = jsonLd.join("\n").match(/"sku"\s*:\s*(?:"((?:[^"\\]|\\.)*)"|(-?\d+(?:\.\d+)?))/);

  const metas = tagsIn(doc, startTag("meta")).map((m) => attrs(m[0]));
  const meta = (key: "name" | "property", value: string) => metas.find((a) => a[key]?.toLowerCase() === value)?.content ?? null;
  const links = tagsIn(doc, startTag("link")).map((m) => attrs(m[0]));
  const canonical = links.find((a) => (a.rel ?? "").toLowerCase().split(/\s+/).includes("canonical"))?.href;
  const robots = metas.filter((a) => ["robots", "googlebot"].includes(a.name?.toLowerCase() ?? "")).map((a) => a.content ?? "");

  const main = first(doc, element("main")) ?? first(doc, pattern(`<body${END}`, String.raw`([\s\S]*?)(?:<\/body\s*>|$)`)) ?? doc;
  // The first <title> outside an inline <svg>: Next.js streams a late one into the body, not the head.
  const titleRaw = first(replaceTags(doc, SVG, () => " "), element("title"));
  const h1Raw = first(doc, element("h1"));
  return {
    title: titleRaw ? textOf(titleRaw) : "",
    description: meta("name", "description"),
    canonical: absolute(canonical, opts.url),
    noindex: [...robots, opts.xRobotsTag ?? ""].some(robotsNoindex),
    ogImage: absolute(meta("property", "og:image") ?? meta("name", "og:image"), opts.url),
    h1: h1Raw ? textOf(h1Raw) : "",
    sku: skuMatch ? (skuMatch[1] !== undefined ? jsonString(skuMatch[1]) : skuMatch[2]) : null,
    counts: {
      paragraphs: new Set(tagsIn(main, element("p")).map((m) => norm(textOf(m[1]))).filter((t) => t !== "")).size,
      tables: tagsIn(main, startTag("table")).length,
      links: new Set(tagsIn(main, startTag("a")).map((m) => attrs(m[0]).href).filter(Boolean).map((href) => absolute(href, opts.url) ?? href)).size,
      images: distinct(imageKeys(main, opts.url)),
    },
  };
}

/**
 * What a page looks like at a glance: its title and h1. Equal fingerprints =
 * the same template saying the same thing. Never null: a 404 page with neither
 * is still a readable 404 page (`"|"`), and a page that also has neither matches it.
 */
export const fingerprint = (p: Pick<PageExtract, "title" | "h1">) => `${norm(p.title)}|${norm(p.h1)}`;
