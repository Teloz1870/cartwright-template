import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * MIGD-SRC-TIMEOUT — one timer used to cover a GET's headers AND its body read,
 * so the old site's big page (up to 3 MiB, checks/page.ts) on a slow server
 * went inconclusive while it was still arriving. With `bodyMsPerMiB` the body
 * gets its own budget, scaled by the read's cap and started at the headers;
 * `abortAt` keeps every timer inside the run's deadline. Without them (the new
 * site's fetcher) the one timer covers both, as before. Through the real
 * `migrationGet`; DNS and fetch are faked, the body streams in timed chunks.
 */

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ ...dns, default: dns }));

import { bodyBudgetMs, migrationGet } from "@/lib/migration/fetch";

const URL_ = "https://old-shop.example/produkt/stor-side/";
const HOST = ["old-shop.example"];
const MIB = 1024 * 1024;

/** A 200 whose headers come at once and whose body comes in `chunks` pieces, `gapMs` apart; an abort errors the stream, as undici's does. */
function slowPage(chunks: number, gapMs: number) {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const signal = init?.signal ?? undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          controller.error(new DOMException("This operation was aborted", "AbortError"));
        });
      },
      pull(controller) {
        return new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            if (signal?.aborted) return resolve();
            sent++;
            controller.enqueue(new TextEncoder().encode(`<p>part ${sent}</p>`));
            if (sent === chunks) controller.close();
            resolve();
          }, gapMs);
        });
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
  });
}

beforeEach(() => {
  dns.lookup.mockImplementation(async () => [{ address: "203.0.113.10", family: 4 }]);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("migrationGet's body budget", () => {
  it("scales with the read's cap, in whole MiB, at least one", () => {
    expect(bodyBudgetMs(3 * MIB, 4_000)).toBe(12_000);
    expect(bodyBudgetMs(2.5 * MIB, 4_000)).toBe(12_000);
    expect(bodyBudgetMs(16 * 1024, 4_000)).toBe(4_000);
  });

  it("a body that streams past the header timeout is read whole when it has its own budget", async () => {
    vi.stubGlobal("fetch", slowPage(4, 80));
    const res = await migrationGet(URL_, { allowHosts: HOST, timeoutMs: 100, bodyMsPerMiB: 2_000, maxBytes: MIB });
    expect(res).toMatchObject({ outcome: "answer", status: 200, truncated: false });
    expect(res.outcome === "answer" && res.body).toBe("<p>part 1</p><p>part 2</p><p>part 3</p><p>part 4</p>");
  });

  it("without one (the new site's fetcher) the header timer still covers the body: the same page is inconclusive", async () => {
    vi.stubGlobal("fetch", slowPage(4, 80));
    const res = await migrationGet(URL_, { allowHosts: HOST, timeoutMs: 100, maxBytes: MIB });
    expect(res).toMatchObject({ outcome: "inconclusive", status: 200 });
  });

  it("the body budget never runs past abortAt: the run's deadline cuts the read", async () => {
    vi.stubGlobal("fetch", slowPage(4, 80));
    const res = await migrationGet(URL_, { allowHosts: HOST, timeoutMs: 100, bodyMsPerMiB: 2_000, maxBytes: MIB, abortAt: Date.now() + 150 });
    expect(res).toMatchObject({ outcome: "inconclusive", status: 200 });
  });

  it("a body slower than its own budget is still cut", async () => {
    vi.stubGlobal("fetch", slowPage(4, 80));
    const res = await migrationGet(URL_, { allowHosts: HOST, timeoutMs: 1_000, bodyMsPerMiB: 150, maxBytes: MIB });
    expect(res).toMatchObject({ outcome: "inconclusive", status: 200 });
  });
});
