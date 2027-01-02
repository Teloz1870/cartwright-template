import "server-only";

import { randomUUID } from "node:crypto";
import type { Prisma } from "@/app/generated/prisma/client";
import { brand } from "@/brand.config";
import { getFeatureGateState } from "@/lib/brand";
import { prisma } from "@/lib/db";
import { withAudit, type AuditActor } from "@/lib/audit";
import { withDbRetry } from "@/lib/db-retry";
import { isTrustPageSourceSlug } from "@/lib/canonical-public-routes";
import { PUBLISHED_PAGE_WHERE, PUBLISHED_POST_WHERE, type PermalinkHolder } from "@/lib/permalinks/content";
import { readPermalinkMap } from "@/lib/permalinks/resolve-request";
import { LIVE_PRODUCT_WHERE } from "@/lib/product-visibility";
import { readRedirectStore } from "@/lib/redirects/load";
import { resolveUrlConfig } from "@/lib/urls";
import type { CheckStatus } from "./catalog";
import { migrationFetcher, type MigrationFetcher } from "./fetch";
import { crawlSitemap, sitemapKind, type SitemapCrawl } from "./sitemap";
import { currentBindings, currentMigrationProject, freezeUrlMap, recordFinishedRun, savedRedirectsHash, shopBase, type CallMeta, type FreezeOutcome } from "./store";
import { freezeMailRecords } from "./checks/dns-mail";
import type { RunBindings } from "./ready";
import {
  URL_PARITY_LIST_CAP, classifyUrl, draftByB119Detail, isOwnMissing, summarizeUrlParity, withDraftVerdict,
  type DraftVerdict, type UrlExpect, type UrlParityClass, type UrlParityResult, type UrlParityStatus, type UrlParitySummary,
} from "./checks/url";
import {
  checkPage, mergePageSummary, probeNotFound, worstOf,
  type PageCheckId, type PageCheckSummary, type PageRowStatus,
} from "./checks/page";
import {
  REDIRECT_ACTIVE_SAMPLE, REDIRECT_CHECKS, classifyRedirect, judgeLegacyShadow, judgePermalinkCollisions, judgeRedirectActive, mergeRedirectSummary, probeRedirect,
  type RedirectCheckId, type RedirectSummary,
} from "./checks/redirect";

/**
 * MIGD — what the `migration.*` tools run: the sitemap freeze and, over the
 * frozen map, `url.parity` and the page checks that build on it (`url.content`,
 * `seo.head`, `seo.product-jsonld` — ./checks/page.ts). All are bounded so one call fits in
 * one request: a fetcher past its deadline answers `inconclusive` without
 * sending (so a slow source makes the crawl incomplete, never a shorter list),
 * and a call checks at most `PARITY_CHUNK` (page checks: `PAGE_CHUNK`) URLs, `RUN_CONCURRENCY` at a
 * time, launching none after `budget − 8 s`. A run that needs more returns
 * `nextCursor` (its run id); passing it back continues the same run. Until the
 * last chunk the run reads `inconclusive` with no `finishedAt` — a run that
 * never finished is never a pass. Every call writes in ONE transaction under ONE
 * audit entry, never one per URL.
 */

/** The checks whose run spans calls: a cursor continues them, and `runCheck` dispatches them. */
export const CURSOR_CHECKS = ["url.parity", "url.content", "seo.head", "seo.product-jsonld"] as const;
/** What migration.run_checks runs: the cursor checks, and `data.counts`, `data.prices` and `data.stock` — one call, no cursor (lib/tools/migration-woo.ts). */
export const RUNNABLE_CHECKS = [...CURSOR_CHECKS, "data.counts", "data.prices", "data.stock", ...REDIRECT_CHECKS] as const;
export const PARITY_CHUNK = 120;
export const RUN_CONCURRENCY = 4;
/** One call's time budget, freeze or run — inside the REST route's and the admin chat's limits. */
export const RUN_BUDGET_MS = 45_000;
/**
 * The old site's page checks wait 8 s for the headers, then read the body
 * (up to 3 MiB, checks/page.ts) at this many ms per MiB of the cap — 12 s —
 * never past the call's deadline. Hegnsfabrikken's largest page (2.11 MiB)
 * answered its headers after 4.20 s and its whole body after 4.31 s, measured
 * 2026-11-29 from one client: one 8 s timer over both left a slower server's
 * big page inconclusive.
 */
