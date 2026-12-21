// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * AUDIT-0691-MEDIA-RERUN: with `altTextAi` off the media cron returns early, so
 * "Re-run AI" queued an image for a daily run that never came. The button is
 * disabled with a hint, and the action refuses without touching the row.
 */

const m = vi.hoisted(() => ({
  altTextAi: false,
  update: vi.fn(async () => ({})),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/admin", () => ({ requireAdmin: async () => ({}) }));
vi.mock("@/lib/db", () => ({ prisma: { mediaAsset: { update: m.update } } }));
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

const { retryAltAction } = await import("@/app/admin/media/actions");
const { default: EditMediaForm } = await import("@/app/admin/media/[id]/EditMediaForm");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const empty = { altDa: "", altEn: "", title: "", caption: "", geoSnippet: "", suggestedSlug: "" };

beforeEach(() => {
  m.update.mockClear();
});

describe("retryAltAction", () => {
  it("refuses with altTextAi off and leaves the row alone", async () => {
    m.altTextAi = false;
    const result = await retryAltAction("a1");
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/altTextAi\) is off/) });
    expect(m.update).not.toHaveBeenCalled();
  });

  it("queues the row with altTextAi on", async () => {
    m.altTextAi = true;
    expect(await retryAltAction("a1")).toEqual({ ok: true });
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "a1" },
      data: { aiStatus: "pending", aiAttempts: 0, aiLastError: null },
    });
  });
});

describe("EditMediaForm Re-run AI", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  async function render(aiEnabled: boolean) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<EditMediaForm assetId="a1" initialValues={empty} canDelete={false} aiEnabled={aiEnabled} />);
    });
  }
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const rerun = () =>
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Re-run AI");

  it("is disabled with a hint when altTextAi is off", async () => {
    await render(false);
    expect(rerun()?.disabled).toBe(true);
    const hint = container.querySelector("#media-ai-off-hint");
    expect(hint?.textContent).toMatch(/AI alt text is off/);
    expect(rerun()?.getAttribute("aria-describedby")).toBe("media-ai-off-hint");
  });

  it("is enabled, without the hint, when altTextAi is on", async () => {
    await render(true);
    expect(rerun()?.disabled).toBe(false);
    expect(container.querySelector("#media-ai-off-hint")).toBeNull();
  });
});
