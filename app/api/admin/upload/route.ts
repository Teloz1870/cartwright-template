import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { put } from "@vercel/blob";
import { requireAdminApi } from "@/lib/admin";
import { prisma } from "@/lib/db";
import {
  computeSha256,
  findOrCreateBySha256,
} from "@/lib/media/asset";
import {
  hasValidMagicBytes,
  MAGIC_BYTES_HEADER_BYTES,
} from "@/lib/upload/magic-bytes";
import { auditClientIp } from "@/lib/audit-client-ip";

export const runtime = "nodejs";

/**
 * Admin-only file-upload endpoint. Uploader til Vercel Blob storage og
 * returnerer en CDN-URL der kan bruges som heroImage/heroVideo/product-image.
 *
 * Validation:
 * - Admin-auth via requireAdminApi() (401 JSON hvis ikke admin)
 * - MIME-allowlist: jpeg/png/webp (images) + mp4 (videos)
 * - Size-cap: 5 MB images, 10 MB videos
 * - Magic-bytes (forhindrer .exe som .jpg) — genbrugt fra lib/upload/magic-bytes.ts
 *
 * Kræver BLOB_READ_WRITE_TOKEN env-var (set via `vercel blob` CLI).
 */

const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const VIDEO_MIME = new Set(["video/mp4"]);
const MAX_IMAGE_BYTES = 5_000_000;
const MAX_VIDEO_BYTES = 10_000_000;

export async function POST(request: NextRequest) {
  const guard = await requireAdminApi();
  if (guard instanceof Response) return guard;
  const ip = auditClientIp(request.headers);

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: "Invalid upload." }, { status: 400 });
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "No file provided." }, { status: 400 });
  }

  const isImage = IMAGE_MIME.has(file.type);
  const isVideo = VIDEO_MIME.has(file.type);
  if (!isImage && !isVideo) {
    return NextResponse.json(
      { error: "File type must be JPEG, PNG, WebP, or MP4." },
      { status: 400 },
    );
  }

  const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  if (file.size > maxBytes) {
    return NextResponse.json(
      {
        error: `File too large. Max ${Math.round(maxBytes / 1_000_000)} MB for ${isImage ? "images" : "videos"}.`,
      },
      { status: 400 },
    );
  }

  // Magic-byte-validation — forhindrer at en .exe omdøbt til .jpg slipper igennem
  const header = Buffer.from(
    await file.slice(0, MAGIC_BYTES_HEADER_BYTES).arrayBuffer(),
  );
  if (!hasValidMagicBytes(header, file.type)) {
    return NextResponse.json(
      { error: "The file contents do not match its type." },
      { status: 400 },
    );
  }

  // Generer unique pathname så vi ikke overskriver eksisterende filer.
  // Format: admin-uploads/<uuid>-<original-navn> — gør debugging nemmere.
  const safeName = (file.name || "upload")
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "-")
    .slice(0, 80);
  const pathname = `admin-uploads/${randomUUID()}-${safeName}`;

  let url: string;
  try {
    const blob = await put(pathname, file, {
      access: "public",
      addRandomSuffix: false,
    });
    url = blob.url;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Vercel Blob error";
    return NextResponse.json(
      { error: `Upload failed: ${message}. Check BLOB_READ_WRITE_TOKEN in the Vercel environment.` },
      { status: 500 },
    );
  }

  // Phase 10 Slice 1: dual-write til MediaAsset. Dedup'es via sha256 så samme
  // fil uploadet to gange ikke giver to rows. Fejler defensivt — upload selv
  // skal stadig lykkes hvis DB-write fejler (URL'en er den vigtige return-værdi).
  let assetId: string | null = null;
  try {
    const fullBuffer = Buffer.from(await file.arrayBuffer());
    const sha256 = computeSha256(fullBuffer);
    const asset = await findOrCreateBySha256({
      url,
      mime: file.type,
      sizeBytes: file.size,
      blobPathname: pathname,
      sha256,
      uploadedBy: guard.user?.email ? `admin:${guard.user.email}` : null,
    });
    assetId = asset.id;
  } catch (err) {
    console.warn(
      "[upload] MediaAsset dual-write failed (the upload itself succeeded):",
      err instanceof Error ? err.message : err,
    );
  }

  // Audit-log uploaden — sporbarhed for hvem der har uploadet hvad
  await prisma.auditLog.create({
    data: {
      actor: `admin:${guard.user?.email ?? "unknown"}`,
      tool: "admin.upload",
      argsJson: JSON.stringify({
        mime: file.type,
        sizeBytes: file.size,
        url,
        assetId,
      }),
      ok: true,
      errorMsg: null,
      requestId: randomUUID(),
      ip,
      userAgent: request.headers.get("user-agent") ?? null,
    },
  });

  return NextResponse.json({ url, assetId, mime: file.type, sizeBytes: file.size });
}
