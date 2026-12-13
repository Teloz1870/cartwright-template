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

import { MEDIA_TEXT_SELECT, PERSON_WRITTEN_MEDIA_FIELDS, fillEmptyMediaFields } from "@/lib/media/ai-fill";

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

  it("covers exactly the fields the admin form lets a person write", async () => {
    const actions = await import("node:fs").then((fs) =>
      fs.readFileSync("app/admin/media/actions.ts", "utf8"),
    );
    const block = actions.match(/export type UpdateMediaInput = \{([\s\S]*?)\};/)?.[1] ?? "";
    const formFields = [...block.matchAll(/^\s*(\w+)\??:/gm)].map((m) => m[1]).sort();
    expect(formFields.length).toBeGreaterThan(0);
    expect([...PERSON_WRITTEN_MEDIA_FIELDS].sort()).toEqual(formFields);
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
  // The re-read after the Gemini call: the row as it stands then (same as the batch read unless the test says otherwise).
  mocks.findUnique.mockResolvedValue(reread ?? { ...EMPTY, ...row });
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
    expect(mocks.findUnique.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.generate.mock.invocationCallOrder[0]);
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
