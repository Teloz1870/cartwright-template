import { describe, expect, it } from "vitest";

import {
  SLUG_LOCALES,
  detectSlugLocale,
  sanitizeTitle,
  stripTags,
  wcSanitizeTaxonomyName,
  type SlugPair,
} from "@/lib/woo/sanitize-title";

import storeProducts from "../fixtures/woo/store-products.json";
import storeVariations from "../fixtures/woo/store-variations.json";

/** The raw Store API fields the evidence reads (`lib/woo/types.ts` types only what the importer uses today). */
type RawAttribute = { name: string; taxonomy?: string | null; terms?: { name: string; slug: string }[] };
type RawProduct = { attributes?: RawAttribute[] };
type RawVariation = { variation: string; permalink: string };

/**
 * W21-VAR-5a — the WordPress `sanitize_title` port (spec 2026-12-13-w21-variants §3.C.7, WD-1, VINV-12).
 *
 * Every expected slug is what WordPress 6.8.1 returns for that text on a site in that locale; the last column
 * names the line of `wp-includes/formatting.php` the case exercises. (Cross-checked by running
 * formatting.php's own `sanitize_title` under PHP 8.5 with `get_locale()` set per case.)
 */
const CASES: [text: string, locale: string, slug: string, line: string][] = [
  // Danish (da_DK branch, :1962-1968) against the default table.
  ["Størrelse", "da_DK", "stoerrelse", ":1966 ø→oe"],
  ["Størrelse", "en_US", "storrelse", ":1671 ø→o"],
  ["Rød", "da_DK", "roed", ":1966"],
  ["Rød", "en_US", "rod", ":1671"],
  ["Blå", "da_DK", "blaa", ":1968 å→aa"],
  ["Blå", "en_US", "bla", ":1653 å→a"],
  ["Skærme", "da_DK", "skaerme", ":1964 æ→ae"],
  ["Skærme", "en_US", "skaerme", ":1654 æ→ae in the base table too"],
  ["ÆBLE", "da_DK", "aeble", ":1963 Æ→Ae"],
  ["ÆBLE", "en_US", "aeble", ":1624 Æ→AE"],
  ["Åben Øl", "da_DK", "aaben-oel", ":1965, :1967"],
  ["Ørsted", "en_US", "orsted", ":1679 Ø→O"],
  ["Udgået", "da_DK", "udgaaet", ":1968"],
  ["Größe", "da_DK", "grose", ":1962 da_DK leaves ö and ß to the base table"],
  // German (str_starts_with 'de', :1954-1961).
  ["Größe", "de_DE", "groesse", ":1958 ö→oe, :1961 ß→ss"],
  ["Größe", "en_US", "grose", ":1670 ö→o, :1647 ß→s"],
  ["Größe", "de_CH", "groesse", ":1954 any de* locale"],
  ["Übergröße", "de_AT", "uebergroesse", ":1959 Ü→Ue"],
  ["Müller", "de_DE_formal", "mueller", ":1960 ü→ue"],
  ["Rød", "de_DE", "rod", ":1954 de leaves ø to the base table"],
  // Catalan (:1969-1970) — a three-character key, lowercase only.
  ["Col·lecció", "ca", "colleccio", ":1970 l·l→ll"],
  ["Col·lecció", "en_US", "col%c2%b7leccio", ":2274 · is not in the table, so it is encoded"],
  ["COL·LECCIÓ", "ca", "col%c2%b7leccio", ":1970 the key is lowercase l·l"],
  // Serbian / Bosnian (:1971-1973).
  ["Đorđe", "sr_RS", "djordje", ":1972-1973 Đ→DJ đ→dj"],
  ["Đorđe", "bs_BA", "djordje", ":1971"],
  ["Đorđe", "en_US", "dorde", ":1697-1698"],
  // Other Unicode.
  ["Œuvre", "en_US", "oeuvre", ":1763 Œ→OE"],
  ["Phở", "en_US", "pho", ":1858 ở→o"],
  ["日本", "en_US", "%e6%97%a5%e6%9c%ac", ":2274 utf8_uri_encode"],
  ["Ελλάδα", "en_US", "%ce%b5%ce%bb%ce%bb%ce%ac%ce%b4%ce%b1", ":2272 mb_strtolower, :2274"],
  ["Müller", "de_DE", "mueller", ":1609-1610 NFD → NFC first"],
  ["Müller", "en_US", "muller", ":1609-1610, :1675"],
  ["x́", "en_US", "x", ":2320 a lone combining acute is stripped"],
  ["5 € £", "en_US", "5-e", ":1817 €→E, :1819 £→''"],
  ["ASCII Only", "en_US", "ascii-only", ":1596-1598 no byte above 0x7f"],
  // Entities and tags.
  ["Rød &amp; Blå", "da_DK", "roed-blaa", ":2371 entities removed"],
  ["40&nbsp;cm", "en_US", "40-cm", ":2283 &nbsp; → -"],
  ["A&#8211;B", "en_US", "a-b", ":2283 &#8211; → -"],
  ["Tom &amp Jerry", "en_US", "tom-amp-jerry", ":2371 needs the ';', :2374"],
  ["a & b; c", "en_US", "a-c", ":2371 '&.+?;' spans text"],
  ["<b>Rød</b>", "da_DK", "roed", ":2262 strip_tags"],
  ["a < b", "en_US", "a-b", ":2262 '<' before a space is not a tag"],
  // %-encoded input.
  ["r%C3%B8d", "en_US", "r%c3%b8d", ":2264-2268 octets kept, :2277 lowercased"],
  ["100%", "en_US", "100", ":2266 a lone % goes"],
  ["50%off", "en_US", "50off", ":2266 %of is not an octet"],
  ["a%e2%80%93b", "en_US", "a-b", ":2281 an encoded en dash → -"],
  ["---41---", "en_US", "%41", ":2268 the octet marker, restored as an octet"],
  // Punctuation, whitespace, dashes.
  ["40 cm", "en_US", "40-cm", ":2375"],
  ["  Hello   World  ", "en_US", "hello-world", ":2375-2377"],
  ["Mr. Smith", "en_US", "mr-smith", ":2372 . → -, :2376 collapsed"],
  ["a/b", "en_US", "a-b", ":2285"],
  ["Rock 'n' Roll!", "en_US", "rock-n-roll", ":2374"],
  ["it’s", "en_US", "its", ":2302 curly quote stripped"],
  ["2×3", "en_US", "2x3", ":2367 × → x"],
  ["a—b", "en_US", "a-b", ":2281 em dash"],
  ["a b", "en_US", "a-b", ":2281 no-break space"],
  ["a​b", "en_US", "ab", ":2327 zero width space stripped"],
  ["a b", "en_US", "a-b", ":2350 em space → -"],
  ["under_score", "en_US", "under_score", ":2374 _ kept"],
  ["--a--b--", "en_US", "a-b", ":2376-2377"],
  ["Tab\tSep", "en_US", "tabsep", ":2374 a tab is not in the kept set"],
  ["", "en_US", "", ":2225-2227 empty fallback"],
  // utf8_uri_encode's 200-byte cap (:1146 with $length = 200, :2274).
  ["日".repeat(70), "en_US", "%e6%97%a5".repeat(22), ":1182-1184 a character that would pass 200 is dropped"],
  ["a".repeat(250), "en_US", "a".repeat(200), ":1164-1166"],
];

