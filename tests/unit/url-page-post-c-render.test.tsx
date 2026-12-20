import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * URL-PAGE-POST-c — every surface that names a post names the address the
 * proxy serves it at (url-page-post-c.test.ts pins which posts that is): the
 * post's canonical + hreflang, its BlogPosting `url`/`@id` and the
 * BreadcrumbList's last step, the blog index's cards and its Blog JSON-LD, and
 * the RSS item link. With nothing served every one renders exactly as before.
 */

const ORIGIN = "https://shop.example";
const urls = { permalinks: false };
const served = new Map<string, string>();

vi.mock("@/brand.config", async () => {
  const actual = await vi.importActual<typeof import("@/brand.config")>("@/brand.config");
  return {
    ...actual,
    brand: { ...actual.brand, url: ORIGIN, storeName: "Shop", defaultLocale: "da", locales: ["da", "en"], urls },
  };
});
vi.mock("@/lib/permalinks/resolve-request", () => ({
  // The real one returns an empty map with the option off and reads nothing.
  loadServedPostPermalinks: vi.fn(async () => (urls.permalinks ? served : new Map())),
}));
const BRAND = {
  url: `${ORIGIN}/`,
  storeName: "Shop",
  locales: ["da", "en"],
  metadata: { description: "d" },
  features: { blog: true, breadcrumbs: true, designSurfaces: false },
};
vi.mock("@/lib/brand", () => ({ getBrand: async () => BRAND, getFeatures: async () => BRAND.features }));

const POSTS = [
  { slug: "forarsrengoring", title: "Forår", excerpt: null, coverImage: null, author: null, publishedAt: new Date("2026-04-01T00:00:00Z"), tags: [] },
  { slug: "æble og pære", title: "Frugt", excerpt: null, coverImage: null, author: null, publishedAt: new Date("2026-04-02T00:00:00Z"), tags: [] },
];
vi.mock("@/plugins/blog/lib/blog", () => ({
  listPublishedPosts: async () => POSTS,
  getPublishedPost: async (slug: string) => {
    const post = POSTS.find((p) => p.slug === slug);
    return post ? { ...post, body: "x", vibeHtml: null, metaTitle: null, metaDescription: null } : null;
  },
}));
vi.mock("@/plugins/blog/components/BlogContent", () => ({ default: () => <div>body</div> }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  urls.permalinks = false;
  served.clear();
  vi.restoreAllMocks();
});

/** Every `"@type"` object's url-ish fields in the page's JSON-LD blocks. */
function jsonLd(html: string): Record<string, unknown>[] {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)];
  return blocks.flatMap((m) => {
    const parsed = JSON.parse(m[1]) as Record<string, unknown> | Record<string, unknown>[];
    return Array.isArray(parsed) ? parsed : [parsed];
  });
}

async function postPage(slug: string, locale: string) {
  const { default: BlogPostPage, generateMetadata } = await import("@/plugins/blog/pages/BlogPostPage");
  const params = Promise.resolve({ slug: encodeURIComponent(slug), locale });
  const meta = await generateMetadata({ params });
  const html = renderToStaticMarkup(await BlogPostPage({ params: Promise.resolve({ slug: encodeURIComponent(slug), locale }) }));
  return { meta, html };
}

