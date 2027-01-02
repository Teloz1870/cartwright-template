/**
 * CUSTOMER-LOOKUP-CAP-KEY: customer.lookup_by_email / customer.lookup_by_phone
 * cap every caller at MAX_LOOKUPS_PER_SESSION (5) lookups. The cap must be per
 * caller — one API key using up its five must not refuse every other caller.
 *
 * Since CW-2026-013 (v0.66.0) neither tool is in CUSTOMER_TOOL_ALLOWLIST, so
 * the storefront chat no longer reaches them; the callers left are
 * authenticated (`apikey:<id>` over REST/MCP with `customer:read`). Before this
 * fix the bucket key was read only from a `storefront-chat:<sid>` actor and
 * every other actor fell back to one shared `"anon"` bucket.
 *
 * The counter runs against the real in-memory limiter in lib/tools/customer.ts;
 * only Prisma is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCtx } from "@/lib/tools/types";

const mocks = vi.hoisted(() => ({
  orderFindFirst: vi.fn(),
  orderCount: vi.fn(),
  userFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    order: { findFirst: mocks.orderFindFirst, count: mocks.orderCount },
    user: { findFirst: mocks.userFindFirst, findUnique: mocks.userFindUnique },
  },
}));

import {
  _resetLookupCountsForTest,
  lookupByEmailTool,
  lookupByPhoneTool,
} from "@/lib/tools/customer";

function ctx(actor: ToolCtx["actor"], ip?: string | null): ToolCtx {
  return { actor, requestId: `req-${actor}`, ip };
}

async function email(c: ToolCtx, i: number) {
  return (await lookupByEmailTool.handler({ email: `p${i}@example.test` }, c)) as Record<string, unknown>;
}

async function phone(c: ToolCtx, i: number) {
  return (await lookupByPhoneTool.handler({ phone: `1234567${i}` }, c)) as Record<string, unknown>;
}

describe("customer lookup cap is keyed per caller (CUSTOMER-LOOKUP-CAP-KEY)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetLookupCountsForTest();
    mocks.orderFindFirst.mockResolvedValue(null);
    mocks.orderCount.mockResolvedValue(0);
    mocks.userFindFirst.mockResolvedValue(null);
    mocks.userFindUnique.mockResolvedValue(null);
  });

  it("one API key using its five email lookups does not refuse another API key", async () => {
    const a = ctx("apikey:key-a", "203.0.113.1");
    const b = ctx("apikey:key-b", "203.0.113.2");
    for (let i = 0; i < 5; i++) expect((await email(a, i)).rateLimited).toBeUndefined();
    expect((await email(a, 5)).rateLimited).toBe(true);

    const fromB = await email(b, 0);
    expect(fromB.rateLimited).toBeUndefined();
    expect(fromB).toMatchObject({ hasOrders: false, orderCount: 0 });
  });

  it("one API key using its five phone lookups does not refuse another API key", async () => {
    const a = ctx("apikey:key-a");
    const b = ctx("apikey:key-b");
    for (let i = 0; i < 5; i++) expect((await phone(a, i)).rateLimited).toBeUndefined();
    expect((await phone(a, 5)).rateLimited).toBe(true);
    expect((await phone(b, 0)).rateLimited).toBeUndefined();
    expect(mocks.orderFindFirst).toHaveBeenCalledTimes(6);
  });

  it("each caller still gets exactly five lookups, email and phone counted together", async () => {
    const a = ctx("apikey:key-a");
    for (let i = 0; i < 3; i++) expect((await email(a, i)).rateLimited).toBeUndefined();
    for (let i = 0; i < 2; i++) expect((await phone(a, i)).rateLimited).toBeUndefined();
    const refusedEmail = await email(a, 9);
    const refusedPhone = await phone(a, 9);
    expect(refusedEmail).toMatchObject({ rateLimited: true });
    expect(refusedPhone).toMatchObject({ rateLimited: true });
    // A refusal answers before the database is read.
    expect(mocks.orderCount).toHaveBeenCalledTimes(5);
  });

  it("a caller cannot refill its bucket by arriving from another client address", async () => {
    for (let i = 0; i < 5; i++) await email(ctx("apikey:key-a", `198.51.100.${i}`), i);
    expect((await email(ctx("apikey:key-a", "198.51.100.200"), 5)).rateLimited).toBe(true);
    expect((await email(ctx("apikey:key-a", null), 6)).rateLimited).toBe(true);
    expect((await email(ctx("apikey:key-a", "unknown"), 7)).rateLimited).toBe(true);
  });

  it("callers behind one shared or unknown client address keep separate buckets", async () => {
    for (let i = 0; i < 5; i++) await email(ctx("apikey:key-a", "unknown"), i);
    expect((await email(ctx("apikey:key-a", "unknown"), 5)).rateLimited).toBe(true);
    expect((await email(ctx("apikey:key-b", "unknown"), 0)).rateLimited).toBeUndefined();
    expect((await email(ctx("apikey:key-c", null), 0)).rateLimited).toBeUndefined();
  });

  it("different actor kinds with the same id do not share a bucket", async () => {
    for (let i = 0; i < 5; i++) await email(ctx("apikey:same-id"), i);
    expect((await email(ctx("apikey:same-id"), 5)).rateLimited).toBe(true);
    expect((await email(ctx("operator-chat:same-id"), 0)).rateLimited).toBeUndefined();
    expect((await email(ctx("storefront-voice:same-id"), 0)).rateLimited).toBeUndefined();
    expect((await email(ctx("storefront-chat:same-id"), 0)).rateLimited).toBeUndefined();
  });

  it("a storefront chat session keeps its own five, as before", async () => {
    const s1 = ctx("storefront-chat:sid-1");
    for (let i = 0; i < 5; i++) expect((await email(s1, i)).rateLimited).toBeUndefined();
    expect((await email(s1, 5)).rateLimited).toBe(true);
    expect((await email(ctx("storefront-chat:sid-2"), 0)).rateLimited).toBeUndefined();
  });
});
