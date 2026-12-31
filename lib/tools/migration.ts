import "server-only";

import { z } from "zod";
import { defineTool, type ToolCtx } from "@/lib/tools/types";
import { getFeatureGateState } from "@/lib/brand";
import { parseAndValidateUrl } from "@/lib/import/safe-fetch";
import { CHECK_CATALOG } from "@/lib/migration/catalog";
import { dataCountsSummarySchema } from "@/lib/migration/checks/data";
import { dataPricesSummarySchema } from "@/lib/migration/checks/data-prices";
import { dataStockSummarySchema } from "@/lib/migration/checks/data-stock";
import { REDIRECT_ACTIVE_SAMPLE, REDIRECT_CHECKS, legacyShadowSummarySchema, permalinkCollisionSummarySchema, redirectActiveSummarySchema, type RedirectCheckId } from "@/lib/migration/checks/redirect";
import { bindingsFor, isFreshPass, readyForDns } from "@/lib/migration/ready";
import { attestCheck, hasQueryOrFragment, loadMigrationBoard, setMailSender, setMigrationProject } from "@/lib/migration/store";
import { freezeFromSitemap, PAGE_CHUNK, PARITY_CHUNK, RUNNABLE_CHECKS, runCheck, runRedirectCheck } from "@/lib/migration/runner";
import { DNS_CHECKS, runDnsCheck, type DnsCheckId } from "@/lib/migration/checks/dns";
import { PAGE_CHECKS } from "@/lib/migration/checks/page";
import { runMailDnsCheck } from "@/lib/migration/checks/dns-mail";
import { DNS_NAME } from "@/lib/migration/mail-sender";

/**
 * migration.* — the agent side of /admin/migration (MIGD-3), over the same
 * lib/migration modules the board reads. No new scopes: setting up, freezing
 * and signing off are site-level writes (`settings:write`, plan-first confirm;
 * a freeze's `dryRun: true` is the preview and needs none), reading the board
 * and running a check are `settings:read` — a run sends GETs only, to the
 * owner-set hosts, and writes nothing but its own measurement rows.
 *
 * Behind the RUNTIME flag `migrationDashboard`, read fail-closed like
 * sitepack.*: off (or unreadable) ⇒ every handler refuses before any Migration*
 * read. Never in the shopper's allowlist (lib/ai/client.ts).
 */

export async function openMigrationGate(): Promise<void> {
  const { available, features } = await getFeatureGateState();
  if (!available) throw new Error("The migration dashboard is unavailable: the site's feature flags could not be read (database unreachable). Try again shortly.");
  if (!features.migrationDashboard) throw new Error("Migration dashboard is disabled. Enable 'migrationDashboard' (/admin/features) first.");
}

const meta = (ctx: ToolCtx) => ({ requestId: ctx.requestId, ip: ctx.ip, userAgent: ctx.userAgent });
const isPublicUrl = (s: string) => {
  try {
    const u = parseAndValidateUrl(s);
    return !u.username && !u.password;
  } catch {
    return false;
  }
};
const siteUrl = z.string().refine(isPublicUrl, "must be an absolute http(s) URL of a public host, without credentials");
const sourceSite = siteUrl.refine((s) => !hasQueryOrFragment(s), "must be the shop's address without a query (?) or fragment (#)");
const confirmed = z.literal(true, { error: "Requires confirm: true" });
const count = z.number().int().nonnegative();
const iso = (d: Date | null) => d?.toISOString() ?? null;
const dnsName = z.string().trim().toLowerCase().max(253).regex(DNS_NAME, "must be a DNS name");
const mailSender = z.object({ dkimSelectors: z.array(dnsName).min(1).max(10).optional(), spfInclude: dnsName.optional(), spfSubdomain: z.union([z.literal(""), dnsName]).optional() }).strict()
  .refine((m) => Object.keys(m).length > 0, { message: "Give dkimSelectors, spfInclude or spfSubdomain." });

