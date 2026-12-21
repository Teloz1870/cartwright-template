import { NextRequest, NextResponse } from "next/server";
import { verifyCronRequest } from "@/lib/cron/auth";

import { brand } from "@/brand.config";
import { prisma } from "@/lib/db";
import {
  GeminiApiError,
  GeminiRateLimit,
  GeminiSafetyBlock,
} from "@/lib/ai/gemini";
import { generateAltTextFromUrl } from "@/lib/media/alt-text";
import {
  MEDIA_FILL_STATE_SELECT,
  MEDIA_TEXT_SELECT,
  fillEmptyMediaFields,
  fillsAnyText,
  needsGeneration,
} from "@/lib/media/ai-fill";

/**
 * Phase 10 Slice 2 — async alt-text/SEO/GEO generation cron.
 *
 * Tager op til MAX_ASSETS_PER_RUN nye uploads med aiStatus="pending" og kalder
 * Gemini vision for at producere alt-tekst + caption + geoSnippet + farver.
 * Skrives tilbage på MediaAsset-rækken.
 *
 * Status-flow:
 *   pending → ok      (Gemini-kald lykkedes; kun TOMME tekstfelter udfyldes —
 *                      lib/media/ai-fill.ts — or every field was already
 *                      filled, so Gemini was not called)
 *   pending → failed  (transient fejl — aiAttempts inkrementeres)
 *   pending → skipped (efter 3 failed-forsøg, eller hvis video/uunderstøttet mime)
 *
 * Schedule: én gang i døgnet (04:00 UTC) via vercel.json. Auth via CRON_SECRET-header.
 *
 * An image deleted while the run works on it (Prisma P2025, or a re-read that
 * finds no row) is reported as skipped and the run goes on with the next one;
 * before, the update threw and the rest of the batch waited a day.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_ASSETS_PER_RUN = 20;
const MAX_ATTEMPTS = 3;
const SUPPORTED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

export async function GET(request: NextRequest) {
  const unauthorized = verifyCronRequest(request);
  if (unauthorized) return unauthorized;

  // No-op når altTextAi er off, så shops uden feature ikke brænder Gemini-budget
  // på uploads ("don't ship default-on"). Compile-time flag → static brand.features
  // (samme mønster som abandoned-cart-cron'en). Dependency mediaLibrary håndteres
  // i getFeatureView's enable-gate; her er flag-checket nok.
  if (!(brand.features as { altTextAi?: boolean }).altTextAi) {
    return NextResponse.json({ ok: true, reason: "altTextAi-feature-disabled" });
  }

  const pending = await prisma.mediaAsset.findMany({
    where: {
      aiStatus: "pending",
      aiAttempts: { lt: MAX_ATTEMPTS },
    },
    take: MAX_ASSETS_PER_RUN,
    orderBy: { createdAt: "asc" },
  });

  if (pending.length === 0) {
    return NextResponse.json({ ok: true, processed: 0 });
  }

  const results: Array<{
    assetId: string;
    outcome: "ok" | "failed" | "skipped";
    reason?: string;
  }> = [];

  for (const asset of pending) {
    // Video skippes i denne phase — første-frame extraction kommer i 10.1.
    if (asset.durationSec != null || !SUPPORTED_IMAGE_MIMES.has(asset.mime)) {
      const present = await updateIfPresent(asset.id, {
        aiStatus: "skipped",
        aiLastError:
          asset.durationSec != null
            ? "video alt-text not supported until phase 10.1"
            : `unsupported mime: ${asset.mime}`,
      });
      results.push(present ? { assetId: asset.id, outcome: "skipped" } : gone(asset.id));
      continue;
    }

    try {
      // Read the row as it stands now (an earlier row's Gemini call can have
      // taken seconds). Nothing to fill ⇒ no Gemini call and no aiModel stamp.
      const before = await prisma.mediaAsset.findUnique({
        where: { id: asset.id },
        select: MEDIA_FILL_STATE_SELECT,
      });
      if (!before) {
        results.push(gone(asset.id));
        continue;
      }
      if (!needsGeneration(before)) {
        const present = await updateIfPresent(asset.id, { aiStatus: "ok", aiLastError: null });
        results.push(
          present
            ? { assetId: asset.id, outcome: "ok", reason: "every field already filled" }
            : gone(asset.id),
        );
        continue;
      }

      const generated = await generateAltTextFromUrl({
        url: asset.url,
        mime: asset.mime,
      });
      // Re-read the text fields now: the Gemini call takes seconds, and the
      // owner may have saved text into an empty field, or deleted the image.
      const current = await prisma.mediaAsset.findUnique({
        where: { id: asset.id },
        select: MEDIA_TEXT_SELECT,
      });
      if (!current) {
        results.push(gone(asset.id));
        continue;
      }
      // A field that already holds text (an import's alt, a restored
      // SitePack, the owner's own words) is never replaced.
      const text = fillEmptyMediaFields(current, {
        altDa: generated.alt.da,
        altEn: generated.alt.en,
        title: generated.title,
        caption: generated.caption,
        geoSnippet: generated.geoSnippet,
        suggestedSlug: generated.suggestedFilename,
      });
      const present = await updateIfPresent(asset.id, {
        aiStatus: "ok",
        // The model is named only for a row it actually wrote text into.
        ...(fillsAnyText(text) ? { aiModel: generated.model } : {}),
        aiLastError: null,
        ...text,
        dominantColors: JSON.stringify(generated.dominantColors),
      });
      results.push(present ? { assetId: asset.id, outcome: "ok" } : gone(asset.id));
    } catch (err) {
      const message = errorMessage(err);
      const attempts = asset.aiAttempts + 1;
      const exhausted = attempts >= MAX_ATTEMPTS;
      // Vi forlader aiStatus="pending" indtil attempts er brugt op; så plukker
      // næste cron-tick rækken op igen (WHERE aiAttempts < MAX_ATTEMPTS).
      // Når exhausted → skipped, og admin kan manuelt reset via /admin/media
      // (Slice 3).
      const present = await updateIfPresent(asset.id, {
        aiStatus: exhausted ? "skipped" : "pending",
        aiAttempts: attempts,
        aiLastError: message.slice(0, 500),
      });
      results.push(
        present
          ? { assetId: asset.id, outcome: exhausted ? "skipped" : "failed", reason: message }
          : gone(asset.id),
      );

      // Rate-limit → afbryd batchen, ingen idé at hamre videre på Gemini
      if (err instanceof GeminiRateLimit) {
        break;
      }
    }
  }

  return NextResponse.json({
    ok: true,
    processed: results.length,
    results,
  });
}

type MediaAssetUpdate = Parameters<typeof prisma.mediaAsset.update>[0]["data"];

/** The row is gone (deleted while the run worked on it): Prisma's "record not found". */
function isRowGone(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "P2025";
}

/** Update the row; false when it was deleted meanwhile. Any other error is thrown. */
async function updateIfPresent(id: string, data: MediaAssetUpdate): Promise<boolean> {
  try {
    await prisma.mediaAsset.update({ where: { id }, data });
    return true;
  } catch (err) {
    if (isRowGone(err)) return false;
    throw err;
  }
}

function gone(assetId: string): { assetId: string; outcome: "skipped"; reason: string } {
  return { assetId, outcome: "skipped", reason: "asset deleted during the run" };
}

function errorMessage(err: unknown): string {
  if (
    err instanceof GeminiApiError ||
    err instanceof GeminiRateLimit ||
    err instanceof GeminiSafetyBlock
  ) {
    return `${err.name}: ${err.message}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}
