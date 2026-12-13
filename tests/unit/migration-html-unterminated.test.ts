import { describe, expect, it } from "vitest";
import { extractPage, jsonLdBlocks, textOf } from "@/lib/migration/html";

/**
 * MIGD-SCAN-UNTERMINATED — a start tag with no ">" after it is no tag, and the
 * scanner learns that once per pass, not once per tag. A single global regex over
 * the attribute grammar read each such tag to the end of the page: 20,000 `<img `
 * (100 KB) took 2.4 s, 20,000 `<picture ` (180 KB) 7.5 s, and a source page may
 * be 3 MB (`SOURCE_PAGE_MAX_BYTES`), so a broken or hostile page held
 * `url.content` and `seo.head` for minutes. What is read from a page is unchanged.
 */

const URL_ = "https://old-shop.example/produkt/type-1/";
const HEAD = `<title>Type 1</title><meta name="description" content="Køb for > 500 kr."><link rel="canonical" href="/produkt/type-1/">`;
const MAIN = `<h1>Type 1</h1><p>Et hegn.</p><a href="/a/">A</a><img src="/1.jpg"><table><tr><td>1</td></tr></table>`;
const page = (main: string, tail = "") => `<!doctype html><html><head>${HEAD}</head><body><main>${MAIN}${main}</main></body></html>${tail}`;
const read = (html: string) => extractPage(html, { url: URL_ });
const CLEAN = read(page(""));

/** Runs `fn` and returns how long it took, in ms. */
const timed = (fn: () => void) => {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
};
const N = 40_000;

describe("a page full of start tags that never close is read in linear time", () => {
  // Measured on the old scanner with N = 20,000: <img 2.4 s, <picture 7.5 s, <a 1.3 s, <meta 2.7 s, <script 3.1 s.
  // At N = 40,000 each is several seconds (red); the linear scan takes a few ms.
  it.each([
    ["<img ", "inside <main> (url.content's image count)"],
    ["<picture ", "inside <main> (url.content's image count)"],
    ["<a ", "inside <main> (url.content's link count)"],
  ])("%s %s", (junk) => {
    const html = page(junk.repeat(N));
    expect(html.length).toBeGreaterThan(N * junk.length);
    let got: ReturnType<typeof read> | undefined;
    const ms = timed(() => (got = read(html)));
    // No tag closes, so nothing is added: the page reads as it does without them.
    expect(got).toEqual(CLEAN);
    expect(ms).toBeLessThan(2_000);
  }, 120_000);

  it.each([
    ["<meta ", "after the document (seo.head's meta tags)"],
    ["<link ", "after the document (seo.head's canonical)"],
    ["<script ", "after the document (the script and JSON-LD pass)"],
  ])("%s %s", (junk) => {
    const html = page("", junk.repeat(N));
    let got: ReturnType<typeof read> | undefined;
    const ms = timed(() => (got = read(html)));
    expect(got).toEqual(CLEAN);
    expect(ms).toBeLessThan(2_000);
  }, 120_000);

  it("the JSON-LD reader and the text reader are linear too", () => {
    const scripts = `<script type="application/ld+json">{"sku":"HF-1"}</script>` + "<script ".repeat(N);
    let blocks: string[] = [];
    expect(timed(() => (blocks = jsonLdBlocks(scripts)))).toBeLessThan(2_000);
    expect(blocks).toEqual([`{"sku":"HF-1"}`]);
    const text = "Et <b>hegn</b>" + "<span ".repeat(N);
    let read_ = "";
    expect(timed(() => (read_ = textOf(text)))).toBeLessThan(2_000);
    // A <span with no ">" is text, not a tag.
    expect(read_.startsWith("Et hegn<span <span")).toBe(true);
  }, 120_000);

  it("an unclosed quote inside such tags is linear as well", () => {
    for (const junk of [`<img "`, `<img "'`, `<img " <img ' `]) {
      const html = page(junk.repeat(N));
      let got: ReturnType<typeof read> | undefined;
      const ms = timed(() => (got = read(html)));
      expect(got?.counts).toEqual(CLEAN.counts);
      expect(ms).toBeLessThan(2_000);
    }
  }, 120_000);

  it("an unclosed quote with a later '>' after it is linear as well", () => {
    // Triad R2 (falsifier, M9): the quote never closes, so none of these tags closes at the ">" after it.
    // Reading past such a quote as a character made each <img read to that ">": 1.5 s at 20,000.
    const html = page("<img ".repeat(N) + `"<b>x</b>`);
    let got: ReturnType<typeof read> | undefined;
    const ms = timed(() => (got = read(html)));
    expect(got?.counts.images).toBe(CLEAN.counts.images);
    expect(got?.counts.links).toBe(CLEAN.counts.links);
    expect(ms).toBeLessThan(2_000);
  }, 120_000);
});

