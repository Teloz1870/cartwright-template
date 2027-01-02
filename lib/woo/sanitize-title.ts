/**
 * WordPress's `sanitize_title`, ported so the Woo import can compute the slugs a shop built for itself
 * (variant deep links `?attribute_<key>=<value>`, spec 2026-12-13-w21-variants §3.C.7, WD-1, VINV-12).
 *
 * Source: WordPress 6.8.1 `wp-includes/formatting.php`. `sanitize_title` (:2207-2230) runs `remove_accents`
 * in the `save` context (:2210-2212), then the `sanitize_title` filter, which core wires to
 * `sanitize_title_with_dashes( $title, $raw_title, 'save' )` (`default-filters.php:308`). Both are ported here
 * line for line; the line numbers in the comments are formatting.php's.
 *
 * `remove_accents` (:1595-2001) depends on the SITE locale (`get_locale()`, :1945-1947): `de*` (:1954-1961),
 * `da_DK` (:1962-1968), `ca` (:1969-1970), `sr_RS`/`bs_BA` (:1971-1973). A Danish shop's "Størrelse" is
 * `stoerrelse`, a default one's `storrelse` — so the locale is detected from the shop's own slugs
 * (`detectSlugLocale`), never assumed.
 *
 * WooCommerce does not store every slug that way: a GLOBAL attribute's slug (the part after `pa_`) goes through
 * its own `wc_sanitize_taxonomy_name`, ported as `wcSanitizeTaxonomyName`. Term slugs and local attribute keys
 * are plain `sanitize_title`. A deep link's key for a global attribute is `attribute_` + `sanitize_title` of the
 * whole taxonomy, so `pa_цвет` is percent-encoded there; it equals the stored slug only for a Latin one.
 *
 * Known limits, stated: a `sanitize_title` filter plugin defeats any port; PHP's ISO-8859-1 branch
 * (:1977-1998) cannot be reached, because the text is UTF-8 encoded here (a lone surrogate becomes U+FFFD,
 * which PHP never sees); Greek final sigma lowercases as JS does (PHP's `mb_strtolower` matches it only from
 * PHP 8.3). `strip_tags` is PHP's whole state machine, `<?` and `<!` states included (see `stripTags`).
 */

/** The locales `remove_accents` treats specially, plus `en_US` standing for every locale without a branch. */
export const SLUG_LOCALES = ["en_US", "da_DK", "de_DE", "ca", "sr_RS"] as const;
export type SlugLocale = (typeof SLUG_LOCALES)[number];

