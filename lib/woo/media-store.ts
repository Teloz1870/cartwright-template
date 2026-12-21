import { createHash } from "node:crypto";

import type { Prisma, PrismaClient } from "@/app/generated/prisma/client";
import { parseAndValidateUrl } from "@/lib/import/safe-fetch";
import { hasValidMagicBytes } from "@/lib/upload/magic-bytes";
import { backoffMs, type WooTransport } from "@/lib/woo/client";

/**
 * W21-live-3b — copies a WooCommerce shop's images into our own store, one file
 * per distinct content, and records every old address of it as a `MediaAlias`
 * row (spec 2026-10-03, principle 6: no hot-linking). Nothing here writes the
 * catalogue: `Product`/`ProductMedia` belong to the caller.
 *
 * Per item, in this order:
 * 1. An alias row for any of its addresses ⇒ that asset, with 0 requests; only
 *    the missing alias rows are added. (Revalidating with ETag is re-sync, W21-live-5.)
 * 2. The address must be https on `storeHost` itself, checked here and not
 *    trusted from the planner, and pass the SSRF guard. GET only, a redirect is
 *    never followed (it is refused and its `Location` named), the body is capped
 *    at `maxBytes` by Content-Length and again while it streams, 20 s abort, and
 *    429/5xx/network are retried three times as the catalogue client does.
 * 3. The type comes from the bytes, never from Content-Type: jpeg, png, webp,
 *    gif (animated too) and avif. SVG and anything else is refused.
 * 4. sha256 ⇒ an asset with those bytes is reused with no upload; otherwise the
 *    file is uploaded under the content-addressed `woo-import/<sha256>.<ext>`, so
 *    a crash between upload and row write re-uploads the same name with the same bytes.
 * 5. The asset and its alias rows are written in ONE short transaction per item,
 *    after the network work, never during it. An alias address already held by
 *    another asset is reported in `aliasTaken` and never re-pointed.
 *
 * `MediaAsset.sha256` is indexed, not unique, so find-then-create can duplicate
 * under two writers. Inside one call the upload-and-write step runs one item at
 * a time; across calls the import's lease (`acquireLease`, taken by the caller
 * before this runs, and renewed through `heartbeat` before each fetch attempt
 * and each write) keeps a second import out. Those two together are what close
 * that race for the import — not the database.
 *
 * A refusal or a failed fetch or upload is a value, never a throw: one bad image
 * never stops the others. Only a database failure throws, and only once every
 * item already started has settled, so no write outlives the call. No `server-only`, no
 * global client, no Blob SDK: the database, the network and the store are injected.
 */

export type WooMediaFetchAlias = { url: string; kind: "original" | "size"; width: number | null; height: number | null };
/** Structurally `WooMediaEntry` from the media planner, without `wpMediaId`. */
export type WooMediaFetch = { sourceUrl: string; alt: string; aliases: WooMediaFetchAlias[] };
/**
 * Stores the bytes at exactly this pathname and answers its public URL. The
 * pathname is content-addressed, so it must accept one that already exists
 * (with `@vercel/blob`: `put(pathname, bytes, { access: "public", contentType,
 * addRandomSuffix: false, allowOverwrite: true })`).
 */
export type WooUploader = (pathname: string, bytes: Buffer, contentType: string) => Promise<{ url: string }>;
export type WooMediaRefusalReason =
  | "unparseable"
  | "notHttps"
  | "offHost"
  | "notPublic"
  | "redirected"
  | "httpError"
  | "fetchFailed"
  | "tooLarge"
  | "svg"
  | "unsupportedType"
  | "uploadFailed";
export type WooStoredMedia =
  | { sourceUrl: string; assetId: string; url: string; mime: string; fetched: boolean; uploaded: boolean; bytes: number; aliasTaken: string[] }
  | { sourceUrl: string; refused: WooMediaRefusalReason; detail: string };

