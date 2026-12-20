import "server-only";

import { brand } from "@/brand.config";
import { prisma } from "@/lib/db";
import type { GenomeAnchorKey, GenomeBlob, GenomeDeps, Resolvable } from "./types";
import { brandingCreateDefaults } from "@/lib/branding-defaults";

/**
 * The genome state layer: reads/parses/writes BrandingSettings.genomeJson with a
 * 30s cache (same pattern as lib/three/resolve.ts). Fail-soft: corrupt/hostile
 * JSON never breaks render — it falls back to {} (→ the brand.config anchors).
 *
 * Separates READ (loadGenome, pure) from WRITE (mutateGenome) so the render path
 * never calls an LLM or mutates anything.
 */

const ANCHOR_KEYS: readonly GenomeAnchorKey[] = [
  "tone",
  "audience",
  "formality",
  "vibe",
];

/** Parse a stored genome blob into a validated shape (junk is dropped). */
export function parseGenome(raw: string | null | undefined): GenomeBlob {
  if (!raw) return {};
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const o = obj as Record<string, unknown>;
  const out: GenomeBlob = {};

  if (o.overrides && typeof o.overrides === "object" && !Array.isArray(o.overrides)) {
    const ov: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.overrides as Record<string, unknown>)) {
      if (typeof v === "string") ov[k] = v;
    }
    if (Object.keys(ov).length) out.overrides = ov;
  }

  if (o.resolved && typeof o.resolved === "object" && !Array.isArray(o.resolved)) {
    const rs: NonNullable<GenomeBlob["resolved"]> = {};
    for (const [k, v] of Object.entries(o.resolved as Record<string, unknown>)) {
      if (
        v &&
        typeof v === "object" &&
        typeof (v as Record<string, unknown>).value === "string" &&
        typeof (v as Record<string, unknown>).deps === "string"
      ) {
        rs[k] = {
          value: (v as { value: string }).value,
          deps: (v as { deps: string }).deps,
        };
      }
    }
    if (Object.keys(rs).length) out.resolved = rs;
  }

  if (o.identity && typeof o.identity === "object" && !Array.isArray(o.identity)) {
    const id: Partial<Record<GenomeAnchorKey, string>> = {};
    for (const k of ANCHOR_KEYS) {
      const v = (o.identity as Record<string, unknown>)[k];
      if (typeof v === "string") id[k] = v;
    }
    if (Object.keys(id).length) out.identity = id;
  }

  if (
    o.entityOverrides &&
    typeof o.entityOverrides === "object" &&
    !Array.isArray(o.entityOverrides)
  ) {
    const eo: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.entityOverrides as Record<string, unknown>)) {
      if (typeof v === "string") eo[k] = v;
    }
    if (Object.keys(eo).length) out.entityOverrides = eo;
  }

  return out;
}

let cache: { value: GenomeBlob; expiresAt: number } | null = null;
const CACHE_TTL_MS = 30_000;

/** 30s-cached genome blob from the DB. Fail-soft to {} on a DB error. */
export async function loadGenome(): Promise<GenomeBlob> {
  const now = Date.now();
  if (cache && cache.expiresAt > now) return cache.value;
  try {
    const row = await prisma.brandingSettings.findUnique({
      where: { id: 1 },
      select: { genomeJson: true },
    });
    const value = parseGenome(row?.genomeJson);
    cache = { value, expiresAt: now + CACHE_TTL_MS };
    return value;
  } catch {
    cache = { value: {}, expiresAt: now + CACHE_TTL_MS };
    return {};
  }
}

export function invalidateGenomeCache(): void {
  cache = null;
}

/** The active identity anchors = brand.config.identity merged with the genome.identity overrides. */
export function activeDeps(genome: GenomeBlob): GenomeDeps {
  const id = genome.identity ?? {};
  return {
    tone: id.tone ?? brand.identity.tone,
    audience: id.audience ?? brand.identity.audience,
    formality: id.formality ?? brand.identity.formality,
    vibe: id.vibe ?? brand.identity.vibe,
    storeName: brand.storeName,
  };
}

/**
 * Stable key for a field's resolver output: only the deps the field actually
 * dependsOn, sorted, so changing an unrelated anchor does NOT invalidate it.
 */
export function depsKey(field: Resolvable<unknown>, deps: GenomeDeps): string {
  const subset: Record<string, string> = {};
  for (const k of [...field.dependsOn].sort()) {
    subset[k] = deps[k];
  }
  return JSON.stringify(subset);
}

/**
 * Read-modify-write on genomeJson (always fresh from the DB, not the cache). The caller
 * wraps it in withAudit. Invalidates the cache afterwards. The create branch mirrors
 * lib/three/apply.ts (the same required BrandingSettings fields).
 */
export async function mutateGenome(
  mutator: (current: GenomeBlob) => GenomeBlob,
): Promise<void> {
  const row = await prisma.brandingSettings.findUnique({
    where: { id: 1 },
    select: { genomeJson: true },
  });
  const current = parseGenome(row?.genomeJson);
  const next = mutator(current);
  const hasContent =
    (next.overrides && Object.keys(next.overrides).length) ||
    (next.resolved && Object.keys(next.resolved).length) ||
    (next.identity && Object.keys(next.identity).length) ||
    (next.entityOverrides && Object.keys(next.entityOverrides).length);
  const json = hasContent ? JSON.stringify(next) : null;

  await prisma.brandingSettings.upsert({
    where: { id: 1 },
    update: { genomeJson: json },
    create: {
      ...brandingCreateDefaults(),
      genomeJson: json,
    },
  });
  invalidateGenomeCache();
}

/** Read the current genomeJson string (for the withAudit before-snapshot). */
export async function readGenomeJson(): Promise<string | null> {
  const row = await prisma.brandingSettings.findUnique({
    where: { id: 1 },
    select: { genomeJson: true },
  });
  return row?.genomeJson ?? null;
}
