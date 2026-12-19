import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * TEST-SKIPIF-COLLECT: `describe.skipIf(cond)` skips the tests, not the describe's
 * body. Vitest still calls the body to collect the tests, so a file read written
 * straight in that body runs in every checkout. An engine-only describe
 * (`describe.skipIf(!isEngineCheckout)`) reads engine files, and in a scaffold that
 * pruned one of them the whole test file failed with ENOENT at collection instead
 * of being skipped (measured: copies of migration-woo-key-doc, readme-site-door and
 * self-hosted-fonts under a ROOT without those files, each "FAIL ... ENOENT").
 * Such reads belong in a `beforeAll`, which a skipped describe never runs.
 *
 * The check is lexical: in each `describe.skipIf`/`describe.runIf` whose condition
 * names `isEngineCheckout`, a statement at the body's own indentation that declares
 * a value and calls a disk reader is flagged. A helper defined there (an arrow or a
 * function) reads only when a test calls it, and is not. Walks the disk, needs no git.
 *
 * The other half: an `it.each`/`describe.each` table and a `for (…)` head at that level
 * also run at collection. One that calls a disk reader is flagged, and so is one that
 * names a `let` of that body — a value a `beforeAll` fills, which is still empty when
 * the table is built, so the table silently has no rows (measured: moving
 * self-hosted-fonts' `calls` into a beforeAll took its 20 sha256 tests to 0).
 */
const ROOT = join(__dirname, "..", "..");

const GUARDED = /^\s*describe\.(?:skipIf|runIf)\([^\n]*\bisEngineCheckout\b/m;
const DECLARES = /^(?:const|let|var)\s/;
const DEFINES_FUNCTION = /^(?:const|let|var)\s+[\w$]+(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>)/;
const READS_DISK = /\b(?:read|readFileSync|readdirSync|statSync|lstatSync|openSync)\(/;

const RUNS_AT_COLLECTION = /^(?:(?:it|test|describe)(?:\.\w+)*\.each|for)\s*\(/;

const indent = (line: string) => line.length - line.trimStart().length;

/** The text inside the parentheses that open at `text[open]` (quoted strings do not count their parens). */
function insideParens(text: string, open: number): string {
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    const ch = text[k];
    if (ch === '"' || ch === "'" || ch === "`") {
      for (k++; k < text.length && text[k] !== ch; k++) if (text[k] === "\\") k++;
    } else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return text.slice(open + 1, k);
  }
  return text.slice(open + 1);
}

/** 1-based line numbers of the eager disk reads in `source`'s engine-only describe bodies. */
export function eagerReadsInGuardedDescribes(source: string): number[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const found: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!GUARDED.test(lines[i])) continue;
    let open = i;
    while (open < lines.length && !/=>\s*\{\s*$/.test(lines[open])) open++;
    let first = open + 1;
    while (first < lines.length && !lines[first].trim()) first++;
    if (first >= lines.length) continue;
    const body = indent(lines[first]);
    // The body's `let`s: a beforeAll fills them, so at collection they are still empty.
    const lets: string[] = [];
    for (let m = first; m < lines.length; m++) {
      if (!lines[m].trim()) continue;
      if (indent(lines[m]) < body) break;
      const name = indent(lines[m]) === body && /^let\s+([\w$]+)/.exec(lines[m].trim());
      if (name) lets.push(name[1]);
    }
    for (let m = first; m < lines.length; m++) {
      if (!lines[m].trim()) continue;
      if (indent(lines[m]) < body) break;
      if (indent(lines[m]) !== body) continue;
      const head = RUNS_AT_COLLECTION.exec(lines[m].trim());
      if (head) {
        const rest = lines.slice(m).join("\n").trimStart();
        const args = insideParens(rest, head[0].length - 1);
        if (READS_DISK.test(args) || lets.some((name) => new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(args))) {
          found.push(m + 1);
        }
        continue;
      }
      if (!DECLARES.test(lines[m].trim())) continue;
      // The statement runs to its first line ending in ";" (a chained call spans several lines), and never
      // into the next statement at the body's indentation (one written without a ";").
      let end = m;
      const continues = (next: string) => !next.trim() || indent(next) > body || /^[)\]}.]/.test(next.trim());
      while (end < lines.length - 1 && !lines[end].trimEnd().endsWith(";") && continues(lines[end + 1])) end++;
      const statement = lines.slice(m, end + 1).join("\n").trim();
      if (!DEFINES_FUNCTION.test(statement) && READS_DISK.test(statement)) found.push(m + 1);
    }
  }
  return found;
}

function testFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return testFiles(rel);
    return /\.test\.tsx?$/.test(e.name) ? [rel] : [];
  });
}

describe("an engine-only describe reads no file while it is collected (TEST-SKIPIF-COLLECT)", () => {
  it("flags a read in the body, and leaves helpers, beforeAll and tests alone", () => {
    const src = [
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      '  const guide = read("docs/migration.md");',
      "  const names = [...new Set(",
      '    [...read("lib/woo/run-import.ts").matchAll(/x/g)],',
      "  )];",
      '  const importers = sources().filter((f) => readFileSync(f, "utf8").includes("x"));',
      '  const helper = (rel: string) => readFileSync(rel, "utf8");',
      '  const later = async () => read("x");',
      "  function another() { return read(\"x\"); }",
      '  const plain = ["a", "b"];',
      "  let text = \"\";",
      '  beforeAll(() => { text = read("docs/migration.md"); });',
      '  it("reads in a test", () => { const inside = read("x"); });',
      "});",
      'describe.skipIf(!sqlite)("not engine-only", () => {',
      '  const schema = read("prisma/schema.prisma");',
      "});",
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([2, 3, 6]);
  });

  it("finds the body of a describe whose signature spans several lines, and of a nested one", () => {
    const src = [
      'describe("outer", () => {',
      "  describe.runIf(isEngineCheckout())(",
      '    "inner",',
      "    () => {",
      '      const src = readFileSync("app/sitemap.static.ts", "utf8");',
      '      it("x", () => {});',
      "    },",
      "  );",
      '  const outside = read("x");',
      "});",
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([5]);
  });

  it("flags a table or loop head that reads, or that is built from a value a beforeAll fills", () => {
    const src = [
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      "  let calls: string[] = [];",
      "  beforeAll(() => { calls = sources(); });",
      '  it.each(calls.flatMap((c) => [c, "x (y)"]))("%s", (c) => {});',
      "  it.each([",
      '    ...readdirSync(join(ROOT, "lib/woo")),',
      '  ])("%s", (f) => {});',
      '  for (const file of readdirSync(join(ROOT, "lib/woo"))) {',
      '    it(file, () => {});',
      "  }",
      '  describe.each(MUST_EXCLUDE)("%s", (f) => {});',
      '  it.each(precalls)("not the let", () => {});',
      '  const fixed = isEngineCheckout ? sources() : [];',
      '  it.each(fixed)("%s", (f) => { const inside = calls.length; });',
      '  for (const c of fixed) it(c, () => {});',
      "});",
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([4, 5, 8]);
  });

  it("no test file under tests/ has one", () => {
    const files = testFiles("tests");
    expect(files.length, "the walk found no test files").toBeGreaterThan(100);
    const guarded = files.filter((rel) => GUARDED.test(readFileSync(join(ROOT, rel), "utf8")));
    expect(guarded.length, "no engine-only describe found: the probe pattern is stale").toBeGreaterThan(5);
    const hits = files.flatMap((rel) =>
      eagerReadsInGuardedDescribes(readFileSync(join(ROOT, rel), "utf8")).map((line) => `${rel}:${line}`),
    );
    expect(hits, "move these reads into a beforeAll").toEqual([]);
  });
});