export const projectSetTool = defineTool({
  name: "migration.project_set",
  description:
    "Set up the site's migration project, or change its addresses: sourceUrl = the old WordPress/WooCommerce site, targetUrl = the new site the checks measure (null clears it). sourceUrl is stored as its origin and path, trailing slash dropped — a WordPress installed in a subdirectory keeps it (https://example.com/shop/ is read at /shop/wp-json/ and /shop/sitemap_index.xml) — and refused with a query or fragment. Give the address WordPress is installed at, not a page: for a shop in the root, the bare domain, never its shop page (/shop/, /butik/); targetUrl is stored as an origin. Give the canonical host (www or not) the old sitemap lists. A new source drops the frozen URL map — freeze again. mailSender = what dns.mail asks of the new sender, where it is not Resend's default: dkimSelectors (default [\"resend\"]; the list replaces it, so keep the new sender's, and add the old sender's before the freeze so losing them shows), spfInclude (default amazonses.com) and spfSubdomain, the Return-Path host's label (default send; \"\" = the domain itself). A change drops dns.mail's runs and sign-off. Requires confirm: true.",
  scope: "settings:write",
  gate: { flags: ["migrationDashboard"] },
  input: z
    .object({ sourceUrl: sourceSite.optional(), targetUrl: siteUrl.nullable().optional(), mailSender: mailSender.optional(), confirm: confirmed })
    .refine((d) => d.sourceUrl !== undefined || d.targetUrl !== undefined || d.mailSender !== undefined, { message: "Give sourceUrl, targetUrl or both, or mailSender." }),
  output: z.object({ id: z.string(), sourceUrl: z.string(), targetUrl: z.string().nullable(), created: z.boolean(), freezeReset: z.boolean() }).strict(),
  examples: [{ name: "Set up a migration", body: { sourceUrl: "https://old-shop.example", targetUrl: "https://new-shop.example", confirm: true } }, { name: "Name another mail sender", body: { mailSender: { dkimSelectors: ["s1", "s2"], spfInclude: "sendgrid.net", spfSubdomain: "" }, confirm: true } }],
  handler: async (args, ctx) => {
    await openMigrationGate();
    const addresses = { sourceUrl: args.sourceUrl, targetUrl: args.targetUrl };
    if (!args.mailSender) return setMigrationProject(addresses, ctx.actor, meta(ctx));
    const set = args.sourceUrl !== undefined || args.targetUrl !== undefined ? await setMigrationProject(addresses, ctx.actor, meta(ctx)) : null;
    const mail = await setMailSender(args.mailSender, ctx.actor, meta(ctx));
    return set ?? mail;
  },
});

const freezeError = z.object({ oldUrl: z.string(), reason: z.string() }).strict();
export const freezeSitemapTool = defineTool({
  name: "migration.freeze_sitemap",
  description:
    "Freeze the old site's URL list from its sitemap (Yoast's /sitemap_index.xml unless sitemapUrl names another on the source host) — the list url.parity checks. dryRun:true crawls and returns the plan without writing. confirm:true replaces the frozen map in one transaction, and is refused unless every sitemap was read; at most 20,000 URLs. It also keeps a copy of the domain's SPF, DKIM, DMARC and MX for dns.mail, so freeze before the domain's DNS changes.",
  scope: "settings:write",
  gate: { flags: ["migrationDashboard"] },
  input: z
    .object({ sitemapUrl: z.url({ protocol: /^https?$/ }).optional(), dryRun: z.boolean().optional(), confirm: z.boolean().optional() })
    .refine((d) => d.dryRun === true || d.confirm === true, { message: "Requires confirm: true to freeze (or dryRun: true to preview)." }),
  output: z.discriminatedUnion("dryRun", [
    z.object({
      dryRun: z.literal(true),
      complete: z.boolean(),
      capped: z.union([z.literal(false), z.enum(["urls", "sitemaps"])]),
      sitemaps: z.array(z.object({ url: z.string(), status: z.string(), kind: z.string().optional(), count: count.optional(), detail: z.string().optional() }).strict()),
      foreign: count,
      replaces: count,
      summary: z.object({ entries: count, valid: count, invalid: count, duplicates: count, byKind: z.record(z.string(), count) }).strict(),
      sample: z.array(z.object({ oldPath: z.string(), kind: z.string() }).strict()),
      errors: z.array(freezeError),
    }).strict(),
    z.object({ dryRun: z.literal(false), frozen: count, skipped: count, snapshotId: z.string().nullable(), errors: z.array(freezeError) }).strict(),
  ]),
  examples: [{ name: "Preview the freeze", body: { dryRun: true } }, { name: "Freeze", body: { confirm: true } }],
  handler: async (args, ctx) => {
    await openMigrationGate();
    const { crawl, outcome } = await freezeFromSitemap(ctx.actor, { sitemapUrl: args.sitemapUrl, dryRun: args.dryRun === true, ...meta(ctx) });
    if (!outcome.dryRun) return { ...outcome, errors: outcome.errors.slice(0, 50) };
    const { complete, capped, sitemaps, foreign } = crawl;
    const sample = outcome.rows.slice(0, 20).map((r) => ({ oldPath: r.oldPath, kind: r.kind }));
    return { dryRun: true as const, complete, capped, sitemaps: sitemaps.slice(0, 50), foreign: foreign.count, replaces: outcome.replaces, summary: outcome.summary, sample, errors: outcome.errors.slice(0, 50) };
  },
});