export type WooMediaStoreDeps = {
  db: Pick<PrismaClient, "$transaction" | "mediaAlias" | "mediaAsset">;
  transport: WooTransport;
  assertHostPublic: (hostname: string) => Promise<void>;
  uploader: WooUploader;
  /** The shop's host, e.g. `shop.example.test`: the only host fetched from. */
  storeHost: string;
  /** Our own site, named in the User-Agent. */
  siteUrl: string;
  maxBytes: number;
  concurrency?: number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  altField: "altDa" | "altEn";
  /**
   * Renews the caller's lease (the import: `heartbeatLease`). Awaited before each fetch attempt and before an item's
   * upload-and-write step, at most once per `HEARTBEAT_EVERY_MS` and never two at once, so neither a fetch nor a write
   * starts on a lease whose last renewal is older than that — a long streak of slow or failing fetches that never
   * reaches a write keeps the lease too. A throw (the import's `LeaseLost`) is the call's failure: that fetch or step
   * and every one after it never run.
   */
  heartbeat?: () => Promise<void>;
};

const RETRIES = 3;
/** How often at most the lease is renewed: far inside its 10 minutes (`LEASE_STALE_MS`), and one write per minute. */
export const HEARTBEAT_EVERY_MS = 60_000;
const UPLOADED_BY = "system:woo-import";
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

type Refusal = { refused: WooMediaRefusalReason; detail: string };
const refusal = (refused: WooMediaRefusalReason, detail: string): Refusal => ({ refused, detail });

const normHost = (host: string) => host.trim().toLowerCase().replace(/\.$/, "");

/** The item's alias rows: its own list, deduped by address, with `sourceUrl` itself as the original when the list lacks it. */
function aliasRowsOf(item: WooMediaFetch): WooMediaFetchAlias[] {
  const rows = new Map<string, WooMediaFetchAlias>();
  for (const alias of item.aliases) if (!rows.has(alias.url)) rows.set(alias.url, alias);
  if (!rows.has(item.sourceUrl)) rows.set(item.sourceUrl, { url: item.sourceUrl, kind: "original", width: null, height: null });
  return [...rows.values()];
}

/** The type the bytes say they are, with the extension the store names them by. */
function sniff(bytes: Buffer): { mime: string; ext: string } | Refusal {
  if (hasValidMagicBytes(bytes, "image/jpeg")) return { mime: "image/jpeg", ext: "jpg" };
  if (hasValidMagicBytes(bytes, "image/png")) return { mime: "image/png", ext: "png" };
  if (hasValidMagicBytes(bytes, "image/webp")) return { mime: "image/webp", ext: "webp" };
  const head = bytes.subarray(0, 12).toString("latin1");
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return { mime: "image/gif", ext: "gif" };
  if (head.slice(4, 8) === "ftyp" && (head.slice(8, 12) === "avif" || head.slice(8, 12) === "avis")) return { mime: "image/avif", ext: "avif" };
  const text = bytes.subarray(0, 1024).toString("utf8").replace(/^﻿/, "").trimStart();
  if (text.startsWith("<") && /<svg[\s>]/i.test(text)) return refusal("svg", "the file is an SVG, which is never imported");
  return refusal("unsupportedType", "the file is not a jpeg, png, webp, gif or avif image");
}

/** The whole body, or null once it passes the cap; reading stops there. */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

