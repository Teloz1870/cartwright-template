import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Two stops, written the same way in every agent rules file (DRØM78-a).
 *
 * Measured 2026-12-17 (AGENTS · .claude · GEMINI · windsurf · cursor · copilot):
 * `react-server` stood 2·2·2·0·0·0 times and `admin:reset` 1·1·0·0·0·0. So an
 * agent in Cursor, Copilot or Windsurf was never told that a script importing
 * `lib/*` needs `--conditions react-server` (`server-only` throws without it),
 * nor that a locked-out admin is `pnpm admin:reset` and not a raw
 * `UPDATE User SET passwordHash …` — the raw update that once made a working
 * login look broken. It is not measured that those tools read AGENTS.md, so
 * each file carries the block itself; the block stays short so the copy is
 * cheap, and this test keeps the copies identical.
 *
 * Only these two rules: the "no heavy construction at import time" rule is a
 * different rule for a different reader and stays out.
 *
 * Scaffold-safe: it reads files from disk (no git, no locale). A rules file a
 * scaffold does not carry is skipped; AGENTS.md ships in every profile. CRLF
 * reads as LF (no .gitattributes pins line endings).
 */
const ROOT = join(__dirname, "..", "..");
const has = (rel: string) => existsSync(join(ROOT, rel));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const RULES_FILES = [
  "AGENTS.md",
  ".claude/CLAUDE.md",
  ".cursor/rules/cartwright.mdc",
  ".github/copilot-instructions.md",
  "GEMINI.md",
  ".windsurfrules",
].filter(has);

const HEAD = "> **Two stops before you improvise**";

/**
 * The block is the head line plus one line per stop. Pinned as a number, not
 * only as "two bullets": a third quoted line that is not a `> - ` bullet
 * (`> * …`, `> 3. …`, plain `> …`) added to all six files would otherwise
 * keep both the bullet count and the parity check green.
 */
const BLOCK_LINES = 3;

/**
 * Every stop block in a file: the head line and the quoted lines that follow
 * it, plus `prev`, the line right above the head, and `next`, the first line
 * after the block. A blockquote swallows an unquoted line that follows it
 * directly (a lazy continuation), so a block that is not followed by a blank
 * line or the end of the file is longer than its quoted lines; and a quoted
 * line right above the head (`> x`, or a bare `>`) is the same blockquote, so
 * the head would no longer start it.
 */
type StopBlock = { prev: string | undefined; block: string; next: string | undefined };
function stopBlocks(text: string): StopBlock[] {
  const lines = text.split("\n");
  const blocks: StopBlock[] = [];
  lines.forEach((line, i) => {
    if (!line.startsWith(HEAD)) return;
    let end = i + 1;
    while (end < lines.length && lines[end].startsWith(">")) end++;
    blocks.push({ prev: i > 0 ? lines[i - 1] : undefined, block: lines.slice(i, end).join("\n"), next: lines[end] });
  });
  return blocks;
}

/**
 * A blank line as CommonMark counts one: nothing but spaces and tabs (or no
 * line at all, at either end of the file). Not `trim()`: a line holding only a
 * no-break space is text to a markdown renderer, so it still joins the quote.
 */
const isBlank = (line: string | undefined) => line === undefined || /^[ \t]*$/.test(line);

describe("the agent rules files carry the same two stops", () => {
  it("AGENTS.md's block holds exactly the two rules: react-server for scripts, admin:reset for a lockout", () => {
    const blocks = stopBlocks(read("AGENTS.md"));
    expect(blocks, "AGENTS.md: stop blocks").toHaveLength(1);
    const lines = blocks[0].block.split("\n");
    expect(lines, "AGENTS.md: the head line and the two stops, no other line").toHaveLength(BLOCK_LINES);
    const bullets = lines.filter((l) => l.startsWith("> - "));
    expect(bullets, "two stops, no more").toHaveLength(2);
    expect(bullets[0]).toContain("`pnpm exec tsx --conditions react-server <script>`");
    expect(bullets[0]).toContain("`server-only`");
    expect(bullets[1]).toContain("`pnpm admin:reset`");
    expect(bullets[1]).toContain("`User.passwordHash`");
  });

  it("every rules file carries AGENTS.md's block exactly once, word for word", () => {
    expect(RULES_FILES).toContain("AGENTS.md");
    const [canonical] = stopBlocks(read("AGENTS.md"));
    for (const rel of RULES_FILES) {
      const blocks = stopBlocks(read(rel));
      expect(blocks, `${rel}: stop blocks`).toHaveLength(1);
      const { prev, block, next } = blocks[0];
      expect(block.split("\n"), `${rel}: the stop block is ${BLOCK_LINES} lines`).toHaveLength(BLOCK_LINES);
      expect(isBlank(prev), `${rel}: a blank line must stand above the stop block, or the line above joins it (got ${JSON.stringify(prev)})`).toBe(true);
      expect(isBlank(next), `${rel}: a blank line must end the stop block, or the next line joins it (got ${JSON.stringify(next)})`).toBe(true);
      expect(block, `${rel} drifted from AGENTS.md`).toBe(canonical.block);
    }
  });

  it("the list of rules files is the one AGENTS.md names under 'Agent rules files'", () => {
    const text = read("AGENTS.md");
    const start = text.indexOf("# Agent rules files");
    expect(start, "the 'Agent rules files' section is gone").toBeGreaterThan(-1);
    const end = text.indexOf("\n# ", start + 1);
    const section = text.slice(start, end === -1 ? undefined : end);
    const named = [...section.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1]).filter(has);
    expect(named.length).toBeGreaterThan(0);
    for (const rel of named) expect(RULES_FILES, `${rel} is a rules file this test does not check`).toContain(rel);
  });

  it("what the stops tell an agent to run is real", () => {
    // `server-only` throws unless the react-server condition picks its empty export.
    // Guarded like the rest: a profile may prune the module or the dependency.
    if (has("node_modules/server-only/package.json")) {
      const serverOnly = JSON.parse(read("node_modules/server-only/package.json")) as {
        exports: Record<string, Record<string, string>>;
      };
      expect(serverOnly.exports["."]["react-server"]).toBe("./empty.js");
    }
    if (has("lib/api-auth.ts")) expect(read("lib/api-auth.ts")).toMatch(/^import "server-only";/m);
    // A site scaffold prunes admin-reset (and the run-it section that holds the block says to skip it).
    if (has("scripts/admin-reset.ts")) {
      const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
      const adminReset = pkg.scripts?.["admin:reset"];
      expect(
        adminReset,
        "package.json has no `admin:reset` script, but scripts/admin-reset.ts exists and the stop block tells agents to run `pnpm admin:reset`",
      ).toBeDefined();
      expect(adminReset).toBe("tsx scripts/admin-reset.ts");
      expect(read("scripts/admin-reset.ts")).toContain(".admin-credentials");
    }
  });
});
