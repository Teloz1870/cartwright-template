import "server-only";

import { z } from "zod";
import { defineTool } from "@/lib/tools/types";
import { extractDesignTokens } from "@/lib/design-import/extract";
import { applyDesignPalette } from "@/lib/design-import/apply";
import { withAudit } from "@/lib/audit";
import { prisma } from "@/lib/db";
import {
  getActiveLayout,
  invalidateLayoutCache,
  layoutConfigSchema,
} from "@/lib/layout";
import { brandingCreateDefaults } from "@/lib/branding-defaults";

const paletteColorOutput = z
  .string()
  .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

const paletteOutput = z
  .object({
    accent: paletteColorOutput,
    accentDeep: paletteColorOutput,
    cream: paletteColorOutput,
    sand: paletteColorOutput,
    ink: paletteColorOutput,
    muted: paletteColorOutput,
  })
  .strict();

const importedDesignOutput = z
  .object({
    applied: z.literal(true),
    palette: paletteOutput,
  })
  .strict();

const layoutOutput = z
  .object({
    sections: z.array(
      z
        .object({
          key: z.string(),
          enabled: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

/**
 * AI tool: importér et design fra en URL → palette → themeJson. Design-vibe only
 * (farver/typografi/tone), ikke layout. Admin-gated. Ikke revertible: audit.revert kan ikke gendanne themeJson.
 */
export const importDesignTool = defineTool({
  name: "design.import_from_url",
  description:
    "Extract a color palette from a URL (Firecrawl + AI) and apply it as the shop theme (themeJson). Design-vibe only, not layout. Requires confirm: true and FIRECRAWL_API_KEY. Not revertible via audit.revert.",
  scope: "settings:write",
  gate: { flags: ["designImport"], surface: "build" },
  revertible: false, // audit.revert has no restore path for this tool (SUPPORTED_REVERTS in lib/tools/audit.ts)
  input: z.object({
    url: z.string().url(),
    confirm: z.literal(true, { error: "Requires confirm: true" }),
  }),
  output: importedDesignOutput,
  handler: async (args, ctx) => {
    const ex = await extractDesignTokens(args.url);
    if (!ex.ok) throw new Error(ex.error);
    const r = await applyDesignPalette(ex.tokens.palette, ctx.actor);
    if (!r.ok) throw new Error(r.error);
    return { applied: true, palette: ex.tokens.palette };
  },
});

export const getLayoutTool = defineTool({
  name: "design.get_layout",
  description: "Get the current section layout override (null = use design defaults).",
  scope: "settings:read",
  gate: { surface: "build" },
  skipAudit: true,
  revertible: false,
  input: z.object({}).strict(),
  output: z.object({ layout: layoutOutput.nullable() }).strict(),
  handler: async () => ({
    layout: await getActiveLayout(),
  }),
});

export const setLayoutTool = defineTool({
  name: "design.set_layout",
  description:
    "Reorder or hide sections of the studio homepage via layoutJson. Requires confirm: true. Revertible via audit.revert.",
  scope: "settings:write",
  gate: { surface: "build" },
  revertible: true,
  input: z.object({
    confirm: z.literal(true, { error: "Requires confirm: true" }),
    layout: layoutConfigSchema,
  }),
  output: z.object({ layout: layoutOutput }).strict(),
  handler: async (args, ctx) => {
    const json = JSON.stringify(args.layout);
    await withAudit(
      {
        actor: ctx.actor,
        tool: "design.set_layout",
        args,
        requestId: ctx.requestId,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        before: async () => {
          const r = await prisma.brandingSettings.findUnique({
            where: { id: 1 },
            select: { layoutJson: true },
          });
          return r?.layoutJson ?? null;
        },
      },
      async () => {
        await prisma.brandingSettings.upsert({
          where: { id: 1 },
          update: { layoutJson: json },
          create: {
            ...brandingCreateDefaults(),
            layoutJson: json,
          },
        });
      },
    );
    invalidateLayoutCache();
    return { layout: args.layout };
  },
  examples: [
    {
      name: "reorder",
      body: {
        confirm: true,
        layout: {
          sections: [
            { key: "hero", enabled: true },
            { key: "featureGrid", enabled: true },
            { key: "valueProps", enabled: true },
            { key: "howItWorks", enabled: true },
            { key: "stackGrid", enabled: true },
            { key: "ctaFooter", enabled: true },
          ],
        },
      },
    },
    {
      name: "hide-non-required-section",
      body: {
        confirm: true,
        layout: {
          sections: [
            { key: "hero", enabled: true },
            { key: "valueProps", enabled: false },
            { key: "featureGrid", enabled: true },
            { key: "howItWorks", enabled: true },
            { key: "stackGrid", enabled: true },
            { key: "ctaFooter", enabled: true },
          ],
        },
      },
    },
  ],
});

export const designTools = [importDesignTool, getLayoutTool, setLayoutTool];
