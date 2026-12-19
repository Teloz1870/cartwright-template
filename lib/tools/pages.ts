import "server-only";

import { z } from "zod";
import { prisma } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { scheduleIndexNowPing } from "@/lib/indexnow";
import { defineTool } from "@/lib/tools/types";
import { pageLayoutSchema, parsePageLayout } from "@/lib/builder/section-schema";

const slugRule = z
  .string()
  .min(2)
  .regex(/^[a-z0-9-]+$/, "slug may only contain a-z, 0-9, and hyphens");

const upsertInput = z.object({
  slug: slugRule,
  title: z.string().min(2),
  body: z.string().min(10),
  // draft → kept off the public storefront (the import pipeline lands content as
  // draft); published → live. Omit to keep the default on create ("published")
  // and to leave an existing page's status untouched on update.
  status: z.enum(["draft", "published"]).optional(),
});

const deleteInput = z.object({
  slug: slugRule,
  confirm: z.literal(true, { error: "Requires confirm: true" }),
});

const listInput = z.object({});

const pageStatusOutput = z.enum(["draft", "published"]);

const pageSummaryOutput = z
  .object({
    id: z.string(),
    slug: z.string(),
    title: z.string(),
    status: pageStatusOutput,
    updatedAt: z.iso.datetime(),
  })
  .strict();

const pageMutationOutput = z
  .object({
    id: z.string(),
    slug: z.string(),
    title: z.string(),
    status: pageStatusOutput,
  })
  .strict();

const deletedPageOutput = z
  .object({
    ok: z.literal(true),
    slug: z.string(),
  })
  .strict();

const pageLayoutOutput = z
  .object({
    // Section props are intentionally heterogeneous; pageLayoutSchema still
    // validates each props object against the selected section registry entry.
    layout: pageLayoutSchema
      .describe(
        "Governed Visual Builder tree. Each section's polymorphic props are validated against that section key's registry schema.",
      )
      .nullable(),
  })
  .strict();

const setPageLayoutOutput = z
  .object({
    slug: z.string(),
    sections: z.number().int().nonnegative(),
  })
  .strict();

export const listPages = defineTool({
  name: "pages.list",
  description: "List all CMS pages with slug, title, status (draft|published), and update timestamp.",
  scope: "pages:read",
  input: listInput,
  output: z.array(pageSummaryOutput),
  examples: [
    {
      name: "List all pages",
      body: {}
    }
  ],
  skipAudit: true,
  handler: async () => {
    return prisma.page.findMany({
      orderBy: { slug: "asc" },
      select: { id: true, slug: true, title: true, status: true, updatedAt: true },
    });
  },
});

export const upsertPage = defineTool({
  name: "pages.upsert",
  description:
    "Create or update an /info/<slug> page. Body supports simple markdown-ish formatting (## headers + paragraphs separated by blank lines). Pass status:\"draft\" to keep a page off the public storefront until reviewed; status:\"published\" makes it live. Omitting status keeps the default (published) on create and leaves an existing page's status unchanged on update.",
  scope: "pages:write",
  input: upsertInput,
  output: pageMutationOutput,
  examples: [
    {
      name: "Create an About Us page",
      body: {
        slug: "about",
        title: "About Us",
        body: "## Our Story\n\nWe are a family-owned business."
      }
    },
    {
      name: "Publish a drafted page",
      body: { slug: "about", title: "About Us", body: "## Our Story\n\n…", status: "published" }
    }
  ],
  handler: async (args, ctx) => {
    return withAudit(
      {
        actor: ctx.actor,
        tool: "pages.upsert",
        args,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        before: () => prisma.page.findUnique({ where: { slug: args.slug } }),
      },
      async () => {
        const existing = await prisma.page.findUnique({ where: { slug: args.slug }, select: { status: true } });
        const page = await prisma.page.upsert({
          where: { slug: args.slug },
          // Create defaults to "published" (preserves existing behaviour); update
          // only touches status when explicitly passed, so a plain copy edit
          // never accidentally (un)publishes.
          create: { slug: args.slug, title: args.title, body: args.body, status: args.status ?? "published" },
          update: { title: args.title, body: args.body, ...(args.status ? { status: args.status } : {}) },
        });
        // Public before or after the write — a page unpublished here pings too.
        // A draft that stays a draft (the site import, lib/import/run-import.ts)
        // pings nothing.
        scheduleIndexNowPing({
          kind: "page",
          oldSlug: args.slug,
          newSlug: page.slug,
          wasPublic: existing?.status === "published",
          isPublic: page.status === "published",
          permalink: page.permalink,
        });
        return { id: page.id, slug: page.slug, title: page.title, status: page.status };
      },
    );
  },
});

