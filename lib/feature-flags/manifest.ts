import { brand } from "@/brand.config";

/**
 * Feature-management manifest — single source of truth for every feature's
 * metadata. Drives the admin UI (/admin/features), the AI tools (lib/tools/features.ts),
 * the discovery surfaces (llms.txt, .well-known/ucp) AND runtime-override safety.
 *
 * NB: `lib/features.ts` is a SEPARATE thing (browser capability detection:
 * supportsDialog/supportsViewTransitions). This module is about which
 * brand.features.* are on/off and whether they can be toggled live.
 *
 * Adding a future feature = adding one entry to DESCRIPTORS below.
 * `DESCRIPTORS` is typed `Record<FeatureKey, …>`, so a new flag in
 * brand.config.ts WITHOUT a manifest entry (or a typo/extra key) is a
 * compile error here. That is the enforced sync guarantee.
 */

/** How a feature is gated — decides whether it can be toggled live from the DB. */
export type FeatureTier =
  /** The code always ships; the flag only gates conditional render → live-toggleable. */
  | "runtime"
  /** The flag gates route mounting/build wiring → needs a redeploy, shown read-only. */
  | "compile-time"
  /** Defines what the site IS (mode/ecommerceEnabled/industryTemplate) → locked. */
  | "identity";

/** Type-safety anchor: every manifest key MUST be a real brand.features flag. */
export type FeatureKey = keyof typeof brand.features;

export type FeaturePrecondition =
  | { kind: "minCurrencies"; value: number }
  | { kind: "ecommerce" };

export type FeatureDescriptor = {
  key: FeatureKey;
  /** Human label for the admin UI + AI output. */
  label: string;
  description: string;
  /** UI grouping in the dashboard. */
  group: string;
  tier: FeatureTier;
  /** Derived: true ⟺ tier === "runtime". The source of the safety allowlist. */
  runtimeToggleable: boolean;
  /** Other flags that must be ON before this one makes sense (shown + validated). */
  dependsOn?: FeatureKey[];
  /** Non-flag condition (e.g. ≥2 currencies, or ecommerce mode). */
  precondition?: FeaturePrecondition;
  /** Shown for compile-time features: how the operator changes them. */
  requiresRedeployNote?: string;
  /** false = flag defined but not wired yet → greyed out + the AI does not claim it. */
  implemented: boolean;
};

const REDEPLOY_NOTE =
  "Set at build time in brand.config.ts. Change the value there and redeploy to update it.";

/**
 * Full descriptor map. `Record<FeatureKey, …>` ⇒ TypeScript requires exactly ONE
 * entry per flag in brand.config.ts (none missing, none extra, no typo).
 * `runtimeToggleable` is derived from `tier` below — so the two can never diverge.
 */
