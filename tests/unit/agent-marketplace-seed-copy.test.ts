import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { IndustryTemplate } from "@/industry-templates/types";

/**
 * DRØM34-a — the agent-marketplace template must not promise a payment path
 * that does not exist.
 *
 * Its seed text told buyer agents (and the owner reading the seeded About
 * page) that they "pay via /api/escrow/verify", that the route "releases
 * funds once a PoTE is submitted", and that bulk fulfilment includes
 * "payment via escrow". `/api/escrow/verify` can only RELEASE an
 * `EscrowTransaction` that already exists in `funded`/`disputed`, and no code
 * path creates or funds one (`git grep 'escrowTransaction.create' -- lib app`
 * is empty). So the advertised payment step could never run. The text now
 * describes the negotiation as it is and says the A2A flow is not connected
 * to a payment.
 *
 * Scaffold rule: `tests/unit/` ships to every customer scaffold, and the
 * template is only meaningful where `industry-templates/agent-marketplace/`
 * exists. Where it is absent the file skips deliberately — but in the engine
 * checkout (probe: `.github/sync-excludes.txt`, which never reaches a
 * scaffold) the template must be there, so the guard cannot skip silently at
 * home.
 */
const ROOT = process.cwd();
const SEED_REL = "industry-templates/agent-marketplace/seed-data.ts";
const hasSeed = existsSync(join(ROOT, SEED_REL));
const isEngineCheckout = existsSync(join(ROOT, ".github", "sync-excludes.txt"));

/** Phrasings that present escrow as how a buyer pays. */
const ESCROW_AS_PAYMENT = [
  /\/api\/escrow\/verify/i,
  /pay(?:s|ment)?\s+(?:is\s+)?(?:made\s+)?(?:via|through|with)\s+(?:the\s+)?escrow/i,
  /releases?\s+(?:the\s+)?funds/i,
];

/** Every string a scaffolded shop seeds from the template, in one list. */
function seededStrings(t: IndustryTemplate): string[] {
  const out: string[] = [t.label, t.description];
  for (const c of t.categories) out.push(c.name, c.description ?? "");
  for (const p of t.pages) {
    out.push(p.title, p.body);
    for (const tr of Object.values(p.translations ?? {})) {
      out.push(tr?.title ?? "", tr?.body ?? "");
    }
  }
  for (const p of t.products) out.push(p.name, p.description ?? "");
  return out.filter(Boolean);
}

describe("the agent-marketplace template exists where it must", () => {
  it.skipIf(!isEngineCheckout)("is present in the engine checkout", () => {
    expect(hasSeed, `${SEED_REL} is missing from the engine`).toBe(true);
  });
});

describe.skipIf(!hasSeed)("the agent-marketplace seed text does not promise payment via escrow", () => {
  const load = async () =>
    (await import("@/industry-templates/agent-marketplace/seed-data")).agentMarketplaceTemplate;

  it("reads a non-trivial amount of seeded text (guards the checks below)", async () => {
    const strings = seededStrings(await load());
    expect(strings.join("\n").length).toBeGreaterThan(800);
    // The patterns have teeth on the text this slice removed.
    const removed = [
      "pay via /api/agent-card + /api/negotiate + /api/escrow/verify",
      "`POST /api/escrow/verify` releases funds once a Proof-of-Task-Execution (PoTE) is submitted.",
      "validation, payment via escrow, shipping",
    ];
    for (const bad of removed) {
      expect(ESCROW_AS_PAYMENT.some((re) => re.test(bad)), bad).toBe(true);
    }
  });

  it("names no escrow route or escrow payment in any seeded string", async () => {
    const hits = seededStrings(await load()).flatMap((s) =>
      ESCROW_AS_PAYMENT.filter((re) => re.test(s)).map((re) => `${re} in: ${s.slice(0, 120)}`),
    );
    expect(hits, hits.join("\n")).toEqual([]);
  });

  it("tells the reader the A2A flow is not connected to a payment", async () => {
    const t = await load();
    const about = t.pages.find((p) => p.slug === "about");
    expect(about, "the template must seed its About page").toBeDefined();
    expect(about!.body).toMatch(/not connected to a payment/);
    expect(about!.body).toMatch(/does not create an order and does not take a payment/);
    expect(t.description).toMatch(/not connected to a payment/);
  });

  it("the source comment no longer says buyers pay via /api/escrow/verify", () => {
    const source = readFileSync(join(ROOT, SEED_REL), "utf8");
    expect(source).not.toMatch(/pay\s+via\s+\/api\/escrow\/verify/i);
  });
});
