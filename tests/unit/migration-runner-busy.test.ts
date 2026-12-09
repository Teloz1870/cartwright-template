import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * MIG-RUNNER-BUSY-WAIT — a migration run saves its row (and url.parity its
 * per-URL results) in one batch transaction. While `pnpm woo:import` holds a
 * libSQL file's write lock that batch is refused BUSY; it now waits that out
 * with the module's one rule (lib/db-retry.ts), rebuilt on each attempt, under
 * ONE audit entry. Also: the old site's page fetcher gets the body budget and
 * the run's deadline (MIGD-SRC-TIMEOUT), the new site's does not. The database
 * and the network are small fakes.
 */

const mocks = vi.hoisted(() => {
  const state = { busyLeft: 0, otherError: null as unknown, batches: [] as unknown[][], fetchers: [] as Record<string, unknown>[] };
  const prisma = {
    migrationProject: {
      findFirst: vi.fn(async () => ({
        id: "proj-1", sourceUrl: "https://shop.example.test", targetUrl: "https://new.example.test", settings: null,
        frozenAt: new Date("2026-11-20T08:00:00Z"), switchedAt: null, snapshot: { id: "snap-1" },
      })),
    },
    migrationUrlMap: {
      count: vi.fn(async () => 2),
      findMany: vi.fn(async () => [
        { id: "u1", oldUrl: "https://shop.example.test/a/", oldPath: "/a/", expect: "same", newPath: null, lastStatus: null, lastDetail: null },
        { id: "u2", oldUrl: "https://shop.example.test/b/", oldPath: "/b/", expect: "same", newPath: null, lastStatus: null, lastDetail: null },
      ]),
      update: vi.fn((args: { where: { id: string } }) => ({ op: "update", id: args.where.id })),
    },
    migrationCheckRun: {
      create: vi.fn((args: { data: { id: string } }) => ({ op: "create", id: args.data.id })),
      update: vi.fn((args: { where: { id: string } }) => ({ op: "runUpdate", id: args.where.id })),
    },
    $transaction: vi.fn(async (ops: unknown[]) => {
      state.batches.push(ops);
      if (state.otherError) throw state.otherError;
      if (state.busyLeft > 0) {
        state.busyLeft--;
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      }
      return ops;
    }),
  };
  return { state, prisma, withAudit: vi.fn(async (_meta: unknown, fn: () => Promise<unknown>) => fn()) };
});

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/audit", () => ({ withAudit: mocks.withAudit }));
vi.mock("@/lib/migration/fetch", () => ({
  migrationFetcher: (base: Record<string, unknown>) => {
    mocks.state.fetchers.push(base);
    return async (url: string) => ({ outcome: "inconclusive", url, status: 0, reason: "no network in this test" });
  },
}));

import { RUN_BUDGET_MS, runPageCheck, runUrlParity, SOURCE_BODY_MS_PER_MIB } from "@/lib/migration/runner";

beforeEach(() => {
  mocks.state.busyLeft = 0;
  mocks.state.otherError = null;
  mocks.state.batches = [];
  mocks.state.fetchers = [];
  vi.clearAllMocks();
});

describe("a migration run saving into a busy database", () => {
  it("url.parity waits out two BUSY refusals: the third batch commits, every one built afresh, under one audit entry", async () => {
    mocks.state.busyLeft = 2;
    const run = await runUrlParity("apikey:test", {});
    expect(run).toMatchObject({ checkId: "url.parity", finished: true, chunk: 2 });
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(3);
    // Each attempt carries both URL rows and the run row, never a promise a refused batch already used.
    for (const batch of mocks.state.batches) expect(batch).toEqual([{ op: "update", id: "u1" }, { op: "update", id: "u2" }, { op: "create", id: run.runId }]);
    expect(new Set(mocks.state.batches.flat()).size).toBe(9);
    expect(mocks.prisma.migrationUrlMap.update).toHaveBeenCalledTimes(6);
    expect(mocks.withAudit).toHaveBeenCalledTimes(1);
  });

  it("a page check's run row waits a BUSY out too", async () => {
    mocks.state.busyLeft = 1;
    const run = await runPageCheck("url.content", "apikey:test", {});
    expect(run.checkId).toBe("url.content");
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(mocks.withAudit).toHaveBeenCalledTimes(1);
  });

  it("a refusal that is no BUSY is thrown on the first attempt", async () => {
    mocks.state.otherError = Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    await expect(runUrlParity("apikey:test", {})).rejects.toMatchObject({ code: "P2002" });
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe("the page checks' fetchers (MIGD-SRC-TIMEOUT)", () => {
  it("the old site's reads its body on a budget of its own, inside the call's deadline; the new site's keeps one 8 s timer", async () => {
    const before = Date.now();
    await runPageCheck("url.content", "apikey:test", {});
    const after = Date.now();
    const [source, target] = mocks.state.fetchers;
    expect(source).toMatchObject({ allowHosts: ["shop.example.test", "www.shop.example.test"], timeoutMs: 8_000, bodyMsPerMiB: SOURCE_BODY_MS_PER_MIB });
    expect(source.abortAt).toBeGreaterThanOrEqual(before + RUN_BUDGET_MS);
    expect(source.abortAt).toBeLessThanOrEqual(after + RUN_BUDGET_MS);
    expect(target).toEqual({ allowHosts: ["new.example.test"], timeoutMs: 8_000 });
  });
});
