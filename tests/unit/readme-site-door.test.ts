import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { inferDesignFromIndustry } from "@/designs/options";

/**
 * The plain-website door, in the files that ship INSIDE every scaffold. An AI
 * that reads this README after scaffolding `--profile site` must find the
 * site named first, told what does not apply to it, and pointed at
 * docs/simple-site.md — the 2026-09-06 incident's AI read a README about
 * DATABASE_URL and concluded "requires a database". Engine-only (the CLI may
 * rewrite the README it ships): same probe as repo-hygiene.test.ts.
 */
const ROOT = join(__dirname, "..", "..");
const isEngineCheckout = existsSync(join(ROOT, ".github", "sync-excludes.txt"));

describe.skipIf(!isEngineCheckout)("the site door inside the scaffold", () => {
  // Read in beforeAll: a skipped describe's body still runs at collection, and a scaffold without
  // these files (a materialised site has no route.static.ts) would fail there (TEST-SKIPIF-COLLECT).
  let readme = "";
  let guide = "";
  let llms = "";
  let llmsSite = "";
  beforeAll(() => {
    readme = readFileSync(join(ROOT, "README.md"), "utf8");
    guide = readFileSync(join(ROOT, "docs", "simple-site.md"), "utf8");
    llms = readFileSync(join(ROOT, "app", "llms.txt", "route.ts"), "utf8");
    llmsSite = readFileSync(join(ROOT, "app", "llms.txt", "route.static.ts"), "utf8");
  });
  const briefings = ["AGENTS.md", ".claude/CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md", ".cursor/rules/cartwright.mdc", ".windsurfrules", "DEPLOY.md"];

  it("README: the site command comes first in the first command block, and the lede is qualified", () => {
    const block = readme.match(/```bash\n([\s\S]*?)```/)![1];
    const lines = block.split("\n").filter((l) => l.startsWith("npx create-cartwright"));
    expect(lines[0]).toContain("--profile site");
    expect(lines.some((l) => /my-shop\s/.test(l))).toBe(true);
    expect(readme).toMatch(/design — and, when you want them, database and backend/);
    // The stack sentence right under it must not put Prisma/Stripe before the door unqualified.
    expect(readme).toMatch(/Prisma,\s+Stripe and the Model Context Protocol in the database-backed profiles/);
    expect(readme).not.toMatch(/\*\*A real site with design, database and backend/);
  });

  it("README: a 'Just a website?' section, the in-scaffold pointer, and the env-var scope", () => {
    expect(readme).toContain("## Just a website? (`--profile site`)");
    expect(readme).toContain("Reading this README inside a scaffold?");
    expect(readme).toContain("the agent-tools, database, admin, sign-in and env-var sections");
    expect(readme).toMatch(/[Ss]tart with `docs\/simple-site\.md`/);
    const envIdx = readme.indexOf("## Required env vars");
    expect(readme.slice(envIdx, envIdx + 300)).toContain("a `site` scaffold boots and builds with none of these");
  });

  it("docs/simple-site.md's receipt names a released version, no more than one behind — and lives in one place", () => {
    // The shape assertions below match any version forever, so the guide kept
    // citing create-cartwright@2.9.3 / engine v0.56.1 inside the v0.56.2
    // scaffolds that shipped it: a receipt for a different purchase, with every
    // gate green. The engine version is in this repo, so the check is exact.
    // "This release" cannot mean the version being cut: a receipt only exists
    // after the tag, because the scaffold gate measures the PUBLISHED pair. An
    // assertion demanding the new version would make every release PR go red
    // until someone invented a number — and the shape regexes below would then
    // certify the invention. The honest rule: the guide must cite a RELEASED
    // version, and be at most one release behind this repo.
    const released = [...readFileSync(join(ROOT, "CHANGELOG.md"), "utf8").matchAll(/^## (v\d+\.\d+\.\d+)/gm)].map((m) => m[1]);
    const cited = /engine (v\d+\.\d+\.\d+) \(/.exec(guide)?.[1];
    expect(cited, "the Measured block must cite an engine version").toBeTruthy();
    expect(released, `the guide cites ${cited}, which is not a released version`).toContain(cited);
    expect(
      released.indexOf(cited!),
      `the guide cites ${cited} but ${released[0]} and ${released[1]} have shipped since — re-measure on the published pair and refresh it`,
    ).toBeLessThanOrEqual(1);
    // And the receipt lives in ONE place, so a re-measurement is one edit.
    expect(
      readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"),
      "the changelog must not carry a second copy of the measured run",
    ).not.toMatch(/release scaffold gate run \d{6,}/);
  });

  it("docs/simple-site.md: what you edit, measured with provenance, honest limits", () => {
    for (const h of ["## What you edit", "## Measured", "## Honest limits"]) expect(guide).toContain(h);
    // Provenance: dated, versioned (CLI + engine), keyed to a gate run — never typed.
    expect(guide).toMatch(/\b\d{4}-\d{2}-\d{2}\b/);
    expect(guide).toMatch(/create-cartwright@\d+\.\d+\.\d+/);
    expect(guide).toMatch(/engine v\d+\.\d+\.\d+ \([0-9a-f]{7}\)/);
    expect(guide).toMatch(/release scaffold gate run \d{6,}/);
    expect(guide).toContain("Not a static export");
    expect(guide).toContain("RESEND_API_KEY");
  });

  /**
   * DRØM31-a. The guide used to end a site owner's growth path at "scaffold
   * light or full instead" — no word on what to carry across, what to merge,
   * or where the site's past inquiries are. Each step of the recipe rests on a
   * fact about the engine, so the step is pinned together with that fact: if
   * the fact changes, the sentence has to change with it.
   */
  it("docs/simple-site.md: 'When you outgrow it' carries the recipe, and each step is still true", () => {
    const start = guide.indexOf("## When you outgrow it");
    expect(start, "the outgrow section is gone").toBeGreaterThan(-1);
    const end = guide.indexOf("\n## ", start + 1);
    const section = guide.slice(start, end === -1 ? undefined : end);

    // The four things a re-scaffold silently loses without being told.
    expect(section).toContain("npx create-cartwright@latest my-site");
    expect(section).toMatch(/the files you added to `public\/`/);
    expect(section).toContain("**Merge `brand.config.ts` and `messages/` — do not overwrite them.**");
    expect(section).toContain("**Old inquiries stay in your mail.**");
    expect(section).toMatch(/Going to be a shop\? Use `--profile full`/);

    // "Old inquiries stay in your mail": the site variant mails and stores
    // nothing; the database variant stores the Lead row /admin/leads lists.
    const staticRoute = readFileSync(join(ROOT, "app", "api", "inquiries", "route.static.ts"), "utf8");
    expect(staticRoute).toContain("sendContactMail");
    expect(staticRoute).not.toMatch(/prisma|@\/lib\/db/);
    expect(readFileSync(join(ROOT, "app", "api", "inquiries", "route.ts"), "utf8")).toContain("prisma.lead.create");
    expect(section).toContain("`/admin/leads`");

    // "Leave everything else": every file the section calls a seam is one the
    // site profile really swaps for its no-database variant.
    const manifest = JSON.parse(readFileSync(join(ROOT, "scaffold", "manifest.json"), "utf8")) as {
      modules: { slug: string; files: string[]; seams: string[] }[];
    };
    const siteModules = manifest.modules.filter((m) => m.slug === "core" || m.slug === "contact-form");
    const siteSeams = new Set(siteModules.flatMap((m) => m.seams));
    const seamLine = section.split(/\n(?=\d+\. )/).find((p) => p.includes("lists as `seams`"));
    expect(seamLine, "the seams step is gone").toBeTruthy();
    const named = [...seamLine!.matchAll(/`([^`]+\.tsx?)`/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThanOrEqual(3);
    for (const p of named) expect(siteSeams, `${p} is not a site-profile seam`).toContain(p);

    // The packs named as site-but-not-light really ship in a site scaffold
    // (claimed by core). The light half of that sentence is the CLI's
    // LIGHT_PRUNED_DESIGNS, which lives in cartwright-app.
    const coreFiles = manifest.modules.find((m) => m.slug === "core")!.files;
    for (const slug of ["saas-dark", "corporate-baseline", "stack"]) {
      expect(section).toContain(`\`${slug}\``);
      expect(coreFiles, `designs/${slug} no longer ships in site`).toContain(`designs/${slug}`);
    }

    // "until a design is named": a config designSlug retires the welcome page,
    // and the default the section tells you to name is the website default.
    expect(readFileSync(join(ROOT, "lib", "first-run.ts"), "utf8")).toMatch(/if \(brand\.designSlug\) return false;/);
    expect(inferDesignFromIndustry("website-corporate", false)).toBe("aurora-site");
    expect(section).toContain("(`aurora-site` if you never picked one)");
  });

  it("the auto-loaded agent briefings, the sibling rule files and DEPLOY.md carry the site callout — the README is read on demand, these are read first", () => {
    for (const rel of briefings) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      expect(text, rel).toContain("`--profile site` scaffold?");
      expect(text, rel).toContain("docs/simple-site.md");
    }
    // The three briefings with a second database-dependent section ("Your first
    // 10 minutes") carry the callout there too — "skip the steps below" is per section.
    for (const rel of ["AGENTS.md", ".claude/CLAUDE.md", "GEMINI.md"]) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      expect(text.split("`--profile site` scaffold?").length - 1, `${rel} callouts`).toBeGreaterThanOrEqual(2);
    }
    // The Vercel deploy paragraph must not tell a site scaffold it needs Turso.
    expect(readme).toContain("A `site` scaffold needs none of this");
  });

  it("llms.txt badge names the database-free profile in both variants, with the qualified sentence", () => {
    expect(llms).toContain("--profile site");
    expect(llms).toContain("plain website with no database");
    expect(llms).toContain("design — and, when you want them, database and backend");
    expect(llms).not.toContain("a real site with design, database and backend");
    // The site twin already says what it was cut from; keep it that way.
    expect(llmsSite).toMatch(/no-database \*\*site\*\* profile/);
    expect(llmsSite).not.toContain("a real site with design, database and backend");
  });
});