describe("sanitizeTitle — WordPress 6.8.1 sanitize_title, locale by locale", () => {
  it("has at least 40 cases", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(40);
  });

  const shown = (s: string) => JSON.stringify(s.length > 24 ? `${s.slice(0, 24)}…` : s);
  for (const [text, locale, slug, line] of CASES) {
    it(`${shown(text)} on ${locale} → ${shown(slug)} (${line})`, () => {
      expect(sanitizeTitle(text, locale)).toBe(slug);
    });
  }

  it("reproduces the fixture's pa_stoerrelse / roed under da_DK and not under the default branch", () => {
    expect(`pa_${sanitizeTitle("Størrelse", "da_DK")}`).toBe("pa_stoerrelse");
    expect(sanitizeTitle("Rød", "da_DK")).toBe("roed");
    expect(`pa_${sanitizeTitle("Størrelse", "en_US")}`).not.toBe("pa_stoerrelse");
    expect(sanitizeTitle("Rød", "en_US")).not.toBe("roed");
  });
});

/**
 * PHP's `strip_tags`, state by state. Every expected value is what PHP 8.5's own `strip_tags` returns for the
 * input (checked by running PHP on this list), quirks included.
 */
const STRIP_CASES: [input: string, output: string, what: string][] = [
  ["a<!-- x -->b", "ab", "a comment"],
  ["<!-->Rød", "Rød", "the opener's own dashes end a comment"],
  ["<!--->x", "x", "the opener's dashes and one more"],
  ["a<!-- x ->b-->c", "ac", "a comment ends only after two dashes"],
  ["<!-- a > b -->c", "c", "a '>' inside a comment"],
  ["<a title='>'>x", "x", "a '>' in single quotes"],
  ['<a title=">">x', "x", "a '>' in double quotes"],
  ['<a "b>c', "", "an unclosed quote eats the rest"],
  ["<<a>>x", "x", "a nested '<' raises the depth"],
  ['<a<"x>"y>Keep', "Keep", "a '>' lowers the depth before quotes count"],
  ["<a < b>hello", "hello", "'<' before a space inside a tag does not nest"],
  ["<a<!-- x -->>y", "y", "a comment opened inside a tag keeps the depth"],
  ["a\0b", "ab", "a NUL byte goes"],
  [">a", ">a", "a lone '>' is text"],
  ["a<", "a", "an unterminated tag eats the rest"],
  ["<!x>y", "y", "a <! declaration"],
  ["<!x a<b>>c", ">c", "'<' does not nest in a declaration"],
  ['<!x \\"> y>z', " y>z", "a backslash before a quote in a declaration"],
  ["<!DOCTYPE a<b>>c", "c", "<!DOCTYPE falls back to a tag, where '<' nests"],
  ["<? x >Rød", "", "<? ends only at ?>"],
  ["<?(?>x)?>y", "y", "?> inside parentheses does not end <?"],
  ['<?"?>"?>y', "y", "?> inside quotes does not end <?"],
  ["x<?php a-->b>c", "x", "<?php is not a tag"],
  ["x<?xml?>y", "xy", "<?xml falls back to a tag"],
  ["x<?xml a-->b>c", "xc", "in <?xml, '>' after '-' does not end it"],
  ['<?xml a="b"-->c>d', "", "<?xml at the very start stays in the <? state"],
  ["<?'?>'?>y", "y", "?> inside single quotes does not end <?"],
  ['<?"\'"?>x?>y', "", "after a closing double quote, ?> never ends <?"],
  ["<a<??>x?>y", "y", "<? opened inside a tag: '>' lowers the depth first"],
  ['<!x ">" y>z', "z", "a '>' in quotes in a declaration"],
  ["<a<!x>y>z", "z", "<! opened inside a tag: '>' lowers the depth first"],
  ["<\vb>x", "<\vb>x", "'<' before a vertical tab is text"],
];

