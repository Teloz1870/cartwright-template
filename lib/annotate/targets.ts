import "server-only";

import { z } from "zod";
import { prisma } from "@/lib/db";
import { brand } from "@/brand.config";
import { GENOME_FIELDS, isGenomeFieldKey } from "@/lib/genome/fields";
import { readField } from "@/lib/genome/read";
import type { EditTarget, SettingField } from "@/lib/annotate/types";

export type { EditTarget, SettingField };

/**
 * Annotate target register — the ONLY allowlist of what in-place editing may
 * touch, AND the deterministic mapping target → write tool. The AI never picks
 * the tool itself: /api/admin/annotate derives it from here. Same philosophy as
 * GENOME_FIELDS (lib/genome/fields.ts) and ADMIN_TOOL_ALLOWLIST (lib/ai/admin-tools.ts).
 *
 * The types (EditTarget/SettingField) live in lib/annotate/types.ts so they are
 * client-importable; this file adds the server-only logic (prisma + LLM
 * read). A `data-cw-edit` attribute serialises an EditTarget — ONLY a pointer:
 * the server re-derives the tool and re-fetches the current value from key/slug/field,
 * so a tampered attribute can at most point at another editable field the admin
 * already has write scope for (no privilege escalation).
 */

const slugRule = z.string().min(1).max(200);

const rawTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("genome"), key: z.string() }),
  z.object({ kind: z.literal("setting"), field: z.enum(["websiteHeadline", "tagline"]) }),
  z.object({ kind: z.literal("page"), slug: slugRule, field: z.enum(["title", "body"]) }),
  z.object({
    kind: z.literal("product"),
    slug: slugRule,
    field: z.enum(["name", "description", "price"]),
  }),
  z.object({ kind: z.literal("category"), slug: slugRule, field: z.enum(["name", "description"]) }),
  z.object({
    kind: z.literal("service"),
    slug: slugRule,
    field: z.enum(["name", "description", "price"]),
  }),
]);

/**
 * Validate + normalise an unknown JSON object into an EditTarget. Returns null
 * if the shape is invalid, or (for genome) if the key is not registered or
 * is `anchored` (legal/identity text that must NEVER be rewritten by AI).
 */
export function parseTarget(raw: unknown): EditTarget | null {
  const p = rawTargetSchema.safeParse(raw);
  if (!p.success) return null;
  const t = p.data;
  if (t.kind === "genome") {
    if (!isGenomeFieldKey(t.key)) return null;
    if (GENOME_FIELDS[t.key].lock === "anchored") return null;
    return { kind: "genome", key: t.key };
  }
  return t;
}

/** Deterministic target → write tool. The AI never picks this itself. */
export function targetTool(target: EditTarget): string {
  switch (target.kind) {
    case "genome":
      return "genome.set";
    case "setting":
      return "settings.update_copy";
    case "page":
      return "pages.upsert";
    case "product":
      return "products.update";
    case "category":
      return "categories.upsert";
    case "service":
      return "services.update";
  }
}

/** Human-readable label for the prompt context + the diff heading. */
export function targetLabel(target: EditTarget): string {
  switch (target.kind) {
    case "genome":
      return GENOME_FIELDS[target.key].label;
    case "setting":
      return target.field === "websiteHeadline" ? "hero heading" : "hero sub-line";
    case "page":
      return target.field === "title" ? "page title" : "page body";
    case "product":
      if (target.field === "price") return "product price";
      return target.field === "name" ? "product name" : "product description";
    case "category":
      return target.field === "name" ? "category name" : "category description";
    case "service":
      if (target.field === "price") return "service price";
      return target.field === "name" ? "service name" : "service description";
  }
}

/**
 * Length limits — mirror the write tool's own Zod schema, so a value that
 * passes here also passes at apply (avoids a 422 late in the flow). For genome
 * the limits are derived from the field's registered schema; bounds is only a
 * prompt hint — the hard validation happens in validateValue against the schema itself.
 */
