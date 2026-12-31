import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { PrismaClient } from "@/app/generated/prisma/client";

/**
 * VOICE-ROUTE-IP-PIN — the voice shop's tool dispatch (/api/live/tool-dispatch)
 * writes audit rows at three places: a tool name outside the session's voice
 * allowlist, an order proposal awaiting the customer's spoken confirmation, and
 * every tool call (the ToolCtx `ip` that a write tool hands to withAudit). All
 * three read the address once, through auditClientIp. This test pins the
 * outcome, as chat-audit-ip-route.test.ts does for the storefront chat: a POST
 * with a forged X-Forwarded-For drives all three sites, and every AuditLog row
 * the request leaves behind stores `null` (self-hosted without
 * CARTWRIGHT_TRUST_PROXY_IP_HEADERS) or the platform's hop (Vercel) — never the
 * forged value.
 *
 * The route runs for real on a libSQL file built from the migration baseline,
 * and so do the voice tool bundle (lib/voice/tools), the confirmation tokens
 * and the audit context. Stand-ins: auth, the voice-shop settings (enabled, with
 * a tool list), the customer allowlist, and the tool catalogue — whose
 * invokeTool writes its row through the real withAudit with the ctx the route
 * passed, as every write tool does (e.g. lib/tools/discounts.ts:
 * `withAudit({ actor: ctx.actor, …, ip: ctx.ip, userAgent: ctx.userAgent }, …)`).
 */

const ROOT = join(__dirname, "..", "..");
const SCHEMA = join(ROOT, "prisma", "schema.prisma");
const sqlite =
  existsSync(SCHEMA) && /datasource\s+db\s*\{[^}]*provider\s*=\s*"sqlite"/.test(readFileSync(SCHEMA, "utf8"));

const state = vi.hoisted(() => ({
  prisma: null as unknown as PrismaClient,
  invokedIps: [] as Array<string | null | undefined>,
}));

vi.mock("@/lib/db", () => ({
  get prisma() {
    return state.prisma;
  },
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/voice/settings", () => ({
  getVoiceShopSettings: async () => ({
    enabled: true,
    apiKey: "test-key",
    model: "voice-test-model",
    voice: "Puck",
    allowedTools: ["orders.create", "cart.add"],
    maxMinutesPerSession: 5,
    maxMinutesPerDay: 60,
    visionEnabled: false,
    configured: true,
  }),
}));
vi.mock("@/lib/ai/client", () => ({
  CUSTOMER_TOOL_ALLOWLIST: ["orders.create", "cart.add"],
  CUSTOMER_CONFIRM_REQUIRED: new Set(["orders.create"]),
}));
vi.mock("@/lib/tools/registry", async () => {
  const { withAudit } = await import("@/lib/audit");
  return {
    getTool: (name: string) => ({ description: name, input: z.object({}) }),
    invokeTool: async (
      name: string,
      args: unknown,
      ctx: { actor: `storefront-voice:${string}`; requestId: string; ip: string | null; userAgent: string | null },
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

const { POST } = await import("@/app/api/live/tool-dispatch/route");

const SESSION = "voice-audit-ip-session";
const FORGED = "6.6.6.6";
const VERCEL_HOP = "203.0.113.7";

function dispatchRequest(headers: Record<string, string>, body: Record<string, unknown>) {
  const cookies = [{ name: "cart_session", value: SESSION }];
  return {
    cookies: {
      get: (name: string) => cookies.find((c) => c.name === name),
      getAll: () => cookies,
    },
    headers: new Headers({ "user-agent": "voice-audit-ip-test", ...headers }),
    json: async () => ({ sessionId: SESSION, ...body }),
  } as never;
}

/** Three voice tool calls: one outside the allowlist, an order proposal, and a cart add. */
async function dispatchesThatTouchEveryAuditSite(headers: Record<string, string>) {
  const refused = await POST(
    dispatchRequest(headers, { toolCallId: "c1", toolName: "products_delete", args: { id: "p1" } }),
  );
  expect(refused.status).toBe(403);

  const proposed = await POST(
    dispatchRequest(headers, {
      toolCallId: "c2",
      toolName: "orders_create",
      args: {
        email: "kunde@example.com",
        shippingName: "Kunde",
        shippingAddress: "Vej 1",
        shippingZip: "6780",
        shippingCity: "Skærbæk",
      },
    }),
  );
  expect(proposed.status).toBe(200);
  expect(await proposed.json()).toMatchObject({ kind: "confirmation_required", registryName: "orders.create" });

  const added = await POST(
    dispatchRequest(headers, { toolCallId: "c3", toolName: "cart_add", args: { productId: "p1", quantity: 1 } }),
  );
  expect(added.status).toBe(200);
  expect(await added.json()).toMatchObject({
    kind: "result",
    functionResponses: [{ id: "c3", name: "cart_add", response: { result: { added: true } } }],
  });

  // Three rows can share a createdAt millisecond, so order them by site, not by time.
  const order = ["products_delete", "orders.create", "cart.add"];
  const rows = await state.prisma.auditLog.findMany({ where: { actor: `storefront-voice:${SESSION}` } });
  return rows.sort((a, b) => order.indexOf(a.tool) - order.indexOf(b.tool));
}

let dir = "";

beforeEach(async () => {
  state.invokedIps = [];
  if (!sqlite) return;
  dir = mkdtempSync(join(tmpdir(), "cw-voice-audit-ip-"));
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

describe.skipIf(!sqlite)(
  "/api/live/tool-dispatch audit rows never store a forged X-Forwarded-For (VOICE-ROUTE-IP-PIN)",
  () => {
    it("self-hosted without CARTWRIGHT_TRUST_PROXY_IP_HEADERS: every row stores null", async () => {
      vi.stubEnv("VERCEL", "");
      vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");

      // Self-hosted, every forwarding header is the caller's own text — the
      // platform's and the proxy's names as much as X-Forwarded-For — so forge
      // all three: a raw read of any one of them at any audit site turns this red.
      const rows = await dispatchesThatTouchEveryAuditSite({
        "x-forwarded-for": FORGED,
        "x-vercel-forwarded-for": FORGED,
        "x-real-ip": FORGED,
      });

      expect(rows.map((r) => [r.tool, r.errorMsg])).toEqual([
        ["products_delete", "Voice-dispatch: tool ikke i allowlist"],
        ["orders.create", "proposed (awaiting customer voice confirmation)"],
        ["cart.add", null],
      ]);
      expect(rows.map((r) => r.ip)).toEqual([null, null, null]);
      expect(state.invokedIps).toEqual([null]);
      expect(JSON.stringify(rows)).not.toContain(FORGED);
      expect(rows.every((r) => r.userAgent === "voice-audit-ip-test")).toBe(true);
      expect(rows.every((r) => r.modality === "voice")).toBe(true);
    });

    it("on Vercel: every row stores the platform's hop, not the forged X-Forwarded-For", async () => {
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");

      const rows = await dispatchesThatTouchEveryAuditSite({
        "x-forwarded-for": FORGED,
        "x-vercel-forwarded-for": VERCEL_HOP,
        "x-real-ip": FORGED,
      });

      expect(rows.map((r) => r.tool)).toEqual(["products_delete", "orders.create", "cart.add"]);
      expect(rows.map((r) => r.ip)).toEqual([VERCEL_HOP, VERCEL_HOP, VERCEL_HOP]);
      expect(state.invokedIps).toEqual([VERCEL_HOP]);
      expect(JSON.stringify(rows)).not.toContain(FORGED);
    });
  },
);
