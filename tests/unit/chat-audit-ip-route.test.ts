import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrismaClient } from "@/app/generated/prisma/client";

/**
 * CHAT-AUDIT-IP-ROUTE-TEST — the storefront chat (/api/assistant/chat) writes
 * audit rows at three places: a refused tool, an order proposal awaiting the
 * customer's confirmation, and every tool call (the ToolCtx `ip` that a write
 * tool hands to withAudit). #902 made all three read the address through
 * auditClientIp; the trusted-IP sweep pins that read in the source. This test
 * pins the outcome: a POST with a forged X-Forwarded-For drives all three sites,
 * and every AuditLog row the request leaves behind stores `null` (self-hosted
 * without CARTWRIGHT_TRUST_PROXY_IP_HEADERS) or the platform's hop (Vercel) —
 * never the forged value.
 *
 * The route runs for real on a libSQL file built from the migration baseline.
 * Stand-ins: the model (streamText hands back its tools so the test can run
 * them, as the model's tool calls would), auth, the brand, the cart the order
 * preview reads, and the tool catalogue — whose invokeTool writes its row
 * through the real withAudit with the ctx the route passed, as every write
 * tool does (e.g. lib/tools/discounts.ts: `withAudit({ actor: ctx.actor, …,
 * ip: ctx.ip, userAgent: ctx.userAgent }, …)`).
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
const sqlite =
  existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

type CapturedTool = { execute: (args: unknown) => Promise<unknown> };

const state = vi.hoisted(() => ({
  prisma: null as unknown as PrismaClient,
  tools: {} as Record<string, CapturedTool>,
  invokedIps: [] as Array<string | null | undefined>,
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
vi.mock("@/lib/cart", () => ({ getCart: async () => null }));
vi.mock("ai", () => ({
  streamText: (opts: { tools: Record<string, CapturedTool> }) => {
    state.tools = opts.tools;
    return { toUIMessageStreamResponse: () => new Response(null) };
  },
  tool: (definition: unknown) => definition,
  stepCountIs: () => undefined,
  convertToModelMessages: async () => [],
}));
vi.mock("@/lib/ai/client", () => {
  // products.delete is in the list the route builds tools from, but is not a
  // customer tool: the route's refusal is the audit site it reaches.
  const allowlist = ["products.delete", "orders.create", "cart.add"];
  return {
    chatModelResolved: async () => ({ provider: "test", model: "test", handle: {} }),
    getAnthropicApiKey: async () => "test-key",
    SYSTEM_PROMPT: "",
    CUSTOMER_TOOL_ALLOWLIST: allowlist,
    MAX_TOOL_CALLS_PER_SESSION: 20,
    CUSTOMER_CONFIRM_REQUIRED: new Set(["orders.create"]),
    isCustomerTool: (name: string) => name !== "products.delete",
  };
});
vi.mock("@/lib/tools/registry", async () => {
  const { withAudit } = await import("@/lib/audit");
  return {
    getTool: (name: string) => ({ description: name, input: {} }),
    invokeTool: async (
      name: string,
      args: unknown,
      ctx: { actor: `storefront-chat:${string}`; requestId: string; ip: string | null; userAgent: string | null },
    ) => {
      state.invokedIps.push(ctx.ip);
      const result = await withAudit(
        { actor: ctx.actor, tool: name, args, requestId: ctx.requestId, ip: ctx.ip, userAgent: ctx.userAgent },
        async () => ({ added: true }),
      );
      return { ok: true, result };
    },
  };
});

const { POST } = await import("@/app/api/assistant/chat/route");
const { chatPerIpLimiter, chatRateLimiter } = await import("@/lib/rate-limit");

const FORGED = "6.6.6.6";
const VERCEL_HOP = "203.0.113.7";

function chatRequest(headers: Record<string, string>) {
  const cookies = [{ name: "cart_session", value: "audit-ip-session" }];
  return {
    cookies: {
      get: (name: string) => cookies.find((c) => c.name === name),
      getAll: () => cookies,
    },
    headers: new Headers({ "user-agent": "audit-ip-test", ...headers }),
    json: async () => ({ messages: [] }),
  } as never;
}

/** One chat request whose model calls a refused tool, proposes an order and adds to the cart. */
async function chatThatTouchesEveryAuditSite(headers: Record<string, string>) {
  const res = await POST(chatRequest(headers));
  expect(res.status).toBe(200);

  expect(await state.tools.products_delete.execute({ id: "p1" })).toEqual({
    error: "That tool is not available to you.",
  });
  expect(
    await state.tools.orders_create.execute({
      email: "kunde@example.com",
      shippingName: "Kunde",
      shippingAddress: "Vej 1",
      shippingZip: "6780",
      shippingCity: "Skærbæk",
    }),
  ).toMatchObject({ requiresConfirmation: true, tool: "orders.create" });
  expect(await state.tools.cart_add.execute({ productId: "p1", quantity: 1 })).toEqual({ added: true });

  // Three rows can share a createdAt millisecond, so order them by site, not by time.
  const order = ["products.delete", "orders.create", "cart.add"];
  const rows = await state.prisma.auditLog.findMany({
    where: { actor: "storefront-chat:audit-ip-session" },
  });
  return rows.sort((a, b) => order.indexOf(a.tool) - order.indexOf(b.tool));
}

let dir = "";

beforeEach(async () => {
  chatPerIpLimiter.reset();
  chatRateLimiter.reset();
  state.tools = {};
  state.invokedIps = [];
  vi.stubEnv("CARTWRIGHT_CHAT_DAILY_LIMIT", "");
  if (!sqlite) return;
  dir = mkdtempSync(join(tmpdir(), "cw-chat-audit-ip-"));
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
  if (state.prisma) await state.prisma.$disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe.skipIf(!sqlite)("/api/assistant/chat audit rows never store a forged X-Forwarded-For (CHAT-AUDIT-IP)", () => {
  it("self-hosted without CARTWRIGHT_TRUST_PROXY_IP_HEADERS: every row stores null", async () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");

    // Self-hosted, every forwarding header is the caller's own text — the
    // platform's and the proxy's names as much as X-Forwarded-For — so forge
    // all three: a raw read of any one of them at any audit site turns this red.
    const rows = await chatThatTouchesEveryAuditSite({
      "x-forwarded-for": FORGED,
      "x-vercel-forwarded-for": FORGED,
      "x-real-ip": FORGED,
    });

    expect(rows.map((r) => [r.tool, r.errorMsg])).toEqual([
      ["products.delete", "Customer chat tried to call a disallowed tool"],
      ["orders.create", "proposed (awaiting customer confirmation)"],
      ["cart.add", null],
    ]);
    expect(rows.map((r) => r.ip)).toEqual([null, null, null]);
    expect(state.invokedIps).toEqual([null]);
    expect(JSON.stringify(rows)).not.toContain(FORGED);
    expect(rows.every((r) => r.userAgent === "audit-ip-test")).toBe(true);
  });

  it("on Vercel: every row stores the platform's hop, not the forged X-Forwarded-For", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");

    const rows = await chatThatTouchesEveryAuditSite({
      "x-forwarded-for": FORGED,
      "x-vercel-forwarded-for": VERCEL_HOP,
      "x-real-ip": FORGED,
    });

    expect(rows.map((r) => r.tool)).toEqual(["products.delete", "orders.create", "cart.add"]);
    expect(rows.map((r) => r.ip)).toEqual([VERCEL_HOP, VERCEL_HOP, VERCEL_HOP]);
    expect(state.invokedIps).toEqual([VERCEL_HOP]);
    expect(JSON.stringify(rows)).not.toContain(FORGED);
  });
});
