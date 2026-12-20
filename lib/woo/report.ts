import type { WooKind } from "@/lib/woo/groups";
import { ACTIONS, type WooAction, type WooPlanItem } from "@/lib/woo/plan";
import type { WooImportReport } from "@/lib/woo/run-import";

/**
 * W21-live-2 — a run's report as text (spec 2026-10-25, §3F): the counts per
 * verdict, then the first rows, those to act on first. Pure; `--json` prints
 * the report itself, with every row.
 */

export const REPORT_ROW_CAP = 50;
/** A skip after an update: every variable product is one until schema batch B, and a row to act on must not fall past the cap behind them. */
const ROW_ORDER: readonly WooAction[] = ["conflict", "orphan", "blocked", "update", "skip", "create", "unchanged"];

/** One line per row: a shop's sku or permalink can hold a line break or a terminal escape. */
const oneLine = (text: string) => text.replace(/\p{Cc}+/gu, " ");
const rowsOf = (n: number) => `${n} ${n === 1 ? "row" : "rows"}`;

function rowLine(kind: WooKind, { action, externalId, slug, reason, groups }: WooPlanItem): string {
  const detail = reason ?? groups?.join(", ");
  return `  ${oneLine(`${action.padEnd(9)} ${kind} ${externalId}${slug ? ` ${slug}` : ""}${detail ? `: ${detail}` : ""}`)}`;
}

const CACHE = { all: "revalidated", partial: "partly revalidated", none: "not revalidated, every path failed", unavailable: "not revalidated, a script runs outside Next.js" } as const;

/** What an apply did, row by row where it did not write: what its own transaction decided. */
function applied({ apply }: WooImportReport): string[] {
  if (!apply) return [];
  const { counts, stopped, postconditions, editedAfterCommit, cache, paths, rows } = apply;
  const odd = rows.filter((r) => r.outcome !== "written" && r.outcome !== "refreshed");
  const edited = editedAfterCommit.length;
  return [
    `applied: ${Object.entries(counts).map(([outcome, n]) => `${outcome} ${n}`).join(", ")}`,
    ...(stopped ? [`stopped: ${oneLine(stopped)}`] : []),
    postconditions.ok ? "postconditions: ok" : `postconditions: FAILED, ${oneLine(postconditions.failures.join("; "))}`,
    ...(edited > 0 ? [`edited here after their chunk committed, and kept (the next run reads them as edits made here): ${rowsOf(edited)}, ${editedAfterCommit.slice(0, REPORT_ROW_CAP).join(", ")}${edited > REPORT_ROW_CAP ? " and more (--json lists them)" : ""}`] : []),
    `cache: ${paths.length} ${paths.length === 1 ? "page" : "pages"} ${CACHE[cache]}`,
    ...odd.slice(0, REPORT_ROW_CAP).map((r) => `  ${oneLine(`${r.outcome} ${r.kind} ${r.externalId}${r.action ? ` (${r.action})` : ""}${r.reason ? `: ${r.reason}` : ""}${r.refreshed ? `; baseline refreshed: ${r.refreshed.join(", ")}` : ""}`)}`),
    ...(odd.length > REPORT_ROW_CAP ? [`  ${odd.length - REPORT_ROW_CAP} more (--json lists them)`] : []),
  ];
}

/** W21-live-3c: what the run does with the products' images, and, after an apply, what it stored. */
function mediaLines({ media }: WooImportReport): string[] {
  if (!media) return [];
  const { products: p, files, known, toFetch, refused, editedHere, stored, skipped } = media;
  const reasons = [...new Set(refused.map((r) => r.reason))].map((reason) => `${refused.filter((r) => r.reason === reason).length} ${reason}`);
  const failed = stored?.refused ?? [];
  return [
    `images: ${skipped ? "not written (--skip-media), a later run fills them; " : ""}products fill ${p.fill}, replace ${p.replace}, keep ${p.keep}, none ${p.none}; files ${files} (stored here already ${known}, to fetch ${toFetch}); refused ${refused.length}${reasons.length ? ` (${reasons.join(", ")}; --json lists them)` : ""}`,
    ...(editedHere.length > 0 ? [`images changed here, and kept (mediaEditedHere): ${editedHere.length} ${editedHere.length === 1 ? "product" : "products"}, ${editedHere.slice(0, REPORT_ROW_CAP).join(", ")}${editedHere.length > REPORT_ROW_CAP ? " and more (--json lists them)" : ""}`] : []),
    ...(stored ? [oneLine(`images stored: fetched ${stored.fetched}, uploaded ${stored.uploaded}, ${stored.bytes} bytes; refused ${failed.length}${failed.length ? `, ${failed.slice(0, REPORT_ROW_CAP).map((r) => `${r.sourceUrl} (${r.reason})`).join(", ")}` : ""}`)] : []),
  ];
}

