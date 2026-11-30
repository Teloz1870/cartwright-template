/**
 * v0.7.0 Design Registry — type definitions.
 *
 * A "design" is a visual expression of a Cartwright shop. The industry
 * template (industry-templates/<slug>/) controls the seed data (products,
 * categories, pages). The design controls how content is RENDERED — homepage
 * component, palette, typography, optional PDP/category layout overrides for
 * webshop mode.
 *
 * The two axes are orthogonal: any industry can be combined with any design
 * (filtered by mode — a webshop design does not work for a website-only shop
 * and vice versa).
 *
 * Each design lives in designs/<slug>/ and consists of:
 *   - design.md       (canonical spec, importable/exportable)
 *   - index.ts        (DesignPack object)
 *   - homepage.tsx    (homepage React component)
 *   - sections/*.tsx  (atom components, optional)
 *
 * Registry convention: `slug` must be kebab-case and unique across all
 * designs. Use names that are meaningful to the customer ("studio",
 * "webshop-minimal", "saas-dark"), not version numbers.
 */
import type { ComponentType, ReactNode } from "react";
import type { ContentBlock } from "@/lib/content";

/**
 * B3 (site-profile slice): the design contract is STRUCTURAL, not ORM-bound.
 * Designs receive data *shapes* — the Prisma rows the db-profile pages pass
 * satisfy these by structural typing, and a no-DB `site` materialization can
 * satisfy them from config/static sources. Do NOT import Prisma types here:
 * `@/app/generated/prisma/client` does not exist in a scaffold without the
 * db module, and this file ships in EVERY profile.
 *
 * The field lists cover exactly what design packs consume today (audited
 * 2026-07-15). A design that needs a new field adds it here — tsc on the full
 * engine then proves the db pages still satisfy the widened contract.
 */

/** The settings-row subset design homepages read (DB override layer; null without a DB). */
export type DesignSettings = {
  storeName?: string | null;
  tagline?: string | null;
  websiteHeadline?: string | null;
  heroCta?: string | null;
  heroImage?: string | null;
  announcement?: string | null;
};

/**
 * The product shape design packs (and the shared ProductGrid/ProductCard)
 * render. Wide enough for the whole card chain — image resolution
 * (`lib/media/shim`), price/variant display, stock badge — while staying
 * structural: a Prisma Product row satisfies it as-is.
 */
export type DesignProduct = {
  id: string;
  slug: string;
  /** URL5: the migrated address (WooCommerce permalink). Link through `productHref` and pass it on. */
  permalink?: string | null;
  name: string;
  description?: string | null;
  /** Price in minor units (øre) — matches the engine's priceDkk column. */
  priceDkk: number;
  /** JSON-encoded image-URL array (the engine's `images` column shape). */
  images: string;
  stock?: number | null;
  featured?: boolean;
  brand?: string | null;
  videoUrl?: string | null;
  variants?: Array<{ priceDkk: number }>;
  productMedia?: Array<{
    position: number;
    asset: { url: string; altDa: string | null; altEn: string | null };
  }>;
  translations?: unknown;
  /**
   * The product's first image — `resolveProductImageUrls(product)[0] ?? null`
   * (`@/lib/media/shim`). Set ONLY on the homepage's `featured` list
   * (app/[locale]/page.tsx); null when the product has no image. Product lists
   * handed to `webshop` overrides (PLP/category/PDP) do not carry it — call
   * `resolveProductImageUrls(product)` there yourself.
   */
  imageUrl?: string | null;
  /**
   * Merchandising attributes — the engine's generic `Product.attributes` Json
   * column (origin/process/roast for coffee, dimensions/material for fencing,
   * …). Typed `unknown` for the same reason as `translations`: Prisma's
   * JsonValue must stay structurally assignable, so every existing pass-through
   * call site (homepage/PLP/category/PDP) keeps compiling untouched. Consumers
   * narrow with their own parser and follow the never-guess rule: a value that
   * doesn't parse means "omit the element", never a fabricated fallback.
   */
  attributes?: unknown;
};

/** The category subset designs render (teaser rows, category layouts). */
export type DesignCategory = {
  id: string;
  slug: string;
  /** URL5: the migrated address. Link through `categoryHref` and pass it on. */
  permalink?: string | null;
  name: string;
  description?: string | null;
  image?: string | null;
  heroImage?: string | null;
  translations?: unknown;
};

export type DesignMode = "website" | "webshop" | "both";

