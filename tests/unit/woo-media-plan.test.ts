import { describe, expect, it } from "vitest";

import { planWooMedia } from "@/lib/woo/media-plan";
import type { WooSnapshot, WooStoreImage } from "@/lib/woo/types";
import { wooSnapshot } from "./woo-fixture-shop";

/**
 * W21-live-3a — the media manifest the fixture shop's products make (tests/fixtures/woo/store-products.json +
 * wp-media.json): 601 is a big JPEG WordPress scaled (`original_image` ida.jpg), 602 a GIF, 603 on a CDN,
 * 604 an SVG; products 101 and 102 share 601.
 */
const UP = "https://shop.example.test/wp-content/uploads/2026/02/";
const HOST = { storeHost: "shop.example.test" };

function plan(edit?: (s: WooSnapshot) => void) {
  const snap = wooSnapshot();
  edit?.(snap);
  return planWooMedia(snap, HOST);
}

function image(over: Partial<WooStoreImage>): WooStoreImage {
  return { id: 0, src: "", thumbnail: "", srcset: "", sizes: "", name: "", alt: "", ...over };
}

describe("planWooMedia — which file is copied", () => {
  it("copies the original the media post names, not the -scaled file the Store API serves", () => {
    const m = plan();
    expect(m.entries.has(`${UP}ida.jpg`)).toBe(true);
    expect(m.entries.has(`${UP}ida-scaled.jpg`)).toBe(false);
    expect(m.entries.get(`${UP}ida.jpg`)).toMatchObject({ sourceUrl: `${UP}ida.jpg`, wpMediaId: 601, alt: "Bordlampe Ida" });
  });

  it("keeps every old address of that file as an alias: the original, the -scaled copy with its size, and each size variant", () => {
    const aliases = plan().entries.get(`${UP}ida.jpg`)?.aliases;
    expect(aliases).toEqual([
      { url: `${UP}ida.jpg`, kind: "original", width: null, height: null },
      { url: `${UP}ida-scaled.jpg`, kind: "size", width: 2560, height: 1707 },
      { url: `${UP}ida-300x300.jpg`, kind: "size", width: 300, height: 300 },
      { url: `${UP}ida-1024x683.jpg`, kind: "size", width: 1024, height: 683 },
    ]);
  });

  it("keeps the -scaled alias from wp/v2's source_url when the Store API serves the image from elsewhere (a CDN rewrite) and wp/v2 lists no full size", () => {
    const m = plan((s) => {
      delete s.wpMedia[0].media_details?.sizes?.full;
      for (const p of s.products.slice(0, 2)) {
        const img = p.images.find((i) => i.id === 601);
        if (img) Object.assign(img, { src: "https://cdn.example.net/ida-scaled.jpg", srcset: "" });
      }
    });
    expect(m.entries.get(`${UP}ida.jpg`)?.aliases).toContainEqual({ url: `${UP}ida-scaled.jpg`, kind: "size", width: 2560, height: 1707 });
  });

  it("reads a srcset candidate's -WxH as its width and height", () => {
    const m = plan((s) => {
      s.wpMedia = [];
      s.products[0].images = [image({ id: 9, src: `${UP}a.jpg`, srcset: `${UP}a.jpg 900w, ${UP}a-150x120.jpg 150w, ${UP}a-wide.jpg 640w` })];
    });
    expect(m.entries.get(`${UP}a.jpg`)?.aliases).toEqual([
      { url: `${UP}a.jpg`, kind: "original", width: null, height: null },
      { url: `${UP}a-150x120.jpg`, kind: "size", width: 150, height: 120 },
      { url: `${UP}a-wide.jpg`, kind: "size", width: 640, height: null },
    ]);
  });

  it("with wp/v2 closed it copies the Store API's src as it is, -scaled and all: the name alone does not say what the original is", () => {
    const m = plan((s) => {
      s.wpMedia = [];
    });
    expect([...m.entries.keys()]).toEqual([`${UP}ida-scaled.jpg`, `${UP}ida-spin.gif`]);
    expect(m.entries.get(`${UP}ida-scaled.jpg`)?.aliases[0]).toEqual({ url: `${UP}ida-scaled.jpg`, kind: "original", width: null, height: null });
  });

  it("a GIF is copied like any other image, with wp/v2's alt text when Woo's is empty", () => {
    expect(plan().entries.get(`${UP}ida-spin.gif`)).toMatchObject({ wpMediaId: 602, alt: "Ida drejer" });
  });

  it.each([
    ["a path", "../evil.jpg"],
    ["a query", "ida.jpg?x=1"],
    ["an empty name", ""],
    // URL parsing trims the ends and drops tabs and newlines, so each of these would resolve to `..`.
    ["a padded parent", " .."],
    ["a parent with a trailing space", ".. "],
    ["a parent split by a tab", ".\t."],
    ["a parent split by a newline", ".\n."],
    // A scheme makes it an absolute address (or a same-scheme path), not a name in this directory.
    ["a same-scheme parent", "https:.."],
    ["another scheme", "http:ida.jpg"],
    ["a data URL", "data:text,x"],
  ])("an original_image that is not a bare file name (%s) is not followed: the attached file is copied", (_, name) => {
    const m = plan((s) => {
      s.wpMedia[0].media_details = { ...s.wpMedia[0].media_details, original_image: name };
    });
    expect(m.entries.has(`${UP}ida-scaled.jpg`)).toBe(true);
    expect(m.products.get("101")?.[0]).toBe(`${UP}ida-scaled.jpg`);
    // The bad name is skipped, not turned into a refusal that drops the image from the product.
    expect(m.refused).toEqual(plan().refused);
    // Every file copied sits in the uploads directory its media post names, never a parent of it.
    expect([...m.entries.keys()].every((k) => k.startsWith(UP) && !k.slice(UP.length).includes("/") && k !== UP)).toBe(true);
  });
});

