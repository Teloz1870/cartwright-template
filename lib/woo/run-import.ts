import type { PrismaClient } from "@/app/generated/prisma/client";
import type { WooApplyResult } from "@/lib/woo/apply";
import { createWooClient, type WooAuth, type WooClientOptions } from "@/lib/woo/client";
import { stockCandidates, withoutExactStock } from "@/lib/woo/decide";
import { MEDIA_VERDICTS, hereMedia, knownMedia, mediaEligible, mediaVerdict, type HereMedia, type MediaVerdict } from "@/lib/woo/media-decide";
import { planWooMedia, type WooMediaManifest, type WooMediaRefusal } from "@/lib/woo/media-plan";
import type { WooKind } from "@/lib/woo/groups";
import { preflightLedger, storeOf, type WooDialect } from "@/lib/woo/ledger";
import { planWooCatalog, type WooPlan, type WooPolicy } from "@/lib/woo/plan";
import { readViewAndLedger } from "@/lib/woo/read-view";
import type { WooSnapshot, WooStock } from "@/lib/woo/types";

/**
 * W21-live-2 — the dry run of an import (spec 2026-10-25, §3C, §3D), which
 * scripts/woo-import.ts runs. What can stop it is checked before the shop is read;
 * then the shop, then this catalogue and its baseline as one point in time, then
 * decide() over each row with its writes simulated in the view. It writes nothing
 * and takes no lease. `--apply` (lib/woo/apply.ts) goes on from it.
 */

export type WooImportScope = "categories" | "products" | "all";
/** `only`: `category:<Woo id>` and `product:<Woo id>`, so an id never reaches the other kind's row. */
export type WooImportArgs = { scope: WooImportScope; only: ReadonlySet<string> | null; json: boolean; apply: boolean; sourcePricesIncludeVat?: boolean; skipMedia?: boolean };

/**
 * W21-live-3c — the images the preview predicts per product (lib/woo/media-decide.ts), over the products it
 * plans to write or leave as they are. `files`: the distinct images the products to fill or replace name;
 * `known`: of those, stored here by an earlier run (0 requests); `toFetch`: the rest. `refused`: what the
 * planner refuses before any request, `--json` lists every one. `skipped`: `--skip-media`, nothing of it is written.
 */
export type WooMediaReport = {
  skipped: boolean;
  products: Record<MediaVerdict, number>;
  files: number;
  known: number;
  toFetch: number;
  refused: WooMediaRefusal[];
  editedHere: string[];
  /** An apply's fetch-and-store, before the first chunk: files fetched, uploaded, their bytes, and the ones refused then. */
  stored?: { fetched: number; uploaded: number; bytes: number; refused: { sourceUrl: string; reason: string }[] };
};
/**
 * What an apply goes on from: the planner's manifest, the preview's verdict per Woo product id, and what each verdict was
 * decided over (the images here and the ledger's `media.wrote`), so the apply can decide it again over the files it stored.
 */
export type WooMediaPreview = { manifest: WooMediaManifest; verdicts: ReadonlyMap<string, MediaVerdict>; over: ReadonlyMap<string, { here: HereMedia; wrote: string | undefined }>; report: WooMediaReport };

export type WooImportReport = {
  mode: "dry-run" | "apply";
  store: string;
  scope: WooImportScope;
  only: string[] | null;
  read: WooSnapshot["meta"];
  /** `candidates`: the products a create needs wc/v3's stock for. `withoutExactStock` is null while none was read: unknown, never 0. */
  stock: { read: boolean; candidates: number; withoutExactStock: number | null };
  /** The preview the run decided from. An apply decides each row again in its own transaction, and says what came of it here. */
  plan: WooPlan;
  /** null: no product is in scope. */
  media: WooMediaReport | null;
  apply?: WooApplyResult;
};

const SCOPES: readonly WooImportScope[] = ["categories", "products", "all"];
const BOOL_FLAGS = ["--apply", "--dry-run", "--json", "--skip-media"];
const VALUE_FLAGS = ["--scope", "--only", "--source-prices-include-vat"];
/** The kind a scope takes, and what a bare id in `--only` means under it. */
const SCOPE_KIND: Partial<Record<WooImportScope, WooKind>> = { categories: "category", products: "product" };

function parseOnly(raw: string, scope: WooImportScope): Set<string> {
  const only = new Set<string>();
  for (const item of raw.split(",").map((s) => s.trim())) {
    const match = /^(?:(category|product):)?([1-9]\d*)$/.exec(item);
    if (!match) throw new Error(`--only takes category:<Woo id> or product:<Woo id>, comma-separated, and "${item}" is neither`);
    const kind = match[1] ?? SCOPE_KIND[scope];
    if (!kind) throw new Error(`--only ${item} does not say which kind it is: write category:${item} or product:${item}, or give --scope categories or products`);
    if (scope !== "all" && kind !== SCOPE_KIND[scope]) throw new Error(`--only ${item} is outside --scope ${scope}`);
    const name = `${kind}:${match[2]}`;
    if (only.has(name)) throw new Error(`--only names ${name} twice`);
    only.add(name);
  }
  return only;
}