export const deletePage = defineTool({
  name: "pages.delete",
  description: "Delete a CMS page. Requires confirm: true.",
  scope: "pages:write",
  input: deleteInput,
  output: deletedPageOutput,
  handler: async (args, ctx) => {
    return withAudit(
      {
        actor: ctx.actor,
        tool: "pages.delete",
        args,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        before: () => prisma.page.findUnique({ where: { slug: args.slug } }),
      },
      async () => {
        const existing = await prisma.page.findUnique({
          where: { slug: args.slug },
        });
        if (!existing) throw new Error(`Page not found: ${args.slug}`);
        await prisma.page.delete({ where: { id: existing.id } });
        scheduleIndexNowPing({
          kind: "page",
          oldSlug: args.slug,
          wasPublic: existing.status === "published",
          isPublic: false,
          permalink: existing.permalink,
        });
        return { ok: true, slug: args.slug };
      },
    );
  },
});

/**
 * Visual Builder — læs en sides section-tree. Null = siden bruger body/vibeHtml.
 * Read-only, derfor skipAudit (samme mønster som design.get_layout).
 */
export const getPageLayout = defineTool({
  name: "pages.get_layout",
  description:
    "Get a CMS page's Visual Builder section-tree layout (null = page renders from body/vibeHtml).",
  scope: "pages:read",
  gate: { surface: "build" },
  skipAudit: true,
  input: z.object({ slug: slugRule }),
  output: pageLayoutOutput,
  examples: [{ name: "Get the about page layout", body: { slug: "about" } }],
  handler: async (args) => {
    const page = await prisma.page.findUnique({
      where: { slug: args.slug },
      select: { layoutJson: true },
    });
    if (!page) throw new Error(`Page not found: ${args.slug}`);
    return { layout: parsePageLayout(page.layoutJson) };
  },
});

/**
 * Visual Builder — sæt en sides section-tree (validated mod section-schema).
 * Mønster 1:1 fra design.set_layout: confirm-gated, withAudit med før-snapshot
 * af layoutJson. audit.revert har endnu ingen gendannelse for pages.set_layout
 * (står ikke i SUPPORTED_REVERTS), så det er ikke markeret revertible. Opretter ikke
 * sider (siden skal eksistere — kun layout muteres).
 */
export const setPageLayout = defineTool({
  name: "pages.set_layout",
  description:
    "Set a CMS page's Visual Builder section-tree layout (sections validated against the section whitelist). Requires confirm: true. Not revertible via audit.revert.",
  scope: "pages:write",
  gate: { surface: "build" },
  revertible: false, // audit.revert has no restore path for this tool (SUPPORTED_REVERTS in lib/tools/audit.ts)
  input: z.object({
    slug: slugRule,
    confirm: z.literal(true, { error: "Requires confirm: true" }),
    layout: pageLayoutSchema,
  }),
  output: setPageLayoutOutput,
  handler: async (args, ctx) => {
    return withAudit(
      {
        actor: ctx.actor,
        tool: "pages.set_layout",
        args,
        requestId: ctx.requestId,
        ip: ctx.ip,
        userAgent: ctx.userAgent,
        before: () =>
          prisma.page.findUnique({
            where: { slug: args.slug },
            select: { layoutJson: true },
          }),
      },
      async () => {
        const existing = await prisma.page.findUnique({
          where: { slug: args.slug },
          select: { id: true },
        });
        if (!existing) throw new Error(`Page not found: ${args.slug}`);
        await prisma.page.update({
          where: { slug: args.slug },
          data: { layoutJson: JSON.stringify(args.layout) },
        });
        return { slug: args.slug, sections: args.layout.sections.length };
      },
    );
  },
});

export const pagesTools = [
  listPages,
  upsertPage,
  deletePage,
  getPageLayout,
  setPageLayout,
];