/**
 * Resolved homepage copy from the Genome (lib/genome) — passed in by
 * app/[locale]/page.tsx ONLY when brand.features.genomeResolve is on. Each value
 * is `override ?? resolved-cache ?? anchor`, where the anchor IS the matching
 * brand.website.* value — so a design that reads `genome?.x ?? brand.website.x`
 * renders byte-identical until a Voice preset / admin override sets a value.
 * Undefined when the flag is off (the byte-identical default).
 */
export type HomeGenomeCopy = {
  hero: { eyebrow: string; headline: string; tagline: string; cta: string };
  valueProps: { title: string; description: string };
  /** The value-prop CARDS (decoded from the home.valueProps.items list field).
   *  Empty when the field decodes to nothing → design falls back to brand.website. */
  valuePropsItems: { title: string; body: string }[];
  features: { title: string; description: string };
  /** The feature CARDS (decoded from home.features.items). Empty → fall back. */
  featuresItems: { title: string; body: string }[];
  ctaFooter: { title: string; description: string; cta: string };
  /** Webshop-mode hero + pitch copy (from the shop.* fields). Present only for
   *  webshop designs when genomeResolve is on; aurora-shop reads it as
   *  `genome?.shop?.heroTitle ?? brand.uiLabels.heroTitle` so flag-off is
   *  byte-identical. */
  shop?: {
    heroTitle: string;
    heroSubtagline: string;
    heroCta: string;
    pitchTitle: string;
    pitchBody: string;
  };
};

/**
 * Token configuration for a design pack. Used for runtime CSS variable
 * injection (lib/theme.ts:designToInlineCss) so designs can ship without a
 * separate themes/<slug>.css file — everything lives in design.md + DesignPack.
 *
 * The existing themes/{generic,studio}.css files are kept as a compile-time
 * fallback for designs that have complex @keyframes or @utility presets
 * (Studio's cw-grid-bg radial mask etc.) that cannot be expressed inline.
 */
export type DesignTokens = {
  /**
   * Token prefix without a hyphen: "sol" → --color-sol-*, "cw" → --color-cw-*.
   * Must be unique per design so palette overrides do not collide.
   */
  prefix: string;
  /**
   * 6 core colours — map to the existing lib/theme.ts:ThemePalette shape.
   * BrandingSettings.themeJson can override these per shop without switching
   * design.
   */
  palette: {
    accent: string;
    accentDeep: string;
    cream: string;
    sand: string;
    ink: string;
    muted: string;
  };
  /**
   * Optional extra tokens — e.g. Studio's cw-terracotta, cw-oker, cw-stone-*.
   * The key is the CSS variable name WITHOUT the leading `--`. The value is a
   * valid CSS colour or length string.
   */
  extraTokens?: Record<string, string>;
  /**
   * Tailwind v4 @font-family binding. Names only; the Next/font loading itself
   * still happens in app/layout.tsx (Geist + Geist Mono are already shop-wide,
   * self-hosted in app/fonts since FONT1-a).
   *
   * `display` (Mixer 2.0 Phase 4, additive): optional display/heading-family
   * hint. Emitted as `--font-display` by designToInlineCss; the design-adaptive
   * surfaces (components/surfaces/DesignSurface.tsx) read it as
   * `var(--font-display, inherit)` on headings, so a premium design can give
   * cart/checkout/account its display typography without its own templates.
   * Unset → no variable is emitted (byte-identical).
   */
  fonts?: { sans?: string; mono?: string; display?: string };
};

/**
 * Props that ALL design homepages receive from app/[locale]/page.tsx.
 * Designs choose for themselves which fields they use (e.g. website-mode
 * designs ignore featured/categories).
 */
export type DesignHomepageProps = {
  settings: DesignSettings | null;
  locale: string;
  /**
   * Whether this materialized profile and the resolved runtime brand both
   * expose the public agent API. Designs must use this instead of assuming
   * that MCP/OpenAPI/admin routes ship in every scaffold profile.
   */
  agentApiEnabled?: boolean;
  featured?: DesignProduct[];
  categories?: DesignCategory[];
  /**
   * Resolved Cartwright Live Canvas config (server-side). Design packs that
   * support a 3D hero render <ThreeHero> behind their hero when `enabled`.
   * Absent on packs/pages that don't resolve it → no 3D (gradient fallback).
   */
  threeD?: {
    enabled: boolean;
    scene: import("@/lib/three/scene-ids").SceneId;
    intensity: number;
  };
  /**
   * In-place editing (admin + annotateEdit flag + default locale). When true
   * the design may attach `data-cw-edit` attributes to the hero copy
   * (websiteHeadline/tagline) via editAttr(). Default/undefined ⇒ no
   * attributes. Designs that render the hero from brand.uiLabels (e.g.
   * webshop-classic) do not support hero editing in v1 (no write tool for
   * uiLabels) and simply leave the prop alone.
   */
  editEnabled?: boolean;
  /**
   * Voice/Genome-resolved homepage copy (see HomeGenomeCopy). Present only when
   * brand.features.genomeResolve is on; undefined otherwise. Designs consume it
   * as `genome?.hero.headline ?? brand.website.headline` so render stays
   * byte-identical until a Voice preset / override exists.
   */
  genome?: HomeGenomeCopy;
};

