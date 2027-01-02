import "server-only";

import { after } from "next/server";
import { prisma } from "@/lib/db";
import { getFeatures } from "@/lib/brand";

/**
 * Registry install statistics (brand.features.registryStats) — an anonymous
 * per-item count on the public component registry (/api/registry).
 *
 * Design principles:
 *  - ANONYMOUS: ONLY the item slug + count are persisted. Never IP, User-Agent,
 *    cookies or other visitor data — so there is no GDPR footprint.
 *  - FIRE-AND-FORGET: counting must never block or fail the
 *    registry response itself. The write happens in `after()` (after the response is sent)
 *    and swallows every error (a missing table before `pnpm db:push`, the DB down, …).
 *  - FLAG-GATED INSIDE THE MODULE: incrementRegistryHit reads the resolved flag
 *    (getFeatures = the brand.config default + any runtime DB override) and does
 *    NOTHING when off — zero RegistryHit reads/writes, byte-identical behaviour.
 */

/** Flag-gated, error-swallowing upsert increment. Never throws. */
export async function incrementRegistryHit(item: string): Promise<void> {
  try {
    const features = await getFeatures();
    if (!features.registryStats) return;
    await prisma.registryHit.upsert({
      where: { item },
      create: { item, count: 1 },
      update: { count: { increment: 1 } },
    });
  } catch (err) {
    // Never let measuring break anything — typically "no such table: RegistryHit"
    // if the flag is turned on before `pnpm db:push`.
    console.warn(
      "[registry-stats] failed to record hit:",
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Schedule a count without touching response latency: `after()` runs the callback
 * after the response has streamed (and keeps the serverless function alive until it is
 * done). Outside a request scope (unit tests, scripts) we fall back
 * to a loose promise — incrementRegistryHit never throws anyway.
 */
export function scheduleRegistryHit(item: string): void {
  try {
    after(() => incrementRegistryHit(item));
  } catch {
    void incrementRegistryHit(item);
  }
}

export type RegistryHitRow = { item: string; count: number; updatedAt: Date };

/** Sorted readout (most installed first) for the admin surface. */
export async function listRegistryHits(limit = 500): Promise<RegistryHitRow[]> {
  return prisma.registryHit.findMany({
    orderBy: [{ count: "desc" }, { item: "asc" }],
    take: limit,
  });
}