describe("planWooMedia — products and sharing", () => {
  it("two products sharing one file make one entry, and both lists name it", () => {
    const m = plan();
    expect([...m.entries.keys()].filter((k) => k === `${UP}ida.jpg`)).toHaveLength(1);
    expect(m.products.get("101")).toContain(`${UP}ida.jpg`);
    expect(m.products.get("102")).toEqual([`${UP}ida.jpg`]);
  });

  it("keeps Woo's order, so [0] is the product image; a product without images has an empty list", () => {
    const m = plan();
    expect(m.products.get("101")).toEqual([`${UP}ida.jpg`, `${UP}ida-spin.gif`]);
    expect(m.products.get("103")).toEqual([]);
    const reversed = plan((s) => {
      s.products[0].images.reverse();
    });
    expect(reversed.products.get("101")).toEqual([`${UP}ida-spin.gif`, `${UP}ida.jpg`]);
  });

  it("an address two files claim stays with the first and is listed", () => {
    const m = plan((s) => {
      s.products[2].images = [image({ id: 77, src: `${UP}other.jpg`, thumbnail: `${UP}ida-300x300.jpg` })];
    });
    expect(m.entries.get(`${UP}other.jpg`)?.aliases.map((a) => a.url)).toEqual([`${UP}other.jpg`]);
    expect(m.aliasClashes).toEqual([{ url: `${UP}ida-300x300.jpg`, keptIn: `${UP}ida.jpg`, droppedFrom: `${UP}other.jpg` }]);
  });

  it("a file keeps its own address even when an earlier file names it as one of its sizes", () => {
    const m = plan((s) => {
      s.products[0].images[0].srcset += `, ${UP}b.jpg 500w`;
      s.products[2].images = [image({ id: 78, src: `${UP}b.jpg` })];
    });
    expect(m.entries.get(`${UP}b.jpg`)?.aliases).toEqual([{ url: `${UP}b.jpg`, kind: "original", width: null, height: null }]);
    expect(m.entries.get(`${UP}ida.jpg`)?.aliases.map((a) => a.url)).not.toContain(`${UP}b.jpg`);
    expect(m.aliasClashes).toEqual([{ url: `${UP}b.jpg`, keptIn: `${UP}b.jpg`, droppedFrom: `${UP}ida.jpg` }]);
  });
});

describe("planWooMedia — refused, listed, never fetched", () => {
  it("names the CDN image and the SVG with their reasons, and neither is an entry or in a product's list", () => {
    const m = plan();
    expect(m.refused).toEqual([
      { url: "https://cdn.example.net/uploads/2026/02/ida-detail.jpg", externalId: "101", reason: "offHost" },
      { url: `${UP}bo-diagram.svg`, externalId: "102", reason: "svg" },
    ]);
    const kept = [...m.entries.keys(), ...[...m.products.values()].flat()];
    expect(kept.some((u) => u.includes("cdn.example.net") || u.endsWith(".svg"))).toBe(false);
  });

  it.each<[string, string, string]>([
    ["http", "http://shop.example.test/wp-content/uploads/x.jpg", "notHttps"],
    ["data:", "data:image/png;base64,iVBORw0KGgo=", "unparseable"],
    ["not a URL", "not a url", "unparseable"],
    ["another host", "https://shop.example.test.evil.example/x.jpg", "offHost"],
    ["an SVG by its path", "https://shop.example.test/wp-content/uploads/x.SVG", "svg"],
  ])("refuses %s", (_, src, reason) => {
    const m = plan((s) => {
      s.wpMedia = [];
      s.products = [{ ...s.products[2], images: [image({ id: 5, src })] }];
    });
    expect(m.refused).toEqual([{ url: expect.any(String), externalId: "103", reason }]);
    expect(m.entries.size).toBe(0);
  });

  it("an SVG by wp/v2's mime type alone is refused", () => {
    const m = plan((s) => {
      s.wpMedia = [{ id: 5, source_url: `${UP}diagram`, alt_text: "", mime_type: "image/svg+xml" }];
      s.products = [{ ...s.products[2], images: [image({ id: 5, src: `${UP}diagram` })] }];
    });
    expect(m.refused).toEqual([{ url: `${UP}diagram`, externalId: "103", reason: "svg" }]);
  });

  it("compares the host without case or a trailing dot", () => {
    const m = planWooMedia(wooSnapshot(), { storeHost: "SHOP.example.test." });
    expect(m.entries.has(`${UP}ida.jpg`)).toBe(true);
  });

  it("keeps no alias on another host, even of a file it copies", () => {
    const m = plan((s) => {
      s.products[0].images[0].thumbnail = "https://cdn.example.net/ida-300x300.jpg";
    });
    expect(m.entries.get(`${UP}ida.jpg`)?.aliases.some((a) => a.url.includes("cdn.example.net"))).toBe(false);
  });
});