export function formatReport(report: WooImportReport): string {
  const { store, scope, only, read, stock, plan } = report;
  const tally = (counts: Record<WooAction, number>) => ACTIONS.map((action) => `${action} ${counts[action]}`).join(", ");
  const list = (name: "categories" | "products" | "variations") => `${read[name].fetched} of ${read[name].total ?? "?"} ${name}${read[name].complete ? "" : " (incomplete, so nothing of them is called gone)"}`;
  const rows = [...plan.categories.map((item) => ({ kind: "category" as const, item })), ...plan.products.map((item) => ({ kind: "product" as const, item }))];
  const shown = [...rows].sort((a, b) => ROW_ORDER.indexOf(a.item.action) - ROW_ORDER.indexOf(b.item.action)).slice(0, REPORT_ROW_CAP);
  const refreshed = rows.filter(({ item }) => item.refresh).length;
  const codes = [...new Set(plan.warnings.map((w) => w.code))].map((code) => `${plan.warnings.filter((w) => w.code === code).length} ${code}`);
  // B123 (a): named on every run while it lasts, as a product that never goes on sale says nothing by itself.
  const drafts = plan.warnings.filter((w) => w.code === "visibleInSource").map((w) => w.externalId);
  const draftLine = `shown in Woo and a draft here, so not sold here: ${drafts.length} ${drafts.length === 1 ? "product" : "products"}, ${drafts.slice(0, REPORT_ROW_CAP).join(", ")}${drafts.length > REPORT_ROW_CAP ? " and more (--json lists them)" : ""}; publish each here that should be sold, as an import never changes a status here`;
  return [
    `${report.apply ? `APPLY, ${scope === "all" ? "categories, then products" : `${scope} only`}; the counts below are the preview it decided from` : "DRY RUN, nothing written"} · ${store} · scope ${scope}${only ? ` · only ${only.join(",")}` : ""}`,
    `read: ${list("categories")}, ${list("products")}, ${list("variations")}`,
    `categories: ${tally(plan.counts.categories)}`,
    `products: ${tally(plan.counts.products)}`,
    `variations: ${plan.variations.attached} attached (not imported until schema batch B), ${plan.variations.orphans.length} orphaned`,
    stock.read
      ? `stock: read for new products, ${stock.candidates}; without an exact count, ${stock.withoutExactStock}`
      : `stock: not read, there is no wc/v3 key (WOO_AUTH_USER, WOO_AUTH_PASS); new products not checked for an exact count, ${stock.candidates}`,
    ...mediaLines(report),
    ...(refreshed > 0 ? [`baseline: a run records what ${rowsOf(refreshed)} agree on with the source, with no catalogue write`] : []),
    ...shown.map(({ kind, item }) => rowLine(kind, item)),
    ...(rows.length > shown.length ? [`  ${rows.length - shown.length} more (--json lists them)`] : []),
    ...plan.snapshotWarnings.map((warning) => `! ${oneLine(warning)}`),
    ...(plan.missingInSource.length > 0 ? [`gone from the source, and left as they are: ${rowsOf(plan.missingInSource.length)} (--json lists them)`] : []),
    ...(drafts.length > 0 ? [oneLine(draftLine)] : []),
    ...(codes.length > 0 ? [`warnings: ${codes.join(", ")} (--json lists them)`] : []),
    ...applied(report),
  ].join("\n");
}
