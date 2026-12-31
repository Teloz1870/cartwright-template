import type { MetadataRoute } from "next";
import { getBrand } from "@/lib/brand";
import { getSeoSettings } from "@/lib/seo-settings";

/**
 * Robots.txt for search-engine and AI crawlers.
 *
 * Allow: every public storefront route — for both classic search engines and
 * AI crawlers/answer engines. The AI crawlers are listed EXPLICITLY as a deliberate
 * GEO signal (Generative Engine Optimization): the shop wants to be indexed
 * and cited by AI assistants. The explicit rule also survives if the
 * `*` rule is tightened later.
 *
 * Disallow:
 *   - /admin/* (admin UI — shop owner only)
 *   - /account/* (login + orders — customer-private)
 *   - /api/* (REST/MCP endpoints — not indexable HTML)
 *   - /checkout (transactional flow — no SEO-value)
 *
 * The sitemap and host references use getBrand(), so robots.txt reflects the
 * runtime domain the admin set in the setup wizard — not the compile-time default.
 */

// Dynamic: robots.txt is generated per request, so the getBrand() domain is fresh.
export const dynamic = "force-dynamic";

/**
 * AI crawlers categorised by the Search/Agent/Training taxonomy
 * (Cloudflare's model, July 2026 — the same three-way split the CDN layer now enforces):
 *  - SEARCH: indexes for AI search/answer engines → citations/traffic.
 *  - AGENT: acts on a CUSTOMER's behalf (browsing, buying) → direct revenue.
 *  - TRAINING: harvests for model training → what an owner typically wants to block.
 */
const AI_SEARCH_CRAWLERS = [
  "OAI-SearchBot", // OpenAI search index (ChatGPT search)
  "PerplexityBot", // Perplexity search index
  "Claude-SearchBot", // Anthropic search index
];
const AI_AGENT_CRAWLERS = [
  "ChatGPT-User", // ChatGPT browsing on a user's request
  "Perplexity-User", // Perplexity on a user's request
  "Claude-User", // Claude on a user's request
];
const AI_TRAINING_CRAWLERS = [
  "GPTBot", // OpenAI training
  "Google-Extended", // Google Gemini / AI Overviews grounding+training opt-out token
  "ClaudeBot", // Anthropic training
  "anthropic-ai", // Anthropic legacy
  "Applebot-Extended", // Apple Intelligence training opt-out token
];

/** Every AI crawler + answer engine we explicitly welcome (GEO). */
const AI_CRAWLERS = [
  ...AI_SEARCH_CRAWLERS,
  ...AI_AGENT_CRAWLERS,
  ...AI_TRAINING_CRAWLERS,
];

export default async function robots(): Promise<MetadataRoute.Robots> {
  const [{ url }, seo] = await Promise.all([getBrand(), getSeoSettings()]);
  // /konto/ kept during the transition so crawlers do not waste budget on the 301s.
  // Can be removed after ~6 months once Google has re-indexed /account/.
  const disallow = ["/admin/", "/account/", "/konto/", "/api/", "/checkout"];

  // noindex: ask ALL crawlers to leave the whole site alone (staging/under construction).
  if (seo.indexing === "noindex") {
    return {
      rules: [{ userAgent: "*", disallow: "/" }],
      sitemap: `${url}/sitemap.xml`,
      host: url,
    };
  }

  // aiCrawlers=block: ordinary search engines may index, but AI bots are turned away.
  if (seo.aiCrawlers === "block") {
    return {
      rules: [
        { userAgent: "*", allow: "/", disallow },
        { userAgent: AI_CRAWLERS, disallow: "/" },
      ],
      sitemap: `${url}/sitemap.xml`,
      host: url,
    };
  }

  // aiCrawlers=block-training: block ONLY training crawlers; AI search and
  // agent bots (customers' shopping agents) are still explicitly welcomed.
  if (seo.aiCrawlers === "block-training") {
    return {
      rules: [
        { userAgent: "*", allow: "/", disallow },
        { userAgent: [...AI_SEARCH_CRAWLERS, ...AI_AGENT_CRAWLERS], allow: "/", disallow },
        { userAgent: AI_TRAINING_CRAWLERS, disallow: "/" },
      ],
      sitemap: `${url}/sitemap.xml`,
      host: url,
    };
  }

  // Default (public + allow): GEO — welcome both search engines and AI crawlers.
  return {
    rules: [
      { userAgent: "*", allow: "/", disallow },
      { userAgent: AI_CRAWLERS, allow: "/", disallow },
    ],
    sitemap: `${url}/sitemap.xml`,
    host: url,
  };
}
