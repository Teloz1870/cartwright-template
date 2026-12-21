import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { CHECK_CATALOG } from "@/lib/migration/catalog";
import { mediaFp, mediaVerdict } from "@/lib/woo/media-decide";

/**
 * docs/migration.md is the owner's WooCommerce migration guide (MIGD-GUIDE). Every check, tool,
 * `pnpm` script, admin page, runtime flag, tool or result field and `pnpm woo:import` argument it
 * names is read here from the code that defines it, and its image claims (step 7) from the importer's
 * syntax tree, so a renamed check, a new runner, a new argument or an image write that bypasses the
 * importer's own rule goes red here instead of leaving the guide behind.
 * Engine-only (a scaffold may prune the migration code): same probe as
 * migration-woo-key-doc.test.ts. Reads files from disk, needs no git and no database.
 */
const ROOT = join(__dirname, "..", "..");
const isEngineCheckout = existsSync(join(ROOT, ".github", "sync-excludes.txt"));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** Where each list of check ids is declared, as a literal array of strings and spreads. */
const LISTS: Record<string, string> = {
  CURSOR_CHECKS: "lib/migration/runner.ts",
  RUNNABLE_CHECKS: "lib/migration/runner.ts",
  REDIRECT_CHECKS: "lib/migration/checks/redirect.ts",
  DNS_CHECKS: "lib/migration/checks/dns.ts",
  RUNNABLE: "lib/tools/migration.ts",
};
function listOf(name: string): string[] {
  const body = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(read(LISTS[name]))?.[1];
  if (body === undefined) throw new Error(`${name} is no longer a literal array in ${LISTS[name]}`);
  return body
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .flatMap((item) => (item.startsWith("...") ? listOf(item.slice(3)) : [item.replace(/^["']|["']$/g, "")]));
}

/** The text of one `## ` section, from its heading to the next. */
function section(text: string, heading: string): string {
  const start = text.indexOf(`\n## ${heading}`);
  expect(start, `no "## ${heading}" section`).toBeGreaterThan(-1);
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end === -1 ? undefined : end);
}

/** Every `.ts` file under a directory, sub-directories included, as repo-relative paths. */
const tsFiles = (dir: string) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `${dir}/${file}`);

/** A parsed source file, and every node in it (tokens left out), parents set. */
const parse = (rel: string, text = read(rel)) => ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
function nodesOf(root: ts.Node): ts.Node[] {
  const all: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    all.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return all;
}

/**
 * Source with its comments blanked, read from TypeScript's own parser: a quote, backtick or `/*` inside a
 * string, a template or a regex opens nothing, and the code inside a template's `${…}` stays code. `keep`
 * decides which string and template texts stay; every other one, and every regex body, is blanked. Blanking
 * keeps each character's offset, so an index found in the raw text is the same in the scrubbed one.
 */
function scrub(source: string, keep: (body: string) => boolean = () => false): string {
  const file = parse("scrub.ts", source);
  const out = source.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };
  const visit = (node: ts.Node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    for (const range of ts.getLeadingCommentRanges(source, node.pos) ?? []) blank(range.pos, range.end);
    const start = node.getStart(file);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      // `"…"`, `` `…` ``, `` `…${ ``, `}…${`, `` }…` ``: the text between the delimiters.
      const [from, to] = [start + 1, node.end - (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? 2 : 1)];
      if (!keep(source.slice(from, to))) blank(from, to);
    } else if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      blank(start + 1, source.lastIndexOf("/", node.end - 1));
    }
    node.getChildren(file).forEach(visit);
  };
  visit(file);
  return out.join("");
}

/**
 * One tool's `input` or `output` schema as code: that part of its `defineTool({ … })` block (not its
 * description, examples or handler) plus every top-level `const` it names (an input schema or a shared
 * output head declared above it), comments and strings blanked.
 */