const DESCRIPTORS: Record<FeatureKey, Omit<FeatureDescriptor, "key" | "runtimeToggleable">> = {
  // ─── Storefront UX (runtime) ──────────────────────────────────────────────
  aiStylist: {
    label: "AI assistant (FAB)",
    description: "Storefront AI assistant button + panel.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  newsletter: {
    label: "Newsletter",
    description: "Newsletter section in the footer.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  cartwrightBadge: {
    label: "Cartwright badge",
    description: "“Built with Cartwright” referral badge in the footer.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  welcomeGuide: {
    label: "Welcome guide",
    description: "First-visit welcome modal that points new owners to /admin.",
    group: "Storefront UX",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  firstRunWelcome: {
    label: "First-run welcome canvas",
    description:
      "Full-page Cartwright welcome canvas on the homepage of an untouched scaffold — disappears permanently once the site gets its own design, copy, products or completed setup. Suppresses the welcome-guide modal while active.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  reviews: {
    label: "Reviews",
    description: "ProductReview system: submission, moderation, rendering, AggregateRating JSON-LD.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  breadcrumbs: {
    label: "Visible breadcrumbs",
    description:
      "Hierarchical breadcrumb navigation on storefront pages (category, all-products, services, blog) — shows the path from the homepage to the current page. Mirrors the BreadcrumbList JSON-LD the pages already emit. Default off → byte-identical until enabled.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  currencySwitcher: {
    label: "Currency switcher",
    description: "Customer-facing currency switcher in the header.",
    group: "Storefront UX",
    tier: "runtime",
    precondition: { kind: "minCurrencies", value: 2 },
    implemented: true,
  },
  multiCurrency: {
    label: "Multi-currency charging",
    description:
      "Charge the customer in the selected currency (Stripe + order snapshot), not just display the price.",
    group: "Commerce & protocols",
    // Charging currency is config-sovereign: the storefront, checkout and
    // payment provider must be built from the same value. A DB override could
    // otherwise make the admin claim that charging changed while the static
    // checkout wiring still used brand.config.ts.
    tier: "compile-time",
    dependsOn: ["currencySwitcher"],
    precondition: { kind: "minCurrencies", value: 2 },
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  fxAutoUpdate: {
    label: "FX auto-refresh",
    description:
      "Daily cron fetches ECB reference rates and writes DB overrides, while supportedCurrencies remains the fallback anchor.",
    group: "Commerce & protocols",
    tier: "runtime",
    precondition: { kind: "minCurrencies", value: 2 },
    implemented: true,
  },
  sheetsSync: {
    label: "Google Sheets catalog sync",
    description:
      "Two-way synchronization between Google Sheets and the product catalog via the shared Google OAuth connector.",
    group: "Commerce & protocols",
    tier: "runtime",
    implemented: true,
  },
  phoneWidget: {
    label: "Phone widget",
    description: "Phone.inc click-to-call/chat widget in the corner of the storefront.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  announcementBar: {
    label: "Announcement bar",
    description: "Promo strip at the top of the storefront.",
    group: "Storefront UX",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },

  // ─── Modern web platform (runtime) ────────────────────────────────────────
  containerQueries: {
    label: "Container queries",
    description: "ProductCard adapts to its own width via @container instead of viewport breakpoints.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  popoverApi: {
    label: "Popover/dialog API",
    description: "Modal/drawer surfaces use native <dialog> + the Popover API with a React fallback.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  viewTransitions: {
    label: "View Transitions",
    description: "Smooth morphing transitions (ProductCard → PDP) via document.startViewTransition().",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  threeD: {
    label: "Live Canvas (3D)",
    description:
      "AI-configurable Three.js 3D hero (WebGL2). CWV-safe, theme-colored, lazy. Scene/intensity is set in /admin/three-d.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  genomeResolve: {
    label: "Resolvable Genome",
    description:
      "Registered genome copy fields (e.g. footer.tagline) render via readField() = override ?? resolved-cache ?? anchor, harmonized against the identity anchors. Render never calls an LLM; resolution is triggered in /admin/genome.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  genomeEntityCopy: {
    label: "Per-entity voiced copy",
    description:
      "PDP/PLP prefer a genome entity-override for a product/category description over the entity's own text. Set overrides via the genome.set_entity_copy tool. Default-off → render byte-identical.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  verticalPresets: {
    label: "Vertical / Voice presets",
    description:
      "Packaged industry voices (kindergarten, carpenter, café, salon) on /admin/verticals — apply identity anchors + pre-written genome copy to re-tone the homepage in one click, optionally with a suggested design. Orthogonal to the skin (mix any Voice with any design). The applied copy shows on the storefront when genomeResolve is on. Default-off: hides the admin panel; nothing is applied until enabled.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  mixerPreviewEnabled: {
    label: "Mixer preview route",
    description:
      "Enables /<locale>/mixer-preview?design=&vertical= — renders any Skin × Voice combination ephemerally (no DB write, always noindex) so the public mixer on cartwright.app can iframe it. Default-off: in production the route 404s (canary-safe); in dev it always renders.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  annotateEdit: {
    label: "In-place copy editing",
    description:
      "Admin clicks a copy element on the live storefront → writes a note → AI proposes new text → before/after diff → confirm. Writes via the tool registry (genome.set / settings.update_copy / pages.upsert / products.update / categories.upsert) with plan-first confirmation + audit. Only visible to admins; default off = no overlay/attributes.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  designSurfaces: {
    label: "Design-adaptive pages (cart/checkout/account …)",
    description:
      "Backend follows frontend: cart, checkout, account (+subpages), blog, services, cases, pricing and the order confirmation adopt the active design's expression (palette tokens + display typography + DesignPages cart/checkout/account templates when the pack has them). Default off = every page renders byte-identical to today.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  sectionLayout: {
    label: "Section layout override (studio)",
    description:
      "AI agents can reorder/hide sections of the studio homepage via layoutJson. Other design packs ignore the field.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  visualBuilderEnabled: {
    label: "Visual Builder",
    description:
      "Admin-only visual designer layer (/admin/visual-builder): build/edit per-page section trees via live preview + inspector. All mutation goes through pages.set_layout (tool registry + audit). Route-mount gated → requires redeploy.",
    group: "Modern web platform",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  designImport: {
    label: "Design import",
    description:
      "Pull a color palette from a URL via Firecrawl + AI → themeJson (/admin/design-import).",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  docsImport: {
    label: "Google Docs import",
    description:
      "Import a Google Doc as a draft blog post or /info page via the existing Google OAuth connector (/admin/docs-import).",
    group: "Discovery & AI",
    tier: "runtime",
    implemented: true,
  },
  seoAutopilot: {
    label: "SEO/GEO Autopilot (Pro)",
    description:
      "Measures search performance (GSC) + AI citation, and runs self-improving genome experiments (apply→measure→keep/revert). Pro (cartwrightPlus). /admin/seo-performance.",
    group: "Discovery & AI",
    tier: "runtime",
    dependsOn: ["cartwrightPlus"],
    implemented: true,
  },
  hoptify: {
    label: "Hoptify onboarding",
    description:
      "Parody “import from Shopify” (/admin/hoptify): hybrid theater + real import (palette + products) when FIRECRAWL_API_KEY is present.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  siteImport: {
    label: "Site-import (rebuild as drafts)",
    description:
      "content.import_site: scrape an existing site (Firecrawl) and rebuild it as Cartwright drafts (pages/services/blog + hero images) for review. Default-off until the admin review UI ships.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  sitePack: {
    label: "SitePack (export/import a whole site)",
    description:
      "sitepack.export / .import: snapshot the entire site (design + content + products + media + branding) as a portable .cartpack and restore it onto a newer Cartwright. Default-off until the admin Snapshot/Restore UI ships.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  migrationDashboard: {
    label: "Migration dashboard",
    description:
      "/admin/migration: every check a move from WordPress/WooCommerce has to pass before the DNS switch, grouped (URLs, media, SEO, data, redirects, calculator, payment, mail/DNS, adapters, cutover), with a “Ready for DNS switch: n/m” counter over the required checks — a check counts only while its latest run passed within 24 hours. The `migration.*` tools set the project up, freeze the old sitemap, run the machine checks `migration.run_checks` takes (`migration.status` lists them as `runnable`) and record the owner's sign-off with `migration.attest` on the checks that need one; every other row reads “not run”. Run `pnpm db:push` (Migration* models) before enabling.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  logoGenerator: {
    label: "Logo generator (Gemini)",
    description:
      "Generate a raster logo from a prompt with Gemini image generation → Vercel Blob → logoImageUrl (/admin/indstillinger). Requires a Gemini key + BLOB_READ_WRITE_TOKEN.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  v0Generator: {
    label: "v0 UI generation",
    description:
      "Generate storefront sections via the Vercel v0 Platform API (text→UI) as an alternative AI engine in the Vibe Sandbox. v0's code is normalized to HTML + sanitized and persisted as vibeHtml (never TSX-to-disk). Requires a v0 key in /admin/integrations.",
    group: "Modern web platform",
    tier: "runtime",
    implemented: true,
  },
  githubAuth: {
    label: "Sign in with GitHub",
    description:
      "Continue-with-GitHub button on login next to the magic link. Requires GITHUB_CLIENT_ID + GITHUB_CLIENT_SECRET in env. GitHub login creates/links a customer — never an admin.",
    group: "Storefront UX",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  googleAuth: {
    label: "Google sign-in",
    description:
      "Continue-with-Google button on login next to the magic link. Requires GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET in env. Google login creates/links a customer — never an admin.",
    group: "Storefront UX",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  googleDrive: {
    label: "Google Drive import + backup",
    description:
      "Import images from a configured Drive folder into MediaAsset/Vercel Blob, and send logical DB backups to Drive. Uses the shared Google Workspace OAuth2 connector.",
    group: "Discovery & AI",
    tier: "runtime",
    dependsOn: ["mediaLibrary"],
    implemented: true,
  },
  blog: {
    label: "Blog",
    description:
      "Blog at /blog (list + post), RSS feed, BlogPosting JSON-LD + sitemap. Posts are edited in /admin/blog.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },
  stripeTax: {
    label: "Stripe Tax (VAT)",
    description:
      "Not wired yet: checkout, orders and receipts use the built-in single rate (policies.vatRatePct, pricesIncludeVat) whether this is on or off. The flag is read only by the invoicing module (lib/invoicing), which nothing calls yet.",
    group: "Compliance & privacy",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    // DRØM86-a: tests/unit/engine-claims-honest.test.tsx holds implemented to
    // "production code outside lib/invoicing calls it".
    implemented: false,
  },
  subscriptions: {
    label: "Subscriptions",
    description:
      "Recurring billing via Stripe Billing subscriptions: Checkout Session, customer portal in /account/subscriptions and an admin overview.",
    group: "Commerce & protocols",
    tier: "compile-time",
    precondition: { kind: "ecommerce" },
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  shipmondo: {
    label: "Shipmondo",
    description:
      "Shipmondo as the shop's shipping aggregator (PostNord, GLS, DAO, Bring and 50+ carriers): paid orders go to Shipmondo, labels are booked there, tracking comes back to the order. Being built in slices (plugins/shipmondo): a paid order is sent to Shipmondo when it is paid (by hand from /admin/shipmondo, retried by /api/cron/shipmondo-orders), and a label booked there brings its tracking back on a signed webhook. Not yet measured against a live Shipmondo account.",
    group: "Commerce & protocols",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    // SHIP-SM slices 1–3 are built; flips to true after a live sandbox run has
    // confirmed the webhook envelope (owner gate B62).
    implemented: false,
  },
  shippingZones: {
    label: "Shipping zones",
    description:
      "Shipping zones and rates (price, free-shipping threshold, weight band, delivery time), set up in /admin/shipping, price shipping in cart and checkout: an order pays the rate the customer chose in checkout's delivery step or, when none was chosen (an agent, the cart's estimate), the cheapest rate of the zone for the shop's country (policies.country) that fits the parcel's weight (after free-shipping thresholds; a parcel no band holds pays the next heavier band, or the heaviest). With no zone for that country, or the flag off, it pays the flat rate (policies.shippingDefaultDkk, free from policies.shippingFreeThresholdDkk). Pickup rates are neither offered nor charged until the pickup-point picker exists, so a zone with only pickup rates prices as no zone.",
    group: "Commerce & protocols",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    // SHIP0-b: order creation, the cart and checkout pages and every agent
    // quote price shipping through lib/shipping/price-cart.ts → resolveShipping,
    // which reads this runtime flag and refuses the order when the zones cannot
    // be read (PAY1) instead of falling back to the flat rate.
    // tests/unit/engine-claims-honest.test.tsx holds implemented to that wiring.
    // SHIP0-b part 2a: the customer picks a rate in checkout's delivery step.
    // Not yet: a pickup point (part 2b), and a country on the order — the
    // shop's own country is used.
    implemented: true,
  },
  wishlist: {
    label: "Wishlist",
    description:
      "Heart button on product cards + PDP, and /account/wishlist. Logged-in users.",
    group: "Storefront UX",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  abandonedCart: {
    label: "Abandoned cart email",
    description:
      "Cart-recovery email to logged-in customers with an inactive cart (cron). Transactional.",
    group: "Storefront UX",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  apiDiscountBounds: {
    label: "Bounded API-key discounts",
    description:
      "A discount code created with an API key (discounts.create, marketing.create_campaign over REST or MCP) must set usageLimit and validUntil, and one above the caps in policies.apiDiscountCaps (default 50 % and 500 kr) is created switched off for an admin to review — the tool response says so, and the key cannot switch it on. The admin chat and /admin are unchanged.",
    group: "Commerce & protocols",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  ownerOrderEmail: {
    label: "Owner order e-mail",
    description:
      "Sends the shop's admin e-mail (emails.admin) one message each time an order becomes paid — order number, customer, lines, total and a link to the order in admin. Never blocks or fails the payment. Transactional.",
    group: "Storefront UX",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  marketingAutomations: {
    label: "Marketing automations (Resend)",
    description:
      "Emits lifecycle events (welcome / abandoned-cart / post-purchase) to Resend Automations, which runs the drip sequences. Cartwright only sends events; the owner wires the sequences in Resend. Consent-gated; requires a Resend key.",
    group: "Storefront UX",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  contactAttachments: {
    label: "Contact attachments",
    description:
      "Lets visitors attach an image to the contact form via a public, tightly constrained upload endpoint (images only, ≤5MB, magic bytes, rate-limited). Requires BLOB_READ_WRITE_TOKEN. Default-off.",
    group: "Storefront UX",
    tier: "runtime",
    implemented: true,
  },

  // ─── Ordrestyring (HPOS-grade order management, runtime) ──────────────────
  orderWorkspace: {
    label: "Order workspace",
    description:
      "HPOS-style order management: status tabs, filter/search/pagination, bulk actions, order notes/timeline, tracking entry and manual refund in the order detail. Off = the old bare order table.",
    group: "Commerce & protocols",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  fulfillmentPdf: {
    label: "Pick/packing slip (PDF)",
    description:
      "Print-friendly pick list + packing slip per order/supplier (HTML print → Save as PDF). Builds on fulfillment routing.",
    group: "Commerce & protocols",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    dependsOn: ["orderWorkspace"],
    implemented: true,
  },
  returns: {
    label: "Returns (RMA)",
    description:
      "Admin-initiated returns: register a return + reason, issue a refund and auto-restock from the order workspace. No customer portal.",
    group: "Commerce & protocols",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    dependsOn: ["orderWorkspace"],
    implemented: true,
  },
  orderAi: {
    label: "AI next steps (orders)",
    description:
      "Rule-based + optionally LLM-generated suggestions for the next action on an order (ship, follow up, refund, investigate flags).",
    group: "Discovery & AI",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    dependsOn: ["orderWorkspace"],
    implemented: true,
  },
  quotes: {
    label: "Quotes",
    description:
      "A quote as an order status: not paid, no revenue, no stock moved, no customer mail, shown to the operator only. It gets its own tab in /admin/ordrer and a place in the orders.* tools' status enum, and it moves to awaiting payment or cancelled. Nothing creates a quote yet.",
    group: "Commerce & protocols",
    // The orders.* tool schemas are frozen at module load (B22 = b), and the
    // enum they publish depends on this flag, so a redeploy is what flips it.
    tier: "compile-time",
    precondition: { kind: "ecommerce" },
    requiresRedeployNote: REDEPLOY_NOTE,
    // Nothing creates a quote until TIL1-b and OPS-11, so the flag gives a shop
    // nothing to use yet. false keeps it off /built-with-cartwright, which lists
    // every implemented flag, on or off, and off llms.txt. TIL1-b flips it.
    implemented: false,
  },

  // ─── Platform (runtime) ───────────────────────────────────────────────────
  cartwrightPlus: {
    label: "Cartwright Plus",
    description: "Honor-system Pro-tier signal. Only affects the display of “⭐ Pro” badges in the admin.",
    group: "Platform",
    tier: "runtime",
    implemented: true,
  },
  mcpPublic: {
    label: "Public MCP",
    description:
      "Expose /api/mcp + /api/v1/tools publicly (discovery signal for AI-first shops). Off ⇒ the routes answer 404 (enforced).",
    group: "Discovery & AI",
    tier: "runtime",
    implemented: true,
  },
  webMcp: {
    label: "WebMCP (in-browser tools)",
    description:
      "Expose the storefront as browser-native WebMCP tools for in-browser AI agents (document.modelContext): site-wide search/cart reading/navigation plus CONTEXTUAL per-page tools — the catalogue page lists and filters the visible assortment, the PDP offers add-to-cart for its own product, the cart page edit/remove/go-to-checkout — plus declarative form annotations (search, contact, newsletter; only search may auto-submit) and design-pack tools (e.g. Crema's brew-ratio calculator). Checkout is deliberately tool-free: buying stays a human action. W3C draft — works today in ChatGPT's built-in browser and Chrome (origin trial / flag); inventory at /webmcp-check.",
    group: "Discovery & AI",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },

  // ─── Commerce & protocols (compile-time) ──────────────────────────────────
  webshop: {
    label: "Webshop",
    description: "Cart/checkout routes + add-to-cart UI. Mirrors brand.mode === \"webshop\".",
    group: "Commerce & protocols",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  acp: {
    label: "Agentic Commerce Protocol",
    description: "ACP checkout endpoints (/api/acp/*). Mirrors acp.enabled.",
    group: "Commerce & protocols",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  a2a: {
    label: "Agent-to-Agent",
    description: "A2A endpoints (agent-card, negotiate, escrow/verify). 404 when off.",
    group: "Commerce & protocols",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  adminAgenticDashboard: {
    label: "Agentic admin dashboard",
    description: "/admin/agentic (live A2A transactions, escrow queue, policy editor).",
    group: "Commerce & protocols",
    tier: "compile-time",
    dependsOn: ["a2a"],
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  voiceShop: {
    label: "Voice shopping",
    description: "Voice shopping via Gemini Live (mic FAB). Also requires an admin toggle + a Gemini key.",
    group: "Commerce & protocols",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },

  // ─── Compliance & privacy (compile-time) ──────────────────────────────────
  consentBanner: {
    label: "Cookie consent",
    description: "EU 3-category cookie consent banner. Prerequisite for GA4.",
    group: "Compliance & privacy",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  analyticsGa4: {
    label: "Google Analytics 4",
    description: "GA4 script — only loads after consent. Privacy-sensitive, hence build-time gated.",
    group: "Compliance & privacy",
    tier: "compile-time",
    dependsOn: ["consentBanner"],
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },

  // ─── Discovery & AI ───────────────────────────────────────────────────────
  mediaLibrary: {
    label: "Media library",
    description: "Central MediaAsset library + ProductMedia join.",
    group: "Discovery & AI",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  aeoContent: {
    label: "AEO product content",
    description:
      "Answer-first product content: summary, FAQ, use cases, comparison + FAQPage JSON-LD + answer-first sections on the PDP. The fields are nullable/lossless; the flag gates UI visibility + JSON-LD.",
    group: "Discovery & AI",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  merchantFeed: {
    label: "Google Merchant feed",
    description:
      "Google Shopping XML product feed at /feed/google.xml (reuses the catalog feed). Off → 404. The operator registers the URL in Merchant Center themselves.",
    group: "Discovery & AI",
    tier: "runtime",
    precondition: { kind: "ecommerce" },
    implemented: true,
  },
  indexNow: {
    label: "IndexNow ping on publish",
    description:
      "Tells the search engines that honour IndexNow (Bing, Yandex, Seznam, Naver — not Google, so the sitemap stays the main path) which product, page and blog-post URLs were created, updated, renamed (old and new URL), unpublished or deleted, the moment the write lands — every locale, after the response, never blocking or failing the write. Requires INDEXNOW_KEY in env; without it nothing is sent. The key is served at /.well-known/indexnow-key.txt (404 while off). Only a production deployment pings — never pnpm dev, localhost or a preview deploy — and never imports, sitepack restores or seeds.",
    group: "Discovery & AI",
    tier: "runtime",
    implemented: true,
  },
  hreflang: {
    label: "hreflang alternates",
    description:
      "hreflang alternates (per-locale + x-default) on PDP + category metadata via i18n/routing. Auto-empty on single-locale shops.",
    group: "Discovery & AI",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  leadAiTriage: {
    label: "AI lead triage",
    description:
      "Priority, summary and a draft reply for incoming contact inquiries, generated AFTER the response is sent (after()) — never on the visitor's critical path. Requires an Anthropic key; without it the triage is silently skipped. Shown in /admin/leads.",
    group: "Discovery & AI",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  altTextAi: {
    label: "AI alt text",
    description:
      "Gemini vision-generated alt text/caption/geoSnippet/colors on upload, async via the cron /api/cron/media-ai (gated on this flag). Edited in /admin/media.",
    group: "Discovery & AI",
    tier: "compile-time",
    dependsOn: ["mediaLibrary"],
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  tryOn: {
    label: "Virtual try-on",
    description: "AR virtual try-on (eyewear-specific). (Defined, not wired yet.)",
    group: "Discovery & AI",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: false,
  },
  ucpIdentityLinking: {
    label: "UCP identity-linking (OAuth)",
    description:
      "UCP dev.ucp.common.identity_linking: OAuth 2.0 Authorization Code + PKCE so agents can act on a user's behalf across merchants. Exposes /.well-known/oauth-authorization-server + /oauth/{authorize,token,revoke,register} and a spec-shaped capability in /.well-known/ucp. Default-off; run db:push (OAuthClient/OAuthAuthCode/OAuthToken) before enabling. See docs/HUL-D-UCP-IDENTITY-LINKING.md.",
    group: "Commerce & protocols",
    tier: "runtime",
    implemented: true,
  },

  // ─── Magic Builder (prompt-drevet sidebygning) ────────────────────────────
  magicBuilder: {
    label: "Magic Builder",
    description:
      "Prompt-driven 'build a whole page' layer in /admin/visual-builder: describe a page → AI lays out a plan of whitelisted section keys → each section is filled by generateObject against the section's own Zod schema (the model never picks tag/color/font) → sections stream live into the preview (hot reload) → published governed (confirm-gated + audited) via pages.set_layout. Compile-time (panel mount). Requires redeploy.",
    group: "Modern web platform",
    tier: "compile-time",
    dependsOn: ["visualBuilderEnabled"],
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
  componentRegistryPublic: {
    label: "Component registry (public)",
    description:
      "Public shadcn-compatible registry at /api/registry: exposes the section catalog's prop JSON Schema (zodToJsonSchema) so external AI agents/IDEs can read what each Cartwright section accepts. Read-only; 404 when off.",
    group: "Discovery & AI",
    tier: "runtime",
    implemented: true,
  },
  lookSharing: {
    label: "Look sharing (public remix)",
    description:
      "Serves this shop's look as a cartwright-composition-v1 artifact on GET /api/look — cosmetic fields only (skin, palette, scene, chrome); copy overrides, voice identity and the homepage layout are never exposed. Adds a 'Remix this look' block to /built-with-cartwright. 404 when off.",
    group: "Discovery & AI",
    tier: "runtime",
    implemented: true,
  },
  componentRegistryShipsSource: {
    label: "Registry: ship component source",
    description:
      "Sub-flag for the component registry: in addition to schema, also serve actual MIT-licensed TSX (+ local sibling deps) for a curated, self-contained subset of Studio atoms (installable shadcn source via `npx shadcn add`). The source is embedded at build time (scripts/build-registry-source.ts → lib/magic/registry-source.ts). Never proprietary/server-importing/third-party code.",
    group: "Discovery & AI",
    tier: "runtime",
    dependsOn: ["componentRegistryPublic"],
    implemented: true,
  },
  registryStats: {
    label: "Registry: install statistics",
    description:
      "Anonymous install counting on the public component registry: every served registry item (section key or svg item) increments a per-item counter — ONLY the item slug, never IP/UA/visitor data. Fire-and-forget (never blocks/fails the registry response); off ⇒ zero counter reads/writes. Read sorted at /admin/registry-stats + GET /api/admin/registry-stats. Run `pnpm db:push` (RegistryHit model) before enabling.",
    group: "Discovery & AI",
    tier: "runtime",
    dependsOn: ["componentRegistryPublic"],
    implemented: true,
  },

  // ─── Motion & Effects (scroll-driven animations + presets) ────────────────
  motionEffects: {
    label: "Motion & effects",
    description:
      "Makes the pages feel 'alive': scroll-driven reveal animations (CSS animation-timeline: view() — runs on the compositor thread, no JS jank), animated aurora gradient + glassmorphism, and a per-section effect vocabulary Magic Builder can assign. A shop preset (subtle/bold/off) scales the whole feel via data-motion on <html>. Everything feature-detected (@supports) + prefers-reduced-motion-safe + falls back to a static render (RevealOnScroll). Off ⇒ data-motion=\"off\" ⇒ byte-identical render (canary-safe).",
    group: "Modern web platform",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },

  // ─── Speculation Rules (document-level prefetch) ──────────────────────────
  speculationRules: {
    label: "Speculation Rules (prefetch)",
    description:
      "Emits a document-level <script type=\"speculationrules\"> so Chromium prefetches likely next navigations (product/cart/checkout, excluding /admin + /api + [data-no-prefetch]) at `moderate` eagerness — faster PLP→PDP→checkout without leaving the server model. Progressive enhancement: ignored in browsers without support (Firefox/Safari), so no behavior change there. `type=\"speculationrules\"` is NOT executable JS (no CSP script-src concern). Off ⇒ no script emitted ⇒ byte-identical render (canary-safe).",
    group: "Modern web platform",
    tier: "compile-time",
    requiresRedeployNote: REDEPLOY_NOTE,
    implemented: true,
  },
};

/** The full feature list, derived from DESCRIPTORS. `runtimeToggleable` derived from tier. */
export const FEATURE_MANIFEST: readonly FeatureDescriptor[] = (
  Object.keys(DESCRIPTORS) as FeatureKey[]
).map((key) => ({
  key,
  ...DESCRIPTORS[key],
  runtimeToggleable: DESCRIPTORS[key].tier === "runtime",
}));

/**
 * The safety allowlist. ONLY keys in this set may be overridden via the DB
 * (see lib/feature-flags/resolve.ts). Derived — never maintained by hand.
 */
export const RUNTIME_TOGGLEABLE_KEYS: ReadonlySet<FeatureKey> = new Set(
  FEATURE_MANIFEST.filter((f) => f.runtimeToggleable).map((f) => f.key),
);

/**
 * Flags that bound what an API key may do, never whether a tool is there:
 * `apiDiscountBounds` (DRØM133-a/b) caps the discount codes a key mints. A
 * bound the bounded caller can lift is no bound, so an API key may switch one
 * on but never off; only an admin can, in /admin/features or the admin chat
 * (B120 = b, TRUST2-BOUNDING-FLAGS). The one list: `features.set` reads it at
 * runtime and tests/helpers/flag-reads.ts reads it to keep these flags out of
 * every tool gate. A set beside the descriptors rather than a descriptor field,
 * so `features.get`'s published output stays byte-identical. Written out, so a
 * refusal flag cannot pass as one.
 */
export const BOUNDING_FLAG_KEYS: ReadonlySet<FeatureKey> = new Set<FeatureKey>(["apiDiscountBounds"]);

export function getDescriptor(key: FeatureKey): FeatureDescriptor | undefined {
  return FEATURE_MANIFEST.find((f) => f.key === key);
}

/** Identity fields — NOT in brand.features. Shown read-only/“locked” in admin. */
export type IdentityDescriptor = {
  key: "mode" | "ecommerceEnabled" | "industryTemplate";
  label: string;
  description: string;
};

export const IDENTITY_DESCRIPTORS: readonly IdentityDescriptor[] = [
  {
    key: "mode",
    label: "Mode",
    description: "website / webshop / agent-marketplace — top-level identity.",
  },
  {
    key: "ecommerceEnabled",
    label: "E-commerce enabled",
    description: "Gates core shop routes. Sovereign from brand.config (Phase G/H guard).",
  },
  {
    key: "industryTemplate",
    label: "Industry template",
    description: "Selects seed data (coffee/sunglasses/saas/…).",
  },
] as const;