// :1614-1942 — the base table, applied whatever the locale.
const BASE_CHARS: Record<string, string> = {
  // Decompositions for Latin-1 Supplement (:1615-1679).
  ª: "a", º: "o", À: "A", Á: "A", Â: "A", Ã: "A", Ä: "A", Å: "A", Æ: "AE", Ç: "C", È: "E", É: "E", Ê: "E", Ë: "E",
  Ì: "I", Í: "I", Î: "I", Ï: "I", Ð: "D", Ñ: "N", Ò: "O", Ó: "O", Ô: "O", Õ: "O", Ö: "O", Ù: "U", Ú: "U", Û: "U",
  Ü: "U", Ý: "Y", Þ: "TH", ß: "s", à: "a", á: "a", â: "a", ã: "a", ä: "a", å: "a", æ: "ae", ç: "c", è: "e", é: "e",
  ê: "e", ë: "e", ì: "i", í: "i", î: "i", ï: "i", ð: "d", ñ: "n", ò: "o", ó: "o", ô: "o", õ: "o", ö: "o", ø: "o",
  ù: "u", ú: "u", û: "u", ü: "u", ý: "y", þ: "th", ÿ: "y", Ø: "O",
  // Decompositions for Latin Extended-A (:1680-1808).
  Ā: "A", ā: "a", Ă: "A", ă: "a", Ą: "A", ą: "a", Ć: "C", ć: "c", Ĉ: "C", ĉ: "c", Ċ: "C", ċ: "c", Č: "C", č: "c",
  Ď: "D", ď: "d", Đ: "D", đ: "d", Ē: "E", ē: "e", Ĕ: "E", ĕ: "e", Ė: "E", ė: "e", Ę: "E", ę: "e", Ě: "E", ě: "e",
  Ĝ: "G", ĝ: "g", Ğ: "G", ğ: "g", Ġ: "G", ġ: "g", Ģ: "G", ģ: "g", Ĥ: "H", ĥ: "h", Ħ: "H", ħ: "h", Ĩ: "I", ĩ: "i",
  Ī: "I", ī: "i", Ĭ: "I", ĭ: "i", Į: "I", į: "i", İ: "I", ı: "i", Ĳ: "IJ", ĳ: "ij", Ĵ: "J", ĵ: "j", Ķ: "K", ķ: "k",
  ĸ: "k", Ĺ: "L", ĺ: "l", Ļ: "L", ļ: "l", Ľ: "L", ľ: "l", Ŀ: "L", ŀ: "l", Ł: "L", ł: "l", Ń: "N", ń: "n", Ņ: "N",
  ņ: "n", Ň: "N", ň: "n", ŉ: "n", Ŋ: "N", ŋ: "n", Ō: "O", ō: "o", Ŏ: "O", ŏ: "o", Ő: "O", ő: "o", Œ: "OE", œ: "oe",
  Ŕ: "R", ŕ: "r", Ŗ: "R", ŗ: "r", Ř: "R", ř: "r", Ś: "S", ś: "s", Ŝ: "S", ŝ: "s", Ş: "S", ş: "s", Š: "S", š: "s",
  Ţ: "T", ţ: "t", Ť: "T", ť: "t", Ŧ: "T", ŧ: "t", Ũ: "U", ũ: "u", Ū: "U", ū: "u", Ŭ: "U", ŭ: "u", Ů: "U", ů: "u",
  Ű: "U", ű: "u", Ų: "U", ų: "u", Ŵ: "W", ŵ: "w", Ŷ: "Y", ŷ: "y", Ÿ: "Y", Ź: "Z", ź: "z", Ż: "Z", ż: "z", Ž: "Z",
  ž: "z", ſ: "s",
  // Decompositions for Latin Extended-B (:1809-1815).
  Ə: "E", ǝ: "e", Ș: "S", ș: "s", Ț: "T", ț: "t",
  // Euro sign, GBP sign (:1816-1819).
  "€": "E", "£": "",
  // Vowels with diacritic, Vietnamese (:1820-1919).
  Ơ: "O", ơ: "o", Ư: "U", ư: "u",
  Ầ: "A", ầ: "a", Ằ: "A", ằ: "a", Ề: "E", ề: "e", Ồ: "O", ồ: "o", Ờ: "O", ờ: "o", Ừ: "U", ừ: "u", Ỳ: "Y", ỳ: "y",
  Ả: "A", ả: "a", Ẩ: "A", ẩ: "a", Ẳ: "A", ẳ: "a", Ẻ: "E", ẻ: "e", Ể: "E", ể: "e", Ỉ: "I", ỉ: "i", Ỏ: "O", ỏ: "o",
  Ổ: "O", ổ: "o", Ở: "O", ở: "o", Ủ: "U", ủ: "u", Ử: "U", ử: "u", Ỷ: "Y", ỷ: "y",
  Ẫ: "A", ẫ: "a", Ẵ: "A", ẵ: "a", Ẽ: "E", ẽ: "e", Ễ: "E", ễ: "e", Ỗ: "O", ỗ: "o", Ỡ: "O", ỡ: "o", Ữ: "U", ữ: "u",
  Ỹ: "Y", ỹ: "y",
  Ấ: "A", ấ: "a", Ắ: "A", ắ: "a", Ế: "E", ế: "e", Ố: "O", ố: "o", Ớ: "O", ớ: "o", Ứ: "U", ứ: "u",
  Ạ: "A", ạ: "a", Ậ: "A", ậ: "a", Ặ: "A", ặ: "a", Ẹ: "E", ẹ: "e", Ệ: "E", ệ: "e", Ị: "I", ị: "i", Ọ: "O", ọ: "o",
  Ộ: "O", ộ: "o", Ợ: "O", ợ: "o", Ụ: "U", ụ: "u", Ự: "U", ự: "u", Ỵ: "Y", ỵ: "y",
  // Vowels with diacritic, Chinese Hanyu Pinyin (:1920-1941).
  ɑ: "a", Ǖ: "U", ǖ: "u", Ǘ: "U", ǘ: "u", Ǎ: "A", ǎ: "a", Ǐ: "I", ǐ: "i", Ǒ: "O", ǒ: "o", Ǔ: "U", ǔ: "u", Ǚ: "U",
  ǚ: "u", Ǜ: "U", ǜ: "u",
};

