import { createHash } from "node:crypto";

import type { Prisma } from "@/app/generated/prisma/client";
import { parseProductImages } from "@/lib/products";
import type { WooAction } from "@/lib/woo/plan";
import type { WooMediaEntry } from "@/lib/woo/media-plan";

/**
 * W21-live-3c — whether an import writes a product's images (spec 2026-10-03 §Medier, spec 2026-10-25 INV-7,
 * INV-9). Media is owned like a side field, never as a fingerprint group: a group with no baseline is a conflict
 * (decide() L3), and every product imported before media would turn one. The ledger entry keeps
 * `media.wrote`, the fingerprint of the ordered list of our own image URLs the import last committed.
 *
 * `mediaVerdict` is the rule, pure, the same for the dry run and for the chunk that writes:
 * - nothing to show (every image of it refused, or none in Woo) ⇒ `none`: nothing written, nothing recorded,
 *   so a later run fills it;
 * - no images here at all (`Product.images` empty and no `ProductMedia`) and none the import ever wrote ⇒ `fill`,
 *   on a product imported before this slice too. With a `media.wrote`, an empty list is the owner's: every image
 *   removed here, which is an edit like any other (INV-7), so it falls to the rules below and is kept;
 * - both `Product.images` and the `ProductMedia` order are exactly what the import last wrote ⇒ the import still
 *   owns them: `replace` when Woo's list differs, else `none`;
 * - otherwise they were changed here ⇒ `keep` (warning `mediaEditedHere`), on every run, never overwritten;
 *   unless they already are what Woo says, which is `none`.
 */

export type MediaVerdict = "fill" | "replace" | "keep" | "none";
export const MEDIA_VERDICTS: readonly MediaVerdict[] = ["fill", "replace", "keep", "none"];
/** A product's images here: `Product.images`, and its `ProductMedia` asset URLs by position. */
export type HereMedia = { images: string[]; media: string[] };

export const mediaFp = (urls: readonly string[]): string => createHash("sha256").update(JSON.stringify(["woo-media", ...urls])).digest("hex").slice(0, 32);

export function mediaVerdict(intended: readonly string[], here: HereMedia, wrote: string | undefined): MediaVerdict {
  if (intended.length === 0) return "none";
  if (wrote === undefined && here.images.length === 0 && here.media.length === 0) return "fill";
  const [images, media, want] = [mediaFp(here.images), mediaFp(here.media), mediaFp(intended)];
  if (images === wrote && media === wrote) return want === wrote ? "none" : "replace";
  return images === want && media === want ? "none" : "keep";
}

/** A product whose images an import may write: one it writes, or one of ours it leaves as it is. Never a conflict, a refusal or a row deleted here. */
export const mediaEligible = (action: WooAction, reason?: string): boolean =>
  action === "create" || action === "update" || action === "unchanged" || (action === "skip" && (reason ?? "").startsWith("localEdit"));

type MediaRead = Pick<Prisma.TransactionClient, "product" | "mediaAlias">;

/** Each product's images here, by row id; a row it does not find has none. */
export async function hereMedia(tx: MediaRead, ids: readonly string[]): Promise<Map<string, HereMedia>> {
  const rows = await tx.product.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, images: true, productMedia: { orderBy: { position: "asc" }, select: { asset: { select: { url: true } } } } },
  });
  return new Map(rows.map((r) => [r.id, { images: parseProductImages(r.images), media: r.productMedia.map((m) => m.asset.url) }]));
}

/**
 * The URL here of each file an earlier run stored, by its Woo address: its own alias row decides, else the first of its
 * old addresses that has one, as `storeWooMedia` picks the asset it links. A file with none is still to be fetched.
 */
export async function knownMedia(tx: MediaRead, entries: readonly WooMediaEntry[]): Promise<Map<string, string>> {
  const addresses = (e: WooMediaEntry) => [e.sourceUrl, ...e.aliases.map((a) => a.url)];
  const held = await tx.mediaAlias.findMany({ where: { sourceUrl: { in: [...new Set(entries.flatMap(addresses))] } }, select: { sourceUrl: true, asset: { select: { url: true } } } });
  const urlOf = new Map(held.map((h) => [h.sourceUrl, h.asset.url]));
  const known = new Map<string, string>();
  for (const e of entries) {
    const url = addresses(e).map((a) => urlOf.get(a)).find((u) => u !== undefined);
    if (url !== undefined) known.set(e.sourceUrl, url);
  }
  return known;
}