export const SOURCE_BODY_MS_PER_MIB = 4_000;

/** Past `deadline` the call is not sent: it is `inconclusive`, like a host that does not answer. */
export function withDeadline(fetch: MigrationFetcher, deadline: number): MigrationFetcher {
  return (url, opts) =>
    Date.now() >= deadline
      ? Promise.resolve({ outcome: "inconclusive", url, status: 0, reason: "time budget spent" })
      : fetch(url, opts);
}

/**
 * Crawl the source's sitemap and freeze it. Yoast's `sitemap_index.xml` at the
 * source's base (in its subdirectory, if WordPress has one) unless `sitemapUrl`
 * names another one on the source host. A dry run returns the plan
 * however the crawl went; a real freeze is refused unless every sitemap was read.
 */
export async function freezeFromSitemap(
  actor: AuditActor,
  opts: { sitemapUrl?: string; dryRun: boolean } & CallMeta,
): Promise<{ crawl: SitemapCrawl; outcome: FreezeOutcome }> {
  const { sitemapUrl, dryRun, ...meta } = opts;
  const project = await currentMigrationProject();
  const source = new URL(project.sourceUrl);
  const root = sitemapUrl ?? `${shopBase(project.sourceUrl)}/sitemap_index.xml`;
  if (new URL(root).hostname !== source.hostname) throw new Error(`The sitemap must be on the source site (${source.hostname}).`);
  const fetch = withDeadline(migrationFetcher({ allowHosts: [source.hostname] }), Date.now() + RUN_BUDGET_MS);
  const crawl = await crawlSitemap(root, { fetch });
  if (!dryRun && !crawl.complete) {
    const bad = crawl.sitemaps.find((s) => s.status !== "ok");
    const why = crawl.capped ? `it stopped at the ${crawl.capped} cap` : `${bad?.url}: ${bad?.status}${bad?.detail ? ` (${bad.detail})` : ""}`;
    throw new Error(`The sitemap crawl is incomplete (${why}); nothing was frozen. Run with dryRun: true to see every sitemap.`);
  }
  const entries = crawl.urls.map((u) => ({ oldUrl: u.loc, kind: sitemapKind(u.sitemap), sitemap: u.sitemap, lastmod: u.lastmod ?? null, images: u.images }));
  // dns.mail's old records go into the same snapshot; a lookup that fails is noted there and never stops the freeze.
  const mail = dryRun ? null : await freezeMailRecords(project);
  const outcome = await freezeUrlMap(project.id, entries, actor, { dryRun, snapshot: { sitemap: root, sitemaps: crawl.sitemaps.length, ...(mail ? { mail } : {}) }, ...meta });
  return { crawl, outcome };
}

/** The board's line (store.ts reads `summary.detail`): set while the run has drafts by B119 (B124 a). */
export type ParityRunSummary = Omit<UrlParitySummary, "status"> & { total: number; target: string; detail?: string };
export type ParityRunOutcome = ParityRunSummary & {
  runId: string; checkId: "url.parity"; status: CheckStatus; finished: boolean; nextCursor: string | null; chunk: number;
};

const ORDER = ["fail", "inconclusive", "warn"] as const;
const asExpect = (e: string): UrlExpect => (e === "301" || e === "gone" ? e : "same");

