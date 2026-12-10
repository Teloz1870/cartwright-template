import type { IndustryTemplate } from "../types";

/**
 * Phase 4 close-out: agent-marketplace template (pure A2A backend).
 *
 * The "Headless Merchant" archetype from Master Plan §3. No visual
 * storefront — buyer agents discover this shop via the signed Agent Card
 * at /api/agent-card, then negotiate via /api/negotiate (Anchor-and-Resume
 * deterministic engine, Phase 6). Negotiation returns a decision only: it
 * creates no order and takes no payment.
 *
 * The A2A flow is NOT connected to a payment. /api/escrow/verify (Phase 8) can
 * only release an EscrowTransaction that already exists, and no code path
 * creates or funds one — so the seed text below must not present escrow as
 * the way a buyer agent pays (DRØM34; tests/unit/agent-marketplace-seed-copy).
 *
 * "Products" here are agent capabilities — what the shop can sell as a
 * service to a buyer agent. The /admin dashboard (especially
 * /admin/agentic from Phase 9) is the only human-facing surface; visual
 * /[locale]/* pages are gated off via brand.features.webshop = false.
 *
 * Scaffolding a shop with --template agent-marketplace sets:
 *   brand.mode = "agent-marketplace"
 *   brand.features.a2a = true
 *   brand.features.acp = true
 *   brand.features.webshop = false
 *   brand.features.adminAgenticDashboard = true
 *
 * 3 stub capabilities. Replace with the actual services your shop's agent
 * offers.
 */
export const agentMarketplaceTemplate: IndustryTemplate = {
  label: "Agent Marketplace (A2A)",
  description:
    "Pure A2A-shop. No visual storefront. Buyer agents discover the shop via /api/agent-card and negotiate via /api/negotiate. The A2A flow is not connected to a payment. Read-only overview in /admin/agentic.",
  categories: [
    {
      name: "Capabilities",
      slug: "capabilities",
      description:
        "What this shop's agent can sell. Each capability is a structured offer with floor/anchor pricing.",
    },
    {
      name: "Services",
      slug: "services",
      description:
        "Bundled or recurring services. Agents can negotiate quantity discounts via /api/negotiate.",
    },
  ],
  pages: [
    {
      slug: "about",
      showInNav: true,
      title: "Agent Card",
      body: `## What is this?

This is an Agent Marketplace shop. There is no human-facing storefront — buyer agents reach this site via the Agent Card at /api/agent-card and negotiate via the A2A endpoints.

## How buyer agents interact

1. Discovery: \`GET /api/agent-card\` returns a signed JSON-LD blob describing capabilities, pricing, and trust anchors.
2. Negotiation: \`POST /api/negotiate\` invokes the deterministic Anchor-and-Resume engine and returns \`{decision, nextOffer, reasoningCodes}\`.

A negotiation returns a decision only. It does not create an order and does not take a payment.

## Payment

The A2A flow is not connected to a payment: nothing in it takes a payment or funds an escrow, so an offer accepted in a negotiation is not paid for through it. Settle accepted offers with the buyer directly (for example by invoice) until a payment path is connected.

## For the human owner

/admin/agentic is a read-only overview of agent verifications and the current policy.`,
    },
  ],
  products: [
    {
      name: "Catalogue feed (per 1000 records)",
      slug: "catalogue-feed-1k",
      description:
        "Provides a structured product feed in ACP format. Per-thousand-record pricing with quantity-based concession via /api/negotiate.",
      priceDkk: 5900,
      images: [
        "https://images.unsplash.com/photo-1518770660439-4636190af475?w=800",
      ],
      stock: 999999,
      categorySlug: "capabilities",
      featured: true,
    },
    {
      name: "Inventory check (single SKU)",
      slug: "inventory-check-sku",
      description:
        "Real-time stock check for a single SKU. Atomic call, sub-second response, no negotiation.",
      priceDkk: 100,
      images: [
        "https://images.unsplash.com/photo-1556761175-b413da4baf72?w=800",
      ],
      stock: 999999,
      categorySlug: "capabilities",
      featured: true,
    },
    {
      name: "Bulk order fulfilment (per order)",
      slug: "bulk-order-fulfilment",
      description:
        "Fulfilment for a single bulk order: validation, shipping and delivery confirmation. Negotiable per-unit pricing via /api/negotiate; payment is settled outside this site.",
      priceDkk: 99900,
      images: [
        "https://images.unsplash.com/photo-1553413077-190dd305871c?w=800",
      ],
      stock: 999999,
      categorySlug: "services",
      featured: true,
    },
  ],
};
