import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * MEDIA-AI-ALT-PRESERVE — the media-ai cron fills only the text fields a
 * MediaAsset has empty. It used to overwrite alt text a WooCommerce import
 * (`lib/woo/media-store.ts`) or a SitePack restore (`lib/sitepack/serialize.ts`)
 * had already written, because both leave the row `pending`.
 *
 * The helper is tested directly, and the cron route is driven for real with
 * only the database, the cron auth and the alt-text call stubbed.
 */

import type { UpdateMediaInput } from "@/app/admin/media/actions";
import {
  MEDIA_FILL_STATE_SELECT,
  MEDIA_TEXT_SELECT,
  PERSON_WRITTEN_MEDIA_FIELDS,
  fillEmptyMediaFields,
  fillsAnyText,
  needsGeneration,
  type PersonWrittenMediaField,
} from "@/lib/media/ai-fill";

// Type-level parity: the fields the cron keeps are exactly the ones the admin
// form lets a person write. A field added to either side alone fails `tsc`.
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const FORM_FIELDS_MATCH: Same<keyof UpdateMediaInput, PersonWrittenMediaField> = true;

const EMPTY = { altDa: null, altEn: null, title: null, caption: null, geoSnippet: null, suggestedSlug: null };

const GENERATED = {
  altDa: "AI alt da",
  altEn: "AI alt en",
  title: "AI title",
  caption: "AI caption",
  geoSnippet: "AI geo",
  suggestedSlug: "ai-slug",
};

describe("fillEmptyMediaFields", () => {
  it("fills every field of a row that has none", () => {
    expect(fillEmptyMediaFields(EMPTY, GENERATED)).toEqual(GENERATED);
  });

  it("treats null, empty and whitespace-only as empty", () => {
    const data = fillEmptyMediaFields(
      { altDa: null, altEn: "", title: "   ", caption: "\n\t", geoSnippet: " ", suggestedSlug: null },
      GENERATED,
    );
    expect(data).toEqual(GENERATED);
  });

  it("leaves out every field the row already holds", () => {
    const existing = {
      altDa: "Hegn i antracit",
      altEn: "Anthracite fence",
      title: "Owner title",
      caption: "Owner caption",
      geoSnippet: "Owner geo",
      suggestedSlug: "owner-slug",
    };
    expect(fillEmptyMediaFields(existing, GENERATED)).toEqual({});
  });

  it("keeps each field independently", () => {
    for (const field of PERSON_WRITTEN_MEDIA_FIELDS) {
      const data = fillEmptyMediaFields({ ...EMPTY, [field]: "kept" }, GENERATED);
      expect(data).not.toHaveProperty(field);
      expect(Object.keys(data)).toHaveLength(PERSON_WRITTEN_MEDIA_FIELDS.length - 1);
    }
  });

  it("selects exactly those fields for the re-read", () => {
    expect(Object.keys(MEDIA_TEXT_SELECT).sort()).toEqual([...PERSON_WRITTEN_MEDIA_FIELDS].sort());
    expect(Object.values(MEDIA_TEXT_SELECT).every((v) => v === true)).toBe(true);
  });

  it("covers exactly the fields the admin form lets a person write (checked by tsc above)", () => {
    expect(FORM_FIELDS_MATCH).toBe(true);
  });
});

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  generate: vi.fn(),
}));

async function runCron(row: Record<string, unknown>, reread?: Record<string, unknown>) {
  vi.resetModules();
  vi.doMock("@/lib/db", () => ({
    prisma: { mediaAsset: { findMany: mocks.findMany, findUnique: mocks.findUnique, update: mocks.update } },
  }));
  vi.doMock("@/brand.config", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/brand.config")>();
    return { ...real, brand: { ...real.brand, features: { ...real.brand.features, altTextAi: true } } };
  });
  vi.doMock("@/lib/cron/auth", () => ({ verifyCronRequest: () => null }));
  vi.doMock("@/lib/media/alt-text", () => ({ generateAltTextFromUrl: mocks.generate }));

  mocks.findMany.mockResolvedValue([
    { id: "asset-1", url: "https://blob.example/a.png", mime: "image/png", durationSec: null, aiAttempts: 0, ...row },
  ]);
  // Two reads: before the Gemini call (text + colours) and after it (text only),
  // the row as it stands then (same as the batch read unless the test says otherwise).
  mocks.findUnique.mockImplementation(async ({ select }: { select: Record<string, true> }) =>
    "dominantColors" in select ? { ...EMPTY, dominantColors: null, ...row } : (reread ?? { ...EMPTY, ...row }),
  );
  mocks.generate.mockResolvedValue({
    alt: { da: GENERATED.altDa, en: GENERATED.altEn },
    title: GENERATED.title,
    caption: GENERATED.caption,
    geoSnippet: GENERATED.geoSnippet,
    dominantColors: ["#000000", "#111111", "#222222"],
    suggestedFilename: GENERATED.suggestedSlug,
    model: "gemini-test",
  });

  const { GET } = await import("@/app/api/cron/media-ai/route");
  const res = await GET(new Request("http://localhost/api/cron/media-ai") as never);
  expect(res.status).toBe(200);
  expect(mocks.update).toHaveBeenCalledTimes(1);
  return mocks.update.mock.calls[0][0].data as Record<string, unknown>;
}