/** This chunk's results added to the run so far: counts summed, at most 20 non-passes kept, fails first. */
function mergeSummary(prev: ParityRunSummary | null, chunk: readonly UrlParityResult[], base: { total: number; target: string }): ParityRunSummary {
  const add = summarizeUrlParity(chunk);
  const counts = { ...add.counts };
  for (const k of Object.keys(counts) as UrlParityStatus[]) counts[k] += prev?.counts[k] ?? 0;
  const classes = { ...add.classes };
  for (const [k, n] of Object.entries(prev?.classes ?? {})) classes[k as UrlParityClass] = (classes[k as UrlParityClass] ?? 0) + (n ?? 0);
  const errors = [...(prev?.firstErrors ?? []), ...add.firstErrors];
  const firstErrors = ORDER.flatMap((s) => errors.filter((r) => r.status === s)).slice(0, URL_PARITY_LIST_CAP);
  const drafts = [...(prev?.draftByB119 ?? []), ...add.draftByB119].slice(0, URL_PARITY_LIST_CAP);
  const detail = draftByB119Detail(classes["draft-by-b119"] ?? 0, drafts);
  return {
    counts, classes, processed: (prev?.processed ?? 0) + add.processed, firstErrors, draftByB119: drafts,
    total: prev?.total ?? base.total, target: base.target, ...(detail ? { detail } : {}),
  };
}

/**
 * Which of these frozen paths are products here as a draft BECAUSE Woo hides them (B119 b), read from this site's
 * products and the shop's own catalog visibility before `deadline`. The tool layer passes it: products and the shop
 * are the webshop module's. Without it, or when it cannot tell, a 404 stays missing — with the reason it gives for a
 * draft it could not check (W21-HIDDEN-URL-PARITY-b).
 */
export type ParityDeps = { draftByB119Paths?: (paths: readonly string[], deadline: number) => Promise<ReadonlyMap<string, DraftVerdict>> };


type Project = Awaited<ReturnType<typeof currentMigrationProject>>;

/** The project, frozen and with a new site to measure, and what a run made now is bound to. */
async function measurableProject(): Promise<{ project: Project; bindings: RunBindings; target: string }> {
  const project = await currentMigrationProject();
  // Snapshot, measuring config (the target) and this deploy's build: a run spans calls only while all three hold.
  const bindings = currentBindings(project);
  if (!project.frozenAt || !bindings.snapshotId) throw new Error("Freeze the old site's sitemap first (migration.freeze_sitemap).");
  if (!project.targetUrl) throw new Error("Set the new site's address first (migration.project_set with targetUrl).");
  return { project, bindings, target: new URL(project.targetUrl).origin };
}

/** A new run, or the one `cursor` names — refused unless it is this check's, unfinished, and measured what a run now would. */
async function resumeRun<S>(project: Project, checkId: string, cursor: string | undefined, bindings: RunBindings) {
  if (!cursor) return { runId: randomUUID() as string, prev: null as S | null, after: null as string | null };
  const run = await prisma.migrationCheckRun.findUnique({ where: { id: cursor } });
  const was = (run?.bindings ?? {}) as RunBindings;
  const why = !run || run.projectId !== project.id || run.checkId !== checkId || run.finishedAt ? "the run is unknown or finished"
    : was.snapshotId !== bindings.snapshotId ? "the URL map was frozen again since it started"
    : was.configHash !== bindings.configHash ? "the new site's address changed since it started"
    : was.buildSha !== bindings.buildSha ? `the site was deployed since it started (build ${was.buildSha ?? "unknown"} → ${bindings.buildSha ?? "unknown"}), so its first results measured another build`
    : was.redirectsHash !== bindings.redirectsHash ? "the saved redirects changed since it started"
    : null;
  if (why || !run) throw new Error(`That cursor cannot continue: ${why}. Run again without a cursor.`);
  return { runId: run.id, prev: run.summary as S, after: run.cursor };
}

/** `fn` over `batch`, RUN_CONCURRENCY at a time, launching none at or past `stopAt`. Every launched item finishes; the results are the first n, in order. */
async function inPool<T, R>(batch: readonly T[], stopAt: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < batch.length && Date.now() < stopAt) {
      const i = next++;
      results[i] = await fn(batch[i]);
    }
  };
  await Promise.all(Array.from({ length: RUN_CONCURRENCY }, worker));
  return results.slice(0, next);
}