describe("the post page names its served address: canonical, hreflang, BlogPosting and Breadcrumb", () => {
  it.each(["da", "en"])("in %s", async (locale) => {
    urls.permalinks = true;
    served.set("forarsrengoring", "/2024/04/forarsrengoring/");
    const { meta, html } = await postPage("forarsrengoring", locale);
    const at = `${ORIGIN}/${locale}/2024/04/forarsrengoring`;
    expect(meta.alternates?.canonical).toBe(at);
    expect(meta.openGraph?.url).toBe(at);
    expect(meta.alternates?.languages).toEqual({
      "da-DK": `${ORIGIN}/da/2024/04/forarsrengoring`,
      en: `${ORIGIN}/en/2024/04/forarsrengoring`,
      "x-default": `${ORIGIN}/da/2024/04/forarsrengoring`,
    });
    const [posting, breadcrumb] = jsonLd(html);
    expect(posting["@type"]).toBe("BlogPosting");
    expect(posting.mainEntityOfPage).toEqual({ "@type": "WebPage", "@id": at });
    const steps = breadcrumb.itemListElement as { item: string }[];
    expect(steps[2].item).toBe(at);
    expect(html).not.toContain("/blog/forarsrengoring");
  });

  it("a post that is not served (another one is) keeps /blog/<encoded slug> everywhere", async () => {
    urls.permalinks = true;
    served.set("forarsrengoring", "/2024/04/forarsrengoring/");
    const { meta, html } = await postPage("æble og pære", "da");
    const at = `${ORIGIN}/da/blog/${encodeURIComponent("æble og pære")}`;
    expect(meta.alternates?.canonical).toBe(at);
    expect((jsonLd(html)[0].mainEntityOfPage as { "@id": string })["@id"]).toBe(at);
  });

  it("with nothing served, metadata and HTML are the option-off ones byte for byte", async () => {
    for (const slug of ["forarsrengoring", "æble og pære"]) {
      for (const locale of ["da", "en"]) {
        urls.permalinks = false;
        const off = await postPage(slug, locale);
        urls.permalinks = true;
        const on = await postPage(slug, locale);
        expect(on.meta).toEqual(off.meta);
        expect(on.html).toBe(off.html);
      }
    }
  });
});

async function indexHtml(locale: string) {
  const { default: BlogIndexPage } = await import("@/plugins/blog/pages/BlogIndexPage");
  return renderToStaticMarkup(await BlogIndexPage({ params: Promise.resolve({ locale }) }));
}

describe("the blog index links a served post at its permalink, cards and Blog JSON-LD alike", () => {
  it.each(["da", "en"])("in %s", async (locale) => {
    urls.permalinks = true;
    served.set("forarsrengoring", "/2024/04/forarsrengoring/");
    const html = await indexHtml(locale);
    expect(html).toContain(`href="/${locale}/2024/04/forarsrengoring"`);
    expect(html).toContain(`href="/${locale}/blog/æble og pære"`);
    const blog = jsonLd(html)[0];
    expect((blog.blogPost as { url: string }[]).map((p) => p.url)).toEqual([
      `${ORIGIN}/${locale}/2024/04/forarsrengoring`,
      `${ORIGIN}/${locale}/blog/${encodeURIComponent("æble og pære")}`,
    ]);
  });

  it("with nothing served, the HTML is the option-off HTML byte for byte", async () => {
    urls.permalinks = false;
    const off = await indexHtml("da");
    urls.permalinks = true;
    expect(await indexHtml("da")).toBe(off);
  });
});

async function feed() {
  const { GET } = await import("@/plugins/blog/api/feed");
  return (await GET()).text();
}

describe("the RSS feed links a served post at its permalink", () => {
  it("in the default locale; another post keeps its old link", async () => {
    urls.permalinks = true;
    served.set("forarsrengoring", "/2024/04/forarsrengoring/");
    const xml = await feed();
    expect(xml).toContain(`<link>${ORIGIN}/da/2024/04/forarsrengoring</link>`);
    expect(xml).toContain(`<guid isPermaLink="true">${ORIGIN}/da/2024/04/forarsrengoring</guid>`);
    expect(xml).toContain(`<link>${ORIGIN}/blog/æble og pære</link>`);
    expect(xml).not.toContain("/blog/forarsrengoring");
  });

  it("with nothing served, the feed is the option-off feed byte for byte", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
    urls.permalinks = false;
    const off = await feed();
    urls.permalinks = true;
    expect(await feed()).toBe(off);
    vi.useRealTimers();
  });
});