const statusEnum = z.enum(["pass", "warn", "fail", "skip", "inconclusive"]);
const parityRow = z.object({
  oldUrl: z.string(), targetUrl: z.string(), finalUrl: z.string(), variant: z.boolean(),
  expect: z.enum(["same", "301", "gone"]),
  class: z.enum(["same", "same-modulo-slash", "redirect", "chain", "missing", "gone", "error", "inconclusive", "draft-by-b119"]),
  status: z.enum(["pass", "warn", "fail", "inconclusive", "skip"]),
  http: z.number().int(),
  hops: z.array(z.object({ url: z.string(), status: z.number().int() }).strict()),
  detail: z.string().optional(),
}).strict();

/**
 * Every check with a runner: the ones lib/migration/runner.ts lists (the cursor checks url.parity,
 * url.content, seo.head and seo.product-jsonld, and data.counts, data.prices and data.stock, run through the commerce seam) and the DNS pair
 * (lib/migration/checks/dns.ts), with dns.mail (./dns-mail.ts). One check per call; data.counts, data.prices, data.stock and
 * the DNS checks finish in one call, so they take no cursor. Of the redirect checks only
 * redirect.imported spans calls.
 */
const RUNNABLE = [...RUNNABLE_CHECKS, ...DNS_CHECKS, "dns.mail"] as const;
const isDnsCheck = (id: string | undefined): id is DnsCheckId => (DNS_CHECKS as readonly string[]).includes(id ?? "");
const isRedirectCheck = (id: string | undefined): id is RedirectCheckId => (REDIRECT_CHECKS as readonly string[]).includes(id ?? "");
/** The redirect checks that finish in one call. */
const ONE_CALL_REDIRECT: readonly string[] = REDIRECT_CHECKS.filter((id) => id !== "redirect.imported");
const redirectRow = z.object({
  fromPath: z.string(), toPath: z.string(), saved: z.number().int(), finalUrl: z.string(), http: z.number().int(), detail: z.string().optional(),
  class: z.enum(["landed", "wrong-status", "wrong-target", "chain", "loop", "bad-landing", "error", "external", "inconclusive"]),
  status: z.enum(["pass", "fail", "inconclusive"]),
  hops: z.array(z.object({ url: z.string(), status: z.number().int() }).strict()),
}).strict();
const mailRow = z.object({ record: z.enum(["from", "freeze", "spf", "dkim", "dmarc", "mx"]), name: z.string(), status: statusEnum, values: z.array(z.string()), detail: z.string().optional() }).strict();
const dnsHostRow = z.object({
  host: z.string(), status: z.enum(["pass", "warn", "fail", "skip", "inconclusive", "absent"]),
  cname: z.array(z.string()), addresses: z.array(z.string()), ttl: count.nullable(), detail: z.string().optional(),
}).strict();