/**
 * The run row (and any per-URL writes) in ONE transaction under ONE audit entry.
 * A busy database (`pnpm woo:import` holding a libSQL file's lock) is waited out
 * inside the audit, as lib/migration/store.ts does (lib/db-retry.ts): a refused
 * batch rolled back whole, so it is built afresh and run again, and the call
 * still writes one audit entry.
 */
async function saveRun(
  ctx: { actor: AuditActor; meta: CallMeta; project: Project; checkId: string; runId: string; resumed: boolean; urls: number },
  run: { status: CheckStatus; summary: object; bindings: RunBindings; cursor: string | null; finishedAt: Date | null },
  rowWrites: () => Prisma.PrismaPromise<unknown>[] = () => [],
) {
  const { actor, meta, project, checkId, runId, resumed, urls } = ctx;
  const data = { ...run, summary: run.summary as Prisma.InputJsonObject, actor };
  await withAudit({ actor, tool: "migration.run_checks", args: { projectId: project.id, checkIds: [checkId], runId, urls }, ...meta }, async () => {
    await withDbRetry(() => prisma.$transaction([
      ...rowWrites(),
      resumed
        ? prisma.migrationCheckRun.update({ where: { id: runId }, data })
        : prisma.migrationCheckRun.create({ data: { id: runId, projectId: project.id, checkId, phase: project.switchedAt ? "after" : "before", ...data } }),
    ]));
    return { runId, urls, status: run.status };
  });
}

export async function runUrlParity(actor: AuditActor, opts: { cursor?: string; budgetMs?: number } & CallMeta, deps: ParityDeps = {}): Promise<ParityRunOutcome> {
  const started = Date.now();
  const { cursor, budgetMs, ...meta } = opts;
  const { project, bindings, target } = await measurableProject();
  const { runId, prev, after } = await resumeRun<ParityRunSummary>(project, "url.parity", cursor, bindings);
  const total = prev?.total ?? (await prisma.migrationUrlMap.count({ where: { projectId: project.id } }));
  const rows = await prisma.migrationUrlMap.findMany({
    where: { projectId: project.id, ...(after ? { id: { gt: after } } : {}) },
    orderBy: { id: "asc" },
    take: PARITY_CHUNK + 1,
    select: { id: true, oldUrl: true, oldPath: true, expect: true, newPath: true },
  });
  const batch = rows.slice(0, PARITY_CHUNK);
  const budget = budgetMs ?? RUN_BUDGET_MS;
  const allowHosts = [new URL(target).hostname];
  const fetch = withDeadline(migrationFetcher({ allowHosts, timeoutMs: 8_000, maxBytes: 16 * 1024 }), started + budget);
  const measured = await inPool(batch, started + budget - 8_000, (row) =>
    classifyUrl({ oldUrl: row.oldUrl, expect: asExpect(row.expect), newPath: row.newPath }, { targetOrigin: target, fetch }));
  // B124 (a): only a row missing at its own address is asked about, and only one the deps explain leaves the fails.
  const missing = measured.flatMap((r, i) => (isOwnMissing(r) ? [batch[i].oldPath] : []));
  const drafts = missing.length > 0 && deps.draftByB119Paths ? await deps.draftByB119Paths(missing, started + budget) : new Map<string, DraftVerdict>();
  const results = measured.map((r, i) => withDraftVerdict(r, drafts.get(batch[i].oldPath)));

  const done = batch.slice(0, results.length);
  const finished = results.length === batch.length && rows.length <= PARITY_CHUNK;
  const summary = mergeSummary(prev, results, { total, target });
  const status: CheckStatus = !finished ? "inconclusive" : summary.processed === 0 ? "skip" : (ORDER.find((k) => summary.counts[k] > 0) ?? "pass");
  const now = new Date();
  const rowWrites = () => done.map((row, i) => {
    const { status: s, http, class: cls, finalUrl, hops, detail } = results[i];
    return prisma.migrationUrlMap.update({
      where: { id: row.id },
      data: { lastStatus: s, lastHttp: http, lastCheckedAt: now, lastDetail: { class: cls, finalUrl, hops, ...(detail ? { detail } : {}) } },
    });
  });
  await saveRun(
    { actor, meta, project, checkId: "url.parity", runId, resumed: !!cursor, urls: done.length },
    { status, summary, bindings, cursor: finished ? null : (done.at(-1)?.id ?? after), finishedAt: finished ? now : null },
    rowWrites,
  );
  return { runId, checkId: "url.parity", status, finished, nextCursor: finished ? null : runId, chunk: done.length, ...summary };
}

