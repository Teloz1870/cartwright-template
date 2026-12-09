import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildToolManifest, getTool, listTools } from "@/lib/tools/registry";
import { SUPPORTED_REVERTS } from "@/lib/tools/audit";
import { FEATURE_MANIFEST } from "@/lib/feature-flags/manifest";

/**
 * DRØM109-a — a tool marked `revertible: true` is one `audit.revert` can
 * actually revert.
 *
 * The flag is a promise in three places: the admin audit page draws a
 * "Roll back" button from it (app/admin/audit/page.tsx, `tool?.revertible`),
 * `GET /api/v1/tools` (`listTools`, or `buildToolManifest` with ?schema=true)
 * and `GET /api/v1/tools/<name>` publish it to agents, and
 * docs/scopes-and-tools.md lists the set. MCP tools/list carries no
 * `revertible` field — an MCP agent learns it only from the tool's
 * description, which the description check below covers. The only
 * code that can keep the promise is `audit.revert`, which restores exactly the
 * tools in `SUPPORTED_REVERTS` and answers "not implemented" for every other.
 * Measured on origin/main f383cb1d: 17 tools carried the flag, 4 were in the
 * list — 13 promised an undo whose button failed.
 *
 * There is no "reverted another way" exception: the button calls audit.revert,
 * so a tool revertible by some other path would still show a broken button.
 */

const supported: ReadonlySet<string> = new Set(SUPPORTED_REVERTS);

// A sentence claims an undo when it says revertible / restored|rolled back|
// undone via audit.revert, or "undo / roll back … audit". Only a negation
// bound to the undo word itself cancels it ("Not revertible…", "none can be
// undone with audit.revert", "cannot be restored") — a "no"/"never" elsewhere
// in the sentence ("— this tool never self-publishes") does not.
const UNDO_CLAIM =
  /revertible|(restored|rolled back|undone) (via|with) audit\.revert|\b(undo|roll back)\b[^.]*\baudit\b/i;
const NEGATED_UNDO =
  /\b(not|never|cannot|none[^.]{0,20}?can be|no longer)\b[^.]{0,25}?\b(revertible|reverted|restored|rolled back|undone)\b/gi;
const undoClaims = (text: string): string[] =>
  text
    .split(/(?<=\.)\s+/)
    .filter((sentence) => UNDO_CLAIM.test(sentence.replace(NEGATED_UNDO, "")));
const claimsUndo = (text: string) => undoClaims(text).length > 0;
// Prose outside a tool's own description may only claim an undo while naming
// a tool audit.revert can restore.
const namesSupportedTool = (sentence: string) =>
  [...supported].some((name) => sentence.includes(name));

describe("revertible ⇔ audit.revert can restore it", () => {
  it("every tool marked revertible is in SUPPORTED_REVERTS", () => {
    const promisedButUnsupported = listTools()
      .filter((t) => t.revertible === true && !supported.has(t.name))
      .map((t) => t.name)
      .sort();
    expect(promisedButUnsupported).toEqual([]);
  });

  it("every SUPPORTED_REVERTS entry is a registered tool marked revertible", () => {
    for (const name of SUPPORTED_REVERTS) {
      const t = getTool(name);
      expect(t, `${name} is in SUPPORTED_REVERTS but not registered`).toBeDefined();
      expect(t?.revertible, `${name} can be reverted but is not marked revertible`).toBe(true);
    }
  });

  it("the published catalog (buildToolManifest, behind GET /api/v1/tools?schema=true) reports the same set", () => {
    const published = buildToolManifest()
      .filter((m) => m.revertible)
      .map((m) => m.name)
      .sort();
    expect(published).toEqual([...SUPPORTED_REVERTS].sort());
  });

  it("no tool description promises an undo the tool does not have", () => {
    const overpromising = listTools()
      .filter((t) => t.name !== "audit.revert" && t.revertible !== true)
      .filter((t) => claimsUndo(t.description))
      .map((t) => t.name)
      .sort();
    expect(overpromising).toEqual([]);
  });

  it("the undo-claim check is not cancelled by an unrelated negation", () => {
    expect(claimsUndo("Revertible via audit.revert, no LLM involved.")).toBe(true);
    expect(
      claimsUndo("To publish, pass it to pages.set_layout (confirm-gated, audited, revertible) — this tool never self-publishes."),
    ).toBe(true);
    expect(claimsUndo("Undo it from the audit log.")).toBe(true);
    expect(claimsUndo("Not revertible via audit.revert.")).toBe(false);
    expect(claimsUndo("Each step is audited, but none can be undone with audit.revert: switch it off.")).toBe(false);
  });

  it("no feature-flag description (shown in /admin/features and llms.txt) promises an undo audit.revert lacks", () => {
    const overpromising = FEATURE_MANIFEST.flatMap((f) =>
      undoClaims(f.description)
        .filter((sentence) => !namesSupportedTool(sentence))
        .map((sentence) => `${f.key}: ${sentence}`),
    );
    expect(overpromising).toEqual([]);
  });

  it("no /built-with-cartwright blurb promises an undo audit.revert lacks", () => {
    const page = readFileSync(
      join(process.cwd(), "app", "[locale]", "built-with-cartwright", "page.tsx"),
      "utf8",
    );
    const strings = [...page.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    const overpromising = strings.flatMap((s) =>
      undoClaims(s).filter((sentence) => !namesSupportedTool(sentence)),
    );
    expect(overpromising).toEqual([]);
  });
});

describe("docs/scopes-and-tools.md names the same revertible set", () => {
  const doc = readFileSync(join(process.cwd(), "docs", "scopes-and-tools.md"), "utf8");

  it("the 'Revertible operations' block lists exactly SUPPORTED_REVERTS", () => {
    const section = doc.split("### Revertible operations")[1] ?? "";
    const block = section.match(/```\n([\s\S]*?)```/);
    expect(block, "code block under '### Revertible operations' missing").toBeTruthy();
    const listed = block![1].split(/\s+/).filter(Boolean).sort();
    expect(listed).toEqual([...SUPPORTED_REVERTS].sort());
  });

  it("the ★ marks in the tool map are exactly SUPPORTED_REVERTS", () => {
    const starred = [...doc.matchAll(/`([a-z_]+\.[a-z_]+)`★/g)].map((m) => m[1]).sort();
    expect(starred).toEqual([...SUPPORTED_REVERTS].sort());
  });
});