/**
 * Optional layout overrides for webshop-mode designs. When not set, the
 * shop's default PDP/category template is used unchanged.
 */
export type WebshopOverrides = {
  productCard?: ComponentType<{ product: DesignProduct }>;
  /**
   * `product` arrives with `name` and `description` in the request's language —
   * the copy the product page itself renders. On the shop's default locale
   * that is the base row's; elsewhere a non-empty stored translation, else the
   * base. With genomeEntityCopy on, `description` is the genome override when
   * one is set (there is none for `name`). `description` is `null` only when
   * none of those supplies one. `translations` and `attributes` stay raw, so a
   * pack localizes attributes itself (crema's `parseLocalizedCoffeeAttributes`).
   */
  pdpLayout?: ComponentType<{ product: DesignProduct; children: React.ReactNode }>;
  categoryLayout?: ComponentType<{ category: DesignCategory; children: React.ReactNode }>;
  /**
   * Mixer 2.0 Phase 4 (additive): wrapper around the PLP (/produkter) body so a
   * design can own the listing-page frame (hero band, filters chrome, …) the
   * same way pdpLayout/categoryLayout wrap PDP/category. Consumed only when
   * brand.features.designSurfaces is on; unset → default PLP (byte-identical).
   * No built-in pack implements this yet.
   */
  /**
   * Listing-page frame (gated on `designSurfaces`, like the other surfaces).
   * When a pack implements it, the engine hands over the WHOLE page frame:
   * the default hero band (stock image + gradient + heading + count) is NOT
   * rendered — `children` is the breadcrumb trail (when `brand.features.
   * breadcrumbs` is on) plus the filters + product-grid columns, and the
   * design owns everything around them. `heading`/`productCount` carry what
   * the engine would have shown so a pack can render engine-parity copy —
   * or supply its own localized frame copy (crema does the latter; its
   * i18n-from-birth rule beats the config-English uiLabels heading).
   * JSON-LD stays at page level either way. Unset (or flag off) → the
   * default frame renders byte-identically to before this hook existed.
   */
  plpLayout?: ComponentType<{
    children: React.ReactNode;
    heading: string;
    productCount: number;
    locale: string;
  }>;
  /**
   * Set true when this design's `pdpLayout` already renders its OWN visible
   * breadcrumb. The route-level breadcrumb (brand.features.breadcrumbs, in
   * app/[locale]/product/[slug]/page.tsx) then skips PDP so the two don't
   * double up. Unset/false → the shared breadcrumb renders when the flag is on.
   */
  ownsBreadcrumb?: boolean;
  /**
   * Attribute keys this design's `pdpLayout` renders ITSELF, so the engine's
   * generic spec table skips them instead of printing the same fact twice —
   * the `ownsBreadcrumb` idea, applied to `Product.attributes`.
   *
   * crema's PDP frame draws a roast band from `roast` and an eyebrow from
   * `origin · process`; the shared table listed all three as well. Two of them
   * doubled up before typed values were rendered at all, and `roast` joined
   * them the moment numbers became visible. Unset → every attribute renders in
   * the table, byte-identical to before this hook existed.
   *
   * Takes the product's attributes and returns the keys this layout WILL draw
   * for THAT product — not a blanket list. A blanket list is only sound for a
   * layout that draws unconditionally, and crema's does not: its parser follows
   * a "never guess" rule, so `roast: "Medium"` (or `5`, or `2.5`) is refused by
   * the band. Declared statically, the table would then skip a fact the frame
   * never drew, and a value that PRINTED on origin/main would render nowhere at
   * all. The engine cannot know a pack's private scale; the pack must answer.
   *
   * Only consulted when this pack also supplies a `pdpLayout` — the layout is
   * what renders them, so declaring keys without one would hide facts nothing
   * else shows.
   */
  ownsAttributes?: (
    attributes: Record<string, unknown>,
    product: { hasVariants: boolean },
  ) => readonly string[];
};

