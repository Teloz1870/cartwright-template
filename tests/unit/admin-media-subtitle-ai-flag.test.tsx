import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * ADMIN-DK-LEAKS-1215 (media half): `/admin/media` told every shop that alt text
 * and SEO/GEO metadata "are generated automatically by Gemini", also with
 * `altTextAi` off — where the media-ai cron returns early and nothing is ever
 * generated. The subtitle now reads the same `brand.features.altTextAi` the
 * detail page and the cron read.
 */

const m = vi.hoisted(() => ({ altTextAi: false }));

vi.mock("@/lib/admin", () => ({ requireAdmin: async () => ({}) }));
vi.mock("@/lib/db", () => ({
  prisma: {
    mediaAsset: {
      findMany: async () => [],
      groupBy: async () => [],
    },
  },
}));
vi.mock("@/brand.config", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/brand.config")>();
  return {
    ...real,
    brand: {
      ...real.brand,
      get features() {
        return { ...real.brand.features, altTextAi: m.altTextAi };
      },
    },
  };
});

const { default: AdminMediaPage } = await import("@/app/admin/media/page");

async function render(altTextAi: boolean): Promise<string> {
  m.altTextAi = altTextAi;
  const el = await AdminMediaPage({ searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(el);
}

describe("/admin/media subtitle", () => {
  it("does not claim Gemini writes alt text when altTextAi is off", async () => {
    const html = await render(false);
    expect(html).toContain("A central overview of every uploaded image + video.");
    expect(html).not.toMatch(/Gemini/);
    expect(html).not.toMatch(/generated automatically/);
    expect(html).toContain("AI alt text is off");
  });

  it("names the Gemini generation when altTextAi is on", async () => {
    const html = await render(true);
    expect(html).toContain("Alt text and SEO/GEO metadata are generated automatically by Gemini.");
    expect(html).not.toContain("AI alt text is off");
  });
});