/**
 * scripts/woo-import.ts's arguments. Every one must be an argument it knows: a typo,
 * a repeat or an empty value never falls back to a default, since a misspelt `--only`
 * would then mean the whole catalogue. `--name value` and `--name=value` both work.
 */
export function parseWooImportArgs(argv: readonly string[]): WooImportArgs {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].indexOf("=");
    const name = eq === -1 ? argv[i] : argv[i].slice(0, eq);
    if (bools.has(name) || values.has(name)) throw new Error(`${name} is given twice`);
    if (eq === -1 && BOOL_FLAGS.includes(name)) {
      bools.add(name);
      continue;
    }
    if (!VALUE_FLAGS.includes(name)) throw new Error(`unknown argument "${argv[i]}" (known: ${[...BOOL_FLAGS, ...VALUE_FLAGS].join(", ")})`);
    const value = eq === -1 ? argv[++i] : argv[i].slice(eq + 1);
    if (!value?.trim() || value.startsWith("--")) throw new Error(`${name} needs a value`);
    values.set(name, value);
  }
  const apply = bools.has("--apply");
  if (apply && bools.has("--dry-run")) throw new Error("--apply and --dry-run say opposite things: give one. Nothing was read or written.");
  const scope = (values.get("--scope") ?? "all") as WooImportScope;
  if (!SCOPES.includes(scope)) throw new Error(`--scope is one of ${SCOPES.join(", ")}`);
  const only = values.get("--only");
  const vat = values.get("--source-prices-include-vat");
  if (vat !== undefined && vat !== "yes" && vat !== "no") throw new Error("--source-prices-include-vat is yes or no");
  return { scope, only: only === undefined ? null : parseOnly(only, scope), json: bools.has("--json"), apply, ...(bools.has("--skip-media") && { skipMedia: true }), ...(vat !== undefined && { sourcePricesIncludeVat: vat === "yes" }) };
}

/** The wc/v3 key from env: both halves, or neither. Half a key is an error, never read as "no key". */
export function wooImportAuth(env: Readonly<Record<string, string | undefined>>): WooAuth | undefined {
  const user = env.WOO_AUTH_USER?.trim();
  const pass = env.WOO_AUTH_PASS?.trim();
  if (!user !== !pass) throw new Error("set both WOO_AUTH_USER and WOO_AUTH_PASS (the wc/v3 read key), or neither");
  return user && pass ? { user, pass } : undefined;
}

/**
 * An apply that writes products needs the wc/v3 key, before the database or the shop is read: a new
 * product is created only with Woo's exact stock and policy, and with no key none would be (spec §3D).
 */
export function assertApplyKeyed({ apply, scope }: WooImportArgs, auth: WooAuth | undefined): void {
  if (apply && scope !== "categories" && !auth) throw new Error("--apply writes products, and a new product is created only with wc/v3's exact stock: set WOO_AUTH_USER and WOO_AUTH_PASS, or give --scope categories. Nothing was read or written.");
}

/**
 * An apply that writes products copies their images into this shop's own storage (`@vercel/blob`), so it needs
 * BLOB_READ_WRITE_TOKEN before the shop is read; `--skip-media` writes the products without images, and a later run fills them.
 */
export function assertApplyStored({ apply, scope, skipMedia }: WooImportArgs, stored: boolean): void {
  if (apply && scope !== "categories" && !skipMedia && !stored) throw new Error("--apply copies each product's images into this shop's storage: set BLOB_READ_WRITE_TOKEN, or give --skip-media to write the products without images (a later run fills them). Nothing was read or written.");
}

/** The preview's images: each product it would write or leave as it is, decided over the images here and the files stored here. */
async function previewMedia(db: WooPreviewDeps["db"], snapshot: WooSnapshot, plan: WooPlan, baseline: Readonly<Record<string, { media?: { wrote: string } }>>, skipped: boolean): Promise<WooMediaPreview> {
  const manifest = planWooMedia(snapshot, { storeHost: new URL(snapshot.storeUrl).hostname });
  const eligible = plan.products.filter((p) => mediaEligible(p.action, p.reason));
  const entries = [...new Set(eligible.flatMap((p) => manifest.products.get(p.externalId) ?? []))].flatMap((url) => manifest.entries.get(url) ?? []);
  const { here, known } = await db.$transaction(async (tx) => ({ here: await hereMedia(tx, eligible.flatMap((p) => p.dbId ?? [])), known: await knownMedia(tx, entries) }));
  const verdicts = new Map<string, MediaVerdict>();
  const over = new Map<string, { here: HereMedia; wrote: string | undefined }>();
  for (const p of eligible) {
    // A file not stored yet is named by its Woo address: no URL here can equal it, so it always reads as a change.
    const intended = [...new Set((manifest.products.get(p.externalId) ?? []).map((url) => known.get(url) ?? `pending:${url}`))];
    const inputs = { here: (p.dbId && here.get(p.dbId)) || { images: [], media: [] }, wrote: baseline[p.externalId]?.media?.wrote };
    over.set(p.externalId, inputs);
    verdicts.set(p.externalId, mediaVerdict(intended, inputs.here, inputs.wrote));
  }
  const writing = [...verdicts].filter(([, v]) => v === "fill" || v === "replace").map(([ext]) => ext);
  const files = new Set(writing.flatMap((ext) => manifest.products.get(ext) ?? []));
  const report: WooMediaReport = {
    skipped,
    products: Object.fromEntries(MEDIA_VERDICTS.map((v) => [v, [...verdicts.values()].filter((x) => x === v).length])) as Record<MediaVerdict, number>,
    files: files.size,
    known: [...files].filter((url) => known.has(url)).length,
    toFetch: [...files].filter((url) => !known.has(url)).length,
    refused: manifest.refused.filter((r) => verdicts.has(r.externalId)),
    editedHere: [...verdicts].filter(([, v]) => v === "keep").map(([ext]) => ext),
  };
  return { manifest, verdicts, over, report };
}