function toolSchema(tool: string, part: "input" | "output"): string {
  const file = readdirSync(join(ROOT, "lib/tools"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => `lib/tools/${f}`)
    .find((f) => read(f).includes(`name: "${tool}"`));
  if (!file) throw new Error(`no lib/tools file defines ${tool}`);
  const raw = read(file);
  const code = scrub(raw);
  const at = raw.indexOf(`name: "${tool}"`);
  const block = code.slice(raw.lastIndexOf("defineTool(", at), raw.indexOf("\n});", at));
  const from = block.indexOf(`\n  ${part}:`);
  expect(from, `${tool} has no ${part}`).toBeGreaterThan(-1);
  const ends = ["\n  output:", "\n  examples:", "\n  handler:"].map((key) => block.indexOf(key, from + 1)).filter((i) => i > -1);
  const schema = block.slice(from, Math.min(...ends));
  const consts = [...code.matchAll(/^(?:export )?const (\w+) = [\s\S]*?(?=\n(?:export |const |function |async function |$))/gm)]
    .filter((m) => new RegExp(`\\b${m[1]}\\b`).test(schema))
    .map((m) => m[0]);
  return [schema, ...consts].join("\n");
}

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
const slug = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");
const WORDS = ["no", "one", "two", "three", "four", "five", "six"];
const CHECK_ID = /`((?:url|media|seo|data|redirect|eq|cart|pay|dns|mail|perf|adapter|automation|cutover|watch)\.[a-z0-9-]+)`/g;

describe.skipIf(!isEngineCheckout)("docs/migration.md says what the code does", () => {
  // Read in a beforeAll: a skipped describe still runs its body to collect the tests (TEST-SKIPIF-COLLECT).
  let guide = "";
  let flat = "";
  let runnable = new Set<string>();
  const required = CHECK_CATALOG.filter((row) => row.required);
  beforeAll(() => {
    guide = read("docs/migration.md");
    flat = guide.replace(/\s+/g, " ");
    runnable = new Set(listOf("RUNNABLE"));
  });

  it("reads the runnable checks from the code", () => {
    expect(runnable.has("url.parity")).toBe(true);
    expect(runnable.has("dns.mail")).toBe(true);
    expect(runnable.has("redirect.imported")).toBe(true);
  });

  it("the counter's m and the required rows with no runner are the catalogue's", () => {
    expect(flat).toContain(`**Required** row — ${required.length} on this release`);
    // A sign-off row needs no runner; a measured row (check + sign-off included) does.
    const unrunnable = required.filter((row) => row.verify !== "attest" && !runnable.has(row.id)).map((row) => row.id).sort();
    const sentence = new RegExp(`On this release ${WORDS[unrunnable.length]} required rows have no runner yet: (.*?)\\. They read "not run", so the counter stops ${WORDS[unrunnable.length]} short of \`m\``).exec(flat);
    expect(sentence, "the sentence naming the required rows without a runner").not.toBeNull();
    expect([...sentence![1].matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort()).toEqual(unrunnable);
  });

  it("names only checks the catalogue has, and its run table lists exactly the runnable checks", () => {
    const ids = new Set(CHECK_CATALOG.map((row) => row.id));
    for (const [, id] of guide.matchAll(CHECK_ID)) expect(ids.has(id), id).toBe(true);
    const table = section(guide, "8. Run the checks")
      .split("\n")
      .filter((line) => line.startsWith("| `"))
      .flatMap((line) => [...line.split("|")[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]));
    expect(table.sort()).toEqual([...runnable].sort());
  });

  it("says which required rows are sign-offs, and that the media rows have no runner", () => {
    const ids = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort();
    const signOffs = /The required sign-offs are (.*?), plus the sign-off halves? of (.*?)\. /.exec(flat);
    expect(signOffs, "the sentence naming the required sign-offs").not.toBeNull();
    expect(ids(signOffs![1])).toEqual(required.filter((row) => row.verify === "attest").map((row) => row.id).sort());
    expect(ids(signOffs![2])).toEqual(required.filter((row) => row.verify === "machine+attest").map((row) => row.id).sort());
    const media = /The media rows \((.*?)\) have no runner yet/.exec(flat);
    expect(media, "the sentence naming the media rows").not.toBeNull();
    expect(ids(media![1])).toEqual(CHECK_CATALOG.filter((row) => row.group === "media").map((row) => row.id).sort());
    for (const id of ids(media![1])) expect(runnable.has(id), id).toBe(false);
  });

  it("names only tools that exist", () => {
    const tools = new Set(
      readdirSync(join(ROOT, "lib/tools"))
        .filter((file) => file.endsWith(".ts"))
        .flatMap((file) => [...read(`lib/tools/${file}`).matchAll(/name: "([a-z_]+\.[a-z_]+)"/g)].map((m) => m[1])),
    );
    const namespaces = new Set([...tools].map((tool) => tool.split(".")[0]));
    const checks = new Set(CHECK_CATALOG.map((row) => row.id)); // `cart.matrix` is a check, not a cart.* tool
    const named = [...guide.matchAll(/`([a-z_]+)\.([a-z_]+)`/g)]
      .map((m) => `${m[1]}.${m[2]}`)
      .filter((name) => namespaces.has(name.split(".")[0]) && !checks.has(name));
    expect(named).toContain("redirects.import");
    expect(named.filter((name) => name.startsWith("migration.")).length).toBeGreaterThan(0);
    for (const name of named) expect(tools.has(name), name).toBe(true);
  });

  it("names only pnpm scripts, admin pages and a runtime flag that exist", () => {
    const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
    const commands = [...guide.matchAll(/pnpm ([a-z][a-z:-]*)/g)].map((m) => m[1]);
    expect(commands).toEqual(expect.arrayContaining(["woo:import", "db:push"]));
    for (const command of commands) expect(scripts[command], `pnpm ${command}`).toBeDefined();
    const pages = [...guide.matchAll(/`(\/admin\/[a-z-]+)`/g)].map((m) => m[1]);
    expect(pages).toContain("/admin/migration");
    for (const page of pages) expect(existsSync(join(ROOT, "app", `${page}/page.tsx`)), page).toBe(true);
    const flag = /\(runtime flag `(\w+)`\)/.exec(flat)?.[1];
    expect(flag).toBe("migrationDashboard");
    expect(read("lib/feature-flags/manifest.ts")).toMatch(new RegExp(`\\n  ${flag}: \\{`));
    // "Both are off by default": the brand.config.ts `urls` keys the guide names, and their defaults.
    const urlKeys = [...guide.matchAll(/`urls\.(\w+): true`/g)].map((m) => m[1]);
    expect(urlKeys).toEqual(["permalinks", "trailingSlash"]);
    expect(flat).toContain("Both are off by default");
    for (const key of urlKeys) expect(read("brand.config.ts"), key).toMatch(new RegExp(`\\n    ${key}: false,`));
  });

  it("names only argument and result fields the tool it names them for declares", () => {
    // Which tool (or the importer's conflict reasons) each field belongs to, as the guide says it.
    const OWNERS: Record<string, string[]> = {
      "migration.project_set input": ["sourceUrl", "targetUrl", "mailSender", "dkimSelectors", "spfInclude", "spfSubdomain", "confirm"],
      "migration.freeze_sitemap input": ["sitemapUrl", "dryRun", "confirm"],
      "migration.woo_plan input": ["sourcePricesIncludeVat", "budgetSeconds"],
      "migration.run_checks input": ["checkIds", "cursor"],
      "migration.run_checks output": ["finished", "nextCursor", "firstErrors"],
      "migration.attest input": ["checkId", "status", "note", "confirm"],
      "redirects.import input": ["dryRun", "confirm"],
      "lib/woo/decide.ts": ["localEdit", "bothChanged", "noBaseline", "keyTaken"],
    };
    const camel = [...guide.matchAll(/`([a-z]+[A-Z][A-Za-z]*)`/g)].map((m) => m[1]);
    const jsonKeys = [...guide.matchAll(/"([a-zA-Z]+)":/g)].map((m) => m[1]);
    const prose = [...guide.matchAll(/`([a-zA-Z]+): (?:true|false)`/g)].map((m) => m[1]);
    // The runtime flag is pinned to the manifest above, the image warning to the importer's report below.
    const fields = [...new Set([...camel, ...jsonKeys, ...prose])].filter((field) => field !== "migrationDashboard" && field !== "mediaEditedHere").sort();
    // Every field the guide names has an owner here, and every owner's field is still in the guide.
    expect(fields).toEqual([...new Set(Object.values(OWNERS).flat())].sort());
    for (const [owner, names] of Object.entries(OWNERS)) {
      if (owner.endsWith(".ts")) {
        // A conflict reason is the `code:` that starts the reason text.
        const code = scrub(read(owner), () => true);
        for (const name of names) expect(code, `${owner}: ${name}`).toMatch(new RegExp(`["\`]${name}: `));
        continue;
      }
      // Declared as a key (`name: …` or `{ name }`) in that tool's own input or output schema, not
      // named in its prose, its examples or a call its handler makes.
      const [tool, part] = owner.split(" ") as [string, "input" | "output"];
      const code = toolSchema(tool, part);
      for (const name of names) expect(code, `${owner}: ${name}`).toMatch(new RegExp(`(?:^|[^\\w$.])${name}\\??\\s*:(?!:)|[{,]\\s*${name}\\s*[,}]`));
    }
  });

  it("documents exactly the arguments pnpm woo:import's parser knows, and no --help", () => {
    const parser = read("lib/woo/run-import.ts");
    const flags = (name: string) => [...(new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(parser)?.[1] ?? "").matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]);
    const known = [...flags("BOOL_FLAGS"), ...flags("VALUE_FLAGS")].sort();
    expect(known).toContain("--apply");
    expect(known).not.toContain("--help");
    const step = section(guide, "5. Import the catalogue");
    const table = step.split("\n").filter((line) => line.startsWith("| `--")).map((line) => /`(--[a-z-]+)/.exec(line)![1]);
    expect(table.sort()).toEqual(known);
    for (const [, flag] of guide.matchAll(/(--[a-z][a-z-]*)/g)) {
      if (flag !== "--help") expect(known, flag).toContain(flag);
    }
    expect(step.replace(/\s+/g, " ")).toContain("There is no `--help`");
  });

  describe("step 7, the images, says what the importer does", () => {
    let step = "";
    let files = new Map<string, ts.SourceFile>();
    beforeAll(() => {
      step = section(guide, "7. Images").replace(/\s+/g, " ");
      files = new Map([...tsFiles("lib/woo"), "scripts/woo-import.ts"].map((rel) => [rel, parse(rel)]));
    });
    const ancestors = (node: ts.Node): ts.Node[] => (node.parent ? [node.parent, ...ancestors(node.parent)] : []);
    /** The function declaration a node is in, by name (`writeMedia`), or undefined at module level. */
    const fnOf = (node: ts.Node) => ancestors(node).find((a): a is ts.FunctionDeclaration => ts.isFunctionDeclaration(a))?.name?.text;
    function declared(rel: string, name: string): ts.Node {
      const found = nodesOf(files.get(rel)!).find((n) => (ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) && n.name !== undefined && ts.isIdentifier(n.name) && n.name.text === name);
      expect(found, `${rel} declares ${name}`).toBeDefined();
      return found!;
    }
    const flatText = (node: ts.Node) => node.getText().replace(/\s+/g, " ");
    const where = (node: ts.Node) => `${node.getSourceFile().fileName}:${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1} ${flatText(node).slice(0, 80)}`;
    const keyOf = (name: ts.PropertyName | undefined): string | undefined => {
      if (!name) return undefined;
      if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
      if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) return name.expression.text;
      return undefined;
    };
    const accessed = (node: ts.Node): string | undefined =>
      ts.isPropertyAccessExpression(node) ? node.name.text : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
    /** Written to: the left side of any assignment (`=`, `??=`, `+=` …), inside a destructuring target, `++`/`--`, `delete`. */
    function isWritten(node: ts.Node): boolean {
      let at = node;
      while (
        ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isSatisfiesExpression(at.parent) ||
        ts.isObjectLiteralExpression(at.parent) || ts.isArrayLiteralExpression(at.parent) || ts.isSpreadElement(at.parent) || ts.isSpreadAssignment(at.parent) ||
        ts.isShorthandPropertyAssignment(at.parent) || (ts.isPropertyAssignment(at.parent) && at.parent.initializer === at)
      ) at = at.parent;
      const parent = at.parent;
      if (ts.isBinaryExpression(parent)) return parent.left === at && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
      if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
      if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) return parent.initializer === at;
      return ts.isDeleteExpression(parent);
    }
    const WRITES = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany"]);
    /** The ProductMedia model, named as `tx.productMedia` or as `tx["productMedia"]`. */
    const namesProductMedia = (node: ts.Node) =>
      (ts.isIdentifier(node) && /^productmedia$/i.test(node.text)) ||
      (ts.isStringLiteralLike(node) && /^productmedia$/i.test(node.text) && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node);
    /** A module the file loads, and whether only its types: an import or export declaration, `import x = require(…)`, an `import()` / `require()` call, an import type. */
    function moduleRef(node: ts.Node): "value" | "type" | undefined {
      if (!ts.isStringLiteralLike(node)) return undefined;
      const p = node.parent;
      if (ts.isImportDeclaration(p)) return p.importClause?.isTypeOnly ? "type" : "value";
      if (ts.isExportDeclaration(p)) return p.isTypeOnly ? "type" : "value";
      if (ts.isExternalModuleReference(p)) return p.parent.isTypeOnly ? "type" : "value";
      if (ts.isCallExpression(p) && p.arguments[0] === node && (p.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(p.expression) && p.expression.text === "require"))) return "value";
      return ts.isLiteralTypeNode(p) && ts.isImportTypeNode(p.parent) ? "type" : undefined;
    }
    const unwrapped = (s: ts.Statement): ts.Statement => (ts.isBlock(s) && s.statements.length === 1 ? unwrapped(s.statements[0]) : s);

    it("every image write in the importer is writeMedia's", () => {
      const stray: string[] = [];
      for (const [rel, file] of files) {
        for (const node of nodesOf(file)) {
          const fn = fnOf(node);
          // `x.images` / `x["images"]` is read, never written to.
          if (accessed(node) === "images" && isWritten(node)) stray.push(where(node));
          // An `images` member: the empty list a create starts with, a `select`, an empty default, the list
          // writeMedia writes, or the images hereMedia reads back. A `{ images }` shorthand never.
          if (ts.isShorthandPropertyAssignment(node) && node.name.text === "images") stray.push(where(node));
          if (ts.isPropertyAssignment(node) && keyOf(node.name) === "images") {
            const value = node.initializer;
            const ok =
              value.kind === ts.SyntaxKind.TrueKeyword ||
              (ts.isArrayLiteralExpression(value) && value.elements.length === 0) ||
              (rel === "lib/woo/apply.ts" && fn === "save" && ts.isStringLiteral(value) && value.text === "[]") ||
              (rel === "lib/woo/apply.ts" && fn === "writeMedia" && flatText(value) === "JSON.stringify(urls)") ||
              (rel === "lib/woo/media-decide.ts" && fn === "hereMedia" && ts.isCallExpression(value) && flatText(value.expression) === "parseProductImages");
            if (!ok) stray.push(where(node));
          }
          // ProductMedia is written in writeMedia, and read (never written) in hereMedia; raw SQL never writes it (a lock may name it).
          if (namesProductMedia(node)) {
            const call = (ts.isPropertyAccessExpression(node.parent) || ts.isElementAccessExpression(node.parent)) && ts.isPropertyAccessExpression(node.parent.parent) && node.parent.parent.expression === node.parent ? node.parent.parent.name.text : undefined;
            const ok = (rel === "lib/woo/apply.ts" && fn === "writeMedia") || (rel === "lib/woo/media-decide.ts" && fn === "hereMedia" && !(call && WRITES.has(call)));
            if (!ok) stray.push(where(node));
          }
          if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && /productmedia/i.test(node.text) && /\b(insert|update|delete|replace|upsert|merge)\b/i.test(node.text)) stray.push(where(node));
          // Only the apply reaches the media store, by any import, export, `require` or import type of it.
          if (moduleRef(node) !== undefined && /media-store/.test((node as ts.StringLiteralLike).text) && rel !== "lib/woo/apply.ts") stray.push(where(node));
        }
      }
      expect(stray).toEqual([]);
    });

    it("hero first, in Woo's order: the first image is the hero and the rest the gallery, in the image list too", () => {
      expect(step).toContain("The images Woo lists for the product, in Woo's order.");
      expect(step).toContain("The first image is the product's hero and the rest are its gallery, in the same order in the product's image list.");
      // The planner keeps Woo's order: each product's images, read in turn, appended.
      const plan = declared("lib/woo/media-plan.ts", "planWooMedia");
      const loop = nodesOf(plan).find((n): n is ts.ForOfStatement => ts.isForOfStatement(n) && /\bproduct\.images\b/.test(flatText(n.expression)));
      expect(loop, "planWooMedia walks product.images").toBeDefined();
      expect(nodesOf(loop!).some((n) => ts.isCallExpression(n) && flatText(n.expression) === "list.push" && flatText(n.arguments[0]) === "r.sourceUrl")).toBe(true);
      const write = declared("lib/woo/apply.ts", "writeMedia");
      const storedOf = declared("lib/woo/apply.ts", "storedOf");
      for (const fn of [plan, write, storedOf]) {
        const reorders = nodesOf(fn).filter((n) => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(unshift|reverse|sort|splice|toReversed|toSorted|toSpliced)$/.test(n.expression.name.text));
        expect(reorders.map(where)).toEqual([]);
      }
      // writeMedia: position 0 is the hero, every other the gallery, and Product.images is the same list in the same order.
      const nodes = nodesOf(write);
      const role = nodes.find((n): n is ts.PropertyAssignment => ts.isPropertyAssignment(n) && keyOf(n.name) === "role");
      expect(role && flatText(role.initializer), "writeMedia's role").toBe('position === 0 ? "hero" : "gallery"');
      const loopOver = nodes.find((n): n is ts.ForOfStatement => ts.isForOfStatement(n) && flatText(n.initializer).startsWith("const [position,"));
      expect(loopOver && flatText(loopOver.expression), "the positions run over intended").toBe("intended.entries()");
      const urls = nodes.find((n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && flatText(n.name) === "urls");
      expect(urls?.initializer && flatText(urls.initializer), "Product.images is intended's urls").toBe("intended.map((a) => a.url)");
    });

    it("never overwrites images changed here: writeMedia writes only what mediaVerdict says to fill or replace", () => {
      expect(step).toContain("A product whose images were changed or removed here keeps them, on every run, and the report names it under `mediaEditedHere`");
      expect(step).toContain("While a product's images are still exactly what the import last wrote, a run writes Woo's new list when it changed there.");
      expect(step).toContain("A product that has no images here and never had any from the import is filled.");
      expect(step).toContain("A product Woo lists no images for, or whose images are all refused before any request, is left as it is, images an earlier run copied included, and is not named under `mediaEditedHere`: an empty list is never written.");
      expect(step).toContain("One whose files are all refused while they are fetched is not written either, and the next run asks for those files again.");
      const body = (declared("lib/woo/apply.ts", "writeMedia") as ts.FunctionDeclaration).body!.statements;
      const decided = body.findIndex((s) => ts.isVariableStatement(s) && /^const verdict = mediaVerdict\(urls, /.test(flatText(s)));
      // …asked of this row's images as they are here, and of the fingerprint the caller passed in, not a stand-in.
      const asked = decided > -1 ? nodesOf(body[decided]).find((n): n is ts.CallExpression => ts.isCallExpression(n) && flatText(n.expression) === "mediaVerdict") : undefined;
      expect(asked && [flatText(asked.arguments[1]), flatText(asked.arguments[2])]).toEqual(["(await hereMedia(tx, [rowId])).get(rowId) ?? { images: [], media: [] }", "wrote"]);
      // The first write: a statement that names ProductMedia, or writes an `images` member, `{ images }` included. Only the
      // `{ images: [], media: [] }` the read falls back to writes nothing; an `images: []` anywhere else is a write (a wipe).
      const fallback = asked && ts.isBinaryExpression(asked.arguments[1]) ? asked.arguments[1].right : undefined;
      const writesImages = (n: ts.Node) =>
        (ts.isShorthandPropertyAssignment(n) && n.name.text === "images") ||
        (ts.isPropertyAssignment(n) && keyOf(n.name) === "images" && n.initializer.kind !== ts.SyntaxKind.TrueKeyword && !(n.parent === fallback && ts.isArrayLiteralExpression(n.initializer) && n.initializer.elements.length === 0));
      const writes = (n: ts.Node) => namesProductMedia(n) || writesImages(n);
      const firstWrite = body.findIndex((s) => nodesOf(s).some(writes));
      const guard = body.findIndex((s) => ts.isIfStatement(s) && flatText(s.expression) === 'verdict !== "fill" && verdict !== "replace"' && ts.isReturnStatement(unwrapped(s.thenStatement)));
      expect([decided > -1, guard > decided, firstWrite > guard], "verdict, then the guard, then the first ProductMedia or Product.images write").toEqual([true, true, true]);
      // A parameter default runs before the first statement, and a function declaration in the body is hoisted: a write in either
      // can run before the guard wherever it is written.
      const media = declared("lib/woo/apply.ts", "writeMedia") as ts.FunctionDeclaration;
      const early = nodesOf(media).filter((n) => writes(n) && ancestors(n).some((a) => (ts.isParameter(a) && a.parent === media) || (ts.isFunctionDeclaration(a) && a !== media)));
      expect(early.map(where), "no write in a parameter default or a nested function declaration of writeMedia").toEqual([]);
      // A parameter default on `wrote` rebinds it as much as an assignment does.
      const rebound = nodesOf(declared("lib/woo/apply.ts", "writeMedia")).filter((n) => ts.isIdentifier(n) && n.text === "wrote" && (isWritten(n) || ((ts.isVariableDeclaration(n.parent) || ts.isBindingElement(n.parent)) && n.parent.name === n) || (ts.isParameter(n.parent) && n.parent.name === n && n.parent.initializer !== undefined)));
      expect(rebound.map(where), "writeMedia never rebinds the fingerprint it was given").toEqual([]);
      expect((body[decided] as ts.VariableStatement).declarationList.declarations[0].initializer === asked, "the verdict IS mediaVerdict's answer").toBe(true);
      // The rule, run on its whole domain (MIGD-GUIDE-PIN2 R5 re-scope: three rounds of holes in a hand-picked table). Each cell is
      // compared to this oracle, written from the guide's sentences, not from media-decide.ts; it compares lists, never fingerprints:
      //   "A product whose images were changed or removed here keeps them, on every run […] — unless they already are Woo's list,
      //    which needs no write. While a product's images are still exactly what the import last wrote, a run writes Woo's new list
      //    when it changed there. A product that has no images here and never had any from the import is filled. A product Woo lists
      //    no images for, or whose images are all refused before any request, is left as it is, images an earlier run copied
      //    included, and is not named under `mediaEditedHere`: an empty list is never written."
      // "Left as it is" is `none`, never `keep` (the verdict the report names mediaEditedHere, below), so an empty Woo list goes first.
      // Woo lists no image, one or two (an order to keep). A refused image never reaches the rule: the planner and the store leave it
      // out of the list it is asked about, so "all refused" is the empty list here (the planner's half: woo-media-plan.test.ts,
      // "planWooMedia — refused"; the store's half, "refused while they are fetched": woo-apply-media-db.test.ts).
      const [one, two, old, edited] = [["https://shop.test/a.jpg"], ["https://shop.test/a.jpg", "https://shop.test/e.jpg"], ["https://shop.test/b.jpg", "https://shop.test/c.jpg"], ["https://shop.test/d.jpg"]];
      const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((u, i) => u === b[i]);
      const oracle = (woo: string[], images: string[], media: string[], wrote: readonly string[] | undefined) =>
        woo.length === 0 ? "none"
        : wrote === undefined && images.length === 0 && media.length === 0 ? "fill"
        : wrote !== undefined && same(images, wrote) && same(media, wrote) ? (same(wrote, woo) ? "none" : "replace")
        : same(images, woo) && same(media, woo) ? "none" : "keep";
      const lists = { empty: [] as string[], one, two, twoReversed: [...two].reverse(), old, oldReversed: [...old].reverse(), edited };
      // Every cell gets its own copies: here, Woo's list and the two image lists are separate arrays, as they are when read from the
      // shop and the database, so a rule that compared arrays by identity instead of by content goes red.
      // What the import last wrote runs over every list too: Woo's own, its reverse and its first image alone, so the `none` the
      // import's own images get is order-sensitive and compares the whole list.
      const cells = Object.entries({ empty: lists.empty, one, two, twoReversed: lists.twoReversed }).flatMap(([wooName, woo]) => Object.entries(lists).flatMap(([i, images]) => Object.entries(lists).flatMap(([m, media]) =>
        ([["never", undefined], ...Object.entries(lists)] as [string, string[] | undefined][]).map(([w, wrote]) =>
          ({ cell: `woo ${wooName}, images ${i}, media ${m}, wrote ${w}`, got: mediaVerdict([...woo], { images: [...images], media: [...media] }, wrote && mediaFp([...wrote])), want: oracle(woo, images, media, wrote) })))));
      expect(cells.length).toBe(4 * 7 * 7 * 8);
      expect(new Set(cells.map((c) => c.want)), "the grid reaches every verdict").toEqual(new Set(["fill", "replace", "keep", "none"]));
      expect(cells.filter((c) => c.got !== c.want)).toEqual([]);
      // `keep` is what the report names mediaEditedHere.
      expect(nodesOf(declared("lib/woo/run-import.ts", "previewMedia")).some((n) => ts.isPropertyAssignment(n) && keyOf(n.name) === "editedHere" && /v === "keep"/.test(flatText(n.initializer)))).toBe(true);
      expect(nodesOf(declared("lib/woo/report.ts", "mediaLines")).some((n) => ts.isTemplateHead(n) && n.text.includes("(mediaEditedHere): "))).toBe(true);
    });

    it("the token, --skip-media, the refusals, the 25 MB cap, the types and no variation image are the code's", () => {
      expect(step).toContain("An apply that writes products stops before it reads anything when the token is not set, unless you give `--skip-media`. `--scope categories` copies no images.");
      expect(nodesOf(files.get("scripts/woo-import.ts")!).some((n) => ts.isPropertyAccessExpression(n) && flatText(n) === "process.env.BLOB_READ_WRITE_TOKEN")).toBe(true);
      // assertApplyStored opens with the check, and the check throws (braces or not, a throw that ends the block and no return before it).
      const stored = (declared("lib/woo/run-import.ts", "assertApplyStored") as ts.FunctionDeclaration).body!.statements[0];
      const then = stored && ts.isIfStatement(stored) ? unwrapped(stored.thenStatement) : undefined;
      const throws = !!then && (ts.isThrowStatement(then) || (ts.isBlock(then) && then.statements.length > 0 && ts.isThrowStatement(then.statements[then.statements.length - 1]) && !nodesOf(then).some(ts.isReturnStatement)));
      expect(stored && ts.isIfStatement(stored) ? flatText(stored.expression) : null, "assertApplyStored's first statement is the check").toBe('apply && scope !== "categories" && !skipMedia && !stored');
      expect(throws, "the check throws").toBe(true);
      // …and it runs before the shop is read: before readImport in applyWooImport, before the database is opened in the script.
      // The call is a statement of the function's own body: not under an `if`, not inside a `try` that could swallow the throw.
      // A function declaration inside the body is hoisted: one written after the check can still be called before it. A parameter
      // default runs before the body: a read in one is before the check too.
      const hoisted = (n: ts.Node, fn: ts.Node) => ancestors(n).some((a) => ts.isFunctionDeclaration(a) && a !== fn && fn.pos <= a.pos && a.end <= fn.end);
      const before = (body: readonly ts.Statement[], later: (n: ts.Node) => boolean) => {
        const check = body.findIndex((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) && flatText(s.expression.expression) === "assertApplyStored");
        const after = body.findIndex((s) => nodesOf(s).some(later));
        const fn = body[0]?.parent.parent as ts.FunctionLikeDeclaration | undefined;
        // A parameter default runs before the first statement, so a read in one is before the check.
        return check > -1 && after > check && !!fn && !fn.parameters.some((p) => nodesOf(p).some(later)) && !body.some((s) => nodesOf(s).some((n) => later(n) && hoisted(n, fn)));
      };
      const applyBody = (declared("lib/woo/apply.ts", "applyWooImport") as ts.FunctionDeclaration).body!.statements;
      expect(before(applyBody, (n) => ts.isCallExpression(n) && /^(readImport|previewWooImport)$|\.fetchSnapshot$/.test(flatText(n.expression))), "applyWooImport checks the token before readImport").toBe(true);
      const scriptCall = nodesOf(files.get("scripts/woo-import.ts")!).find((n) => ts.isCallExpression(n) && flatText(n.expression) === "assertApplyStored");
      const scriptFn = scriptCall && ancestors(scriptCall).find((a): a is ts.FunctionLikeDeclaration => ts.isFunctionLike(a) && "body" in a && a.body !== undefined && ts.isBlock(a.body));
      const scriptBody = scriptFn && (scriptFn.body as ts.Block).statements;
      const readsShop = (n: ts.Node) => ts.isCallExpression(n) && /^(applyWooImport|previewWooImport|auditedWooImport)$|readImport$|\.fetchSnapshot$/.test(flatText(n.expression));
      expect(scriptBody && before(scriptBody, readsShop), "the script checks the token before it reads the shop").toBe(true);
      // Every read of the shop and every load of the database in the script (any import form, `@/lib/db` or `../lib/db`, an extension or
      // not) is a later statement of the function that checks: not at the top level, not in another function, not before the check.
      // Types load nothing.
      const checkAt = scriptBody ? scriptBody.findIndex((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) && flatText(s.expression.expression) === "assertApplyStored") : -1;
      const afterCheck = (n: ts.Node) => checkAt > -1 && scriptBody!.findIndex((s) => s.pos <= n.pos && n.end <= s.end) > checkAt && !hoisted(n, scriptFn!);
      const shopReads = nodesOf(files.get("scripts/woo-import.ts")!).filter(readsShop);
      expect(shopReads.filter((n) => !afterCheck(n)).map(where), "the script checks the token before it reads the shop, anywhere in the file").toEqual([]);
      const dbLoads = nodesOf(files.get("scripts/woo-import.ts")!).filter((n) => moduleRef(n) === "value" && /(^|\/)lib\/db(\.[cm]?[jt]s|\/index(\.[cm]?[jt]s)?)?$/.test((n as ts.StringLiteralLike).text));
      expect(dbLoads.length, "the script loads the database").toBeGreaterThan(0);
      const early = dbLoads.filter((n) => !afterCheck(n));
      expect(early.map(where), "the script checks the token before it opens the database").toEqual([]);
      // Refused before any request: another host, not https, an SVG.
      expect(step).toContain("An image on another host than the shop's (a CDN), one not on https, and an SVG are refused before any request");
      const reasons = nodesOf(declared("lib/woo/media-plan.ts", "reasonFor")).flatMap((n) => (ts.isReturnStatement(n) && n.expression && ts.isStringLiteral(n.expression) ? [n.expression.text] : []));
      expect(reasons).toEqual(expect.arrayContaining(["offHost", "notHttps", "svg"]));
      // A redirect is refused, the cap is 25 MB, the type comes from the bytes.
      expect(step).toContain("A redirect is refused, not followed; so is a file over 25 MB.");
      expect(nodesOf(declared("lib/woo/media-store.ts", "fetchBytes")).some((n) => ts.isPropertyAssignment(n) && keyOf(n.name) === "redirect" && flatText(n.initializer) === '"manual"')).toBe(true);
      const cap = nodesOf(declared("lib/woo/apply.ts", "applyWooImport")).find((n): n is ts.BinaryExpression => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && flatText(n.left) === "deps.maxMediaBytes");
      const product = (e: ts.Expression): number => (ts.isNumericLiteral(e) ? Number(e.text) : ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AsteriskToken ? product(e.left) * product(e.right) : NaN);
      expect(cap && product(cap.right)).toBe(Number(/over (\d+) MB/.exec(step)![1]) * 1024 * 1024);
      expect(nodesOf(files.get("scripts/woo-import.ts")!).some((n) => ts.isIdentifier(n) && n.text === "maxMediaBytes"), "the script keeps the default").toBe(false);
      const types = /only (.*?) are stored/.exec(step)![1].split(/, | and /).map((t) => `image/${t.toLowerCase()}`);
      const mimes = nodesOf(declared("lib/woo/media-store.ts", "sniff")).flatMap((n) => (ts.isPropertyAssignment(n) && keyOf(n.name) === "mime" && ts.isStringLiteral(n.initializer) ? [n.initializer.text] : []));
      expect(types.sort()).toEqual(mimes.sort());
      // A variation's image: the planner reads only the products' own images.
      expect(step).toContain("A variation's own image is not copied: variable products are not imported yet");
      expect(nodesOf(files.get("lib/woo/media-plan.ts")!).filter((n) => ts.isIdentifier(n) && /^variations?$/i.test(n.text)).map(where)).toEqual([]);
      expect(nodesOf(declared("lib/woo/media-decide.ts", "mediaEligible")).some((n) => ts.isStringLiteral(n) && n.text === "localEdit")).toBe(true);
      // The dry run's line.
      expect(step).toContain("An `images:` line: how many products it would fill, replace, keep and leave as they are");
      expect(nodesOf(declared("lib/woo/report.ts", "mediaLines")).some((n) => ts.isTemplateHead(n) && n.text.startsWith("images: "))).toBe(true);
    });
  });

  it("walks the steps in order, and every link in it lands on a heading", () => {
    const headings = [...guide.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    const steps = headings.filter((h) => /^\d+\. /.test(h)).map((h) => Number(h.split(".")[0]));
    expect(steps.every((n, i) => i === 0 || n > steps[i - 1]), `step numbers ${steps.join(", ")}`).toBe(true);
    const anchors = new Set(headings.map(slug));
    for (const [, anchor] of guide.matchAll(/\]\(#([^)]+)\)/g)) expect(anchors.has(anchor), anchor).toBe(true);
  });
});