/**
 * WebMCP moat bindings for tools a DESIGN PACK registers itself (a pack
 * surface — e.g. crema's `calculate_brew_ratio` — is a WebMCP surface like
 * the registrar/PDP/cart mounts, and plays by the same rules). Keys are tool
 * names; values are the CUSTOMER_TOOL_ALLOWLIST operations each tool maps to
 * (`[]` only for the moat test's explicitly enumerated navigation-only /
 * pure-compute classes). `tests/unit/webmcp-moat.test.ts` aggregates every
 * REGISTERED pack's bindings via the DESIGNS map, so global name uniqueness
 * and the cart/catalogue families hold across packs too — and a pack pruned
 * by a CLI profile drops out of the aggregation automatically because the
 * prune codemods it out of `designs/index.ts`.
 */
export type WebMcpToolBindings = Readonly<Record<string, readonly string[]>>;

/**
 * Site-wide chrome a design can OWN so its look reaches every page, not just the
 * homepage. All optional → the render seam (app/[locale]/layout.tsx) falls back
 * to the shared Header/Footer and no wrapper, so a design that sets none of this
 * renders byte-identical to today.
 *
 * - `Shell` wraps ALL page content (chrome + body). A monolithic design uses it
 *   to apply its root class + `next/font` variables once, so the whole site (not
 *   just the homepage) is themed and the homepage stops being a fixed overlay.
 * - `Header` / `Footer` replace the shared chrome site-wide.
 */
export type DesignChromeProps = {
  locale: string;
  /** Runtime + materialized-profile capability, threaded by the locale layout. */
  agentApiEnabled?: boolean;
  /** False in the no-database `site` profile, where `/admin` is absent. */
  accountAndAdminEnabled?: boolean;
};

export type DesignSiteChrome = {
  Shell?: ComponentType<{ children: ReactNode; locale: string }>;
  Header?: ComponentType<DesignChromeProps>;
  Footer?: ComponentType<DesignChromeProps>;
};

/** Props handed to a design's content-page template. */
export type DesignPageProps = { locale: string };

/** Public CMS/default copy available to contact templates that want it. */
export type DesignContactProps = DesignPageProps & {
  title?: string;
  blocks?: ContentBlock[];
};

/**
 * Props for a design's generic CMS/info page template (FAQ, about, policies,
 * legal). `blocks` is the parsed markdown content (heading/paragraph/quote) — the
 * design renders them in its OWN prose style, inside its Shell + chrome. Only the
 * markdown-content render path uses this; builder layoutJson / vibeHtml pages
 * (explicitly authored) keep their own rendering.
 */
export type DesignInfoProps = DesignPageProps & { title: string; blocks: ContentBlock[] };

/**
 * Per-page-type templates a design can own (rendered inside its Shell + chrome).
 * All optional → each page's render seam falls back to the default body, so a
 * design only templates the pages it cares about. Webshop pages (PDP/PLP/cart)
 * stay on the existing `webshop` overrides below.
 */
export type DesignPages = {
  contact?: ComponentType<DesignContactProps>;
  info?: ComponentType<DesignInfoProps>;
  notFound?: ComponentType<DesignPageProps>;
  /**
   * Mixer 2.0 Phase 4 (additive): wrapper templates for the transactional
   * surfaces. Same contract style as webshop.pdpLayout — the page renders its
   * default (token-adaptive) body and hands it to the design as `children`, so
   * a flagship pack can own the frame (typography, ornament, layout) without
   * re-implementing cart math/forms. Consumed only when
   * brand.features.designSurfaces is on; unset → default body (byte-identical).
   * No built-in pack implements these yet.
   */
  cart?: ComponentType<DesignPageProps & { children: ReactNode }>;
  checkout?: ComponentType<DesignPageProps & { children: ReactNode }>;
  account?: ComponentType<DesignPageProps & { children: ReactNode }>;
};