/** Rows per page-check call: each is two pages of up to 1 MB. */
export const PAGE_CHUNK = 60;
export type PageRunSummary = PageCheckSummary & {
  total: number;
  target: string;
  /** seo.product-jsonld only: the lead-only products left out so far. In `total`, not in `processed`. */
  leadOnly?: number;
};
export type PageRunOutcome = PageRunSummary & {
  runId: string; checkId: PageCheckId; status: CheckStatus; finished: boolean; nextCursor: string | null; chunk: number;
};

/** The host the new pages' canonicals must name: `settings.expectedHost`, else the source's — the domain that moves. */
export function expectedHostOf(project: { sourceUrl: string; settings: unknown }): string {
  const set = (project.settings as { expectedHost?: unknown } | null)?.expectedHost;
  return typeof set === "string" && set.trim() ? set.trim().toLowerCase() : new URL(project.sourceUrl).hostname.toLowerCase();
}

const finalUrlOf = (detail: unknown) => {
  const u = (detail as { finalUrl?: unknown } | null)?.finalUrl;
  return typeof u === "string" && u ? u : null;
};
/** The source host and its www twin: the freeze accepts both (store.ts `bareHost`). */
const withTwin = (host: string) => [host, host.startsWith("www.") ? host.slice(4) : `www.${host}`];

/** Which frozen paths are lead-only products here. The tool layer passes it: products are the webshop module's. */
export type PageCheckDeps = { leadOnlyPaths?: (paths: readonly string[]) => Promise<ReadonlySet<string>> };

/**
 * `url.content`, `seo.head` or `seo.product-jsonld` over the frozen URLs a
 * 301-or-same row expects (an expected `gone` is not a page; the last check reads
 * the product sitemap's rows only). Each reads the old page live, so none runs
 * after the DNS switch. Writes only the run: a URL's `last*` columns stay
 * url.parity's, which these checks read to find the new page.
 *
 * A lead-only product makes no offer here by design (ultraplan D3), so
 * seo.product-jsonld has nothing to hold it to: it is left out, unfetched, and
 * counted apart. A run with nothing else to compare reads `skip`, never a pass.
 */
