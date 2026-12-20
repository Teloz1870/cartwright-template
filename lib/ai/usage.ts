import "server-only";

import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db";

/**
 * Token-niveau cost-metering (Hul E). Fanger faktisk input/output-token-forbrug
 * pr. AI-request (via streamText `onFinish.totalUsage`) og aggregerer det i
 * `IntegrationSettings.aiUsageJson` med et estimeret kroner-beløb. Komplementerer
 * call-count-lofterne (MAX_TOOL_CALLS_PER_SESSION) med reel omkostningsindsigt.
 *
 * pure-funktionerne (estimateCostDkk, mergeUsage) er sideeffekt-frie og testbare;
 * recordAiUsage og admitDailyRequest skriver gennem writeAggregate: en
 * compare-and-swap på rækken, så en samtidig skriver aldrig overskrives — heller
 * ikke på Postgres (READ COMMITTED), hvor en transaktion alene ikke serialiserer.
 */

export type UsageTokens = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
};

// Priser pr. 1M tokens i USD (input / output). Kun cloud-modeller koster —
// lokale Ollama-modeller (og ukendte) tæller som 0 kr. Tal matcher de offentlige
// Anthropic-listepriser; overstyrbare ved at redigere her når priser ændres.
const PRICING_USD_PER_MTOK: Record<string, { in: number; out: number }> = {
  "claude-haiku-4-5": { in: 1, out: 5 },
  "claude-sonnet-4-5": { in: 3, out: 15 },
  "claude-sonnet-4-6": { in: 3, out: 15 },
  // Opus 4.5: platform.claude.com/docs/en/about-claude/pricing, read 2026-12-12
  // ("Claude Opus 4.5 $5 / MTok $25 / MTok"). $15 / $75 is Opus 4.1's price,
  // which this row carried until USAGE-OPUS45-PRICE.
  "claude-opus-4-5": { in: 5, out: 25 },
  "claude-opus-4-7": { in: 5, out: 25 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-opus-5-5": { in: 4, out: 20 },
  // Haiku 5.5: platform.claude.com/docs/en/about-claude/pricing, read 2026-10-25
  // ("for prompts up to 100,000 tokens": $0.10 in / $0.50 out). A prompt over
  // 100,000 tokens pays $0.50 / $2.50, which this flat row does not model —
  // such requests are metered at a fifth of their price (TREND37-b).
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
};

const DEFAULT_USD_TO_DKK = 7;

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * A dated snapshot id costs what its alias costs: `claude-opus-4-5-20251101`,
 * `claude-sonnet-4-5-20250929` and `claude-haiku-4-5-20251001` are the 4.5
 * snapshots (models overview, read 2026-12-13). A saved dated id priced at 0
 * until AUDIT-0691-OPUS45-DATED-PRICE. An exact row still wins.
 */
function priceFor(model: string): { in: number; out: number } | undefined {
  return PRICING_USD_PER_MTOK[model] ?? PRICING_USD_PER_MTOK[model.replace(/-\d{8}$/, "")];
}

/** Estimér kroner-omkostning for ét request. Ukendt/lokal model → 0. */
export function estimateCostDkk(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const p = priceFor(model);
  if (!p) return 0;
  const usd =
    (inputTokens / 1_000_000) * p.in + (outputTokens / 1_000_000) * p.out;
  const rate = Number(process.env.USD_TO_DKK) || DEFAULT_USD_TO_DKK;
  return round4(usd * rate);
}

type ModelBucket = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  estCostDkk: number;
};
type DayBucket = {
  requests: number;
  totalTokens: number;
  estCostDkk: number;
  /**
   * Requests let through to a paid model that day, per surface, counted BEFORE
   * the call (admitDailyRequest). `requests` above counts only calls that
   * reported usage, after the fact, so it cannot hold a cap.
   */
  admitted?: Record<string, number>;
};

export type AiUsageAggregate = {
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estCostDkk: number;
  perModel: Record<string, ModelBucket>;
  byDay: Record<string, DayBucket>;
  updatedAt: string;
};

const EMPTY: AiUsageAggregate = {
  requestCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  estCostDkk: 0,
  perModel: {},
  byDay: {},
  updatedAt: "",
};