describe("stripTags — PHP strip_tags (sanitize_title_with_dashes :2262)", () => {
  for (const [input, output, what] of STRIP_CASES) {
    it(`${JSON.stringify(input)} → ${JSON.stringify(output)} (${what})`, () => {
      expect(stripTags(input)).toBe(output);
    });
  }

  it("is the first step of sanitize_title: a comment shaped <!--> on a Danish shop", () => {
    expect(sanitizeTitle("<!-->Rød", "da_DK")).toBe("roed");
    expect(sanitizeTitle('<a<"x>"y>Keep', "en_US")).toBe("keep");
  });

  it("an entity never spans a line break (:2370, `.` without /s)", () => {
    expect(sanitizeTitle("a&b\nc;d", "en_US")).toBe("abcd");
    expect(sanitizeTitle("a&bc;d", "en_US")).toBe("ad");
    expect(sanitizeTitle("a&b;c;d", "en_US")).toBe("acd"); // the shortest match, one entity
  });
});

/**
 * WooCommerce's `wc_sanitize_taxonomy_name`: every expected value is what PHP returned for
 * `urldecode( sanitize_title( urldecode( $name ) ) )` over WordPress 6.8.1's own `formatting.php`.
 */
const TAXONOMY_CASES: [name: string, locale: string, slug: string, plain: string][] = [
  ["Størrelse", "da_DK", "stoerrelse", "stoerrelse"],
  ["S+M", "da_DK", "s-m", "sm"],
  ["Цвет", "da_DK", "цвет", "%d1%86%d0%b2%d0%b5%d1%82"],
  ["Farve%20navn", "da_DK", "farve-navn", "farve%20navn"],
  ["R%C3%B8d", "da_DK", "roed", "r%c3%b8d"],
  ["100% uld", "da_DK", "100-uld", "100-uld"],
  ["50%zz", "en_US", "50zz", "50zz"],
];