export async function runPageCheck(
  checkId: PageCheckId,
  actor: AuditActor,
  opts: { cursor?: string; budgetMs?: number } & CallMeta,
  deps: PageCheckDeps = {},
): Promise<PageRunOutcome> {
  const started = Date.now();
  const { cursor, budgetMs, ...meta } = opts;
  const { project, bindings, target } = await measurableProject();
  if (project.switchedAt) throw new Error(`${checkId} compares each page with the live old site, which is gone since the DNS switch; it runs before the switch only.`);
  const { runId, prev, after } = await resumeRun<PageRunSummary>(project, checkId, cursor, bindings);
  const products = checkId === "seo.product-jsonld";
  const where = { projectId: project.id, expect: { not: "gone" }, ...(products ? { kind: "product" } : {}) };
  const total = prev?.total ?? (await prisma.migrationUrlMap.count({ where }));
  const rows = await prisma.migrationUrlMap.findMany({
    where: { ...where, ...(after ? { id: { gt: after } } : {}) },
    orderBy: { id: "asc" },
    take: PAGE_CHUNK + 1,
    select: { id: true, oldUrl: true, oldPath: true, lastStatus: true, lastDetail: true },
  });
  const batch = rows.slice(0, PAGE_CHUNK);
  const leadOnly = products && deps.leadOnlyPaths ? await deps.leadOnlyPaths(batch.map((row) => row.oldPath)) : new Set<string>();
  const deadline = started + (budgetMs ?? RUN_BUDGET_MS);
  const source = withDeadline(migrationFetcher({ allowHosts: withTwin(new URL(project.sourceUrl).hostname), timeoutMs: 8_000, bodyMsPerMiB: SOURCE_BODY_MS_PER_MIB, abortAt: deadline }), deadline);
  const targetFetch = withDeadline(migrationFetcher({ allowHosts: [new URL(target).hostname], timeoutMs: 8_000 }), deadline);
  const notFound = checkId === "url.content" ? await probeNotFound(targetFetch, target, randomUUID().slice(0, 8)) : null;
  const ctx = { targetOrigin: target, expectedHost: expectedHostOf(project), source, target: targetFetch, notFound, currency: brand.policies.currency };
  const results = await inPool(batch, deadline - 8_000, async (row) =>
    leadOnly.has(row.oldPath) ? null : checkPage(checkId, { oldUrl: row.oldUrl, parityStatus: row.lastStatus, finalUrl: finalUrlOf(row.lastDetail) }, ctx));

  const done = batch.slice(0, results.length);
  const finished = results.length === batch.length && rows.length <= PAGE_CHUNK;
  const compared = results.filter((r) => r !== null);
  const summary: PageRunSummary = {
    ...mergePageSummary(prev, compared), total, target,
    ...(products ? { leadOnly: (prev?.leadOnly ?? 0) + results.length - compared.length } : {}),
  };
  const status: CheckStatus = !finished ? "inconclusive" : summary.processed === 0 ? "skip"
    : worstOf((Object.keys(summary.counts) as PageRowStatus[]).filter((k) => summary.counts[k] > 0));
  await saveRun(
    { actor, meta, project, checkId, runId, resumed: !!cursor, urls: done.length },
    { status, summary, bindings, cursor: finished ? null : (done.at(-1)?.id ?? after), finishedAt: finished ? new Date() : null },
  );
  return { runId, checkId, status, finished, nextCursor: finished ? null : runId, chunk: done.length, ...summary };
}

export type RedirectRunSummary = RedirectSummary & { total: number; target: string; detail?: string };

/** A project with a new site to measure — no freeze needed, these read no frozen URL — and what a run of the saved redirects is bound to. */
async function redirectRunContext(deadline: number) {
  const project = await currentMigrationProject();
  if (!project.targetUrl) throw new Error("Set the new site's address first (migration.project_set with targetUrl).");
  const target = new URL(project.targetUrl).origin;
  const fetch = withDeadline(migrationFetcher({ allowHosts: [new URL(target).hostname], timeoutMs: 8_000, maxBytes: 16 * 1024 }), deadline);
  return { project, target, fetch, bindings: { ...currentBindings(project), redirectsHash: await savedRedirectsHash() } };
}

/**
 * `redirect.imported`, never writing a redirect, with url.parity's bounds: `PARITY_CHUNK` rows a call, a
 * cursor between calls, `inconclusive` until the last chunk. Bound to the saved rows, so one saved while
 * it runs, or after its pass, is never left unmeasured.
 */
