import type { z } from "zod";

/**
 * Resolvable Genome — the type core.
 *
 * The whole business is modelled as a field space where every field is a
 * `Resolvable<T>`: a config-default ANCHOR, an optional DB override, an optional
 * LLM resolver conditioned on the identity anchors, a lock bit, and a dependency set.
 * One read operation (readField, a pure render path, NEVER an LLM) and one resolve
 * operation (resolveField, triggered) share this schema. See lib/genome/THESIS.md.
 *
 * Pure type module — NO runtime imports (can be imported from both server and
 * type contexts without the "server-only" boundary).
 */

/** Lock: "anchored" = never resolve (use override ?? anchor); "resolvable" = an LLM resolver may fill it. */
export type LockBit = "anchored" | "resolvable";

/** The identity anchors resolvers are conditioned on — match the keys in brand.config.identity. */
export type GenomeAnchorKey = "tone" | "audience" | "formality" | "vibe";

/** The deps a resolver receives: the active identity anchors + storeName context. */
export type GenomeDeps = {
  tone: string;
  audience: string;
  formality: string;
  vibe: string;
  storeName: string;
};

export type Resolvable<T> = {
  /** Config-default ANCHOR (the render value when the flag is off / the cache is empty). */
  anchor: T;
  /** anchored = never an LLM; resolvable = the resolver may fill it when triggered. */
  lock: LockBit;
  /** Identity anchors this field's resolver is conditioned on (drives invalidation). */
  dependsOn: readonly GenomeAnchorKey[];
  /** Validates both override input and resolver output. */
  schema: z.ZodType<T>;
  /** Human label for the admin UI + the resolver prompt. */
  label: string;
  /** Typed LLM resolver. Absent ⇒ the field behaves as anchored. */
  resolver?: (deps: GenomeDeps) => Promise<T>;
};

/** The per-shop genome state that is serialised to BrandingSettings.genomeJson. */
export type GenomeBlob = {
  /** Field values set by a human/AI (win over resolver + anchor). */
  overrides?: Record<string, string>;
  /** LLM-resolved cache per field, keyed by the deps that produced the value. */
  resolved?: Record<string, { value: string; deps: string }>;
  /** Identity anchor overrides set without a redeploy (merged over brand.config.identity). */
  identity?: Partial<Record<GenomeAnchorKey, string>>;
  /**
   * Per-entity copy overrides, keyed `"<kind>:<id>:<field>"` (e.g.
   * `"product:abc123:description"`). Voiced product/category copy without a
   * fixed field key. Read at render as `entityOverrides[key] ?? entity.x`,
   * gated by features.genomeEntityCopy → byte-identical when off.
   */
  entityOverrides?: Record<string, string>;
};
