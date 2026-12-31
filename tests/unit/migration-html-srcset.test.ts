import { describe, expect, it, vi } from "vitest";
import { extractPage } from "@/lib/migration/html";
import { checkPage, type PageEntry } from "@/lib/migration/checks/page";
import type { MigrationFetcher, MigrationResponse } from "@/lib/migration/fetch";

/**
 * MIGD-WARN-DIFF-SRCSET — `url.content` counts each different image once
 * (MIGD-WARN-DIFF-a), and an image is the set of URLs it can load: its own URL
 * plus every candidate of its responsive `srcset` (a lazy loader's `data-srcset`
 * first) and, inside a `<picture>`, of each `<source>`. Two images that share a
 * placeholder `src` and bring their real image in a srcset are two images, so
 * losing one of them warns; one image printed twice is still one.
 */

const SRC = "https://old-shop.example";
const NEW = "https://new-shop.example";
const OLD_URL = `${SRC}/produkt/type-1/`;
const NEW_URL = `${NEW}/da/produkt/type-1/`;
const page = (main: string) => `<!doctype html><html><head><title>Type 1</title></head><body><main><h1>Type 1</h1>${main}</main></body></html>`;
const images = (main: string) => extractPage(page(main), { url: OLD_URL }).counts.images;

const answer = (url: string, body: string): MigrationResponse =>
  ({ outcome: "answer", url, status: 200, location: null, contentType: "text/html", body, truncated: false, xRobotsTag: null }) as MigrationResponse;
const table = (url: string, body: string): MigrationFetcher => vi.fn(async (u: string) => answer(u, u === url ? body : ""));
const ENTRY: PageEntry = { oldUrl: OLD_URL, parityStatus: "pass", finalUrl: NEW_URL };
const content = (oldMain: string, newMain: string) =>
  checkPage("url.content", ENTRY, {
    targetOrigin: NEW, expectedHost: "old-shop.example", source: table(OLD_URL, page(oldMain)), target: table(NEW_URL, page(newMain)),
    notFound: "page not found", currency: "DKK",
  });

const GIF = "/wp-content/plugins/lazy/placeholder.gif";
const DATA_GIF = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";

describe("two images behind one placeholder src, their real images in a srcset", () => {
  it("srcset: they are two, and the new page that has only the first warns", async () => {
    const old = `<img src="${GIF}" srcset="/first.jpg 1x"><img src="${GIF}" srcset="/second.jpg 1x">`;
    expect(images(old)).toBe(2);
    const res = await content(old, `<img src="/first.jpg">`);
    expect(res.findings).toContainEqual({ field: "images", status: "warn", old: 2, new: 1 });
    expect(res.status).toBe("warn");
  });

  it("data-srcset (lazysizes, a3) and data-lazy-srcset (WP Rocket): they are two, and losing one warns", async () => {
    expect(images(`<img src="${GIF}" data-srcset="/first.jpg 1x"><img src="${GIF}" data-srcset="/second.jpg 1x">`)).toBe(2);
    expect(images(`<img src="${DATA_GIF}" data-lazy-srcset="/first.jpg 1x"><img src="${DATA_GIF}" data-lazy-srcset="/second.jpg 1x">`)).toBe(2);
    const old = `<img src="${GIF}" data-srcset="/first.jpg 640w, /first-2x.jpg 1280w"><img src="${GIF}" data-srcset="/second.jpg 640w">`;
    const res = await content(old, `<img src="/first.jpg">`);
    expect(res.findings).toContainEqual({ field: "images", status: "warn", old: 2, new: 1 });
  });

  it("<picture>: an <img> with a shared fallback takes its <source> sets into its identity", async () => {
    const pic = (name: string, attr = "srcset") => `<picture><source type="image/webp" ${attr}="/${name}.webp 1x, /${name}@2x.webp 2x"><img src="${GIF}" alt=""></picture>`;
    expect(images(pic("first") + pic("second"))).toBe(2);
    expect(images(pic("first", "data-srcset") + pic("second", "data-srcset"))).toBe(2);
    const res = await content(pic("first") + pic("second"), pic("first"));
    expect(res.findings).toContainEqual({ field: "images", status: "warn", old: 2, new: 1 });
    // The same picture printed twice (tab + accordion) is one, as an <img> is.
    expect(images(pic("first") + pic("first"))).toBe(1);
    // A <source> outside any <picture> belongs to no <img>; the plain fallback stays one image.
    expect(images(`<source srcset="/first.webp"><img src="${GIF}"><source srcset="/second.webp"><img src="${GIF}">`)).toBe(1);
  });
});