describe("…and so is a page whose tags close at a later '>' but whose closing tag never comes", () => {
  // Triad R1 on 133478797 (Gemini): a ">" after the run (</main>'s, a later tag's) made every such tag
  // read to that ">" and then to the end for its closing tag. Measured there with N = 20,000:
  // <script 5.1 s, <p 2.3 s, <picture 4.9 s, <noscript 7.4 s, <script before a quoted </script> 6.0 s
  // (the original scanner: 2.6, 1.0, 1.3, 3.2 and 2.6 s). At N = 40,000 each is red; linear, a few ms.
  it.each([
    ["<script inside <main>, before </main>", page("<script ".repeat(N))],
    ["<style inside <main>, before </main>", page("<style ".repeat(N))],
    ["<p before a later tag", page("<p ".repeat(N) + "<div></div>")],
    ["<noscript after the document, before a later tag", page("", "<noscript ".repeat(N) + "<b>x</b>")],
    ["<p before a </p> inside a quoted value", page("<p ".repeat(N) + `"</p>">`)],
    ["<script before a </script> inside a quoted value", page("<script ".repeat(N) + `"</script>">`)],
  ])("%s", (_name, html) => {
    let got: ReturnType<typeof read> | undefined;
    const ms = timed(() => (got = read(html)));
    expect(got).toEqual(CLEAN);
    expect(ms).toBeLessThan(2_000);
  }, 120_000);

  it("<picture before a later <img>, with no </picture>: the <img> is a lone one", () => {
    let got: ReturnType<typeof read> | undefined;
    const ms = timed(() => (got = read(page("<picture ".repeat(N) + `<img src="/2.jpg">`))));
    expect(got?.counts.images).toBe(CLEAN.counts.images + 1);
    expect({ ...got, counts: { ...got?.counts, images: CLEAN.counts.images } }).toEqual(CLEAN);
    expect(ms).toBeLessThan(2_000);
  }, 120_000);

  it("the JSON-LD reader, before a later tag", () => {
    const scripts = `<script type="application/ld+json">{"sku":"HF-1"}</script>` + "<script ".repeat(N) + "<b>x</b>";
    let blocks: string[] = [];
    expect(timed(() => (blocks = jsonLdBlocks(scripts)))).toBeLessThan(2_000);
    expect(blocks).toEqual([`{"sku":"HF-1"}`]);
  }, 120_000);

  it("<svg with no </svg> (the title pass) — 0.27 s at 20,000 on the old scanner, so 200,000 here", () => {
    let got: ReturnType<typeof read> | undefined;
    const ms = timed(() => (got = read(page("<svg ".repeat(200_000)))));
    expect(got).toEqual(CLEAN);
    expect(ms).toBeLessThan(2_000);
  }, 120_000);
});

describe("what a tag that never closes leaves behind", () => {
  it("reading goes on at the next tag: a tag after a broken one is still read", () => {
    // The first <img>'s quote never closes, so it is no tag; the one inside its broken value is.
    expect(read(page(`<img alt="<img src=/x.jpg>`)).counts.images).toBe(CLEAN.counts.images + 1);
    // A quote that runs over a later tag's "<" makes them one tag: the inner <a> is part of a title.
    expect(read(page(`<a title="x <a href=/b/ ">B</a>`)).counts.links).toBe(CLEAN.counts.links);
    // …and one that never closes leaves the later tag standing.
    expect(read(page(`<a title="x <a href=/b/>B</a>`)).counts.links).toBe(CLEAN.counts.links + 1);
    // A <picture that runs into an <img> ends at that <img>'s ">"; it is never closed, so both <img>s count as lone ones.
    expect(read(page(`<picture <img src="/2.jpg"><img src="/3.jpg">`)).counts.images).toBe(CLEAN.counts.images + 2);
  });

  it("upper-case lone <IMG> tags are images, one each", () => {
    expect(read(page(`<IMG SRC="/2.jpg"><IMG SRC="/3.jpg">`)).counts.images).toBe(CLEAN.counts.images + 2);
  });

  it("a tag inside a closed value of a broken tag is still read", () => {
    // The first tag's alt closes, its title never does: it is no tag, and the <img> written in its alt is one.
    expect(read(page(`<img alt="<img src=/x.jpg>" title="`)).counts.images).toBe(CLEAN.counts.images + 1);
  });

  it("a quoted '>' still does not end a tag, in either quote, and the other quote inside one is a character", () => {
    expect(read(page(`<img alt="a > b" src="/2.jpg"><img alt='c > d' src='/3.jpg'>`)).counts.images).toBe(CLEAN.counts.images + 2);
    expect(CLEAN.description).toBe("Køb for > 500 kr.");
    expect(read(page(`<img alt='a 5" pipe' src=/2.jpg>`)).counts.images).toBe(CLEAN.counts.images + 1);
    expect(read(page(`<img alt="it's" src=/2.jpg>`)).counts.images).toBe(CLEAN.counts.images + 1);
  });

  it("an <svg> is stripped to its </svg> even when its head never closes: the title outside it is read", () => {
    expect(read(`<html><body><svg a="<title>A</title>" </svg><title>B</title></body></html>`).title).toBe("B");
  });

  it("a comment needs no '>' of a tag: one with an apostrophe still hides what it holds", () => {
    expect(read(page(`<!-- it's off: <img src="/9.jpg"> -->`)).counts.images).toBe(CLEAN.counts.images);
  });
});