const runHead = { runId: z.string(), status: statusEnum, finished: z.boolean(), nextCursor: z.string().nullable(), chunk: count, processed: count, total: count, target: z.string() };
const findingValue = z.union([z.string(), z.number()]).nullable().optional();
const pageRow = z.object({
  oldUrl: z.string(), newUrl: z.string(), status: statusEnum, detail: z.string().optional(),
  findings: z.array(z.object({ field: z.string(), status: z.enum(["warn", "fail", "inconclusive"]), old: findingValue, new: findingValue, detail: z.string().optional() }).strict()),
}).strict();

export const runChecksTool = defineTool({
  name: "migration.run_checks",
  description: `Run ONE migration check that has a runner. url.parity (the default): every frozen old path requested on targetUrl, redirects followed by hand, at most ${PARITY_CHUNK} URLs a call; a 404 at the old address itself (a trailing slash aside, on a row that expects the page to stay) whose product, matched by its permalink whatever the frozen URL's query, was imported here as a draft because the shop's wc/v3 catalog_visibility hides it (read with the WOO_AUTH_* key) is class draft-by-b119, status skip, listed in draftByB119 and named in detail, never counted as missing — a 404 behind a redirect elsewhere, any other draft, or one the shop cannot be asked about, stays missing — the last with its reason in detail (no key, refused, read failed). url.content, seo.head and seo.product-jsonld: for each URL url.parity found on the new site, the old page (live, so before the DNS switch only) against the new one — url.content: soft 404, h1, JSON-LD sku, tables/paragraphs/links/images inside <main>, where a paragraph, link or image a page repeats (a tab and an accordion with the same text) counts once; seo.head: title, meta description, canonical on the expected host, noindex by meta tag or X-Robots-Tag, og:image; seo.product-jsonld, over the frozen product URLs only: the Product in each page's JSON-LD, its sku, price in integer minor units (a variable product's lowest), priceCurrency, availability and image count, never an image's URL; a product marked lead-only here is left out and counted apart, a variant URL or an old page with no Product is skip — at most ${PAGE_CHUNK} URLs a call. A call to any of these four takes about 45 seconds; while finished is false, call again with cursor = nextCursor to continue the same run. data.counts (checkIds: ["data.counts"], no cursor, a webshop site only): the source WooCommerce shop's categories and products (its Store API, GETs only) against the rows imported here, in one call — pass when every one is imported and none is extra, warn when every difference is on the skip list (a variable product until the variant import ships, a grouped product, which is never imported itself, or a row the import plan holds back as a conflict, orphan or blocked, with its reason), fail on an unexplained difference, inconclusive when the shop cannot be read whole in about 45 seconds; it returns the first 50 differing ids. data.prices (checkIds: ["data.prices"], no cursor, a webshop site only): each product imported here against the shop's price as the importer maps it, to the øre, on the tax basis stated on the last migration.woo_plan — fail on any difference in price, or on a before-price (compareAtDkk) here that the shop does not show; warn on a sale whose before-price is not imported yet; inconclusive while that tax basis is unstated or differs from this shop's, when a price the import holds back cannot be compared, or when the shop cannot be read whole; it returns the first 50 differences. data.stock (checkIds: ["data.stock"], no cursor, a webshop site only): each product imported here against the stock policy the importer plans from the shop's wc/v3 stock facts (manage_stock, backorders, stock_status; read with the key in WOO_AUTH_USER and WOO_AUTH_PASS, GETs only) — fail when its stockPolicy is not that one, or when a tracked or backorder product's stock is not the shop's exact count; untracked and unavailable need no count; warn when the shop counts below 0 and the import stored 0; inconclusive without the key, when the shop refuses it or cannot be read whole, or when the import refuses a product's stock facts; it returns the first 50 differences. dns.web: what the domain that moves (settings.expectedHost, else the source's host) and its www twin resolve to, held against the new site's host and addresses — before the signed-off switch a difference is information (skip), after it a fail; when the new site is a *.vercel.app alias, a CNAME to Vercel's edge or its documented apex A passes and any other difference after the switch is inconclusive, since Vercel serves a custom domain from other addresses than the alias. dns.ttl: the zone's own TTL for those records, warn above 300 s (before the switch only). dns.mail: the sending domain (brand.emails.from's) in live DNS against the old records the last freeze kept: on the sender's Return-Path host (by default Resend's send.<domain>) exactly one SPF record with the sender's include (default amazonses.com), at most 10 lookups, two records fail; each DKIM selector (settings.dkimSelectors, default resend); DMARC (p=none warns, none fails); MX present and unchanged; a frozen record that is gone fails by name; no frozen copy or a failed lookup is inconclusive. It sends no mail. status is the worse of that reading (dnsStatus) and the owner's sign-off on a test delivery and its spam score (signOff; migration.attest), so DNS alone is never a pass. data.counts, data.prices, data.stock and the DNS checks finish in one call and take no cursor. Sends GETs to the project's hosts and DNS queries, nothing else; writes the run, and for url.parity each URL's last result.`,
  scope: "settings:read",
  gate: { flags: ["migrationDashboard"] },
  input: z
    .object({
      checkIds: z.array(z.enum(RUNNABLE)).min(1).max(1, "One check per call.").optional()
        .describe(`The check to run. redirect.imported: each saved redirect's source requested on targetUrl, redirects followed by hand: pass when it answers its saved status exactly once, to its saved target, and then 200; fail on a chain, a loop, a wrong status, a wrong target or a target that does not answer 200; inconclusive on a target on another site, or on another scheme than the new site's; at most ${PARITY_CHUNK} a call, with a cursor like url.parity. redirect.active: the saved redirects against what the site serves (the Redis map with UPSTASH_* set, else the Redirect table, and the new site's own first answer for a sample of ${REDIRECT_ACTIVE_SAMPLE}): a row that fails either is state saved-not-active, a warn, named; a store it cannot read, with no such row, is inconclusive. redirect.legacy-shadow: the frozen paths against the engine's legacy slugs, no request sent: fail when a path is answered by one, unless a stored permalink answers first. redirect.permalink-collision: the stored permalinks of every entry the site can serve (live products, categories, published pages except the trust aliases, published posts with the blog on) against each other, no request sent: fail when two entries store one address, naming the one the proxy serves there (a product, then a category, then a page, then a post) and the ones that lose it; skip when none stores a permalink. No redirects, or no frozen path, is skip, except redirect.active with a store it cannot read. None of them writes a redirect.`),
      cursor: z.string().min(1).max(64).optional(),
    })
    .refine((d) => !(d.cursor && ONE_CALL_REDIRECT.includes(d.checkIds?.[0] ?? "")), { message: "This redirect check finishes in one call; it takes no cursor." })
    .refine((d) => !(d.cursor && (isDnsCheck(d.checkIds?.[0]) || d.checkIds?.[0] === "dns.mail")), { message: "A DNS check finishes in one call; it takes no cursor." }),
  output: z.discriminatedUnion("checkId", [
    z.object({
      ...runHead, checkId: z.literal("url.parity"),
      counts: z.object({ pass: count, warn: count, fail: count, inconclusive: count, skip: count }).strict(),
      classes: z.record(z.string(), count),
      firstErrors: z.array(parityRow),
      draftByB119: z.array(parityRow),
      detail: z.string().optional(),
    }).strict(),
    z.object({
      ...runHead, checkId: z.enum(PAGE_CHECKS),
      counts: z.object({ pass: count, warn: count, fail: count, skip: count, inconclusive: count }).strict(),
      fields: z.record(z.string(), count),
      firstErrors: z.array(pageRow),
      leadOnly: count.optional(),
    }).strict(),
    dataCountsSummarySchema.extend({ runId: z.string(), checkId: z.literal("data.counts"), finished: z.literal(true), nextCursor: z.null() }).strict(),
    dataPricesSummarySchema.extend({ runId: z.string(), checkId: z.literal("data.prices"), finished: z.literal(true), nextCursor: z.null() }).strict(),
    dataStockSummarySchema.extend({ runId: z.string(), checkId: z.literal("data.stock"), finished: z.literal(true), nextCursor: z.null() }).strict(),
    z.object({
      runId: z.string(), checkId: z.enum(DNS_CHECKS), status: statusEnum, finished: z.literal(true), nextCursor: z.null(),
      phase: z.enum(["before", "after"]), domain: z.string(), hosts: z.array(dnsHostRow),
      target: z.object({ hosts: z.array(z.string()), addresses: z.array(z.string()) }).strict().optional(),
      nameservers: z.array(z.string()).optional(), detail: z.string().optional(),
    }).strict(),
    z.object({
      runId: z.string(), checkId: z.literal("dns.mail"), status: statusEnum, dnsStatus: statusEnum, signOff: z.enum(["missing", "stale", "pass", "warn", "fail"]), finished: z.literal(true), nextCursor: z.null(),
      phase: z.enum(["before", "after"]), domain: z.string(), senderDomain: z.string(), spfHost: z.string(), frozenAt: z.string().nullable(), rows: z.array(mailRow), detail: z.string().optional(),
    }).strict(),
    z.object({
      ...runHead, checkId: z.literal("redirect.imported"), detail: z.string().optional(),
      counts: z.object({ pass: count, fail: count, inconclusive: count }).strict(),
      classes: z.record(z.string(), count),
      firstErrors: z.array(redirectRow),
    }).strict(),
    redirectActiveSummarySchema.extend({ runId: z.string(), checkId: z.literal("redirect.active"), finished: z.literal(true), nextCursor: z.null() }).strict(),
    legacyShadowSummarySchema.extend({ runId: z.string(), checkId: z.literal("redirect.legacy-shadow"), finished: z.literal(true), nextCursor: z.null() }).strict(),
    permalinkCollisionSummarySchema.extend({ runId: z.string(), checkId: z.literal("redirect.permalink-collision"), finished: z.literal(true), nextCursor: z.null() }).strict(),
  ]),
  examples: [
    { name: "Run url.parity", body: { checkIds: ["url.parity"] } },
    { name: "Run url.content", body: { checkIds: ["url.content"] } },
    { name: "Run seo.head", body: { checkIds: ["seo.head"] } },
    { name: "Run seo.product-jsonld", body: { checkIds: ["seo.product-jsonld"] } },
    { name: "Run data.counts", body: { checkIds: ["data.counts"] } },
    { name: "Run data.prices", body: { checkIds: ["data.prices"] } },
    { name: "Run data.stock", body: { checkIds: ["data.stock"] } },
    { name: "Read the web DNS", body: { checkIds: ["dns.web"] } },
    { name: "Read the DNS TTL", body: { checkIds: ["dns.ttl"] } },
    { name: "Read the mail DNS", body: { checkIds: ["dns.mail"] } },
    { name: "Run redirect.imported", body: { checkIds: ["redirect.imported"] } },
    { name: "Run redirect.active", body: { checkIds: ["redirect.active"] } },
    { name: "Run redirect.legacy-shadow", body: { checkIds: ["redirect.legacy-shadow"] } },
    { name: "Run redirect.permalink-collision", body: { checkIds: ["redirect.permalink-collision"] } },
  ],
  handler: async (args, ctx) => {
    await openMigrationGate();
    const checkId = args.checkIds?.[0];
    if (isRedirectCheck(checkId)) return runRedirectCheck(checkId, ctx.actor, { cursor: args.cursor, ...meta(ctx) });
    // data.counts, data.prices, data.stock and the DNS checks are measured in one call and never take a cursor, so they are dispatched before runCheck (the cursor-run checks).
    if (isDnsCheck(checkId)) return runDnsCheck(checkId, ctx.actor, meta(ctx));
    if (checkId === "dns.mail") return runMailDnsCheck(ctx.actor, meta(ctx));
    if (checkId === "data.counts" || checkId === "data.prices" || checkId === "data.stock") {
      if (args.cursor) throw new Error(`${checkId} runs on its own in one call: pass checkIds: ["${checkId}"] and no cursor.`);
      // The shop is read through lib/woo, the webshop module's: reached through the commerce seam, loaded on use.
      const seam = await import("@/lib/tools/packs/commerce");
      const runner = { "data.counts": seam.runWooDataCounts, "data.prices": seam.runWooDataPrices, "data.stock": seam.runWooDataStock }[checkId];
      return runner(ctx.actor, meta(ctx));
    }
    return runCheck(checkId, ctx.actor, { cursor: args.cursor, ...meta(ctx) }, {
      // Product rows are the webshop module's: reached through the commerce seam, loaded on use.
      leadOnlyPaths: async (paths) => (await import("@/lib/tools/packs/commerce")).leadOnlyPaths(paths),
      draftByB119Paths: async (paths, deadline) => (await import("@/lib/tools/packs/commerce")).draftByB119Paths(paths, deadline),
    });
  },
});