export function bounds(target: EditTarget): { min: number; max: number } {
  switch (target.kind) {
    case "genome": {
      const s = GENOME_FIELDS[target.key].schema as unknown as {
        minLength?: number | null;
        maxLength?: number | null;
      };
      return { min: s.minLength ?? 1, max: s.maxLength ?? 300 };
    }
    case "setting":
      return { min: 1, max: 200 };
    case "page":
      return target.field === "title" ? { min: 2, max: 200 } : { min: 10, max: 8000 };
    case "product":
      // price bounds apply to the CANONICAL string (an integer in minor units as
      // text, e.g. "24950") — the hard validation happens in validateValue/parseDirectInput.
      if (target.field === "price") return { min: 1, max: 12 };
      return target.field === "name" ? { min: 2, max: 200 } : { min: 10, max: 4000 };
    case "category":
      return target.field === "name" ? { min: 2, max: 120 } : { min: 1, max: 2000 };
    case "service":
      // Mirrors the services.update schema: title 2..200, shortDescription 1..500,
      // priceString 1..100 (freeform admin copy such as "from $1,200" / "On request").
      if (target.field === "price") return { min: 1, max: 100 };
      return target.field === "name" ? { min: 2, max: 200 } : { min: 1, max: 500 };
  }
}

/**
 * Normalise raw human input for a DIRECT (structured) field into the
 * canonical string that validateValue/buildArgs work on. Used ONLY by the
 * "direct" phase in /api/admin/annotate — copy fields never pass through here.
 *
 *   product.price  "249", "249.50", "249,50"  →  integer in minor units as a string ("24950")
 *   service.price  freeform passthrough (trimmed) — priceString is admin copy
 *
 * Returns { ok:false } with a human-readable error on invalid input.
 */
export function parseDirectInput(
  target: EditTarget,
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (target.kind === "product" && target.field === "price") {
    // Major units with optional 1-2 decimals; comma AND period are accepted.
    const m = /^(\d{1,9})(?:[.,](\d{1,2}))?$/.exec(trimmed);
    if (!m) {
      return { ok: false, error: "Enter a price like 249 or 249.50" };
    }
    const major = Number(m[1]);
    const minor = Number((m[2] ?? "").padEnd(2, "0") || "0");
    const oere = major * 100 + minor;
    if (oere <= 0) return { ok: false, error: "Price must be greater than 0" };
    return { ok: true, value: String(oere) };
  }
  if (target.kind === "service" && target.field === "price") {
    if (trimmed.length < 1) return { ok: false, error: "Price text can't be empty" };
    if (trimmed.length > 100) return { ok: false, error: "Too long (max 100 characters)" };
    return { ok: true, value: trimmed };
  }
  return { ok: false, error: "This field is not directly editable" };
}

/** Server-side validation of the AI proposal BEFORE a confirmation token is minted. */
export function validateValue(
  target: EditTarget,
  value: string,
): { ok: true } | { ok: false; error: string } {
  if (target.kind === "genome") {
    const r = GENOME_FIELDS[target.key].schema.safeParse(value);
    return r.success
      ? { ok: true }
      : { ok: false, error: r.error.issues[0]?.message ?? "Invalid value" };
  }
  if (target.kind === "product" && target.field === "price") {
    // Canonical form: minor units as a positive integer (mirrors products.update's
    // z.number().int().positive() so apply never returns a 422).
    if (!/^\d{1,12}$/.test(value) || Number(value) <= 0) {
      return { ok: false, error: "Price must be a positive amount in minor units" };
    }
    return { ok: true };
  }
  const b = bounds(target);
  const len = value.trim().length;
  if (len < b.min) return { ok: false, error: `Too short (min ${b.min} characters)` };
  if (len > b.max) return { ok: false, error: `Too long (max ${b.max} characters)` };
  return { ok: true };
}