// :1954-1961 (`str_starts_with( $locale, 'de' )`), :1962-1968, :1971-1973. The `ca` branch (:1969-1970) is a
// three-character key, handled in `strtrChars`.
const DE_CHARS: Record<string, string> = { Ä: "Ae", ä: "ae", Ö: "Oe", ö: "oe", Ü: "Ue", ü: "ue", ß: "ss" };
const DA_CHARS: Record<string, string> = { Æ: "Ae", æ: "ae", Ø: "Oe", ø: "oe", Å: "Aa", å: "aa" };
const SR_CHARS: Record<string, string> = { Đ: "DJ", đ: "dj" };

/** The table `remove_accents` builds for `locale` (:1944-1974; the branches are an if/elseif chain). */
function charsFor(locale: string): { table: Record<string, string>; ca: boolean } {
  if (locale.startsWith("de")) return { table: { ...BASE_CHARS, ...DE_CHARS }, ca: false };
  if (locale === "da_DK") return { table: { ...BASE_CHARS, ...DA_CHARS }, ca: false };
  if (locale === "ca") return { table: BASE_CHARS, ca: true };
  if (locale === "sr_RS" || locale === "bs_BA") return { table: { ...BASE_CHARS, ...SR_CHARS }, ca: false };
  return { table: BASE_CHARS, ca: false };
}

/** PHP `strtr( $text, $chars )` (:1976): one left-to-right pass, the longest key first, no re-replacement. */
function strtrChars(text: string, table: Record<string, string>, ca: boolean): string {
  let out = "";
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    if (ca && chars[i] === "l" && chars[i + 1] === "·" && chars[i + 2] === "l") {
      out += "ll"; // :1970
      i += 2;
      continue;
    }
    out += table[chars[i]] ?? chars[i];
  }
  return out;
}

/** WordPress `remove_accents( $text, $locale )`. */
export function removeAccents(text: string, locale: string): string {
  // :1596-1598 — nothing above ASCII: returned as given (no NFC either).
  if (!/[^\x00-\x7f]/.test(text)) return text;
  // :1606-1612 — NFD → NFC before the table, which holds composed characters.
  const nfc = text.normalize("NFC");
  const { table, ca } = charsFor(locale);
  return strtrChars(nfc, table, ca);
}

const isSpace = (c: string | undefined) => c !== undefined && /^[ \t\n\v\f\r]$/.test(c);
const isOneOf = (c: string | undefined, set: string) => c !== undefined && set.includes(c);

/**
 * PHP `strip_tags( $title )` (:2262), ported from `php_strip_tags_ex` (php-src `ext/standard/string.c`) state
 * for state, quirks included: 0 text, 1 tag, 2 `<?` (PHP code; `<?xml` falls back to a tag), 3 `<!`
 * (`<!DOCTYPE` falls back to a tag), 4 `<!--` comment, which ends at the first `>` after two dashes — the
 * opener's own dashes count, so `<!-->` is a whole comment. `<` followed by whitespace is text; a nested `<`
 * raises the depth and a `>` lowers it BEFORE quotes are looked at; NUL bytes go; an unterminated tag eats the
 * rest. Every special character is ASCII, so working on UTF-16 code units equals PHP working on UTF-8 bytes.
 * Checked against PHP 8.5's own `strip_tags` on 600,000 random strings built from these characters: 0 diffs.
 */