export const statusTool = defineTool({
  name: "migration.status",
  description:
    "Read the migration board: the project (source, target, frozen/switched times), the frozen URL count, \"Ready for DNS switch\" (required checks whose latest run passed within 24 hours on the current snapshot and new site, and the ones missing), and the latest run per check. Read-only.",
  scope: "settings:read",
  gate: { flags: ["migrationDashboard"] },
  input: z.object({}),
  output: z.object({
    project: z.object({
      id: z.string(), sourceUrl: z.string(), targetUrl: z.string().nullable(),
      frozenAt: z.string().nullable(), switchedAt: z.string().nullable(), snapshotId: z.string().nullable(),
    }).strict().nullable(),
    urlCount: count,
    ready: z.object({ ready: count, required: count, missing: z.array(z.string()) }).strict(),
    runnable: z.array(z.string()),
    checks: z.array(z.object({ checkId: z.string(), status: z.string(), finishedAt: z.string().nullable(), fresh: z.boolean(), detail: z.string().optional() }).strict()),
  }).strict(),
  handler: async () => {
    await openMigrationGate();
    const { project, urlCount, latest, current } = await loadMigrationBoard();
    const now = new Date();
    return {
      project: project && { ...project, frozenAt: iso(project.frozenAt), switchedAt: iso(project.switchedAt) },
      urlCount,
      ready: readyForDns(latest, { now, current }),
      runnable: [...RUNNABLE],
      checks: [...latest.values()].map((r) => {
        const fresh = isFreshPass(r, now, bindingsFor(CHECK_CATALOG.find((c) => c.id === r.checkId), current));
        return { checkId: r.checkId, status: r.status, finishedAt: iso(r.finishedAt), fresh, ...(r.detail ? { detail: r.detail } : {}) };
      }),
    };
  },
});