describe("the media-ai cron keeps text a row already has", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("a WooCommerce import's alt survives; the empty fields are filled", async () => {
    // media-store.ts fills the shop's alt into one locale's field and marks the row pending.
    const data = await runCron({ altDa: "Komposithegn Type 1, antracit", altEn: null, title: null, caption: null, geoSnippet: null, suggestedSlug: null });
    expect(data).not.toHaveProperty("altDa");
    expect(data.altEn).toBe(GENERATED.altEn);
    expect(data.title).toBe(GENERATED.title);
    expect(data.aiStatus).toBe("ok");
    expect(data.aiModel).toBe("gemini-test");
    expect(data.dominantColors).toBe(JSON.stringify(["#000000", "#111111", "#222222"]));
  });

  it("a restored SitePack's text survives in full", async () => {
    // serialize.ts carries alt, title, caption, geo and slug, and the restore resets aiStatus to pending.
    const data = await runCron({
      altDa: "Gemt alt",
      altEn: "Saved alt",
      title: "Saved title",
      caption: "Saved caption",
      geoSnippet: "Saved geo",
      suggestedSlug: "saved-slug",
    });
    for (const field of PERSON_WRITTEN_MEDIA_FIELDS) expect(data).not.toHaveProperty(field);
    expect(data.aiStatus).toBe("ok");
  });

  it("a fresh upload with no text gets every generated field", async () => {
    const data = await runCron({ altDa: null, altEn: null, title: null, caption: null, geoSnippet: null, suggestedSlug: null });
    expect(data).toMatchObject(GENERATED);
  });

  it("text the owner saves while Gemini runs is kept (the fields are read again before the write)", async () => {
    const data = await runCron(EMPTY, { ...EMPTY, altDa: "Ejerens alt", title: "Owner title" });
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { id: "asset-1" }, select: MEDIA_TEXT_SELECT });
    const textReread = mocks.findUnique.mock.calls.findIndex(([args]) => !("dominantColors" in args.select));
    expect(mocks.findUnique.mock.invocationCallOrder[textReread]).toBeGreaterThan(mocks.generate.mock.invocationCallOrder[0]);
    expect(data).not.toHaveProperty("altDa");
    expect(data).not.toHaveProperty("title");
    expect(data.altEn).toBe(GENERATED.altEn);
    expect(data.caption).toBe(GENERATED.caption);
  });
});

describe("the admin's 'Re-run AI' feedback", () => {
  it("promises no shorter wait than the cron's schedule in vercel.json", async () => {
    const fs = await import("node:fs");
    const crons: Array<{ path: string; schedule: string }> = JSON.parse(fs.readFileSync("vercel.json", "utf8")).crons;
    const schedule = crons.find((c) => c.path === "/api/cron/media-ai")?.schedule;
    const form = fs.readFileSync("app/admin/media/[id]/EditMediaForm.tsx", "utf8");
    const feedback = form.match(/setFeedback\("(Queued\.[^"]*)"\)/)?.[1] ?? "";
    expect(feedback).not.toBe("");
    // Minute and hour fields fixed ⇒ the route runs once a day, so the text may
    // not promise minutes or hours.
    if (schedule && /^\d+ \d+ \* \* \*$/.test(schedule)) {
      expect(feedback).toMatch(/once a day/);
      expect(feedback).not.toMatch(/\bmin(ute)?s?\b|\bhours?\b/i);
      // A run takes at most MAX_ASSETS_PER_RUN rows, oldest first, so after a big
      // import a re-run waits more than one run: the text names the cap and does
      // not promise "the next" run (falsifier, #868 R3).
      const route = fs.readFileSync("app/api/cron/media-ai/route.ts", "utf8");
      const cap = route.match(/const MAX_ASSETS_PER_RUN = (\d+);/)?.[1];
      expect(cap).toBeDefined();
      expect(feedback).toContain(`up to ${cap} queued images, oldest first`);
      expect(feedback).not.toMatch(/\bnext\b/i);
      // The confirm dialog may not say the run overwrites what the owner wrote.
      const confirmText = form.match(/confirm\("(Reset AI status[^"]*)"\)/)?.[1] ?? "";
      expect(confirmText).not.toBe("");
      expect(confirmText).not.toMatch(/overwrite/i);
    } else {
      expect.fail(`update this test for the media-ai schedule "${schedule}"`);
    }
  });
});

