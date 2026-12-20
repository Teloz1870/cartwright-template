import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { brand } from "@/brand.config";
import { FEATURE_MANIFEST } from "@/lib/feature-flags/manifest";
import { formatPriceDkk } from "@/lib/format";

/**
 * The engine's own feature surfaces claim only what the code does
 * (SHIP0-a, PASSKEY-CLAIM, DRØM48-c, SKILL-INTERPOLATE).
 *
 * Each rule derives the truth from the source tree instead of pinning copy, so
 * it flips by itself the day the missing code lands:
 *
 *  - Shipping zones. The manifest's `implemented` must equal "production code
 *    calls the zone resolver". Today nothing does — cart, checkout and order
 *    creation price shipping through lib/pricing.calcShipping, the flat rate —
 *    so the flag reads implemented: false, which keeps it off
 *    /built-with-cartwright and llms.txt and puts the flat-rate notice on
 *    /admin/shipping. When SHIP0-b wires zones in, this fails until the
 *    manifest says so (and the other way round).
 *  - Passkeys. No WebAuthn implementation exists (no @simplewebauthn package,
 *    no navigator.credentials ceremony), so no claim surface may mention one.
 *    GAP8 (@simplewebauthn/server) lifts the rule automatically.
 *  - Model ids. Marketing copy says what a feature does for the merchant, not
 *    which model version does it, so a model swap can't make the page wrong.
 *  - Agent rules files. AGENTS.md, its sibling rules files and the project
 *    skills ship into every scaffold, and an AI agent takes them as the
 *    engine's description of itself — so they name passkeys only once WebAuthn
 *    exists, and `interpolate-size` / `calc-size()` only once a stylesheet
 *    uses them (none ever has).
 *
 * Scaffold-safe: it walks the disk (no git) and treats an absent surface as
 * making no claim — /built-with-cartwright is engine-only, and lib/shipping
 * and lib/pricing belong to the webshop module.
 */

const ROOT = process.cwd();
const has = (rel: string) => existsSync(join(ROOT, rel));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/**
 * What a request can execute, comments stripped (a comment naming the resolver
 * calls nothing). Generated clients, tests and scripts are not production.
 */
const PRODUCTION_DIRS = ["app", "lib", "components", "plugins", "designs", "modules"];
const SKIP_DIRS = new Set(["node_modules", "generated", ".next"]);
const SOURCE_FILE = /\.(?:ts|tsx|js|jsx|mjs)$/;

function walkSources(dirs: string[], file: RegExp): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (file.test(entry.name)) found.set(rel, stripComments(read(rel)));
    }
  };
  for (const dir of dirs) if (has(dir)) walk(dir);
  return found;
}

let sources: Map<string, string> | null = null;
function productionSources(): Map<string, string> {
  return (sources ??= walkSources(PRODUCTION_DIRS, SOURCE_FILE));
}

/** Whole-line `//` comments and block comments say nothing to a customer. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const ZONES_MODULE = "lib/shipping/zones.ts";

/** Production files outside the resolver itself that reach it. */
function zonePricingCallers(): string[] {
  return [...productionSources()]
    .filter(([rel, text]) => rel !== ZONES_MODULE && /\bresolveShipping\b/.test(text))
    .map(([rel]) => rel);
}

