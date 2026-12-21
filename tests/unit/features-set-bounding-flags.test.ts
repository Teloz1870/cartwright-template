import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  BOUNDING_FLAG_KEYS,
  RUNTIME_TOGGLEABLE_KEYS,
} from "@/lib/feature-flags/manifest";
import { BOUNDING_FLAGS } from "../helpers/flag-reads";

/**
 * TRUST2-BOUNDING-FLAGS (B120 = b): a flag that bounds what an API key may do
 * (`apiDiscountBounds`) can be switched on with a key, never off. `features.set`
 * refuses a key's "off" with a 409 ToolRefusal, writes nothing, and the refusal
 * is audited; the admin chat (`operator-chat:`) and admin server actions
 * (`user:`) are unchanged, and so is every flag that does not bound keys.
 *
 * Mocks: the shared write core (applyFeatureOverride — so "nothing written"
 * means it was never called), the flag read (getFeatureView — so "nothing read"
 * means it was never called) and withAudit, recorded the way lib/audit.ts
 * records a call: ok:true with the result, or ok:false with the error's text.
 */

const mocks = vi.hoisted(() => ({
  applyFeatureOverride: vi.fn(),
  getFeatureView: vi.fn(),
  audits: [] as { meta: Record<string, unknown>; ok: boolean; errorMsg: string | null }[],
}));

vi.mock("@/lib/feature-flags/apply", () => ({ applyFeatureOverride: mocks.applyFeatureOverride }));
vi.mock("@/lib/feature-flags/status", () => ({ getFeatureView: mocks.getFeatureView }));
vi.mock("@/lib/audit", () => ({
  withAudit: async (meta: Record<string, unknown>, fn: () => Promise<unknown>) => {
    try {
      const result = await fn();
      mocks.audits.push({ meta, ok: true, errorMsg: null });
      return result;
    } catch (err) {
      mocks.audits.push({ meta, ok: false, errorMsg: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },
}));

const KEY = { actor: "apikey:k1", ip: "10.0.0.9", userAgent: "agent/1.0", requestId: "r1" } as never;
const CHAT = { actor: "operator-chat:u1" } as never;
const ADMIN = { actor: "user:u1" } as never;

const BOUNDING = [...BOUNDING_FLAG_KEYS];

beforeEach(() => {
  vi.resetModules();
  mocks.applyFeatureOverride.mockReset();
  mocks.applyFeatureOverride.mockImplementation(async (key: string, enabled: boolean) => ({
    ok: true,
    key,
    enabled,
    reset: false,
  }));
  mocks.getFeatureView.mockReset();
  mocks.audits.length = 0;
});

async function set(key: string, enabled: boolean, ctx: never) {
  const { setFeatureTool } = await import("@/lib/tools/features");
  return setFeatureTool.handler(setFeatureTool.input.parse({ key, enabled, confirm: true }), ctx);
}

describe("the bounding-flag list", () => {
  it("is one list: the test helper's set is the manifest's own", () => {
    expect(BOUNDING_FLAGS).toBe(BOUNDING_FLAG_KEYS);
  });

  it("is not empty, and every flag on it is runtime-toggleable, so features.set can reach it", () => {
    expect(BOUNDING.length).toBeGreaterThan(0);
    for (const key of BOUNDING) expect(RUNTIME_TOGGLEABLE_KEYS.has(key), key).toBe(true);
  });

  it("is named in the tool description an agent reads, with the refusal code", async () => {
    const { setFeatureTool } = await import("@/lib/tools/features");
    for (const key of BOUNDING) expect(setFeatureTool.description).toContain(key);
    expect(setFeatureTool.description).toContain("bounding_flag_admin_only");
  });
});

describe.each(BOUNDING)("features.set on the bounding flag %s", (key) => {
  it("an API key switching it off is refused with 409, nothing is read or written, and the refusal is audited", async () => {
    await expect(set(key, false, KEY)).rejects.toMatchObject({
      name: "ToolRefusal",
      code: "bounding_flag_admin_only",
      status: 409,
      message: expect.stringMatching(new RegExp(`'${key}'.*cannot switch it off.*Nothing was changed.*/admin/features`)),
    });
    expect(mocks.applyFeatureOverride).not.toHaveBeenCalled();
    // The refusal turns on the caller and the key alone: no flag state is read,
    // so a database outage cannot turn it into a yes (lib/tools/features.ts).
    expect(mocks.getFeatureView).not.toHaveBeenCalled();
    expect(mocks.audits).toHaveLength(1);
    expect(mocks.audits[0]).toMatchObject({
      ok: false,
      errorMsg: expect.stringContaining("cannot switch it off"),
      meta: {
        actor: "apikey:k1",
        tool: "features.set",
        args: { key, enabled: false },
        requestId: "r1",
        ip: "10.0.0.9",
        userAgent: "agent/1.0",
      },
    });
  });

  it("an API key switching it on goes through to the shared core as before", async () => {
    await expect(set(key, true, KEY)).resolves.toMatchObject({ ok: true, key, enabled: true });
    expect(mocks.applyFeatureOverride).toHaveBeenCalledWith(key, true, "apikey:k1");
  });

  it("the admin chat switching it off goes through unchanged", async () => {
    await expect(set(key, false, CHAT)).resolves.toMatchObject({ ok: true, key, enabled: false });
    expect(mocks.applyFeatureOverride).toHaveBeenCalledWith(key, false, "operator-chat:u1");
    expect(mocks.audits).toHaveLength(0);
  });

  it("an admin server action switching it off goes through unchanged", async () => {
    await expect(set(key, false, ADMIN)).resolves.toMatchObject({ ok: true, key, enabled: false });
    expect(mocks.applyFeatureOverride).toHaveBeenCalledWith(key, false, "user:u1");
  });
});

describe("features.set on a flag that does not bound keys", () => {
  it("an API key may still switch it off", async () => {
    const key = [...RUNTIME_TOGGLEABLE_KEYS].find((k) => !BOUNDING_FLAG_KEYS.has(k));
    expect(key).toBeDefined();
    await expect(set(key!, false, KEY)).resolves.toMatchObject({ ok: true, key, enabled: false });
    expect(mocks.applyFeatureOverride).toHaveBeenCalledWith(key, false, "apikey:k1");
    expect(mocks.audits).toHaveLength(0);
  });
});