const FILLED = {
  altDa: "Gemt alt",
  altEn: "Saved alt",
  title: "Saved title",
  caption: "Saved caption",
  geoSnippet: "Saved geo",
  suggestedSlug: "saved-slug",
};

describe("needsGeneration / fillsAnyText", () => {
  it("needs a generation while any text field or the colours are empty", () => {
    expect(needsGeneration({ ...FILLED, dominantColors: '["#000000"]' })).toBe(false);
    expect(needsGeneration({ ...FILLED, dominantColors: null })).toBe(true);
    expect(needsGeneration({ ...FILLED, dominantColors: "  " })).toBe(true);
    for (const field of PERSON_WRITTEN_MEDIA_FIELDS) {
      expect(needsGeneration({ ...FILLED, [field]: " ", dominantColors: '["#000000"]' })).toBe(true);
    }
  });

  it("the pre-call read selects the text fields plus the colours", () => {
    expect(Object.keys(MEDIA_FILL_STATE_SELECT).sort()).toEqual([...PERSON_WRITTEN_MEDIA_FIELDS, "dominantColors"].sort());
  });

  it("counts only real text as filled", () => {
    expect(fillsAnyText({})).toBe(false);
    expect(fillsAnyText({ geoSnippet: null, caption: "  " })).toBe(false);
    expect(fillsAnyText({ geoSnippet: null, altEn: "Anthracite fence" })).toBe(true);
  });
});

describe("the media-ai cron spends no Gemini call and claims no text it did not write", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not call Gemini when every field, colours included, is already filled", async () => {
    vi.resetModules();
    vi.doMock("@/lib/db", () => ({
      prisma: { mediaAsset: { findMany: mocks.findMany, findUnique: mocks.findUnique, update: mocks.update } },
    }));
    vi.doMock("@/brand.config", async (importOriginal) => {
      const real = await importOriginal<typeof import("@/brand.config")>();
      return { ...real, brand: { ...real.brand, features: { ...real.brand.features, altTextAi: true } } };
    });
    vi.doMock("@/lib/cron/auth", () => ({ verifyCronRequest: () => null }));
    vi.doMock("@/lib/media/alt-text", () => ({ generateAltTextFromUrl: mocks.generate }));
    const row = { ...FILLED, dominantColors: '["#000000","#111111","#222222"]' };
    mocks.findMany.mockResolvedValue([
      { id: "asset-1", url: "https://blob.example/a.png", mime: "image/png", durationSec: null, aiAttempts: 0, ...row },
    ]);
    mocks.findUnique.mockResolvedValue(row);

    const { GET } = await import("@/app/api/cron/media-ai/route");
    const res = await GET(new Request("http://localhost/api/cron/media-ai") as never);
    expect(res.status).toBe(200);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update.mock.calls[0][0]).toEqual({ where: { id: "asset-1" }, data: { aiStatus: "ok", aiLastError: null } });
  });

  it("calls Gemini for the colours alone, and then names no model for the text", async () => {
    // dominantColors is the one field only Gemini fills: a restored SitePack with all six
    // text fields but no colours still needs the call.
    const data = await runCron(FILLED);
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(data.dominantColors).toBe(JSON.stringify(["#000000", "#111111", "#222222"]));
    expect(data).not.toHaveProperty("aiModel");
    for (const field of PERSON_WRITTEN_MEDIA_FIELDS) expect(data).not.toHaveProperty(field);
  });
});