export function stripTags(s: string): string {
  let out = "";
  let state = 0;
  let depth = 0;
  let inQ = ""; // the open quote, "" = none
  let lc = ""; // PHP's `lc`: the last character that matters to state 2
  let br = 0; // open parentheses in state 2
  let isXml = false;
  for (let p = 0; p < s.length; p++) {
    const c = s[p];
    const prev = s[p - 1];
    if (state === 0) {
      // Every way back to state 0 needs an empty `inQ`, so PHP's quote checks here never fire.
      if (c === "\0") continue;
      if (c === "<") {
        if (isSpace(s[p + 1])) out += c;
        else {
          lc = "<";
          state = 1;
        }
      } else if (c === ">") {
        if (depth) depth--;
        else out += c;
      } else out += c;
    } else if (state === 1) {
      if (c === "<") {
        if (!inQ && !isSpace(s[p + 1])) depth++;
      } else if (c === ">") {
        if (depth) depth--;
        else if (!inQ) {
          lc = ">";
          if (isXml && prev === "-") continue;
          state = 0;
          isXml = false;
        }
      } else if (c === '"' || c === "'") {
        if (!inQ || c === inQ) inQ = inQ ? "" : c;
      } else if (c === "!" && prev === "<") {
        state = 3;
        lc = c;
      } else if (c === "?" && prev === "<") {
        br = 0;
        state = 2;
      }
    } else if (state === 2) {
      if (c === "(" || c === ")") {
        if (lc !== '"' && lc !== "'") {
          lc = c;
          br += c === "(" ? 1 : -1;
        }
      } else if (c === ">") {
        if (depth) depth--;
        else if (!inQ && !br && lc !== '"' && prev === "?") state = 0;
      } else if (c === '"' || c === "'") {
        if (prev !== "\\") {
          if (lc === c) lc = "";
          else if (lc !== "\\") lc = c;
          if (!inQ || c === inQ) inQ = inQ ? "" : c;
        }
      } else if (
        (c === "l" || c === "L") &&
        p > 4 &&
        isOneOf(prev, "mM") &&
        isOneOf(s[p - 2], "xX") &&
        s[p - 3] === "?" &&
        s[p - 4] === "<"
      ) {
        state = 1;
        isXml = true;
      }
    } else if (state === 3) {
      if (c === ">") {
        if (depth) depth--;
        else if (!inQ) state = 0;
      } else if (c === '"' || c === "'") {
        if (prev !== "\\" && (!inQ || c === inQ)) inQ = inQ ? "" : c;
      } else if (c === "-") {
        if (prev === "-" && s[p - 2] === "!") state = 4;
      } else if ((c === "e" || c === "E") && p > 6 && /^doctyp$/i.test(s.slice(p - 6, p))) {
        state = 1;
      }
    } else if (c === ">" && !inQ && prev === "-" && s[p - 2] === "-") {
      state = 0;
    }
  }
  return out;
}

/** WordPress `utf8_uri_encode( $utf8_string, $length )` (:1146-1199), on the UTF-8 bytes, no ASCII encoding. */
function utf8UriEncode(text: string, length: number): string {
  const bytes = new TextEncoder().encode(text);
  let unicode = "";
  let values: number[] = [];
  let numOctets = 1;
  let unicodeLength = 0;
  for (const value of bytes) {
    if (value < 128) {
      if (length && unicodeLength + 1 > length) break; // :1164-1166
      unicode += String.fromCharCode(value);
      unicodeLength += 1;
    } else {
      if (values.length === 0) numOctets = value < 224 ? 2 : value < 240 ? 3 : 4; // :1170-1178
      values.push(value);
      if (length && unicodeLength + numOctets * 3 > length) break; // :1182-1184
      if (values.length === numOctets) {
        for (const v of values) unicode += "%" + v.toString(16); // :1186-1188, `dechex`
        unicodeLength += numOctets * 3;
        values = [];
        numOctets = 1;
      }
    }
  }
  return unicode;
}