const ATTESTABLE = CHECK_CATALOG.filter((r) => r.verify !== "machine").map((r) => r.id) as [string, ...string[]];
export const attestTool = defineTool({
  name: "migration.attest",
  description:
    "Record the owner's sign-off on a migration check a machine cannot settle alone (a test order, the cart matrix, cutover reconciled, …): status pass|warn|fail and a note. On a sign-off-only check it is that check's run, counted toward the switch while it is under 24 hours old on the current snapshot. On dns.mail the note holds the test delivery and its spam score, and the row reads as the worse of the sign-off and its latest DNS run: it counts while both are passes under 24 hours old, and a warn or fail stays until signed off again. cutover.switched as a pass records the DNS switch time — the only thing that does. Requires confirm: true.",
  scope: "settings:write",
  gate: { flags: ["migrationDashboard"] },
  input: z.object({ checkId: z.enum(ATTESTABLE), status: z.enum(["pass", "warn", "fail"]), note: z.string().trim().min(1).max(2000), confirm: confirmed }),
  output: z.object({
    checkId: z.string(), status: z.enum(["pass", "warn", "fail"]), attestedAt: z.string(), recordedRun: z.boolean(), switchedAt: z.string().nullable(),
  }).strict(),
  examples: [{ name: "Sign off the test order", body: { checkId: "pay.test-order", status: "pass" as const, note: "Order 1042, refunded", confirm: true as const } }],
  handler: async (args, ctx) => {
    await openMigrationGate();
    return attestCheck({ checkId: args.checkId, status: args.status, note: args.note }, ctx.actor, meta(ctx));
  },
});

export const migrationTools = [projectSetTool, freezeSitemapTool, runChecksTool, statusTool, attestTool];
