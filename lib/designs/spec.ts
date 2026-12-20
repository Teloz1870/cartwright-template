/**
 * cartwright-design-v1 — canonical design.md spec.
 *
 * Designs live as design.md files that can be imported via
 * `npx cartwright design import <file>` or drag-and-drop in /admin/designs.
 * Format: YAML frontmatter + Markdown body. The YAML describes palette, fonts
 * and section composition; the Markdown body is free-form designer notes
 * (not rendered).
 *
 * The schema version is a simple string in the frontmatter:
 *   schema: cartwright-design-v1
 *
 * We validate every import against this Zod schema → clear error messages
 * when a third-party export does not match the format. The adapter layer
 * (lib/designs/adapters/{stitch,claude-design}.ts) normalises from other
 * tools to this shape before parsing.
 */
import { z } from "zod";

// ── Tokens ──────────────────────────────────────────────────────────────────

const PaletteSchema = z.object({
  accent: z.string(),
  accentDeep: z.string(),
  cream: z.string(),
  sand: z.string(),
  ink: z.string(),
  muted: z.string(),
});

const TokensSchema = z.object({
  prefix: z.string().regex(/^[a-z][a-z0-9]*$/, {
    message: "tokens.prefix skal være kebab-safe lower-case (fx 'cw', 'sol').",
  }),
  palette: PaletteSchema,
  extraTokens: z.record(z.string(), z.string()).optional(),
  fonts: z
    .object({
      sans: z.string().optional(),
      mono: z.string().optional(),
    })
    .optional(),
  /**
   * @keyframes definitions — emitted to themes/<slug>.css as CSS keyframes
   * when a design is imported via codegen.ts. The value is the full @keyframes body
   * WITHOUT the leading `@keyframes <name> { ... }` wrap (only the content itself).
   */
  animations: z.record(z.string(), z.string()).optional(),
});

// ── Section types (discriminated union via `type`) ──────────────────────────

const CtaSchema = z.object({ label: z.string(), href: z.string() });

const HeroSchema = z.object({
  type: z.literal("hero"),
  eyebrow: z.string().optional(),
  headline: z.string(),
  headlineAccent: z.string().optional(),
  tagline: z.string(),
  cta: CtaSchema,
  secondaryCta: CtaSchema.optional(),
  microcopy: z.string().optional(),
});

const ValuePropsSchema = z.object({
  type: z.literal("value-props"),
  eyebrow: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  items: z
    .array(z.object({ title: z.string(), body: z.string() }))
    .min(1)
    .max(6),
});

const FeatureGridSchema = z.object({
  type: z.literal("feature-grid"),
  eyebrow: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  items: z
    .array(z.object({ title: z.string(), body: z.string() }))
    .min(1)
    .max(30),
});

const HowItWorksSchema = z.object({
  type: z.literal("how-it-works"),
  eyebrow: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  items: z
    .array(
      z.object({
        n: z.string(),
        title: z.string(),
        body: z.string(),
        code: z.string().optional(),
      }),
    )
    .min(1)
    .max(6),
});

const StackGridSchema = z.object({
  type: z.literal("stack-grid"),
  eyebrow: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  items: z.array(z.string()).min(1).max(60),
});

const CtaFooterSchema = z.object({
  type: z.literal("cta-footer"),
  title: z.string(),
  description: z.string().optional(),
  cta: CtaSchema,
  secondaryCta: CtaSchema.optional(),
});

/**
 * "Opaque" section — for design-specific components such as UseCases (SaaS Dark)
 * or HeroVideo (Webshop Classic) that cannot be expressed declaratively in
 * YAML. Imported as-is without re-codegen; codegen.ts keeps the existing
 * component. Used by built-in designs that have specialised rendering.
 */
const OpaqueSchema = z.object({
  type: z.literal("opaque"),
  /** Component name that already exists in designs/<slug>/ or components/. */
  component: z.string(),
  /** Optional props passed to the component (must be JSON-serialisable). */
  props: z.record(z.string(), z.unknown()).optional(),
});

const SectionSchema = z.discriminatedUnion("type", [
  HeroSchema,
  ValuePropsSchema,
  FeatureGridSchema,
  HowItWorksSchema,
  StackGridSchema,
  CtaFooterSchema,
  OpaqueSchema,
]);

// ── Top-level design schema ─────────────────────────────────────────────────

export const DesignMdSchema = z.object({
  schema: z.literal("cartwright-design-v1"),
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, {
      message:
        "slug skal være kebab-case, starte med bogstav/tal, 1-50 chars.",
    })
    .min(1)
    .max(50),
  name: z.string().min(1).max(80),
  description: z.string().max(280),
  mode: z.enum(["website", "webshop", "both"]),
  premium: z.boolean().optional().default(false),
  tokens: TokensSchema,
  sections: z.array(SectionSchema).min(1).max(20),
});

export type DesignMdSpec = z.infer<typeof DesignMdSchema>;
export type DesignSection = z.infer<typeof SectionSchema>;