/** A narrowing is exact (INV-17): an id the shop does not list stops the run, for a typo must not read as "nothing to do". */
function assertOnlyListed({ categories, products }: WooSnapshot, only: ReadonlySet<string> | null): void {
  const listed = new Set([...categories.map((c) => `category:${c.id}`), ...products.map((p) => `product:${p.id}`)]);
  const unknown = [...(only ?? [])].filter((name) => !listed.has(name));
  if (unknown.length > 0) throw new Error(`--only names what the shop does not list: ${unknown.join(", ")}. Nothing was previewed.`);
}

export type WooPreviewDeps = {
  db: Pick<PrismaClient, "migrationProject" | "$queryRaw" | "$transaction">;
  dialect: WooDialect;
  /** This shop's currency and VAT basis (`brand.policies`). */
  policy: Omit<WooPolicy, "sourcePricesIncludeVat">;
  /** Our own site, the key and, in a test, the network. The shop is the project's. */
  client: Omit<WooClientOptions, "storeUrl">;
};

/** Spec §3C's pre-flight, then §3D's preview. It reads the ledger and leaves it as it found it. */
export async function previewWooImport(args: WooImportArgs, deps: WooPreviewDeps): Promise<WooImportReport> {
  return (await readImport(args, deps)).report;
}

/** The preview, with the snapshot, the project and wc/v3's stock (null: no key) an apply goes on from. */
export async function readImport({ scope, only, sourcePricesIncludeVat, skipMedia }: WooImportArgs, { db, dialect, policy, client: options }: WooPreviewDeps): Promise<{ report: WooImportReport; snapshot: WooSnapshot; projectId: string; stock: ReadonlyMap<string, WooStock> | null; media: WooMediaPreview | null }> {
  const project = await db.migrationProject.findFirst({ orderBy: { createdAt: "desc" }, select: { id: true, sourceUrl: true } });
  if (!project) throw new Error("No migration project yet, so no shop to read: set one up with migration.project_set (sourceUrl).");
  // The constructor refuses half a key, a key over http and an address that is no shop's, with no request.
  const client = createWooClient({ ...options, storeUrl: project.sourceUrl });
  await preflightLedger(db, project.id, dialect);
  const snapshot = await client.fetchSnapshot();
  assertOnlyListed(snapshot, only);
  const { view, store, baseline } = await readViewAndLedger(db, dialect, project.id, storeOf(snapshot.storeUrl));
  const picked = (kind: WooKind, externalId: string) => (scope === "all" || SCOPE_KIND[scope] === kind) && (!only || only.has(`${kind}:${externalId}`));
  // wc/v3 is asked for the selected products a create would need stock for, counted from the facts whatever a row's verdict, and for
  // the selected simple products imported here, active or draft, whose catalog visibility alone is read, in the same requests: one active
  // here that Woo hides is reported, never unpublished, and a draft here that Woo shows is reported, never published.
  const selected = snapshot.products.filter((p) => picked("product", String(p.id))).map((p) => ({ id: p.id, type: p.type, row: { externalId: String(p.id) } }));
  const candidates = stockCandidates(selected, view, baseline.products);
  const imported = selected.filter((p) => {
    const own = view.own("product", p.row.externalId);
    return p.type === "simple" && own?.deletedAt === null && (own.status === "active" || own.status === "draft");
  });
  const stock = options.auth ? await client.stockOf([...candidates, ...imported].map((p) => p.id)) : null;
  const counted = { read: stock !== null, candidates: candidates.length, withoutExactStock: stock && withoutExactStock(candidates, view, baseline.products, stock) };
  const plan = await planWooCatalog(snapshot, view, { ...policy, sourcePricesIncludeVat }, { baseline, stock, picked });
  const media = scope === "categories" ? null : await previewMedia(db, snapshot, plan, baseline.products, skipMedia === true);
  return { report: { mode: "dry-run", store, scope, only: only && [...only], read: snapshot.meta, stock: counted, plan, media: media && media.report }, snapshot, projectId: project.id, stock, media };
}