function webauthnImplemented(): boolean {
  const pkg = JSON.parse(read("package.json")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  if (deps.some((d) => d.startsWith("@simplewebauthn/") || /webauthn/i.test(d))) return true;
  return [...productionSources().values()].some((text) =>
    /navigator\.credentials\.(?:create|get)\s*\(|\bPublicKeyCredential\b/.test(text),
  );
}

const PASSKEY_CLAIM = /passkey|webauthn/i;
/** gemini-2.5-flash-image, gpt-4o, claude-opus-4-5, imagen-3, dall-e-3 … */
const MODEL_ID = /\b(?:gemini|gpt|claude|imagen|dall-e|llama|mistral)(?:-[a-z]+)*-\d/i;

const manifestCopy = FEATURE_MANIFEST.map((f) => ({
  key: f.key,
  text: `${f.label}\n${f.description}`,
}));

const shippingZones = FEATURE_MANIFEST.find((f) => f.key === "shippingZones");

/** The sentence around a match, so a red run names the claim, not the whole file. */
const around = (text: string, pattern: RegExp) => {
  const m = pattern.exec(text);
  return m ? text.slice(Math.max(0, m.index - 80), m.index + 80) : null;
};

afterEach(() => {
  vi.doUnmock("@/lib/feature-flags/status");
  vi.doUnmock("@/lib/feature-flags/manifest");
  vi.doUnmock("@/app/admin/shipping/actions");
  vi.resetModules();
});

describe("shipping zones — the manifest claims what checkout charges", () => {
  it("implemented is true exactly when production code calls the zone resolver", () => {
    if (!shippingZones) return; // flag removed: nothing left to claim
    const callers = zonePricingCallers();
    const wired = callers.length > 0;
    expect(
      shippingZones.implemented,
      wired
        ? `resolveShipping now has production callers (${callers.join(", ")}). If checkout ` +
            "charges zone rates, set shippingZones.implemented: true in " +
            "lib/feature-flags/manifest.ts and write the description and the " +
            "/built-with-cartwright card for what it now does."
        : "Nothing in production calls resolveShipping — every order pays the flat rate " +
            "(lib/pricing.calcShipping) — so shippingZones must stay implemented: false.",
    ).toBe(wired);
  });

  it("while zones are not charged, the description says the flat rate is", () => {
    if (!shippingZones || zonePricingCallers().length > 0) return;
    expect(shippingZones.description).toMatch(/flat[- ]rate/i);
  });

  // CLAUDE-MD-SHIPPINGZONES: an agent reads these as the engine's description of itself.
  it("once zones are charged, no rules file, skill or docs/domain-model.md says they are not", () => {
    if (!shippingZones || zonePricingCallers().length === 0) return;
    const notCharged = /does not charge (?:them|from it)|resolveShipping[^.]*has no callers/i;
    const files = [...agentRulesFiles(), "docs/domain-model.md"].filter(has);
    expect(files).toContain(".claude/CLAUDE.md");
    for (const rel of files) expect(around(read(rel), notCharged), rel).toBeNull();
  });
});

const stripeTax = FEATURE_MANIFEST.find((f) => f.key === "stripeTax");

const INVOICING_DIR = "lib/invoicing";

/** Resolve an import specifier written in `fromRel` to a repo-relative path (no extension). */
function resolveSpecifier(fromRel: string, spec: string): string | null {
  if (spec.startsWith("@/")) return spec.slice(2);
  if (!spec.startsWith(".")) return null;
  const parts = fromRel.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/** Runtime import specifiers in a file: `from "x"` (not `import type`) and `import("x")`. */
function runtimeImports(text: string): string[] {
  const specs: string[] = [];
  for (const m of text.matchAll(/^\s*(import|export)\s+(type\s+)?[^;]*?\sfrom\s+["']([^"']+)["']/gm)) {
    if (!m[2]) specs.push(m[3]);
  }
  for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) specs.push(m[1]);
  for (const m of text.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) specs.push(m[1]);
  return specs;
}

/**
 * Production files outside lib/invoicing that import it at runtime — by alias,
 * by relative path, or one of its submodules. lib/invoicing is the only reader
 * of `stripeTax` (it sets Stripe's automatic_tax on an invoice), so until
 * something calls it, the flag changes nothing a shop does (DRØM86-a).
 */
function invoicingCallers(): string[] {
  return [...productionSources()]
    .filter(
      ([rel, text]) =>
        !rel.startsWith(`${INVOICING_DIR}/`) &&
        runtimeImports(text).some((spec) => {
          const target = resolveSpecifier(rel, spec);
          return target === INVOICING_DIR || !!target?.startsWith(`${INVOICING_DIR}/`);
        }),
    )
    .map(([rel]) => rel);
}

const STRIPE_TAX = /\bstripeTax\b/;
const BRAND_CONFIG = "brand.config.ts";
/** The one mention brand.config.ts may carry: the flag's own key. */
const BRAND_CONFIG_KEY = /^\s*stripeTax\s*:\s*(?:true|false)\s*,?\s*$/;

/** `file:line` of every code mention of `stripeTax`; comments stripped, lines kept. */
function stripeTaxMentions(rel: string): { at: string; line: string }[] {
  const code = read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""))
    .replace(/^\s*\/\/.*$/gm, "");
  return code
    .split("\n")
    .flatMap((line, i) => (STRIPE_TAX.test(line) ? [{ at: `${rel}:${i + 1}`, line }] : []));
}

/**
 * An allow-list, not a list of harmless shapes (DRØM86-a R4 re-scope: three
 * rounds found a new spelling of a read that a deny-list let through). Any
 * code mention of `stripeTax` outside lib/invoicing and the manifest counts as
 * a reader — property, destructuring under any name, a parameter, a string
 * key — and brand.config.ts may carry exactly one: the `stripeTax: <bool>` key.
 */
function stripeTaxReaders(): string[] {
  const readers = [...productionSources()]
    .filter(
      ([rel, text]) =>
        !rel.startsWith(`${INVOICING_DIR}/`) &&
        rel !== "lib/feature-flags/manifest.ts" &&
        STRIPE_TAX.test(text),
    )
    .flatMap(([rel]) => stripeTaxMentions(rel).map((m) => m.at));
  if (has(BRAND_CONFIG)) {
    const inConfig = stripeTaxMentions(BRAND_CONFIG);
    const theKey = inConfig.length === 1 && BRAND_CONFIG_KEY.test(inConfig[0].line);
    if (!theKey) readers.push(...inConfig.map((m) => m.at));
  }
  return readers;
}