/** Parse den gemte JSON-aggregat robust (tom/korrupt → frisk aggregat). */
export function parseAggregate(raw: string | null | undefined): AiUsageAggregate {
  if (!raw) return { ...EMPTY };
  try {
    const v = JSON.parse(raw) as Partial<AiUsageAggregate>;
    return {
      requestCount: typeof v?.requestCount === "number" ? v.requestCount : 0,
      inputTokens: typeof v?.inputTokens === "number" ? v.inputTokens : 0,
      outputTokens: typeof v?.outputTokens === "number" ? v.outputTokens : 0,
      totalTokens: typeof v?.totalTokens === "number" ? v.totalTokens : 0,
      estCostDkk: typeof v?.estCostDkk === "number" ? v.estCostDkk : 0,
      perModel: typeof v?.perModel === "object" && v.perModel ? v.perModel : {},
      byDay: typeof v?.byDay === "object" && v.byDay ? v.byDay : {},
      updatedAt: typeof v?.updatedAt === "string" ? v.updatedAt : "",
    };
  } catch {
    return { ...EMPTY };
  }
}

// Pruning: Keep only the most recent 90 days to prevent unbounded JSON growth
function pruneDays(byDay: Record<string, DayBucket>): void {
  const days = Object.keys(byDay).sort();
  if (days.length > 90) {
    for (const d of days.slice(0, days.length - 90)) {
      delete byDay[d];
    }
  }
}

/** Pure: flet ét requests forbrug ind i aggregatet. */
export function mergeUsage(
  prev: AiUsageAggregate,
  model: string,
  usage: UsageTokens,
  day: string,
  nowIso: string,
): AiUsageAggregate {
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const total = usage?.totalTokens ?? input + output;
  const cost = estimateCostDkk(model, input, output);

  const pm = prev.perModel[model] ?? {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    estCostDkk: 0,
  };
  const bd = prev.byDay[day] ?? { requests: 0, totalTokens: 0, estCostDkk: 0 };

  const pm_req = pm.requests ?? 0;
  const pm_in = pm.inputTokens ?? 0;
  const pm_out = pm.outputTokens ?? 0;
  const pm_cost = pm.estCostDkk ?? 0;

  const bd_req = bd.requests ?? 0;
  const bd_tot = bd.totalTokens ?? 0;
  const bd_cost = bd.estCostDkk ?? 0;

  const nextByDay = {
    ...prev.byDay,
    [day]: {
      // Keep the day's other fields (the admission counters) — they are written
      // by admitDailyRequest into the same aggregate.
      ...bd,
      requests: bd_req + 1,
      totalTokens: bd_tot + total,
      estCostDkk: round4(bd_cost + cost),
    },
  };

  pruneDays(nextByDay);

  return {
    requestCount: prev.requestCount + 1,
    inputTokens: prev.inputTokens + input,
    outputTokens: prev.outputTokens + output,
    totalTokens: prev.totalTokens + total,
    estCostDkk: round4(prev.estCostDkk + cost),
    perModel: {
      ...prev.perModel,
      [model]: {
        requests: pm_req + 1,
        inputTokens: pm_in + input,
        outputTokens: pm_out + output,
        estCostDkk: round4(pm_cost + cost),
      },
    },
    byDay: nextByDay,
    updatedAt: nowIso,
  };
}

/**
 * Write `next` over the row only if it still holds what `row` read (a
 * compare-and-swap), else throw so the caller's retry reads it again. A plain
 * upsert inside the transaction is not enough everywhere: on Postgres's default
 * READ COMMITTED two transactions can both read the same value and the later
 * write silently erases the earlier one — an admitted request uncounted, or a
 * token record wiping the day's admission count. (libSQL holds one lock per
 * transaction, so there this only ever matches.) A missing row is created; a
 * concurrent create fails on the primary key and is retried the same way.
 */
async function writeAggregate(
  tx: Prisma.TransactionClient,
  row: { aiUsageJson: string | null } | null,
  next: AiUsageAggregate,
): Promise<void> {
  const aiUsageJson = JSON.stringify(next);
  if (!row) {
    await tx.integrationSettings.create({ data: { id: 1, aiUsageJson } });
    return;
  }
  const { count } = await tx.integrationSettings.updateMany({
    where: { id: 1, aiUsageJson: row.aiUsageJson },
    data: { aiUsageJson },
  });
  if (count !== 1) throw new Error("aiUsageJson changed under this write; retrying");
}

/**
 * Optag forbruget fra ét AI-request. Best-effort: fejler aldrig kalderen
 * (metering må ikke kunne vælte en chat-response). Read-modify-write gennem
 * writeAggregate, så samtidige requests ikke overskriver hinandens tal.
 */