export type DesignPack = {
  slug: string;
  name: string;
  description: string;
  mode: DesignMode;
  /**
   * Chrome hint for the shared header/footer: "dark" → dark navigation +
   * footer (e.g. saas-dark, stack). Default/"light" → light chrome (Aurora,
   * studio, webshop-*). Header/Footer read this from getActiveDesign() instead
   * of guessing from industryTemplate, so it always matches the active design.
   */
  chrome?: "light" | "dark";
  /**
   * Premium = a "⭐ Pro" badge is shown in the SetupWizard when
   * brand.features.cartwrightPlus === false (honor-system MVP since v0.6.0).
   * The design is technically selectable whatever the flag state.
   */
  premium?: boolean;
  /**
   * Source-of-truth design.md file path, relative to designs/<slug>/.
   * Used by `npx cartwright design export <slug>` in PR I to find the
   * canonical spec again.
   */
  source: string;
  /**
   * v0.9.4: set on IMPORTED design.md designs (drag-drop / `cartwright design
   * import`). When true AND the design is active, app/layout.tsx maps the
   * design's 6-colour palette to BOTH the sol-* (chrome) AND the cw-*
   * (Studio section atoms) core tokens via paletteToFullThemeCss(), so the
   * whole shop adopts the design's palette while it is active — without a
   * filesystem write (works in prod) and without touching built-in designs
   * (they NEVER set this flag → canaries unaffected). An override in
   * BrandingSettings.themeJson still wins when set.
   */
  applyPaletteAsTheme?: boolean;

  /**
   * Moat bindings for WebMCP tools this pack registers itself (see
   * `WebMcpToolBindings`). REQUIRED whenever the pack mounts a WebMCP tool
   * component — the moat test aggregates these across the DESIGNS map; a
   * pack tool without a binding here is unreviewable and fails the pattern.
   * Unset for the (vast) majority of packs that register no tools.
   */
  webMcpToolBindings?: WebMcpToolBindings;
  /**
   * Page-Mixer hint: can swappable "Parts" (builder sections from
   * lib/builder/section-registry) be composed onto pages of this design and
   * still look right?
   *
   * TRUE for palette-adaptive skins (sol-* / applyPaletteAsTheme — Aurora,
   * jungle, webshop-*, …): they map any 6-colour palette onto the shared cw-*
   * atom tokens at runtime (paletteToFullThemeCss), so a cw-* Part inherits the
   * active skin's palette. FALSE for monolithic premium packs (own prefix, own
   * next/font, position:fixed, locked theme) — those are "whole skins you pick",
   * not part-mix targets.
   *
   * When unset, the answer is `designIsMixable()` (designs/options.ts) — a
   * STATIC set of built-in slugs, not an inference from prefix or
   * `applyPaletteAsTheme`. So a built-in pack needs no edit, while a pack you
   * write yourself is outside that set: set this field, or add your slug to
   * MIXABLE_DESIGN_SLUGS. `resolveMixable(slug, pack.mixable)` is the combined
   * answer — but note the two routes are NOT equivalent everywhere: the
   * portable-composition path (lib/compositions/spec.ts + export.ts) answers
   * from the slug set alone, by design, so only the slug-set route survives
   * into an exported composition.
   *
   * Who reads it: `designTracksPalette` (the mixer-preview locked-look notice)
   * and — via `isChromeSelectable` — which chrome Parts a shop may pick and
   * keep. That second one reaches the render path (lib/theme.ts drops a saved
   * chrome that is not selectable on the active design), so changing this field
   * on a LIVE shop can change which header/footer renders. Every pack the
   * ENGINE ships resolves to the same answer it did before that wiring existed,
   * pinned by an engine-only invariant in tests/unit/chrome-registry.test.ts
   * (it deliberately does not run in your project — your packs are yours to
   * override). Not yet expressible through
   * `cartwright-design-v1` — an imported pack needs this added by hand.
   */
  mixable?: boolean;
  tokens: DesignTokens;
  homepage: ComponentType<DesignHomepageProps>;
  /**
   * Site-wide chrome (Shell/Header/Footer). When set, a design's look reaches
   * EVERY page — its homepage renders inside the Shell instead of as a fixed
   * overlay. Unset → shared chrome (default; byte-identical).
   */
  siteChrome?: DesignSiteChrome;
  /**
   * Optional control over the shared content wrapper. The render seam
   * (app/[locale]/layout.tsx) wraps every page body in
   * `<main className="min-h-[60vh]">` by default. Unset → byte-identical.
   *
   * Use this when a design needs to own the page rhythm — e.g. a full-bleed
   * landing with no min-height, a fullscreen hero, or a Shell-based pack that
   * renders its own `<main>` (then set `ownsMain` so the engine doesn't add a
   * second, nested `<main>` landmark).
   */
  layout?: {
    /**
     * Override the class on the engine's `<main>`. `""` drops the min-height for
     * a full-bleed page; e.g. `"min-h-screen"` for a fullscreen hero. Ignored
     * when `ownsMain` is true. Default `"min-h-[60vh]"`.
     */
    mainClassName?: string;
    /**
     * When true the engine renders NO `<main>` wrapper on ANY page — the design
     * owns the `<main>` landmark itself. Render it in the SHELL (not the
     * homepage) so content pages keep the landmark too — e.g. Drive's Shell
     * renders `<main className="drv__wrap">` around every page. The design MUST
     * render exactly one `<main>` so the landmark isn't lost. Default false.
     */
    ownsMain?: boolean;
  };
  /** Per-page-type templates (contact/info/notFound). Unset → default page body. */
  pages?: DesignPages;
  webshop?: WebshopOverrides;
};
