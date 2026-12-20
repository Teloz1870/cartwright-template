import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";

/**
 * AUDIT-0691-CHAT-LIMIT — /api/assistant/chat calls a paid model for an
 * anonymous visitor. Its only brake was a bucket keyed on the cart cookie (or a
 * raw X-Forwarded-For), both the client's own text: a fresh cookie per POST was
 * a fresh bucket per POST, so the model calls were unbounded. These tests send
 * exactly that — a new cookie (and a new forged header) on every request — and
 * count the requests that reach the model.
 *
 * The route runs for real on a libSQL file built from the migration baseline;
 * only the model, the tool catalogue and auth are stand-ins.
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
const sqlite =
  existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const state = vi.hoisted(() => ({
  prisma: null as unknown as PrismaClient,
  modelCalls: 0,
}));

vi.mock("@/lib/db", () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/brand", () => ({
  getBrand: async () => ({ ecommerceEnabled: true, storeName: "Test" }),
}));
vi.mock("ai", () => ({
  streamText: () => {
    state.modelCalls++;
    return { toUIMessageStreamResponse: () => new Response(null) };
  },
  tool: (definition: unknown) => definition,
  stepCountIs: () => undefined,
  convertToModelMessages: async () => [],
}));
vi.mock("@/lib/ai/client", () => ({
  chatModelResolved: async () => ({ provider: "test", model: "test", handle: {} }),
  getAnthropicApiKey: async () => "test-key",
  SYSTEM_PROMPT: "",
  CUSTOMER_TOOL_ALLOWLIST: [],
  MAX_TOOL_CALLS_PER_SESSION: 20,
  CUSTOMER_CONFIRM_REQUIRED: new Set(),
  isCustomerTool: () => true,
}));
vi.mock("@/lib/tools/registry", () => ({
  getTool: () => null,
  invokeTool: vi.fn(),
}));

const { POST } = await import("@/app/api/assistant/chat/route");
const { chatPerIpLimiter, chatRateLimiter } = await import("@/lib/rate-limit");
const { admitDailyRequest, admitOne, mergeUsage, parseAggregate, admittedOn, recordAiUsage } =
  await import("@/lib/ai/usage");
const { chatErrorMessage, chatErrorFromThrown } = await import("@/lib/ai/chat-error-message");

let seq = 0;

/** A chat POST with its own cookie and headers, as a script would send it. */
function chatRequest(opts: { cookie?: string; headers?: Record<string, string>; body?: unknown }) {
  const cookies = opts.cookie ? [{ name: "cart_session", value: opts.cookie }] : [];
  return {
    cookies: {
      get: (name: string) => cookies.find((c) => c.name === name),
      getAll: () => cookies,
    },
    headers: new Headers(opts.headers ?? {}),
    json: async () => opts.body ?? { messages: [] },
  } as never;
}

function freshCookie(): string {
  return `forged-${++seq}`;
}

async function send(opts: Parameters<typeof chatRequest>[0]): Promise<Response> {
  return POST(chatRequest(opts));
}

let dir = "";

beforeEach(async () => {
  chatPerIpLimiter.reset();
  chatRateLimiter.reset();
  state.modelCalls = 0;
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");
  vi.stubEnv("CARTWRIGHT_CHAT_DAILY_LIMIT", "");
  if (!sqlite) return;
  dir = mkdtempSync(join(tmpdir(), "cw-chat-limit-"));
  const url = `file:${join(dir, "shop.db")}`;
  const raw = createClient({ url });
  await raw.executeMultiple(
    readFileSync(join(ROOT, "prisma", "migrations", "00000000000000_init", "migration.sql"), "utf8"),
  );
  raw.close();
  state.prisma = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (state.prisma) await state.prisma.$disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe.skipIf(!sqlite)("/api/assistant/chat per-client limit (AUDIT-0691-CHAT-LIMIT)", () => {
  it("a new cookie on every request does not buy a new bucket: one client is cut off after 30", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const res = await send({
        cookie: freshCookie(),
        headers: { "x-vercel-forwarded-for": "203.0.113.7" },
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(30).every((s) => s === 429)).toBe(true);
    expect(state.modelCalls).toBe(30);

    const refused = await send({
      cookie: freshCookie(),
      headers: { "x-vercel-forwarded-for": "203.0.113.7" },
    });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ code: "chat_rate_limited" });
  });

  it("no cookie at all is the same client too", async () => {
    let ok = 0;
    for (let i = 0; i < 35; i++) {
      const res = await send({ headers: { "x-vercel-forwarded-for": "203.0.113.8" } });
      if (res.status === 200) ok++;
    }
    expect(ok).toBe(30);
  });

  it("another client keeps its own bucket", async () => {
    for (let i = 0; i < 31; i++) {
      await send({ cookie: freshCookie(), headers: { "x-vercel-forwarded-for": "203.0.113.9" } });
    }
    const other = await send({
      cookie: freshCookie(),
      headers: { "x-vercel-forwarded-for": "198.51.100.4" },
    });
    expect(other.status).toBe(200);
  });

  it("the per-cookie bucket still holds one conversation to 10, from any address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await send({
        cookie: "one-conversation",
        headers: { "x-vercel-forwarded-for": `192.0.2.${i + 1}` },
      });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it("self-hosted without a trusted proxy, a forged X-Forwarded-For per request is not a new client either", async () => {
    vi.stubEnv("VERCEL", "");
    let ok = 0;
    for (let i = 0; i < 40; i++) {
      const res = await send({
        cookie: freshCookie(),
        headers: { "x-forwarded-for": `10.0.${i}.1` },
      });
      if (res.status === 200) ok++;
    }
    expect(ok).toBe(30);
    expect(state.modelCalls).toBe(30);
  });
});