describe("Stripe Tax — the manifest claims what checkout charges", () => {
  it("implemented is true exactly when production code calls the invoicing module or reads the flag", () => {
    if (!stripeTax) return; // flag removed: nothing left to claim
    const wiredBy = [...new Set([...invoicingCallers(), ...stripeTaxReaders()])];
    const wired = wiredBy.length > 0;
    expect(
      stripeTax.implemented,
      wired
        ? `stripeTax is now reached from production code (${wiredBy.join(", ")}). If a shop's ` +
            "VAT now follows the flag, set stripeTax.implemented: true in " +
            "lib/feature-flags/manifest.ts and write the description and the " +
            "/built-with-cartwright card for what it now does. Every code mention of stripeTax " +
            "outside lib/invoicing, the manifest and brand.config.ts's own key counts as a read."
        : "Nothing in production calls lib/invoicing or reads stripeTax — checkout charges " +
            "the built-in single rate (lib/tax.ts) — so stripeTax must stay implemented: false.",
    ).toBe(wired);
  });

  it("while it is not wired, the description says the single rate is used", () => {
    if (!stripeTax || stripeTax.implemented) return;
    expect(stripeTax.description).toMatch(/single rate/i);
    expect(stripeTax.description).toMatch(/not wired/i);
  });

  it("while it is not wired, no agent rules file, README, FORK_GUIDE, .env.example, brand.config.ts or lib/tax.ts names Stripe Tax, EU OSS or multi-country VAT", () => {
    if (!stripeTax || stripeTax.implemented) return;
    // Outright, not a phrase shape (DRØM86-a R4 re-scope): while the flag is
    // unwired there is nothing true these files can say about Stripe Tax.
    const promise = /Stripe Tax|stripe-provider|EU[- ]?OSS|multi-country/i;
    const files = [
      ...agentRulesFiles(),
      "README.md",
      "FORK_GUIDE.md",
      ".env.example",
      BRAND_CONFIG,
      "lib/tax.ts",
    ].filter(has);
    expect(files).toContain(".claude/CLAUDE.md");
    for (const rel of files) expect(around(read(rel), promise), rel).toBeNull();
  });
});

describe("no passkey claim until a WebAuthn implementation exists", () => {
  it("the manifest copy does not mention passkeys", () => {
    if (webauthnImplemented()) return;
    for (const { key, text } of manifestCopy) {
      expect(text, `manifest entry ${key}`).not.toMatch(PASSKEY_CLAIM);
    }
  });

  it("llms.txt and the translation catalogues do not mention passkeys", () => {
    if (webauthnImplemented()) return;
    const surfaces = [
      "app/llms.txt/route.ts",
      "app/llms.txt/route.static.ts",
      "app/[locale]/llms.txt/route.ts",
      ...(has("messages") ? readdirSync(join(ROOT, "messages")).map((f) => `messages/${f}`) : []),
      ...(has("public")
        ? readdirSync(join(ROOT, "public"))
            .filter((f) => /^llms/i.test(f))
            .map((f) => `public/${f}`)
        : []),
    ].filter(has);
    for (const rel of surfaces) {
      expect(stripComments(read(rel)), rel).not.toMatch(PASSKEY_CLAIM);
    }
  });
});

/**
 * AGENTS.md → "Agent rules files", AGENTS.md itself, and every project skill.
 * An absent file makes no claim.
 */
function agentRulesFiles(): string[] {
  const skills = has(".claude/skills")
    ? readdirSync(join(ROOT, ".claude/skills"), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => `.claude/skills/${e.name}/SKILL.md`)
    : [];
  return [
    "AGENTS.md",
    ".claude/CLAUDE.md",
    ".cursor/rules/cartwright.mdc",
    ".github/copilot-instructions.md",
    "GEMINI.md",
    ".windsurfrules",
    ...skills,
  ].filter(has);
}

