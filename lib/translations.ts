import "server-only";

import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db";
import { withAudit, type AuditActor } from "@/lib/audit";

/**
 * Translation management (WooCommerce parity / i18n). Edit base→en
 * per entity and save it in the `translations` JSON field ({ en: { field } }).
 * Reuses /api/admin/translate for auto-translation in the UI.
 *
 * v0.15.0: extended from product/category to page/service/post as well. All five
 * models already have `translations Json?`, so it is pure wiring — one
 * table-driven path instead of five branches per function.
 */

export type EntityType = "product" | "category" | "page" | "service" | "post";

/** Translatable fields per type. */
export const TRANSLATABLE_FIELDS: Record<EntityType, readonly string[]> = {
  product: ["name", "description"],
  category: ["name", "description"],
  page: ["title", "body"],
  service: ["title", "shortDescription", "body"],
  post: ["title", "excerpt", "body"],
};

/** The field used as the human label in the status list (exposed as `name`). */
const LABEL_FIELD: Record<EntityType, string> = {
  product: "name",
  category: "name",
  page: "title",
  service: "title",
  post: "title",
};

/** Where each type lands in TranslationStatus. */
const STATUS_KEY: Record<EntityType, keyof TranslationStatus> = {
  product: "products",
  category: "categories",
  page: "pages",
  service: "services",
  post: "posts",
};

/** Only product has soft delete; the rest are listed as they are. */
const SOFT_DELETE: Partial<Record<EntityType, Prisma.JsonObject>> = {
  product: { deletedAt: null },
};

/**
 * Minimal delegate shape covering the three calls we use. Prisma delegates have
 * different overloads per model, so we cast to this shared surface — args
 * are kept loose but not `any` (lint-clean).
 */
type TransDelegate = {
  findMany(args: {
    where?: Prisma.JsonObject;
    orderBy?: Record<string, "asc" | "desc">;
    select: Record<string, boolean>;
  }): Promise<Record<string, unknown>[]>;
  findUnique(args: {
    where: { id: string };
    select: Record<string, boolean>;
  }): Promise<Record<string, unknown> | null>;
  update(args: {
    where: { id: string };
    data: { translations: Prisma.InputJsonValue };
  }): Promise<unknown>;
};

function delegate(type: EntityType): TransDelegate {
  const map = {
    product: prisma.product,
    category: prisma.category,
    page: prisma.page,
    service: prisma.service,
    post: prisma.post,
  } as const;
  return map[type] as unknown as TransDelegate;
}

function hasEn(translations: unknown): boolean {
  const en = (translations as { en?: Record<string, unknown> } | null)?.en;
  return Boolean(en && typeof en === "object" && Object.keys(en).length > 0);
}

function extractEn(translations: unknown, fields: readonly string[]): Record<string, string> {
  const en = (translations as { en?: Record<string, unknown> } | null)?.en ?? {};
  const out: Record<string, string> = {};
  for (const f of fields) out[f] = typeof en[f] === "string" ? (en[f] as string) : "";
  return out;
}

type TransRow = { id: string; name: string; hasEn: boolean };

export type TranslationStatus = {
  products: TransRow[];
  categories: TransRow[];
  pages: TransRow[];
  services: TransRow[];
  posts: TransRow[];
};

const ENTITY_TYPES = Object.keys(TRANSLATABLE_FIELDS) as EntityType[];

export async function getTranslationStatus(): Promise<TranslationStatus> {
  const status: TranslationStatus = {
    products: [],
    categories: [],
    pages: [],
    services: [],
    posts: [],
  };

  await Promise.all(
    ENTITY_TYPES.map(async (type) => {
      const label = LABEL_FIELD[type];
      const where = SOFT_DELETE[type];
      const rows = await delegate(type).findMany({
        ...(where ? { where } : {}),
        orderBy: { [label]: "asc" },
        select: { id: true, [label]: true, translations: true },
      });
      status[STATUS_KEY[type]] = rows.map((r) => ({
        id: r.id as string,
        name: (r[label] as string) ?? "",
        hasEn: hasEn(r.translations),
      }));
    }),
  );

  return status;
}

export type EntityTranslation = {
  type: EntityType;
  id: string;
  fields: readonly string[];
  /** Source values (base locale). */
  source: Record<string, string>;
  /** Current en translations. */
  en: Record<string, string>;
};

export async function getEntityForTranslation(
  type: EntityType,
  id: string,
): Promise<EntityTranslation | null> {
  const fields = TRANSLATABLE_FIELDS[type];
  const select: Record<string, boolean> = { id: true, translations: true };
  for (const f of fields) select[f] = true;

  const row = await delegate(type).findUnique({ where: { id }, select });
  if (!row) return null;

  const source: Record<string, string> = {};
  for (const f of fields) source[f] = (row[f] as string | null) ?? "";

  return {
    type,
    id,
    fields,
    source,
    en: extractEn(row.translations, fields),
  };
}

export async function saveEntityTranslation(
  type: EntityType,
  id: string,
  en: Record<string, string>,
  actor: AuditActor,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Keep only the translatable fields that have content.
  const clean: Record<string, string> = {};
  for (const f of TRANSLATABLE_FIELDS[type]) {
    const v = (en[f] ?? "").trim();
    if (v) clean[f] = v;
  }

  try {
    await withAudit(
      { actor, tool: "translations.save", args: { type, id } },
      async () => {
        const cur = await delegate(type).findUnique({
          where: { id },
          select: { translations: true },
        });
        const all = (cur?.translations as Record<string, unknown> | null) ?? {};
        // Merge within `en`: this page owns only TRANSLATABLE_FIELDS, so one it
        // shows and the admin emptied is cleared, while en keys other editors
        // write (a category's descriptionLong, a page's vibeHtml) are kept.
        const kept: Record<string, unknown> =
          all.en && typeof all.en === "object" && !Array.isArray(all.en) ? { ...all.en } : {};
        for (const f of TRANSLATABLE_FIELDS[type]) delete kept[f];
        const merged = { ...all, en: { ...kept, ...clean } };
        await delegate(type).update({
          where: { id },
          data: { translations: merged as Prisma.InputJsonValue },
        });
      },
    );
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Kunne ikke gemme." };
  }
  return { ok: true };
}
