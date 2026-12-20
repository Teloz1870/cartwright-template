import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * HØST-KZ-2-a — shouldShowSetupWizard() remembers an OBSERVED
 * `setupComplete === true` for 60 s, so a completed shop's storefront layout
 * stops reading BrandingSettings on every page view. Only true is remembered:
 * the false branch (and the product count after it) and a DB error behave
 * exactly as before.
 */

const mocks = vi.hoisted(() => ({
  prisma: {
    brandingSettings: { findUnique: vi.fn(), upsert: vi.fn() },
    product: { count: vi.fn() },
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/branding-defaults", () => ({ brandingCreateDefaults: () => ({}) }));

import {
  SETUP_COMPLETE_TTL_MS,
  forgetSetupComplete,
  markSetupComplete,
  shouldShowSetupWizard,
} from "@/lib/setup-wizard";

const findUnique = mocks.prisma.brandingSettings.findUnique;
const count = mocks.prisma.product.count;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-19T12:00:00Z"));
  forgetSetupComplete();
  findUnique.mockReset();
  count.mockReset();
  mocks.prisma.brandingSettings.upsert.mockReset();
  mocks.prisma.brandingSettings.upsert.mockResolvedValue({});
  count.mockResolvedValue(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("shouldShowSetupWizard — remembered setupComplete", () => {
  it("the TTL is 60 seconds", () => {
    expect(SETUP_COMPLETE_TTL_MS).toBe(60_000);
  });

  it("a warm cache answers false with 0 DB calls within 60 s", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await expect(shouldShowSetupWizard()).resolves.toBe(false);
    expect(findUnique).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(SETUP_COMPLETE_TTL_MS - 1);
    findUnique.mockClear();
    await expect(shouldShowSetupWizard()).resolves.toBe(false);
    await expect(shouldShowSetupWizard()).resolves.toBe(false);
    expect(findUnique).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it("after 60 s the next call reads the DB once again — and sees a restored false", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await shouldShowSetupWizard();

    vi.advanceTimersByTime(SETUP_COMPLETE_TTL_MS);
    findUnique.mockClear();
    // e.g. a database restored to setupComplete=false, still without products
    findUnique.mockResolvedValue({ setupComplete: false });
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledTimes(1);
  });

  it("cached hits do not slide the TTL: a busy shop reads the DB again 60 s after the DB answered", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await shouldShowSetupWizard(); // the DB answered true at t = 0
    findUnique.mockClear();

    // Storefront views inside the window: every one is answered from the cache…
    vi.advanceTimersByTime(30_000);
    await expect(shouldShowSetupWizard()).resolves.toBe(false);
    vi.advanceTimersByTime(SETUP_COMPLETE_TTL_MS - 30_000 - 1); // t = 59.999 s
    await expect(shouldShowSetupWizard()).resolves.toBe(false);
    expect(findUnique).not.toHaveBeenCalled();

    // …but none of them restarts the 60 s: at t = 60 s the DB is read again and a
    // database restored to setupComplete=false is seen, however busy the shop is.
    vi.advanceTimersByTime(1);
    findUnique.mockResolvedValue({ setupComplete: false });
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it("a wall clock stepped back an hour neither drops nor extends the answer", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await shouldShowSetupWizard();

    vi.setSystemTime(new Date("2026-12-19T11:00:00Z")); // an hour earlier
    findUnique.mockClear();
    await shouldShowSetupWizard();
    expect(findUnique).not.toHaveBeenCalled();

    vi.advanceTimersByTime(SETUP_COMPLETE_TTL_MS); // 60 s of real time
    await shouldShowSetupWizard();
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it("a wall clock stepped back inside the TTL does not stretch it past 60 s of real time", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await shouldShowSetupWizard(); // remembered at 12:00:00

    vi.advanceTimersByTime(50_000); // 50 s of real time
    vi.setSystemTime(new Date("2026-12-19T12:00:10Z")); // NTP steps the wall clock back 40 s
    vi.advanceTimersByTime(10_000); // 60 s of real time in all

    findUnique.mockClear();
    findUnique.mockResolvedValue({ setupComplete: false }); // restored database
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it("an answer that expired never comes back after the DB was seen false", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await shouldShowSetupWizard(); // remembered at 12:00:00

    vi.advanceTimersByTime(SETUP_COMPLETE_TTL_MS); // expired
    vi.setSystemTime(new Date("2026-12-19T11:59:50Z")); // wall clock stepped back
    findUnique.mockResolvedValue({ setupComplete: false }); // restored database
    await expect(shouldShowSetupWizard()).resolves.toBe(true);

    vi.advanceTimersByTime(10_000); // the wall clock reads 12:00:00 again
    findUnique.mockClear();
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it("markSetupComplete() makes the next call answer with 0 DB calls", async () => {
    await markSetupComplete();
    expect(mocks.prisma.brandingSettings.upsert).toHaveBeenCalledTimes(1);

    await expect(shouldShowSetupWizard()).resolves.toBe(false);
    expect(findUnique).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it("a failed markSetupComplete() write remembers nothing", async () => {
    mocks.prisma.brandingSettings.upsert.mockRejectedValue(new Error("db down"));
    await expect(markSetupComplete()).rejects.toThrow("db down");

    findUnique.mockResolvedValue({ setupComplete: false });
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it("false is never remembered: every call reads setupComplete and counts products", async () => {
    findUnique.mockResolvedValue({ setupComplete: false });
    count.mockResolvedValue(0);
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(2);
    expect(count).toHaveBeenCalledTimes(2);

    // An existing deploy (products, setupComplete=false) is not remembered either.
    count.mockResolvedValue(4);
    await expect(shouldShowSetupWizard()).resolves.toBe(false);
    await expect(shouldShowSetupWizard()).resolves.toBe(false);
    expect(findUnique).toHaveBeenCalledTimes(4);
    expect(count).toHaveBeenCalledTimes(4);
  });

  it("a missing BrandingSettings row is not remembered", async () => {
    findUnique.mockResolvedValue(null);
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it("a DB error still rejects, and is not remembered", async () => {
    findUnique.mockRejectedValue(new Error("db down"));
    await expect(shouldShowSetupWizard()).rejects.toThrow("db down");
    await expect(shouldShowSetupWizard()).rejects.toThrow("db down");
    expect(findUnique).toHaveBeenCalledTimes(2);

    findUnique.mockResolvedValue({ setupComplete: false });
    count.mockRejectedValue(new Error("count down"));
    await expect(shouldShowSetupWizard()).rejects.toThrow("count down");
    count.mockResolvedValue(0);
    await expect(shouldShowSetupWizard()).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(4);
  });

  it("forgetSetupComplete() drops the remembered answer", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await shouldShowSetupWizard();
    forgetSetupComplete();
    findUnique.mockClear();
    await shouldShowSetupWizard();
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it("a second copy of the module (another server chunk) shares the answer for the same client", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await shouldShowSetupWizard();

    vi.resetModules();
    const copy = await import("@/lib/setup-wizard");
    findUnique.mockClear();
    await expect(copy.shouldShowSetupWizard()).resolves.toBe(false);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("another Prisma client (another database) never reads this client's answer", async () => {
    findUnique.mockResolvedValue({ setupComplete: true });
    await shouldShowSetupWizard();

    const other = {
      brandingSettings: { findUnique: vi.fn().mockResolvedValue({ setupComplete: false }) },
      product: { count: vi.fn().mockResolvedValue(0) },
    };
    vi.resetModules();
    vi.doMock("@/lib/db", () => ({ prisma: other }));
    try {
      const copy = await import("@/lib/setup-wizard");
      await expect(copy.shouldShowSetupWizard()).resolves.toBe(true);
      expect(other.brandingSettings.findUnique).toHaveBeenCalledTimes(1);
    } finally {
      vi.doMock("@/lib/db", () => ({ prisma: mocks.prisma })); // restore, not unmock
      vi.resetModules(); // drop the copies bound to `other`, so a later test imports fresh ones
    }
  });
});