describe("what makes two responsive images the same image", () => {
  it("the same srcset twice is one image, and the same src with different srcsets is two", () => {
    expect(images(`<img src="/1.jpg" srcset="/1-640.jpg 640w, /1.jpg 1024w"><img src="/1.jpg" srcset="/1-640.jpg 640w, /1.jpg 1024w">`)).toBe(1);
    expect(images(`<img src="/1.jpg" srcset="/1-640.jpg 640w"><img src="/1.jpg" srcset="/2-640.jpg 640w">`)).toBe(2);
  });

  it("candidate order, whitespace, descriptors and relative-vs-absolute spelling do not make another image", () => {
    const a = `<img src="/1.jpg" srcset="/1-640.jpg 640w, /1.jpg 1024w">`;
    const b = `<img src="${SRC}/1.jpg" srcset="  ${SRC}/1.jpg   1024w ,\n  /1-640.jpg 640w,">`;
    const c = `<img src="/1.jpg" srcset="/1.jpg 2x, /1-640.jpg 1x">`;
    // A candidate with no descriptor ends at its comma: "/1.jpg," is /1.jpg, and the next candidate is read.
    const d = `<img src="/1.jpg" srcset="/1.jpg, /1-640.jpg 1x">`;
    expect(images(a + b + c + d)).toBe(1);
  });

  it("a comma inside a candidate's URL stays in the URL (a CDN's w_300,h_200 transform)", () => {
    // Split on every comma, both would read as {/c/x, y.jpg}; by the srcset grammar they are two images.
    expect(images(`<img src="${GIF}" srcset="/c/x,y.jpg 1x"><img src="${GIF}" srcset="/c/x 1x, y.jpg 2x">`)).toBe(2);
    expect(images(`<img src="${GIF}" srcset="/c/w_300,h_200/a.jpg 300w, /c/w_600,h_400/a.jpg 600w"><img src="${GIF}" srcset="/c/w_600,h_400/a.jpg 600w, /c/w_300,h_200/a.jpg 300w">`)).toBe(1);
  });

  it("one image printed twice, lazy-loaded in one copy only (srcset beside data-lazy-srcset): still one", () => {
    const eager = `<img src="/1.jpg" srcset="/1.jpg 1x, /1-2x.jpg 2x">`;
    const lazy = `<img src="${DATA_GIF}" data-lazy-src="/1.jpg" data-lazy-srcset="/1.jpg 1x, /1-2x.jpg 2x">`;
    expect(images(eager + lazy)).toBe(1);
  });

  it("a lazy loader's srcset wins over a placeholder srcset, and data: candidates are never a URL", () => {
    // lazysizes: srcset holds one shared placeholder, data-srcset the real image.
    expect(images(`<img srcset="${GIF} 1x" data-srcset="/1.jpg 1x"><img srcset="${GIF} 1x" data-srcset="/2.jpg 1x">`)).toBe(2);
    // A data: srcset adds nothing: these are the same image as the plain one.
    expect(images(`<img src="/1.jpg" srcset="${DATA_GIF} 1x"><img src="/1.jpg">`)).toBe(1);
    // With no URL anywhere but data: values, each still counts every time (MIGD-WARN-DIFF-a).
    expect(images(`<img src="${DATA_GIF}" srcset="${DATA_GIF} 1x"><img src="${DATA_GIF}" srcset="${DATA_GIF} 1x">`)).toBe(2);
    // An image whose only real URL is its data-srcset is keyed by it, so two copies of it are one.
    expect(images(`<img src="${DATA_GIF}" data-srcset="/1.jpg 1x"><img src="${DATA_GIF}" data-srcset="/1.jpg 1x">`)).toBe(1);
  });

  it("which lazy srcset wins when an <img> has two: data-lazy-srcset before data-srcset", () => {
    // Same data-srcset, different data-lazy-srcset: data-lazy-srcset is read, so they are two…
    expect(images(`<img src="${DATA_GIF}" data-srcset="/shared.jpg 1x" data-lazy-srcset="/a.jpg 1x"><img src="${DATA_GIF}" data-srcset="/shared.jpg 1x" data-lazy-srcset="/b.jpg 1x">`)).toBe(2);
    // …and different data-srcset behind the same data-lazy-srcset is not read, so they are one.
    expect(images(`<img src="${DATA_GIF}" data-srcset="/a.jpg 1x" data-lazy-srcset="/shared.jpg 1x"><img src="${DATA_GIF}" data-srcset="/b.jpg 1x" data-lazy-srcset="/shared.jpg 1x">`)).toBe(1);
  });

  it("<picture>: every <source> joins the identity, not only the first", () => {
    const pic = (second: string) => `<picture><source type="image/avif" srcset="/same.avif 1x"><source type="image/webp" srcset="/${second}.webp 1x"><img src="${GIF}" alt=""></picture>`;
    expect(images(pic("first") + pic("second"))).toBe(2);
    expect(images(pic("first") + pic("first"))).toBe(1);
  });

  it("an unclosed <picture> is no picture: its <img>s count as lone ones; tags are read in any case", () => {
    expect(images(`<picture><source srcset="/a.webp"><img src="${GIF}"><img src="${GIF}">`)).toBe(1);
    expect(images(`<PICTURE><SOURCE SRCSET="/a.webp"><IMG SRC="${GIF}"></PICTURE ><Picture><Source srcset="/b.webp"><Img src="${GIF}"></Picture>`)).toBe(2);
    // An uppercase <IMG> outside any <picture> is a lone image, not an unclosed picture.
    expect(images(`<IMG SRC="/a.jpg"><IMG SRC="/b.jpg">`)).toBe(2);
    expect(images(`<Img src="/a.jpg"><IMG SRC="/b.jpg"><img src="/c.jpg">`)).toBe(3);
  });

  it("a page of unclosed <picture>s is read in linear time (a source page may be up to 3 MB)", () => {
    const n = 50_000;
    const main = Array.from({ length: n }, (_, i) => `<picture><img src="/i/${i}.jpg">`).join("");
    expect(main.length).toBeGreaterThan(1_400_000);
    const t0 = performance.now();
    expect(images(main)).toBe(n);
    // Measured: the old lazy `<picture>…</picture>` regex searched to the page end once per <picture> (~9 s here, red).
    expect(performance.now() - t0).toBeLessThan(2_000);
  }, 120_000);

  it("plain-src images and the other counts are read as before", () => {
    const main = `<p>Et hegn.</p><p>ET&nbsp;HEGN.</p><a href="/a/">A</a><a href="${SRC}/a/">A</a><table><tr><td>1</td></tr></table><table><tr><td>1</td></tr></table>` +
      `<img src="/1.jpg"><img src="${SRC}/1.jpg"><img src="/2.jpg"><img src="${GIF}" data-src="/3.jpg">`;
    expect(extractPage(page(main), { url: OLD_URL }).counts).toEqual({ paragraphs: 1, tables: 2, links: 1, images: 3 });
  });
});