export async function recordAiUsage(opts: {
  provider: string;
  model: string;
  modality: string;
  usage: UsageTokens;
}): Promise<void> {
  // Spring helt over hvis der intet token-tal er (fx local provider uden usage).
  const { inputTokens, outputTokens, totalTokens } = opts?.usage ?? {};
  if (!inputTokens && !outputTokens && !totalTokens) return;

  const maxRetries = 3;
  let attempt = 0;

  while (attempt < maxRetries) {
    try {
      const now = new Date();
      const day = now.toISOString().slice(0, 10);
      const nowIso = now.toISOString();
      await prisma.$transaction(async (tx) => {
        const row = await tx.integrationSettings.findUnique({
          where: { id: 1 },
          select: { aiUsageJson: true },
        });
        const next = mergeUsage(
          parseAggregate(row?.aiUsageJson),
          opts.model,
          opts.usage,
          day,
          nowIso,
        );
        await writeAggregate(tx, row, next);
      });
      return; // Success!
    } catch (err) {
      attempt++;
      if (attempt >= maxRetries) {
        console.error(`[ai-usage] recordAiUsage failed after ${maxRetries} attempts:`, err);
      } else {
        // Wait with a small random jitter before retrying (50ms - 150ms)
        const delay = 50 + Math.floor(Math.random() * 100);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
}

/** How many requests `source` was let through on `day` (0 when none or unreadable). */
export function admittedOn(
  agg: AiUsageAggregate,
  day: string,
  source: string,
): number {
  const admitted = agg.byDay[day]?.admitted;
  if (!admitted || typeof admitted !== "object") return 0;
  const n = Object.hasOwn(admitted, source) ? admitted[source] : 0;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/** Pure: count one more admitted request for `source` on `day`. */
export function admitOne(
  prev: AiUsageAggregate,
  day: string,
  source: string,
  nowIso: string,
): AiUsageAggregate {
  const bd = prev.byDay[day] ?? { requests: 0, totalTokens: 0, estCostDkk: 0 };
  const admitted =
    bd.admitted && typeof bd.admitted === "object" ? bd.admitted : {};
  const nextByDay = {
    ...prev.byDay,
    [day]: {
      ...bd,
      admitted: { ...admitted, [source]: admittedOn(prev, day, source) + 1 },
    },
  };
  pruneDays(nextByDay);
  return { ...prev, byDay: nextByDay, updatedAt: nowIso };
}

export type DailyAdmission =
  | { allowed: true; admittedToday: number }
  | { allowed: false; reason: "daily-cap-reached"; retryAt: Date }
  | { allowed: false; reason: "unavailable" };

/**
 * Shop-wide daily cap on a public surface that calls a paid model
 * (AUDIT-0691-CHAT-LIMIT). Counts the request BEFORE the model is called, in
 * the same row as recordAiUsage and through the same compare-and-swap
 * (writeAggregate), so two requests at once cannot both take the last slot, and
 * the count is shared
 * by every server instance and holds even when a client drops the stream before
 * usage is reported. The day is the UTC day, as for the voice shop's minutes.
 *
 * Fails closed: if the count cannot be read or written after three attempts the
 * request is refused ("unavailable"), never let through uncounted.
 */
export async function admitDailyRequest(
  source: string,
  limit: number,
  now: Date = new Date(),
): Promise<DailyAdmission> {
  const day = now.toISOString().slice(0, 10);
  const nowIso = now.toISOString();
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const admittedToday = await prisma.$transaction(async (tx) => {
        const row = await tx.integrationSettings.findUnique({
          where: { id: 1 },
          select: { aiUsageJson: true },
        });
        const agg = parseAggregate(row?.aiUsageJson);
        const used = admittedOn(agg, day, source);
        if (used >= limit) return null;
        await writeAggregate(tx, row, admitOne(agg, day, source, nowIso));
        return used + 1;
      });
      if (admittedToday === null) {
        const retryAt = new Date(now);
        retryAt.setUTCDate(retryAt.getUTCDate() + 1);
        retryAt.setUTCHours(0, 0, 0, 0);
        return { allowed: false, reason: "daily-cap-reached", retryAt };
      }
      return { allowed: true, admittedToday };
    } catch (err) {
      if (attempt === 3) {
        console.error(`[ai-usage] admitDailyRequest(${source}) failed:`, err);
        return { allowed: false, reason: "unavailable" };
      }
      await new Promise((r) => setTimeout(r, 50 + Math.floor(Math.random() * 100)));
    }
  }
  return { allowed: false, reason: "unavailable" };
}