/**
 * Current value of the edited field — for the diff + prompt context.
 * Returns null if the target does not exist (→ endpoint 404). For genome,
 * readField is used (same precedence as render: override ?? cache ?? anchor). For hero
 * copy we fall back to the brand.config anchor when the DB column is null, so
 * the "before" value matches what is actually shown.
 */
export async function fetchCurrent(target: EditTarget): Promise<string | null> {
  switch (target.kind) {
    case "genome":
      return readField(target.key);
    case "setting": {
      const b = await prisma.brandingSettings.findUnique({
        where: { id: 1 },
        select: { websiteHeadline: true, tagline: true },
      });
      if (target.field === "websiteHeadline") {
        return b?.websiteHeadline ?? brand.website?.headline ?? "";
      }
      return b?.tagline ?? brand.website?.tagline ?? "";
    }
    case "page": {
      const p = await prisma.page.findUnique({
        where: { slug: target.slug },
        select: { title: true, body: true },
      });
      if (!p) return null;
      return target.field === "title" ? p.title : p.body;
    }
    case "product": {
      const p = await prisma.product.findFirst({
        where: { slug: target.slug, deletedAt: null },
        select: { name: true, description: true, priceDkk: true },
      });
      if (!p) return null;
      // price: canonical integer in minor units as a string — the overlay formats it
      // as major units in the input field; the render swap is skipped (isShortField).
      if (target.field === "price") return String(p.priceDkk);
      return target.field === "name" ? p.name : p.description;
    }
    case "category": {
      const c = await prisma.category.findUnique({
        where: { slug: target.slug },
        select: { name: true, description: true },
      });
      if (!c) return null;
      return target.field === "name" ? c.name : c.description ?? "";
    }
    case "service": {
      const s = await prisma.service.findUnique({
        where: { slug: target.slug },
        select: { title: true, shortDescription: true, priceString: true },
      });
      if (!s) return null;
      if (target.field === "price") return s.priceString ?? "";
      return target.field === "name" ? s.title : s.shortDescription ?? "";
    }
  }
}

/**
 * Build the EXACT tool args (WITHOUT `confirm`) that the apply phase sends to
 * invokeTool. `confirm` is only added server-side after consumeConfirmation, so
 * the args hash is stable from propose → apply. For tools that require every field
 * (pages.upsert, categories.upsert) we read-modify-write the sibling fields
 * here, so a single-field edit never blanks a column. Returns null if the
 * target no longer exists (a concurrent delete between propose and apply).
 */
export async function buildArgs(
  target: EditTarget,
  newValue: string,
): Promise<Record<string, unknown> | null> {
  switch (target.kind) {
    case "genome":
      return { key: target.key, value: newValue };
    case "setting":
      return { field: target.field, value: newValue };
    case "page": {
      const p = await prisma.page.findUnique({
        where: { slug: target.slug },
        select: { title: true, body: true },
      });
      if (!p) return null;
      return target.field === "title"
        ? { slug: target.slug, title: newValue, body: p.body }
        : { slug: target.slug, title: p.title, body: newValue };
    }
    case "product":
      // price: canonical minor-units string → number (products.update takes priceDkk: int).
      if (target.field === "price") {
        return { slug: target.slug, patch: { priceDkk: Number(newValue) } };
      }
      return { slug: target.slug, patch: { [target.field]: newValue } };
    case "service": {
      // Field mapping: name→title, description→shortDescription, price→priceString.
      const field =
        target.field === "name"
          ? "title"
          : target.field === "price"
            ? "priceString"
            : "shortDescription";
      return { slug: target.slug, patch: { [field]: newValue } };
    }
    case "category": {
      const c = await prisma.category.findUnique({
        where: { slug: target.slug },
        select: { name: true, description: true },
      });
      if (!c) return null;
      if (target.field === "name") {
        return c.description != null
          ? { slug: target.slug, name: newValue, description: c.description }
          : { slug: target.slug, name: newValue };
      }
      return { slug: target.slug, name: c.name, description: newValue };
    }
  }
}