describe("wcSanitizeTaxonomyName — a global attribute's slug (wc_sanitize_taxonomy_name)", () => {
  for (const [name, locale, slug, plain] of TAXONOMY_CASES) {
    it(`${JSON.stringify(name)} under ${locale} → ${slug} (plain sanitize_title: ${plain})`, () => {
      expect(wcSanitizeTaxonomyName(name, locale)).toBe(slug);
      expect(sanitizeTitle(name, locale)).toBe(plain);
    });
  }
});

/** The fixture shop's own evidence: each global attribute's label ↔ taxonomy, each term's name ↔ slug, and the
 *  "Label: Value" ↔ `?attribute_pa_<slug>=<slug>` pairs of its variations. */
function fixtureEvidence(products: RawProduct[], variations: RawVariation[]): SlugPair[] {
  const pairs: SlugPair[] = [];
  for (const p of products) {
    for (const a of p.attributes ?? []) {
      if (!a.taxonomy) continue;
      pairs.push({ kind: "globalAttribute", text: a.name, slug: a.taxonomy.replace(/^pa_/, "") });
      for (const t of a.terms ?? []) pairs.push({ kind: "term", text: t.name, slug: t.slug });
    }
  }
  for (const v of variations) {
    // A one-axis variation: "Label: Value" beside `?attribute_pa_<slug>=<slug>`.
    const parts = v.variation.split(", ");
    const keys = [...new URL(v.permalink).searchParams].filter(([k]) => k.startsWith("attribute_pa_"));
    if (parts.length !== 1 || keys.length !== 1) continue;
    const [label, value] = parts[0].split(": ");
    pairs.push({ kind: "globalAttribute", text: label, slug: keys[0][0].slice("attribute_pa_".length) }, { kind: "term", text: value, slug: keys[0][1] });
  }
  return pairs;
}