export async function storeWooMedia(items: readonly WooMediaFetch[], deps: WooMediaStoreDeps): Promise<WooStoredMedia[]> {
  const { db, transport, uploader, maxBytes, altField } = deps;
  const concurrency = deps.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a whole number of at least 1.");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("maxBytes must be a whole number of at least 1.");
  const storeHost = normHost(deps.storeHost);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const headers = { accept: "*/*", "accept-encoding": "identity", "user-agent": `cartwright-woo-import/1.0 (+${deps.siteUrl})` };

  // The lease, renewed before a fetch attempt or a write once its last renewal is a minute old. Single-flight: the
  // workers that find it due while a renewal runs wait for that one, so the ledger never sees two renewals at once. A
  // failed renewal moves nothing, so each fetch or step that comes after it renews again: a lease taken over fails it
  // too, and one that went through after a passing database error writes under the lease it just renewed. No item
  // starts after it (`broken`).
  let beatAt = -Infinity;
  let renewing: Promise<void> | null = null;
  const beat = (): Promise<void> => {
    const heartbeat = deps.heartbeat;
    if (renewing) return renewing;
    if (!heartbeat || Date.now() - beatAt < HEARTBEAT_EVERY_MS) return Promise.resolve();
    const at = Date.now();
    // Started on a later tick, so `renewing` is set before it can settle, even when the heartbeat throws at once.
    const renewal = Promise.resolve()
      .then(() => heartbeat())
      .then(() => {
        beatAt = at;
      })
      .finally(() => {
        renewing = null;
      });
    renewing = renewal;
    return renewal;
  };

  // The upload-and-write step, one item at a time: two items with the same bytes never both miss the sha256 lookup.
  let queue: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(step: () => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      await beat();
      return step();
    });
    queue = run.catch(() => undefined);
    return run;
  };

  async function checked(raw: string): Promise<URL | Refusal> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return refusal("unparseable", "the address is not a URL");
    }
    if (url.protocol !== "https:") return refusal("notHttps", `the address is ${url.protocol} and only https is fetched`);
    if (normHost(url.hostname) !== storeHost || url.port !== "" || url.username || url.password) {
      return refusal("offHost", `${url.host} is not the shop's host ${storeHost}`);
    }
    try {
      parseAndValidateUrl(url.href);
      await deps.assertHostPublic(url.hostname);
    } catch (err) {
      return refusal("notPublic", err instanceof Error ? err.message : String(err));
    }
    return url;
  }

  async function fetchBytes(url: URL): Promise<Buffer | Refusal> {
    for (let attempt = 0; ; attempt++) {
      // Outside the attempt's try: a lost lease is the call's failure, never a failed fetch to retry.
      await beat();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 20_000);
      let res: Response | null = null;
      let failure: unknown = null;
      try {
        res = await transport(url.href, { method: "GET", headers, redirect: "manual", signal: controller.signal });
        if (REDIRECTS.has(res.status) || res.type === "opaqueredirect") {
          await res.body?.cancel().catch(() => undefined);
          return refusal("redirected", `HTTP ${res.status} to ${res.headers.get("location") ?? "an address it did not name"}, not followed`);
        }
        if (res.ok) {
          const length = res.headers.get("content-length");
          if (length !== null && /^\d+$/.test(length) && Number(length) > maxBytes) {
            await res.body?.cancel().catch(() => undefined);
            return refusal("tooLarge", `Content-Length ${length} is over the ${maxBytes}-byte cap`);
          }
          const bytes = await readCapped(res, maxBytes);
          return bytes ?? refusal("tooLarge", `the body passed the ${maxBytes}-byte cap while it was read`);
        }
        await res.body?.cancel().catch(() => undefined);
      } catch (err) {
        failure = err; // network, timeout or a body cut off: retried like a 5xx
      } finally {
        clearTimeout(timer);
      }
      const status = res && !res.ok ? res.status : null;
      if (status !== null && status !== 429 && status < 500) return refusal("httpError", `HTTP ${status}`);
      if (attempt >= RETRIES) {
        return status !== null ? refusal("httpError", `HTTP ${status} after ${RETRIES + 1} attempts`) : refusal("fetchFailed", failure instanceof Error ? failure.message : String(failure));
      }
      await sleep(backoffMs(attempt, res));
    }
  }

  /** One transaction: the asset when new, its empty alt filled, and the alias rows nobody holds yet. */
  async function link(item: WooMediaFetch, aliases: WooMediaFetchAlias[], asset: { id: string } | { create: Prisma.MediaAssetCreateInput }) {
    return db.$transaction(async (tx) => {
      const row = "id" in asset ? await tx.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } }) : await tx.mediaAsset.create({ data: asset.create });
      const alt = item.alt.trim();
      if (alt && !row[altField]) await tx.mediaAsset.update({ where: { id: row.id }, data: { [altField]: alt } });
      const held = await tx.mediaAlias.findMany({ where: { sourceUrl: { in: aliases.map((a) => a.url) } }, select: { sourceUrl: true, assetId: true } });
      const holder = new Map(held.map((h) => [h.sourceUrl, h.assetId]));
      for (const a of aliases) {
        if (!holder.has(a.url)) await tx.mediaAlias.create({ data: { sourceUrl: a.url, assetId: row.id, kind: a.kind, width: a.width, height: a.height } });
      }
      const aliasTaken = aliases.filter((a) => holder.has(a.url) && holder.get(a.url) !== row.id).map((a) => a.url);
      return { assetId: row.id, url: row.url, mime: row.mime, aliasTaken };
    });
  }

  async function storeOne(item: WooMediaFetch): Promise<WooStoredMedia> {
    const { sourceUrl } = item;
    const aliases = aliasRowsOf(item);
    const known = await db.mediaAlias.findMany({ where: { sourceUrl: { in: aliases.map((a) => a.url) } }, select: { sourceUrl: true, assetId: true } });
    if (known.length > 0) {
      // The original's own row decides; else the first known address in the item's order.
      const holder = new Map(known.map((k) => [k.sourceUrl, k.assetId]));
      const assetId = holder.get(sourceUrl) ?? aliases.map((a) => holder.get(a.url)).find((id) => id !== undefined) ?? known[0].assetId;
      const linked = await oneAtATime(() => link(item, aliases, { id: assetId }));
      return { sourceUrl, ...linked, fetched: false, uploaded: false, bytes: 0 };
    }
    const url = await checked(sourceUrl);
    if (!(url instanceof URL)) return { sourceUrl, ...url };
    const bytes = await fetchBytes(url);
    if (!Buffer.isBuffer(bytes)) return { sourceUrl, ...bytes };
    const type = sniff(bytes);
    if ("refused" in type) return { sourceUrl, ...type };
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const original = aliases.find((a) => a.url === sourceUrl);

    return oneAtATime(async (): Promise<WooStoredMedia> => {
      const same = await db.mediaAsset.findFirst({ where: { sha256 }, orderBy: { createdAt: "asc" }, select: { id: true } });
      if (same) return { sourceUrl, ...(await link(item, aliases, same)), fetched: true, uploaded: false, bytes: bytes.length };
      const pathname = `woo-import/${sha256}.${type.ext}`;
      let stored: string;
      try {
        const answer = await uploader(pathname, bytes, type.mime);
        if (typeof answer?.url !== "string" || !answer.url) throw new Error("the store answered no URL");
        stored = answer.url;
      } catch (err) {
        return { sourceUrl, refused: "uploadFailed", detail: err instanceof Error ? err.message : String(err) };
      }
      // An upload can outlast the lease by itself: renewed again before its row is written, so a run whose lease was
      // taken over while it uploaded writes no row for that file (the uploaded file is left behind, as on any stop).
      await beat();
      const create: Prisma.MediaAssetCreateInput = {
        url: stored,
        mime: type.mime,
        sizeBytes: bytes.length,
        width: original?.width ?? null,
        height: original?.height ?? null,
        blobPathname: pathname,
        sha256,
        uploadedBy: UPLOADED_BY,
        aiStatus: "pending",
      };
      return { sourceUrl, ...(await link(item, aliases, { create })), fetched: true, uploaded: true, bytes: bytes.length };
    });
  }

  const results: WooStoredMedia[] = new Array(items.length);
  let next = 0;
  let broken = false;
  const worker = async () => {
    while (!broken && next < items.length) {
      const i = next++;
      try {
        results[i] = await storeOne(items[i]);
      } catch (err) {
        broken = true; // a database failure: no further item starts
        throw err;
      }
    }
  };
  // Every started item settles before the call does: a rejection while another item still uploads or writes would let the
  // caller's `finally` release the lease under a running writer.
  const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (failed) throw failed.reason;
  return results;
}
