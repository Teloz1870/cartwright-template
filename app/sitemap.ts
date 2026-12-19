import type { MetadataRoute } from "next";
import { getBrand } from "@/lib/brand";
import { prisma } from "@/lib/db";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import { listPublishedPageSummaries } from "@/lib/public-pages";
import { isTrustPageSourceSlug } from "@/lib/canonical-public-routes";
import { profileCapabilities } from "@/lib/profile-capabilities";
import { applyTrailingSlash, productHref, categoryHref, pageHref, permalinkInEffect, postHref, withoutLocalePrefix } from "@/lib/urls";
import { loadServedPagePermalinks, loadServedPostPermalinks } from "@/lib/permalinks/resolve-request";

/**
 * Dynamisk sitemap. Genereres ved request (Next.js cacher det med revalidate).
 * Inkluderer:
 * - Forside (priority 1.0)
 * - Statiske routes (manifest, changelog, info-sider) (priority 0.6)
 * - Kategorier fra DB (priority 0.8)
 * - Produkter fra DB (priority 0.7)
 *
 * Disallow'es i robots.ts: /admin, /konto, /api, /checkout (transactional)
 */

export const revalidate = 3600; // re-generér én gang i timen
// force-dynamic så sitemap KUN kører ved request, ikke ved build-time prerender.
// Build-time prerender kræver DATABASE_URL i schema-validering selv når vi
// bruger libSQL-adapter — det er nemmere at undgå at prerendere end at
// vedligeholde en build-tid placeholder.
export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const brandConfig = await getBrand();
  const baseUrl = brandConfig.url.replace(/\/+$/, "");
  const locales = [...brandConfig.locales];
  const now = new Date();

  let categories: { slug: string; permalink: string | null }[] = [];
  let products: { slug: string; permalink: string | null; createdAt: Date }[] = [];
  let pages: { slug: string; updatedAt: Date }[] = [];
  let posts: { slug: string; updatedAt: Date }[] = [];

  try {
    [categories, products, pages, posts] = await Promise.all([
      prisma.category.findMany({ select: { slug: true, permalink: true } }),
      // A sold-out product is still a page — it answers 200, keeps its
      // ranking and comes back in stock. Filtering on `stock > 0` made every
      // sell-out a URL that vanished from the sitemap and reappeared later
      // (churn engines punish), while a `draft` product (never a public page)
      // was listed. The public-catalogue rule is `status: "active"` +
      // `deletedAt: null`; availability belongs in the page's JSON-LD.
      prisma.product.findMany({
        select: { slug: true, permalink: true, createdAt: true },
        where: LIVE_PRODUCT_WHERE,
      }),
      listPublishedPageSummaries(),
      brandConfig.features.blog
        ? prisma.post.findMany({
            select: { slug: true, updatedAt: true },
            where: { status: "published" },
          })
        : Promise.resolve([]),
    ]);
  } catch (err) {
    console.warn(
      "[sitemap] DB-fetch fejlede — returnerer kun statiske routes:",
      err instanceof Error ? err.message : err,
    );
  }

  // A hand-built path is served without its locale under `urls.localePrefix:
  // "never"` (URL1) and gets the slash `urls.trailingSlash` asks for (URL2), so
  // no entry points at a redirect; by default the path is unchanged. Product and
  // category links already come through lib/urls.ts with both.
  const at = (path: string) => `${baseUrl}${applyTrailingSlash(withoutLocalePrefix(path))}`;

  const baseRoutes: MetadataRoute.Sitemap = [
    ...locales.map((locale) => ({
      url: at(`/${locale}`),
      lastModified: now,
      changeFrequency: "daily" as const,
      priority: 1.0,
    })),
    // `/changelog` is an engine-only route (scaffold/engine-only.ts): the CLI
    // deletes it from a customer's scaffold, and a sitemap must never advertise
    // a route that is gone (owner CW-24). `Boolean(...)`, never `=== true`
    // (#550/#551/#572). `/manifest` is engine-only too and is deliberately NOT
    // listed: it is locale-shadowed — 307 → 404 on every canary, see
    // KNOWN_SHADOWED in tests/helpers/known-shadowed.ts — and a sitemap must
    // never point at an address that does not answer (AUD18-a).
    ...(Boolean(profileCapabilities.engineMarketing) && brandConfig.website.showAuditFeed
      ? locales.map((locale) => ({
          url: at(`/${locale}/changelog`),
          lastModified: now,
          changeFrequency: "weekly" as const,
          priority: 0.4,
        }))
      : []),
    ...(brandConfig.features.mcpPublic
      ? locales.map((locale) => ({
          url: at(`/${locale}/developers`),
          lastModified: now,
          changeFrequency: "monthly" as const,
          priority: 0.5,
        }))
      : []),
  ];

  const ecommerceStaticRoutes: MetadataRoute.Sitemap = brandConfig.ecommerceEnabled
    ? locales.map((locale) => ({
        url: at(`/${locale}/produkter`),
        lastModified: now,
        changeFrequency: "daily" as const,
        priority: 0.9,
      }))
    : [];

  const categoryRoutes: MetadataRoute.Sitemap = brandConfig.ecommerceEnabled 
    ? locales.flatMap((locale) => categories.map((c) => ({
        url: `${baseUrl}${categoryHref({ slug: c.slug, permalink: c.permalink }, locale)}`,
        lastModified: now,
        changeFrequency: "weekly" as const,
        priority: 0.8,
      })))
    : [];

  const productRoutes: MetadataRoute.Sitemap = brandConfig.ecommerceEnabled 
    ? locales.flatMap((locale) => products.map((p) => ({
        url: `${baseUrl}${productHref({ slug: p.slug, permalink: p.permalink }, locale)}`,
        lastModified: p.createdAt,
        changeFrequency: "weekly" as const,
        priority: 0.7,
      })))
    : [];

  const predictableTrustSlugs = ["about", "contact", "privacy"] as const;
  const pageBySlug = new Map(pages.map((page) => [page.slug, page]));
  const trustRoutes: MetadataRoute.Sitemap = locales.flatMap((locale) =>
    predictableTrustSlugs.map((slug) => ({
      url: at(`/${locale}/${slug}`),
      lastModified:
        (slug === "about"
          ? pageBySlug.get("about") ?? pageBySlug.get("om-os")
          : pageBySlug.get(slug))?.updatedAt ?? now,
      changeFrequency: "monthly" as const,
      priority: 0.6,
    })),
  );
  // URL-PAGE-POST-b: a page the proxy serves at its permalink is listed there
  // (off, or with none stored, the map is empty and every entry is as before).
  const servedPages = await loadServedPagePermalinks();
  const pageUrl = (slug: string, locale: string) => {
    const page = { slug, permalink: servedPages.get(slug) ?? null };
    return permalinkInEffect(page) ? `${baseUrl}${pageHref(page, locale)}` : at(`/${locale}/info/${slug}`);
  };
  const pageRoutes: MetadataRoute.Sitemap = locales.flatMap((locale) =>
    pages
      .filter((page) => !isTrustPageSourceSlug(page.slug))
      .map((page) => ({
        url: pageUrl(page.slug, locale),
        lastModified: page.updatedAt,
        changeFrequency: "monthly" as const,
        priority: 0.5,
      })),
  );

  // URL-PAGE-POST-c: a post the proxy serves at its permalink is listed there,
  // by the page rule above (a post is in the map only while the blog is on).
  const servedPosts = await loadServedPostPermalinks();
  const postUrl = (slug: string, locale: string) => {
    const post = { slug, permalink: servedPosts.get(slug) ?? null };
    return permalinkInEffect(post) ? `${baseUrl}${postHref(post, locale)}` : at(`/${locale}/blog/${slug}`);
  };
  const blogRoutes: MetadataRoute.Sitemap = brandConfig.features.blog
      ? locales.flatMap((locale) => [
        {
          url: at(`/${locale}/blog`),
          lastModified: now,
          changeFrequency: "weekly" as const,
          priority: 0.6,
        },
        ...posts.map((p) => ({
          url: postUrl(p.slug, locale),
          lastModified: p.updatedAt,
          changeFrequency: "monthly" as const,
          priority: 0.6,
        })),
      ])
      : [];

  return [...baseRoutes, ...ecommerceStaticRoutes, ...categoryRoutes, ...productRoutes, ...trustRoutes, ...pageRoutes, ...blogRoutes];
}