describe.skipIf(!sqlite)("/api/assistant/chat shop-wide daily cap (AUDIT-0691-CHAT-LIMIT)", () => {
  it("stops every client once the day's requests are used, and says when to come back", async () => {
    vi.stubEnv("CARTWRIGHT_CHAT_DAILY_LIMIT", "3");
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await send({
        cookie: freshCookie(),
        headers: { "x-vercel-forwarded-for": `203.0.113.${100 + i}` },
      });
      statuses.push(res.status);
      if (i === 4) {
        expect(await res.json()).toMatchObject({ code: "chat_daily_cap" });
        const retryAfter = Number(res.headers.get("Retry-After"));
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(24 * 60 * 60);
      }
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect(state.modelCalls).toBe(3);

    const row = await state.prisma.integrationSettings.findUnique({ where: { id: 1 } });
    const day = new Date().toISOString().slice(0, 10);
    expect(admittedOn(parseAggregate(row?.aiUsageJson), day, "storefront-chat")).toBe(3);
  });

  it("a request refused before the model (bad body) does not use the day's allowance", async () => {
    vi.stubEnv("CARTWRIGHT_CHAT_DAILY_LIMIT", "1");
    const bad = await send({
      cookie: freshCookie(),
      headers: { "x-vercel-forwarded-for": "203.0.113.50" },
      body: { nope: true },
    });
    expect(bad.status).toBe(400);
    const good = await send({
      cookie: freshCookie(),
      headers: { "x-vercel-forwarded-for": "203.0.113.51" },
    });
    expect(good.status).toBe(200);
  });

  it("an unusable CARTWRIGHT_CHAT_DAILY_LIMIT keeps the default of 1000", async () => {
    vi.stubEnv("CARTWRIGHT_CHAT_DAILY_LIMIT", "lots");
    const day = new Date().toISOString().slice(0, 10);
    const seeded = admitOne(parseAggregate(null), day, "storefront-chat", new Date().toISOString());
    seeded.byDay[day].admitted = { "storefront-chat": 999 };
    await state.prisma.integrationSettings.create({
      data: { id: 1, aiUsageJson: JSON.stringify(seeded) },
    });
    const first = await send({ cookie: freshCookie(), headers: { "x-vercel-forwarded-for": "203.0.113.60" } });
    const second = await send({ cookie: freshCookie(), headers: { "x-vercel-forwarded-for": "203.0.113.61" } });
    expect([first.status, second.status]).toEqual([200, 429]);
  });

  it("fails closed: when the count cannot be written, the model is not called", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(state.prisma, "$transaction").mockRejectedValue(new Error("database is locked"));
    const res = await send({ cookie: freshCookie(), headers: { "x-vercel-forwarded-for": "203.0.113.70" } });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "chat_unavailable" });
    expect(state.modelCalls).toBe(0);
  });
});

describe("the usage aggregate keeps the admission count", () => {
  it("recording a request's tokens afterwards does not wipe the day's admitted count", () => {
    const day = "2026-12-13";
    const admitted = admitOne(parseAggregate(null), day, "storefront-chat", "t1");
    const recorded = mergeUsage(admitted, "claude-haiku-4-5", { inputTokens: 10, outputTokens: 5 }, day, "t2");
    expect(admittedOn(recorded, day, "storefront-chat")).toBe(1);
    expect(recorded.byDay[day].requests).toBe(1);
    expect(admittedOn(admitOne(recorded, day, "storefront-chat", "t3"), day, "storefront-chat")).toBe(2);
  });

  it("an unreadable counter counts as zero, and a key from the prototype is not a count", () => {
    const agg = parseAggregate(
      JSON.stringify({ byDay: { "2026-12-13": { admitted: { "storefront-chat": "9" } } } }),
    );
    expect(admittedOn(agg, "2026-12-13", "storefront-chat")).toBe(0);
    expect(admittedOn(agg, "2026-12-13", "toString")).toBe(0);
  });
});