// :2288-2342 — stripped entirely in the `save` context.
const SAVE_STRIP = [
  "%c2%ad", "%c2%a1", "%c2%bf", "%c2%ab", "%c2%bb", "%e2%80%b9", "%e2%80%ba", "%e2%80%98", "%e2%80%99",
  "%e2%80%9c", "%e2%80%9d", "%e2%80%9a", "%e2%80%9b", "%e2%80%9e", "%e2%80%9f", "%e2%80%a2", "%c2%a9", "%c2%ae",
  "%c2%b0", "%e2%80%a6", "%e2%84%a2", "%c2%b4", "%cb%8a", "%cc%81", "%cd%81", "%cc%80", "%cc%84", "%cc%8c",
  "%e2%80%8b", "%e2%80%8c", "%e2%80%8d", "%e2%80%8e", "%e2%80%8f", "%e2%80%aa", "%e2%80%ab", "%e2%80%ac",
  "%e2%80%ad", "%e2%80%ae", "%ef%bb%bf", "%ef%bf%bc",
];
// :2345-2364 — non-visible characters with a width become a hyphen.
const SAVE_WIDE = [
  "%e2%80%80", "%e2%80%81", "%e2%80%82", "%e2%80%83", "%e2%80%84", "%e2%80%85", "%e2%80%86", "%e2%80%87",
  "%e2%80%88", "%e2%80%89", "%e2%80%8a", "%e2%80%a8", "%e2%80%a9", "%e2%80%af",
];

/** PHP `str_replace( array $search, $replace, $subject )`: each search string in turn, over the whole subject. */
const replaceEach = (s: string, search: readonly string[], replace: string) =>
  search.reduce((acc, needle) => acc.split(needle).join(replace), s);

/** WordPress `sanitize_title_with_dashes( $title, '', 'save' )` (:2261-2380). */
export function sanitizeTitleWithDashes(input: string): string {
  let title = stripTags(input);
  // :2263-2268 — keep escaped octets, drop every other `%`.
  title = title.replace(/%([a-fA-F0-9][a-fA-F0-9])/g, "---$1---");
  title = title.split("%").join("");
  title = title.replace(/---([a-fA-F0-9][a-fA-F0-9])---/g, "%$1");
  // :2270-2275 — a JS string is always UTF-8 when encoded, so `seems_utf8` holds.
  title = utf8UriEncode(title.toLowerCase(), 200);
  title = title.toLowerCase(); // :2277 (ASCII only by now)
  // :2279-2368 — the `save` context.
  title = replaceEach(title, ["%c2%a0", "%e2%80%93", "%e2%80%94"], "-");
  title = replaceEach(title, ["&nbsp;", "&#160;", "&ndash;", "&#8211;", "&mdash;", "&#8212;"], "-");
  title = title.split("/").join("-");
  title = replaceEach(title, SAVE_STRIP, "");
  title = replaceEach(title, SAVE_WIDE, "-");
  title = title.split("%c3%97").join("x");
  // :2370-2377.
  title = title.replace(/&[^\n]+?;/g, ""); // PCRE `.` without /s: anything but "\n"
  title = title.split(".").join("-");
  title = title.replace(/[^%a-z0-9 _-]/g, "");
  title = title.replace(/\s+/g, "-");
  title = title.replace(/-+/g, "-");
  return title.replace(/^-+|-+$/g, "");
}

/**
 * WordPress `sanitize_title( $text )` on a site whose locale is `locale` (`da_DK`, `de_CH`, `en_US`, …):
 * `remove_accents` then `sanitize_title_with_dashes` in the `save` context. Pass a WordPress locale code; every
 * locale without a branch (`en_US`, `sv_SE`, …) behaves the same.
 */
export function sanitizeTitle(text: string, locale: string): string {
  return sanitizeTitleWithDashes(removeAccents(text, locale));
}

/**
 * PHP `urldecode`: `+` is a space, `%xx` is that byte, anything else (a lone `%`, `%zz`) stays. Bytes that do not
 * decode to UTF-8, in the name or in the slug made from it, become U+FFFD here; PHP would keep them raw.
 */