export async function runRedirectImported(actor: AuditActor, opts: { cursor?: string; budgetMs?: number } & CallMeta) {
  const started = Date.now();
  const { cursor, budgetMs, ...meta } = opts;
  const deadline = started + (budgetMs ?? RUN_BUDGET_MS);
  const { project, target, fetch, bindings } = await redirectRunContext(deadline);
  const { runId, prev, after } = await resumeRun<RedirectRunSummary>(project, "redirect.imported", cursor, bindings);
  const total = prev?.total ?? (await prisma.redirect.count());
  const rows = await prisma.redirect.findMany({ where: after ? { id: { gt: after } } : {}, orderBy: { id: "asc" }, take: PARITY_CHUNK + 1 });
  const batch = rows.slice(0, PARITY_CHUNK);
  const results = await inPool(batch, deadline - 8_000, (row) => classifyRedirect(row, { targetOrigin: target, fetch, movingHost: expectedHostOf(project) }));
  const done = batch.slice(0, results.length);
  const finished = results.length === batch.length && rows.length <= PARITY_CHUNK;
  const merged = mergeRedirectSummary(prev, results);
  const empty = finished && merged.processed === 0;
  const summary: RedirectRunSummary = { ...merged, total, target, ...(empty ? { detail: "No redirect is saved on this site, so nothing was measured." } : {}) };
  const status: CheckStatus = !finished ? "inconclusive" : empty ? "skip" : summary.counts.fail > 0 ? "fail" : summary.counts.inconclusive > 0 ? "inconclusive" : "pass";
  await saveRun(
    { actor, meta, project, checkId: "redirect.imported", runId, resumed: !!cursor, urls: done.length },
    { status, summary, bindings, cursor: finished ? null : (done.at(-1)?.id ?? after), finishedAt: finished ? new Date() : null },
  );
  return { runId, checkId: "redirect.imported" as const, status, finished, nextCursor: finished ? null : runId, chunk: done.length, ...summary };
}

/** `redirect.active`: the saved rows against the store this deploy's proxy reads and a bounded sample of the site's own answers, in one call. */
export async function runRedirectActive(actor: AuditActor, opts: { budgetMs?: number } & CallMeta) {
  const startedAt = new Date();
  const { budgetMs, ...meta } = opts;
  const deadline = startedAt.getTime() + (budgetMs ?? RUN_BUDGET_MS);
  const { project, target, fetch, bindings } = await redirectRunContext(deadline);
  const saved = await prisma.redirect.findMany({ orderBy: { id: "asc" }, select: { fromPath: true, toPath: true, statusCode: true } });
  const { store, map } = await readRedirectStore();
  const step = Math.ceil(saved.length / REDIRECT_ACTIVE_SAMPLE) || 1;
  const sample = saved.filter((_, i) => i % step === 0);
  const probes = await inPool(sample, deadline - 8_000, (row) => probeRedirect(row, { targetOrigin: target, fetch }));
  const summary = judgeRedirectActive({ saved, store, served: map, probes, sample: sample.length });
  const runId = await recordFinishedRun(project, { checkId: "redirect.active", status: summary.status, summary, bindings, startedAt }, actor, meta);
  return { runId, checkId: "redirect.active" as const, finished: true as const, nextCursor: null, ...summary };
}

/** `redirect.legacy-shadow`: the frozen paths against the engine's legacy slugs, in one call and with no fetch. */
export async function runRedirectShadow(actor: AuditActor, meta: CallMeta) {
  const startedAt = new Date();
  const project = await currentMigrationProject();
  const rows = await prisma.migrationUrlMap.findMany({ where: { projectId: project.id }, select: { oldPath: true } });
  const permalinks = resolveUrlConfig().permalinks ? await readPermalinkMap() : null;
  const summary = judgeLegacyShadow({ paths: rows.map((r) => r.oldPath), permalinks });
  const runId = await recordFinishedRun(project, { checkId: "redirect.legacy-shadow", status: summary.status, summary, bindings: currentBindings(project), startedAt }, actor, meta);
  return { runId, checkId: "redirect.legacy-shadow" as const, finished: true as const, nextCursor: null, ...summary };
}

/** A database from before schema batch B has no `Page.permalink` or `Post.permalink`: that table then stores none. */
const noPermalinkColumn = (table: "Page" | "Post") => (e: unknown): [] => {
  const message = String(e instanceof Error ? e.message : e);
  if (new RegExp(`no such column[^\\n]*permalink|${table}\\.permalink[^\\n]*does not exist`, "i").test(message)) return [];
  throw e;
};

/**
 * Every stored permalink of an entry the site can serve, read with the filters the proxy's map
 * uses (lib/permalinks/resolve-request.ts `readPermalinkMap`): a live product, any category, a
 * published page that is not a trust alias, and a published post only with the blog on (the map
 * serves none without it, and `/blog/<slug>` is a 404). A failed read throws.
 */