describe("the media-ai cron survives an image deleted while it runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function runTwo(setup: () => void) {
    vi.resetModules();
    vi.doMock("@/lib/db", () => ({
      prisma: { mediaAsset: { findMany: mocks.findMany, findUnique: mocks.findUnique, update: mocks.update } },
    }));
    vi.doMock("@/brand.config", async (importOriginal) => {
      const real = await importOriginal<typeof import("@/brand.config")>();
      return { ...real, brand: { ...real.brand, features: { ...real.brand.features, altTextAi: true } } };
    });
    vi.doMock("@/lib/cron/auth", () => ({ verifyCronRequest: () => null }));
    vi.doMock("@/lib/media/alt-text", () => ({ generateAltTextFromUrl: mocks.generate }));
    const base = { url: "https://blob.example/a.png", mime: "image/png", durationSec: null, aiAttempts: 0, ...EMPTY };
    mocks.findMany.mockResolvedValue([
      { id: "gone", ...base },
      { id: "kept", ...base },
    ]);
    mocks.generate.mockResolvedValue({
      alt: { da: GENERATED.altDa, en: GENERATED.altEn },
      title: GENERATED.title,
      caption: GENERATED.caption,
      geoSnippet: GENERATED.geoSnippet,
      dominantColors: ["#000000", "#111111", "#222222"],
      suggestedFilename: GENERATED.suggestedSlug,
      model: "gemini-test",
    });
    setup();
    const { GET } = await import("@/app/api/cron/media-ai/route");
    const res = await GET(new Request("http://localhost/api/cron/media-ai") as never);
    expect(res.status).toBe(200);
    return (await res.json()) as { processed: number; results: Array<{ assetId: string; outcome: string; reason?: string }> };
  }

  it("the re-read after Gemini finds no row: nothing is written for it and the next image is processed", async () => {
    const body = await runTwo(() => {
      mocks.findUnique.mockImplementation(async ({ where, select }: { where: { id: string }; select: Record<string, true> }) =>
        where.id === "gone" && !("dominantColors" in select) ? null : { ...EMPTY, dominantColors: null },
      );
      mocks.update.mockResolvedValue({});
    });
    expect(mocks.update.mock.calls.map(([args]) => args.where.id)).toEqual(["kept"]);
    expect(body.results).toEqual([
      { assetId: "gone", outcome: "skipped", reason: "asset deleted during the run" },
      { assetId: "kept", outcome: "ok" },
    ]);
  });

  it("the update throws P2025 (row deleted between read and write): the run goes on", async () => {
    const body = await runTwo(() => {
      mocks.findUnique.mockResolvedValue({ ...EMPTY, dominantColors: null });
      mocks.update.mockImplementation(async ({ where }: { where: { id: string } }) => {
        if (where.id === "gone") throw Object.assign(new Error("Record to update not found."), { code: "P2025" });
        return {};
      });
    });
    expect(body.results).toEqual([
      { assetId: "gone", outcome: "skipped", reason: "asset deleted during the run" },
      { assetId: "kept", outcome: "ok" },
    ]);
    expect(mocks.update.mock.calls.at(-1)?.[0].data.aiModel).toBe("gemini-test");
  });

  it("a Gemini failure on an image that is deleted meanwhile does not kill the run", async () => {
    const body = await runTwo(() => {
      mocks.findUnique.mockResolvedValue({ ...EMPTY, dominantColors: null });
      mocks.generate.mockRejectedValueOnce(new Error("boom"));
      mocks.update.mockImplementation(async ({ where }: { where: { id: string } }) => {
        if (where.id === "gone") throw Object.assign(new Error("Record to update not found."), { code: "P2025" });
        return {};
      });
    });
    expect(body.results.map((r) => [r.assetId, r.outcome])).toEqual([
      ["gone", "skipped"],
      ["kept", "ok"],
    ]);
  });

  it("any other database error on the write is not swallowed", async () => {
    await expect(
      (async () => {
        vi.resetModules();
        vi.doMock("@/lib/db", () => ({
          prisma: { mediaAsset: { findMany: mocks.findMany, findUnique: mocks.findUnique, update: mocks.update } },
        }));
        vi.doMock("@/brand.config", async (importOriginal) => {
          const real = await importOriginal<typeof import("@/brand.config")>();
          return { ...real, brand: { ...real.brand, features: { ...real.brand.features, altTextAi: true } } };
        });
        vi.doMock("@/lib/cron/auth", () => ({ verifyCronRequest: () => null }));
        vi.doMock("@/lib/media/alt-text", () => ({ generateAltTextFromUrl: mocks.generate }));
        mocks.findMany.mockResolvedValue([
          { id: "a", url: "https://blob.example/a.png", mime: "image/png", durationSec: null, aiAttempts: 0, ...EMPTY },
        ]);
        mocks.findUnique.mockResolvedValue({ ...EMPTY, dominantColors: null });
        mocks.generate.mockRejectedValueOnce(new Error("boom"));
        mocks.update.mockRejectedValue(Object.assign(new Error("database is locked"), { code: "P1008" }));
        const { GET } = await import("@/app/api/cron/media-ai/route");
        return GET(new Request("http://localhost/api/cron/media-ai") as never);
      })(),
    ).rejects.toThrow("database is locked");
  });
});