/**
 * One IntegrationSettings row as Postgres's default READ COMMITTED isolation
 * sees it (the opt-in DATABASE_DRIVER=postgres path): a read returns the last
 * committed value, an UPDATE applies to the row as it is when it runs, with its
 * WHERE checked against that, and nothing serialises two transactions'
 * read-then-write. The first `holdReads` reads wait for each other, so the
 * transactions interleave the way two concurrent requests do. (libSQL never
 * interleaves them: its adapter holds one lock for a whole transaction.)
 */
function readCommittedRow(initial: string | null, holdReads: number) {
  let value = initial;
  const waiting: Array<() => void> = [];
  const tx = {
    integrationSettings: {
      findUnique: async () => {
        const seen = value;
        if (waiting.length < holdReads) {
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
            if (waiting.length === holdReads) for (const go of waiting) go();
          });
        }
        return { aiUsageJson: seen };
      },
      upsert: async ({ update }: { update: { aiUsageJson: string } }) => {
        value = update.aiUsageJson;
        return {};
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { aiUsageJson?: string | null };
        data: { aiUsageJson: string };
      }) => {
        if ("aiUsageJson" in where && where.aiUsageJson !== value) return { count: 0 };
        value = data.aiUsageJson;
        return { count: 1 };
      },
      create: async () => {
        throw new Error("Unique constraint failed on the fields: (`id`)");
      },
    },
  };
  return {
    db: {
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      $disconnect: async () => {},
    } as unknown as PrismaClient,
    current: () => parseAggregate(value),
  };
}

describe("the usage row under concurrent writers (READ COMMITTED)", () => {
  const day = new Date().toISOString().slice(0, 10);

  async function withRow<T>(row: ReturnType<typeof readCommittedRow>, run: () => Promise<T>) {
    const real = state.prisma;
    state.prisma = row.db;
    try {
      return await run();
    } finally {
      state.prisma = real;
    }
  }

  it("two requests at once against a cap of 1: only one reaches the model", async () => {
    const row = readCommittedRow(null, 2);
    const results = await withRow(row, () =>
      Promise.all([
        admitDailyRequest("storefront-chat", 1),
        admitDailyRequest("storefront-chat", 1),
      ]),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(1);
    expect(admittedOn(row.current(), day, "storefront-chat")).toBe(1);
  });

  it("a request's token record written at the same moment does not undo an admission", async () => {
    const row = readCommittedRow(null, 2);
    await withRow(row, () =>
      Promise.all([
        admitDailyRequest("storefront-chat", 5),
        recordAiUsage({
          provider: "anthropic",
          model: "claude-haiku-4-5",
          modality: "text",
          usage: { inputTokens: 10, outputTokens: 5 },
        }),
      ]),
    );
    const agg = row.current();
    expect(admittedOn(agg, day, "storefront-chat")).toBe(1);
    expect(agg.byDay[day].requests).toBe(1);
  });
});

describe("the chat panel's refusal text", () => {
  it("translates a known code by locale, Danish only on da", () => {
    const body = { code: "chat_daily_cap", error: "English from the server" };
    expect(chatErrorMessage(body, undefined, "en")).toBe(
      "The assistant has reached today's limit. Please try again tomorrow.",
    );
    expect(chatErrorMessage(body, undefined, "da")).toBe(
      "Assistenten har nået dagens grænse. Prøv igen i morgen.",
    );
    expect(chatErrorMessage(body, undefined, "de")).toBe(
      "The assistant has reached today's limit. Please try again tomorrow.",
    );
  });

  it("reads the JSON body the AI SDK puts in the error, instead of printing it", async () => {
    const thrown = {
      message: '{"code":"chat_rate_limited","error":"x","retryAfterSec":4}',
      responseBody: '{"code":"chat_rate_limited","error":"x","retryAfterSec":4}',
    };
    expect(await chatErrorFromThrown(thrown, "en")).toBe(
      "You are sending messages a little too fast. Wait a moment and try again.",
    );
    expect(
      await chatErrorFromThrown({ message: '{"error":"The AI assistant is not configured yet."}' }, "en"),
    ).toBe("The AI assistant is not configured yet.");
    expect(await chatErrorFromThrown({ message: "{}" }, "en")).toBe(
      "Something went wrong. Try again in a moment, or refresh the page.",
    );
    expect(await chatErrorFromThrown(new Error("Network down"), "en")).toBe("Network down");
  });
});