async function readPermalinkHolders(blog: boolean): Promise<PermalinkHolder[]> {
  const select = { slug: true, permalink: true } as const;
  const orderBy = { slug: "asc" } as const;
  const [products, categories, pages, posts] = await Promise.all([
    prisma.product.findMany({ where: { permalink: { not: null }, ...LIVE_PRODUCT_WHERE }, select, orderBy }),
    prisma.category.findMany({ where: { permalink: { not: null } }, select, orderBy }),
    prisma.page.findMany({ where: { permalink: { not: null }, ...PUBLISHED_PAGE_WHERE }, select, orderBy }).catch(noPermalinkColumn("Page")),
    blog ? prisma.post.findMany({ where: { permalink: { not: null }, ...PUBLISHED_POST_WHERE }, select, orderBy }).catch(noPermalinkColumn("Post")) : [],
  ]);
  return [
    ...products.map((row) => ({ table: "product" as const, ...row })),
    ...categories.map((row) => ({ table: "category" as const, ...row })),
    ...pages.filter((row) => !isTrustPageSourceSlug(row.slug)).map((row) => ({ table: "page" as const, ...row })),
    ...posts.map((row) => ({ table: "post" as const, ...row })),
  ];
}

/** `redirect.permalink-collision`: the stored permalinks against each other, in one call and with no fetch. */
export async function runPermalinkCollision(actor: AuditActor, meta: CallMeta) {
  const startedAt = new Date();
  const project = await currentMigrationProject();
  const { features } = await getFeatureGateState();
  // `blog` is a runtime flag: the merged view, as /blog/<slug> reads it (plugins/blog/pages/BlogPostPage.tsx).
  const holders = await readPermalinkHolders(Boolean(features.blog));
  const summary = judgePermalinkCollisions({ holders, permalinkBranch: resolveUrlConfig().permalinks });
  const runId = await recordFinishedRun(project, { checkId: "redirect.permalink-collision", status: summary.status, summary, bindings: currentBindings(project), startedAt }, actor, meta);
  return { runId, checkId: "redirect.permalink-collision" as const, finished: true as const, nextCursor: null, ...summary };
}

/** One redirect check per call. Only `redirect.imported` spans calls; the tool refuses a cursor for the others. */
export function runRedirectCheck(checkId: RedirectCheckId, actor: AuditActor, { cursor, ...meta }: { cursor?: string } & CallMeta) {
  if (checkId === "redirect.imported") return runRedirectImported(actor, { cursor, ...meta });
  if (checkId === "redirect.active") return runRedirectActive(actor, meta);
  return checkId === "redirect.legacy-shadow" ? runRedirectShadow(actor, meta) : runPermalinkCollision(actor, meta);
}

export type RunnableCheck = (typeof RUNNABLE_CHECKS)[number];
export type CursorCheck = (typeof CURSOR_CHECKS)[number];

/**
 * One check per call, of the cursor checks (`data.counts` is dispatched before
 * this). With only a cursor, the check is the one that run measures; a cursor
 * naming any other run falls to url.parity, whose resume refuses it.
 */
export async function runCheck(checkId: CursorCheck | undefined, actor: AuditActor, opts: { cursor?: string; budgetMs?: number } & CallMeta, deps: PageCheckDeps & ParityDeps = {}) {
  const resumed = !checkId && opts.cursor
    ? (await prisma.migrationCheckRun.findUnique({ where: { id: opts.cursor }, select: { checkId: true } }))?.checkId
    : undefined;
  // redirect.imported spans calls too: the tool dispatches it by name (runRedirectCheck), and a bare cursor lands here.
  if (resumed === "redirect.imported") return runRedirectImported(actor, opts);
  const id = checkId ?? CURSOR_CHECKS.find((c) => c === resumed) ?? "url.parity";
  return id === "url.parity" ? runUrlParity(actor, opts, deps) : runPageCheck(id, actor, opts, deps);
}