/** CSS a rules file may name only while the engine's own styles use it. */
const CSS_FEATURES = [
  { name: "interpolate-size", claim: /interpolate-size/i, use: /\binterpolate-size\s*:|\binterpolateSize\s*:/ },
  { name: "calc-size()", claim: /calc-size/i, use: /\bcalc-size\s*\(/ },
];

/** Stylesheets plus production sources (CSS-in-template-strings, style objects). */
function cssInUse(use: RegExp): boolean {
  const sheets = walkSources([...PRODUCTION_DIRS, "themes", "styles"], /\.css$/);
  return [...sheets.values(), ...productionSources().values()].some((text) => use.test(text));
}

describe("the agent rules files name only engine features that exist", () => {
  it("no rules file mentions passkeys while there is no WebAuthn implementation", () => {
    const files = agentRulesFiles();
    expect(files.length).toBeGreaterThan(0); // every scaffold ships AGENTS.md
    if (webauthnImplemented()) return;
    for (const rel of files) {
      expect(around(read(rel), PASSKEY_CLAIM), rel).toBeNull();
    }
  });

  it.each(CSS_FEATURES)("no rules file names $name unless a stylesheet uses it", ({ claim, use }) => {
    if (cssInUse(use)) return;
    for (const rel of agentRulesFiles()) {
      expect(around(read(rel), claim), rel).toBeNull();
    }
  });
});

describe("marketing copy names what a feature does, not which model does it", () => {
  it("no manifest label or description carries a model id", () => {
    for (const { key, text } of manifestCopy) {
      expect(text, `manifest entry ${key}`).not.toMatch(MODEL_ID);
    }
  });
});

const BWC_PAGE = "app/[locale]/built-with-cartwright/page.tsx";

describe.runIf(has(BWC_PAGE))("/built-with-cartwright renders only true claims", () => {
  /** Every flag on, so every card and every proof link the page can show is rendered. */
  async function renderTour(): Promise<string> {
    vi.doMock("@/lib/feature-flags/status", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/lib/feature-flags/status")>();
      const allOn = Object.fromEntries(FEATURE_MANIFEST.map((f) => [f.key, true]));
      const merged = {
        ...brand,
        source: "fallback",
        ecommerceEnabled: true,
        features: { ...brand.features, ...allOn },
        logo: { ...brand.logo, imageUrl: null },
      } as unknown as Parameters<typeof actual.computeFeatureStatuses>[0];
      return {
        ...actual,
        getFeatureView: async () => ({
          features: actual.computeFeatureStatuses(merged),
          identity: [],
        }),
      };
    });
    const { default: Page } = await import("@/app/[locale]/built-with-cartwright/page");
    return renderToStaticMarkup((await Page()) as ReactElement);
  }

  it("names no passkeys, no model ids, and no unwired shipping zones", async () => {
    const html = await renderTour();
    expect(html).toContain("Built with Cartwright"); // the page really rendered
    if (!webauthnImplemented()) {
      expect(around(html, PASSKEY_CLAIM), "passkey claim without WebAuthn").toBeNull();
    }
    expect(around(html, MODEL_ID), "model id in marketing copy").toBeNull();
    if (shippingZones && zonePricingCallers().length === 0) {
      const label = new RegExp(shippingZones.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      expect(around(html, label), "shipping-zones card while checkout charges the flat rate").toBeNull();
    }
  });
});

const SHIPPING_ADMIN = "app/admin/shipping/page.tsx";

describe.runIf(has(SHIPPING_ADMIN))("/admin/shipping tells the merchant what checkout charges", () => {
  async function renderAdmin(): Promise<string> {
    vi.doMock("@/app/admin/shipping/actions", () => ({
      listZones: async () => [],
      createZone: async () => ({ ok: true }),
      deleteZone: async () => ({ ok: true }),
      createRate: async () => ({ ok: true }),
      deleteRate: async () => ({ ok: true }),
    }));
    const { default: Page } = await import("@/app/admin/shipping/page");
    return renderToStaticMarkup((await Page()) as ReactElement);
  }

  it("shows the flat-rate notice while zones are not charged, and how they are charged once they are", async () => {
    const html = await renderAdmin();
    if (shippingZones?.implemented) {
      expect(html).not.toMatch(/flat rate for now/i);
      expect(html).toContain("How checkout uses these rates");
      expect(html).toContain(brand.policies.country);
      expect(html).toContain(formatPriceDkk(brand.policies.shippingDefaultDkk));
      return;
    }
    const notice = /<div role="note"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
    expect(notice).toMatch(/flat rate/i);
    expect(notice).toContain(formatPriceDkk(brand.policies.shippingDefaultDkk));
    expect(notice).toContain(formatPriceDkk(brand.policies.shippingFreeThresholdDkk));
  });

  it("drops the flat-rate notice once the manifest says zones are charged", async () => {
    vi.doMock("@/lib/feature-flags/manifest", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/lib/feature-flags/manifest")>();
      return {
        ...actual,
        getDescriptor: (key: Parameters<typeof actual.getDescriptor>[0]) => {
          const d = actual.getDescriptor(key);
          return d && key === "shippingZones" ? { ...d, implemented: true } : d;
        },
      };
    });
    const html = await renderAdmin();
    expect(html).toMatch(/<h1[^>]*>/); // the page really rendered
    expect(html).not.toMatch(/flat rate for now/i);
  });
});