describe("detectSlugLocale", () => {
  it("picks da_DK on the fixture shop (WD-1: store-products.json pa_stoerrelse, store-variations.json roed)", () => {
    const pairs = fixtureEvidence(storeProducts as RawProduct[], storeVariations as RawVariation[]);
    expect(pairs).toContainEqual({ kind: "globalAttribute", text: "Størrelse", slug: "stoerrelse" });
    expect(pairs).toContainEqual({ kind: "term", text: "Rød", slug: "roed" });
    const found = detectSlugLocale(pairs);
    expect(found).toEqual({ locale: "da_DK", share: 1, alsoMatches: [] });
  });

  it("picks the default branch on a shop whose slugs drop the accent, with the branches the evidence cannot tell apart", () => {
    const found = detectSlugLocale([
      { kind: "term", text: "Størrelse", slug: "storrelse" },
      { kind: "term", text: "Rød", slug: "rod" },
      { kind: "term", text: "40 cm", slug: "40-cm" },
    ]);
    expect(found).toEqual({ locale: "en_US", share: 1, alsoMatches: ["de_DE", "ca", "sr_RS"] });
  });

  it("picks de_DE on a German shop", () => {
    const found = detectSlugLocale([
      { kind: "term", text: "Größe", slug: "groesse" },
      { kind: "term", text: "Grün", slug: "gruen" },
    ]);
    expect(found).toEqual({ locale: "de_DE", share: 1, alsoMatches: [] });
  });

  it("is unknown below 90 %: 8 of 9 pairs reproduced under da_DK", () => {
    const pairs: SlugPair[] = [
      { kind: "term", text: "Rød", slug: "roed" },
      ...Array.from({ length: 7 }, (_, i) => ({ kind: "term" as const, text: `${i + 1}0 cm`, slug: `${i + 1}0-cm` })),
      { kind: "term", text: "Kulør", slug: "farve" }, // a renamed label: no branch reproduces it
    ];
    const found = detectSlugLocale(pairs);
    expect(found).toMatchObject({ locale: "unknown", reason: "belowFloor", alsoMatches: ["da_DK"] });
    expect(found.share).toBeCloseTo(8 / 9);
  });

  it("is da_DK at exactly 90 %: 9 of 10", () => {
    const pairs: SlugPair[] = [
      { kind: "term", text: "Rød", slug: "roed" },
      ...Array.from({ length: 8 }, (_, i) => ({ kind: "term" as const, text: `${i + 1}0 cm`, slug: `${i + 1}0-cm` })),
      { kind: "term", text: "Kulør", slug: "farve" },
    ];
    expect(detectSlugLocale(pairs)).toEqual({ locale: "da_DK", share: 0.9, alsoMatches: [] });
  });

  it("is unknown on a real tie: two branches each reproduce a pair the other does not", () => {
    const found = detectSlugLocale([
      { kind: "term", text: "Rød", slug: "roed" }, // da_DK only
      { kind: "term", text: "Grün", slug: "gruen" }, // de_DE only
    ]);
    expect(found).toEqual({ locale: "unknown", share: 0.5, reason: "tie", alsoMatches: ["da_DK", "de_DE"] });
  });

  it("is unknown when nothing in the evidence tells the locales apart (never assumed)", () => {
    expect(detectSlugLocale([{ kind: "term", text: "40 cm", slug: "40-cm" }])).toEqual({
      locale: "unknown",
      share: 1,
      reason: "noEvidence",
      alsoMatches: [],
    });
    expect(detectSlugLocale([])).toEqual({ locale: "unknown", share: 0, reason: "noPairs", alsoMatches: [] });
  });

  it("judges a global attribute's slug by WooCommerce's rule and a term's by WordPress's", () => {
    const pairs = (kind: SlugPair["kind"]): SlugPair[] => [
      { kind, text: "Bånd S+M", slug: "baand-s-m" },
      { kind, text: "Цвет", slug: "цвет" },
    ];
    expect(detectSlugLocale(pairs("globalAttribute"))).toEqual({ locale: "da_DK", share: 1, alsoMatches: [] });
    expect(detectSlugLocale(pairs("term"))).toMatchObject({ locale: "unknown", share: 0 });
  });

  it("scores every branch it names", () => {
    expect(SLUG_LOCALES).toEqual(["en_US", "da_DK", "de_DE", "ca", "sr_RS"]);
  });
});