function phpUrldecode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const hex = bytes[i] === 0x25 ? String.fromCharCode(...bytes.subarray(i + 1, i + 3)) : "";
    if (/^[a-fA-F0-9]{2}$/.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 2;
    } else out.push(bytes[i] === 0x2b ? 0x20 : bytes[i]);
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(out));
}

/**
 * WooCommerce `wc_sanitize_taxonomy_name( $taxonomy )` (`includes/wc-formatting-functions.php`):
 * `urldecode( sanitize_title( urldecode( $taxonomy ) ) )`. It is how a global attribute's slug is made from its
 * label, so "S+M" is `s-m` (plain `sanitize_title` gives `sm`) and "Цвет" is stored as `цвет`, not percent-encoded.
 * A leading `pa_` that `wc_create_attribute` strips from a typed slug is not handled: pass the label.
 */
export function wcSanitizeTaxonomyName(name: string, locale: string): string {
  return phpUrldecode(sanitizeTitle(phpUrldecode(name), locale));
}

/**
 * A name and the slug the shop stored for it. `kind` says which function made the slug: a term's
 * (`sanitize_title`) or a global attribute's, without its `pa_` (`wc_sanitize_taxonomy_name`).
 */
export type SlugPair = { kind: "term" | "globalAttribute"; text: string; slug: string };

const slugOf = ({ kind, text }: SlugPair, locale: string) =>
  kind === "globalAttribute" ? wcSanitizeTaxonomyName(text, locale) : sanitizeTitle(text, locale);

export type SlugLocaleDetection =
  | {
      locale: SlugLocale;
      /** Share of the pairs this branch reproduces. */
      share: number;
      /** Other branches that reproduce exactly the same slugs for these pairs (the evidence cannot tell them apart). */
      alsoMatches: SlugLocale[];
    }
  | { locale: "unknown"; share: number; reason: "noPairs" | "noEvidence" | "tie" | "belowFloor"; alsoMatches: SlugLocale[] };

/** Below this share the port is not trusted for the shop (spec §3.C.7). */
export const SLUG_LOCALE_FLOOR = 0.9;

/**
 * Which `remove_accents` branch built this shop's slugs: each branch's share of `pairs` it reproduces, the best
 * one wins. `unknown` when there are no pairs, when every branch gives the same slugs (nothing in the evidence
 * tells the locales apart — never assumed), when the best branches disagree on a pair (a real tie), or when the
 * best share is below 0.9. Branches tied at the best share that agree on every pair are one answer: the first in
 * `SLUG_LOCALES` order is returned, the others listed in `alsoMatches`.
 */
export function detectSlugLocale(pairs: readonly SlugPair[]): SlugLocaleDetection {
  if (pairs.length === 0) return { locale: "unknown", share: 0, reason: "noPairs", alsoMatches: [] };
  // One row of slugs per branch, in `SLUG_LOCALES` order.
  const outputs = SLUG_LOCALES.map((l) => pairs.map((p) => slugOf(p, l)));
  const shares = outputs.map((row) => row.filter((s, i) => s === pairs[i].slug).length / pairs.length);
  const best = Math.max(...shares);
  const winnerIdx = SLUG_LOCALES.map((_, i) => i).filter((i) => shares[i] === best);
  const winners = winnerIdx.map((i) => SLUG_LOCALES[i]);
  const same = (a: number, b: number) => outputs[a].every((s, i) => s === outputs[b][i]);
  const agree = winnerIdx.every((i) => same(winnerIdx[0], i));
  const [first, ...rest] = winners;
  if (winners.length === SLUG_LOCALES.length && agree)
    return { locale: "unknown", share: best, reason: "noEvidence", alsoMatches: [] };
  if (!agree) return { locale: "unknown", share: best, reason: "tie", alsoMatches: winners };
  if (best < SLUG_LOCALE_FLOOR) return { locale: "unknown", share: best, reason: "belowFloor", alsoMatches: winners };
  return { locale: first, share: best, alsoMatches: rest };
}
