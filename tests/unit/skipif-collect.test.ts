import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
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
 * The check reads the file as TypeScript (the compiler API, no type-checking): in each
 * `describe.skipIf(cond)`/`describe.runIf(cond)` whose condition names `isEngineCheckout`,
 * a declaration in the body's own statements whose value calls a disk reader is flagged.
 * A helper defined there (an arrow or a function) reads only when a test calls it, and
 * is not. SKIPIF-GUARD-AST: a call to a helper defined in the same file counts as the
 * reads in that helper's body, followed through helpers that call helpers, so
 * `const routes = walkRoutes(ROOT)` is caught when `walkRoutes` calls `readdirSync`.
 * A helper imported from another file is not followed. A read in the first branch of
 * `isEngineCheckout ? … : …` runs only where the describe runs, and is not flagged.
 * SKIPIF-GUARD-AST-REACH: a reader or helper handed on without a call (`dirs.flatMap(walkRoutes)`,
 * `files.map(fs.readFileSync)`, `collect({ walkRoutes })`) counts as a read, and so does a call through an alias of one
 * (`const walk = walkRoutes`, `pick = walkRoutes`, `import { readFileSync as slurp }`,
 * `const { statSync: stat } = fs`). `read`, this repo's name for a reading helper, counts only where it is
 * called or is a same-file helper, so a field or a local named `read` (`String(perms.read)`, `({ read }) => !read`)
 * is not a reader. The guard is found in a chain as well:
 * `describe.skipIf(cond).sequential(…)`, `describe.skipIf(cond).each(table)(…)` (whose table is
 * flagged when it reads). SKIPIF-GUARD-AST-REACH-b: a describe called through an alias is found
 * (`const engineDescribe = describe.skipIf(!isEngineCheckout)`, also a `let`, an assignment, an alias of an
 * alias, a name reassigned from itself (`d = d.skipIf(…)`), and the alias called as `engineDescribe.sequential(…)`
 * or `engineDescribe.each(table)(…)`); a member
 * named by a literal string key counts as the dotted one (`fs["readFileSync"](p)`, `` fs[`readdirSync`] ``,
 * `xs.map(fs["readFileSync"])`, `describe["skipIf"](…)`, `const { "statSync": stat } = fs`); and vitest's
 * `.for(table)` is a table like `.each(table)`, as is a tagged template table (`` it.each`a | ${read(x)}` ``).
 * SKIPIF-GUARD-AST-REACH-c: a table in the body is found through an alias of `it`/`test`/`describe` and after a
 * call in the chain (`const each = it.each; each(table)(…)`, `const t = test.skipIf(cond); t.for(rows)(…)`,
 * `plain.for(table)`, `it.skipIf(cond).each(table)`, `engineDescribe.for(calls)`), also through a `let`, an
 * assignment, an alias of an alias and a name reassigned from itself.
 * Not reached: a key computed at run time (`fs[name]`), a reader or a describe that comes from another
 * file, an `it`/`test` taken apart or renamed (`const { each } = it`, `import { it as spec } from "vitest"`),
 * and a body `let` named in a table bound to a name before it is called (`const rows = it.each(calls);
 * rows(…)`; a read there is flagged as any declaration's is). A name is followed file-wide, not by scope.
 * Walks the disk, needs no git.
 *
 * The other half: an `it.each`/`it.for`/`describe.each` table and a `for (…)` head at that level
 * also run at collection. One that calls a disk reader is flagged, and so is one that
 * names a `let` of that body — a value a `beforeAll` fills, which is still empty when
 * the table is built, so the table silently has no rows (measured: moving
 * self-hosted-fonts' `calls` into a beforeAll took its 20 sha256 tests to 0).
 */
const ROOT = join(__dirname, "..", "..");

const GUARDED = /^\s*describe\.(?:skipIf|runIf)\([^\n]*\bisEngineCheckout\b/m;
const READERS = new Set(["read", "readFileSync", "readdirSync", "statSync", "lstatSync", "openSync"]);
/** The readers `fs` exports: `read` is this repo's name for a file-reading helper, not a key an alias renames. */
const FS_READERS = new Set([...READERS].filter((name) => name !== "read"));
const TABLE_RUNNERS = new Set(["it", "test", "describe"]);
/** vitest's table methods: `.each(table)` and `.for(table)`, each also as a tagged template. */
const TABLE_METHODS = new Set(["each", "for"]);

type FunctionLike = ts.ArrowFunction | ts.FunctionExpression;
type Member = ts.PropertyAccessExpression | ts.ElementAccessExpression;

/** The static text of a key: `readFileSync`, `"readFileSync"`, `` `readFileSync` ``, `["readFileSync"]`. A key
 * computed at run time (`[name]`) has none. */
function keyText(key: ts.Node | undefined): string | undefined {
  if (!key) return undefined;
  if (ts.isIdentifier(key) || ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) return key.text;
  if (ts.isComputedPropertyName(key) && !ts.isIdentifier(key.expression)) return keyText(key.expression);
  return undefined;
}

/** `fs.readFileSync` and `fs["readFileSync"]` name the same member; `fs[name]` names none statically. */
function memberName(expression: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && !ts.isIdentifier(expression.argumentExpression)) {
    return keyText(expression.argumentExpression);
  }
  return undefined;
}

function isMember(expression: ts.Node): expression is Member {
  return memberName(expression) !== undefined;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let e = expression;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) {
    e = e.expression;
  }
  return e;
}

function asFunction(expression: ts.Expression | undefined): FunctionLike | undefined {
  const e = expression && unwrap(expression);
  return e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) ? e : undefined;
}

/** `walkRoutes`, `fs.readFileSync`, `fs["readFileSync"]`: a value that only names a function, as in
 * `const walk = walkRoutes`. A pure name path only: `readdirSync("lib").length` evaluates a call, so it is not an alias. */
function isAlias(expression: ts.Expression): boolean {
  const e = unwrap(expression);
  return ts.isIdentifier(e) || (isMember(e) && isAlias(e.expression));
}

/** An identifier used as a value: not a declared name, an object key, the `b` of `a.b` or the key of a
 * renamed binding (`read` in `{ read: ok }`, `parse` in `import { parse as p }`). `{ walkRoutes }` is a value. */
function isValueReference(node: ts.Identifier): boolean {
  const p = node.parent;
  if (ts.isShorthandPropertyAssignment(p)) return true;
  if ((ts.isBindingElement(p) || ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && p.propertyName === node) return false;
  return (p as ts.Node & { name?: ts.Node }).name !== node;
}

/** `read(…)` or `x.read(…)`: the expression is the callee of a call, not an argument to one. */
function isCallee(node: ts.Expression): boolean {
  let n: ts.Node = node;
  while (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isSatisfiesExpression(n.parent)) {
    n = n.parent;
  }
  return ts.isCallExpression(n.parent) && n.parent.expression === n;
}

/** `isEngineCheckout` or `isEngineCheckout()`, as a condition. */
function isEngineCheckoutTest(condition: ts.Expression): boolean {
  const e = unwrap(condition);
  const name = ts.isCallExpression(e) ? unwrap(e.expression) : e;
  return ts.isIdentifier(name) && name.text === "isEngineCheckout";
}

function someNode(root: ts.Node, test: (node: ts.Node) => boolean): boolean {
  if (test(root)) return true;
  return ts.forEachChild(root, (child) => someNode(child, test) || undefined) ?? false;
}

/** 1-based line numbers of the eager disk reads in `source`'s engine-only describe bodies. */
export function eagerReadsInGuardedDescribes(source: string): number[] {
  const file = ts.createSourceFile("probe.ts", source, ts.ScriptTarget.Latest, true);
  const line = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

  // Every name in the file that stands for a function: `function f() {}`, `const f = () => …` and `f = () => …`
  // (the function's body), and an alias of a same-file function (the name it aliases): `const f = walkRoutes`,
  // `f = walkRoutes`. An alias of a reader is a reader itself: `const f = fs.readFileSync`,
  // `import { readFileSync as f }`, `const { readFileSync: f } = fs`. A renamed binding of any other key
  // (`import { parse as p }`, `const { read: canRead } = perms`) and a renamed parameter (`({ read: ok }) => ok`) are neither.
  // A member named by a literal string key is the dotted one: `const f = fs["readFileSync"]`, `const { "statSync": f } = fs`.
  // Every value bound to a name is kept too, so a describe called through an alias is found (SKIPIF-GUARD-AST-REACH-b).
  const helpers = new Map<string, ts.Node[]>();
  const addHelper = (name: string, body: ts.Node) => helpers.set(name, [...(helpers.get(name) ?? []), body]);
  const bindings = new Map<string, ts.Expression[]>();
  const readerAliases = new Set<string>();
  someNode(file, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) addHelper(node.name.text, node.body);
    const binding =
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        ? { name: node.name.text, value: node.initializer }
        : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)
          ? { name: node.left.text, value: node.right }
          : undefined;
    if (binding?.value) {
      const fn = asFunction(binding.value);
      const value = unwrap(binding.value);
      bindings.set(binding.name, [...(bindings.get(binding.name) ?? []), value]);
      if (fn) addHelper(binding.name, fn.body);
      else if (ts.isIdentifier(value)) addHelper(binding.name, value);
      else if (isMember(value) && isAlias(value) && FS_READERS.has(memberName(value)!)) readerAliases.add(binding.name);
    }
    const renamed =
      ts.isImportSpecifier(node) || (ts.isBindingElement(node) && ts.isVariableDeclaration(node.parent.parent));
    if (renamed && ts.isIdentifier(node.name) && FS_READERS.has(keyText(node.propertyName) ?? "")) {
      readerAliases.add(node.name.text);
    }
    return false;
  });

  // Whether evaluating `root` reaches a disk reader, directly or through same-file helpers: a reachability
  // search over the names, where `seen` stops a helper that calls itself (or another that calls it back).
  // A name counts where it is called (`walkRoutes(ROOT)`) and where it is handed on (`dirs.flatMap(walkRoutes)`).
  // Only a bare name is a helper: `JSON.parse(…)` is not a call to a helper named `parse`. An `fs` reader counts
  // wherever its value is used, bare or as `fs.readFileSync` (`xs.map(fs.statSync)`, `{ fn: fs.readFileSync }`,
  // `fs.readFileSync.call(…)`). `read` is a name, not an `fs` export: it reads only where it is called
  // (`read(…)`, `x.read(…)`) or is a same-file helper, so a field or a local named `read` (`!m.read`,
  // `String(perms.read)`, `({ read }) => !read`) is not a reader. A type (`typeof walkRoutes`) evaluates nothing.
  // `isEngineCheckout ? <reads> : []` reads only where the describe runs, so its first branch is skipped.
  const readsDisk = (root: ts.Node, seen = new Set<string>()): boolean => {
    if (ts.isTypeNode(root)) return false;
    if (ts.isConditionalExpression(root) && isEngineCheckoutTest(root.condition)) {
      return readsDisk(root.condition, seen) || readsDisk(root.whenFalse, seen);
    }
    const member = memberName(root);
    if (member !== undefined && (FS_READERS.has(member) || (member === "read" && isCallee(root as ts.Expression)))) return true;
    if (ts.isIdentifier(root) && isValueReference(root)) {
      if (FS_READERS.has(root.text) || readerAliases.has(root.text) || (root.text === "read" && isCallee(root))) return true;
      if (!helpers.has(root.text) || seen.has(root.text)) return false;
      seen.add(root.text);
      return helpers.get(root.text)!.some((body) => readsDisk(body, seen));
    }
    return ts.forEachChild(root, (child) => readsDisk(child, seen) || undefined) ?? false;
  };

  // One link of a describe chain: the name it starts from, whether a `skipIf`/`runIf` in it names `isEngineCheckout`,
  // and the `.each`/`.for` tables in it (SKIPIF-GUARD-AST-REACH): `describe.skipIf(cond).sequential`,
  // `describe.runIf(cond).concurrent.shuffle`, `describe.skipIf(cond).each(table)`, `` describe.skipIf(cond).each`…` ``.
  type Link = { root: string | undefined; guarded: boolean; tables: ts.Node[] };
  const linkOf = (callee: ts.Expression): Link => {
    let guarded = false;
    const tables: ts.Node[] = [];
    let chain = unwrap(callee);
    for (;;) {
      if (ts.isCallExpression(chain)) {
        const method = memberName(chain.expression);
        const condition = chain.arguments[0];
        if ((method === "skipIf" || method === "runIf") && condition && someNode(condition, (n) => ts.isIdentifier(n) && n.text === "isEngineCheckout")) {
          guarded = true;
        }
        if (TABLE_METHODS.has(method ?? "")) tables.push(...chain.arguments);
        chain = unwrap(chain.expression);
      } else if (ts.isTaggedTemplateExpression(chain)) {
        if (TABLE_METHODS.has(memberName(chain.tag) ?? "")) tables.push(chain.template);
        chain = unwrap(chain.tag);
      } else if (isMember(chain)) {
        chain = unwrap(chain.expression);
      } else break;
    }
    return { root: ts.isIdentifier(chain) ? chain.text : undefined, guarded, tables };
  };

  // Through an alias (SKIPIF-GUARD-AST-REACH-b): what each name stands for as a describe, solved to a fixed point over
  // every value bound to it. A name is a describe once one of its bindings starts from `describe` or from a name that
  // is one; it is guarded once one such binding adds the guard or starts from a guarded name, and it carries the tables
  // of all of them. So `const engineDescribe = describe.skipIf(!isEngineCheckout)`, two bindings through one alias
  // (`let suite = plain; suite = plain.skipIf(…)`) and a name reassigned from itself (`let d = describe;
  // d = d.skipIf(…)`) are all guarded describes. Each pass only adds, so it stops; a name that never reaches
  // `describe` (`let d = plain; d = d.skipIf(…)` with `plain` unbound) is none.
  const DESCRIBE = { guarded: false, tables: new Set<ts.Node>() };
  const describes = new Map<string, { guarded: boolean; tables: Set<ts.Node> }>();
  const links = [...bindings].filter(([name]) => name !== "describe").flatMap(([name, values]) => values.map((value) => ({ name, link: linkOf(value) })));
  for (let changed = true; changed; ) {
    changed = false;
    for (const { name, link } of links) {
      const via = link.root === "describe" ? DESCRIBE : link.root ? describes.get(link.root) : undefined;
      if (!via) continue;
      let entry = describes.get(name);
      if (!entry) {
        entry = { guarded: false, tables: new Set() };
        describes.set(name, entry);
        changed = true;
      }
      if ((link.guarded || via.guarded) && !entry.guarded) {
        entry.guarded = true;
        changed = true;
      }
      for (const table of [...link.tables, ...via.tables]) {
        if (entry.tables.has(table)) continue;
        entry.tables.add(table);
        changed = true;
      }
    }
  }

  // `callee` as a describe: whether it is guarded, and the tables built on the way. Not a describe: undefined.
  const describeChain = (callee: ts.Expression): { guarded: boolean; tables: ts.Node[] } | undefined => {
    const link = linkOf(callee);
    const via = link.root === "describe" ? DESCRIBE : link.root ? describes.get(link.root) : undefined;
    if (!via) return undefined;
    return { guarded: link.guarded || via.guarded, tables: [...link.tables, ...via.tables] };
  };

  // What a value is as a table runner (SKIPIF-GUARD-AST-REACH-c): `runner` is it/test/describe or a chain off one
  // that has not reached a table method (`it.skip`, `test.skipIf(cond)`, `describe.skipIf(cond).concurrent`),
  // `table` is a table method not yet called (`it.each`, `t.for`), `built` is one called with its rows
  // (`it.each(rows)`, `` t.for`…` ``). `tables` are the rows passed in this expression itself; a name that already
  // holds built rows (`const rows = it.each(calls)`) brings none, since those were built where it was bound.
  type RunnerKind = "runner" | "table" | "built";
  const runnerKinds = new Map<string, Set<RunnerKind>>();
  const runnerOf = (expression: ts.Expression): { kinds: Set<RunnerKind>; tables: ts.Node[] } => {
    const e = unwrap(expression);
    if (ts.isIdentifier(e)) {
      return { kinds: TABLE_RUNNERS.has(e.text) ? new Set(["runner"]) : new Set(runnerKinds.get(e.text)), tables: [] };
    }
    const kinds = new Set<RunnerKind>();
    if (isMember(e)) {
      const inner = runnerOf(e.expression);
      if (inner.kinds.has("runner")) kinds.add(TABLE_METHODS.has(memberName(e)!) ? "table" : "runner");
      return { kinds, tables: inner.tables };
    }
    if (ts.isCallExpression(e) || ts.isTaggedTemplateExpression(e)) {
      const inner = runnerOf(ts.isCallExpression(e) ? e.expression : e.tag);
      if (inner.kinds.has("runner") && ts.isCallExpression(e)) kinds.add("runner");
      if (!inner.kinds.has("table")) return { kinds, tables: inner.tables };
      kinds.add("built");
      return { kinds, tables: [...inner.tables, ...(ts.isCallExpression(e) ? e.arguments : [e.template])] };
    }
    return { kinds, tables: [] };
  };
  // Through an alias: each name stands for what all its bindings are, solved to a fixed point like the describes
  // above, so `let t = it; t = t.concurrent` and a name bound before the name it aliases are both followed.
  const runnerLinks = [...bindings].filter(([name]) => !TABLE_RUNNERS.has(name)).flatMap(([name, values]) => values.map((value) => ({ name, value })));
  for (let changed = true; changed; ) {
    changed = false;
    for (const { name, value } of runnerLinks) {
      const kinds = runnerKinds.get(name) ?? new Set<RunnerKind>();
      for (const kind of runnerOf(value).kinds) {
        if (kinds.has(kind)) continue;
        kinds.add(kind);
        changed = true;
      }
      runnerKinds.set(name, kinds);
    }
  }
  /** The rows of a table call: `it.each(…)`, `describe.each(…)`, `test.for(…)`, `` it.each`…` ``, also through an alias
   * or after a call (`each(…)`, `t.for(…)`, `it.skipIf(cond).each(…)`). Not a table call: undefined. */
  const tableOf = (callee: ts.Expression): ts.Node[] | undefined => {
    const runner = runnerOf(callee);
    return runner.kinds.has("built") ? runner.tables : undefined;
  };

  const found = new Set<number>();
  someNode(file, (node) => {
    // `describe.skipIf(cond)(name, () => { … })`: `node` is the outer call, also as a chain or through an alias
    // (`describeChain`). A `.each(table)` in the chain builds its table at collection too.
    if (!ts.isCallExpression(node)) return false;
    const guard = describeChain(node.expression);
    if (!guard?.guarded) return false;
    for (const table of guard.tables) if (readsDisk(table)) found.add(line(table));
    const body = node.arguments.map(asFunction).find(Boolean)?.body;
    if (!body || !ts.isBlock(body)) return false;

    // The body's `let`s: a beforeAll fills them, so at collection they are still empty.
    const lets = new Set<string>();
    for (const statement of body.statements) {
      if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Let) {
        for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name)) lets.add(d.name.text);
      }
    }
    const namesLet = (root: ts.Node) =>
      someNode(
        root,
        (n) =>
          ts.isIdentifier(n) &&
          lets.has(n.text) &&
          !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
          !(ts.isPropertyAssignment(n.parent) && n.parent.name === n),
      );

    for (const statement of body.statements) {
      if (ts.isVariableStatement(statement)) {
        const eager = statement.declarationList.declarations.some(
          (d) => d.initializer && !asFunction(d.initializer) && !isAlias(d.initializer) && readsDisk(d.initializer),
        );
        if (eager) found.add(line(statement));
        continue;
      }
      // `it.each(table)(name, fn)`, `it.for(table)(name, fn)`, `` it.each`…`(name, fn) ``, `each(table)(name, fn)`:
      // the table is built at collection.
      const call = ts.isExpressionStatement(statement) ? statement.expression : undefined;
      const table = call && ts.isCallExpression(call) ? tableOf(call.expression) : undefined;
      if (table) {
        if (table.some((a) => readsDisk(a) || namesLet(a))) found.add(line(statement));
        continue;
      }
      // A loop head runs at collection too.
      const head = ts.isForStatement(statement)
        ? [statement.initializer, statement.condition, statement.incrementor]
        : ts.isForOfStatement(statement) || ts.isForInStatement(statement)
          ? [statement.initializer, statement.expression]
          : [];
      if (head.some((part) => part && (readsDisk(part) || namesLet(part)))) found.add(line(statement));
    }
    return false;
  });
  return [...found].sort((a, b) => a - b);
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

  it("follows a call to a helper defined in the same file into the helper's reads (SKIPIF-GUARD-AST)", () => {
    const src = [
      "function walkRoutes(dir: string): string[] {",
      "  return readdirSync(dir).flatMap((e) => [e]);",
      "}",
      'const routeFiles = () => walkRoutes("app").filter((f) => f.endsWith(".tsx"));',
      "const label = (rel: string) => rel.toUpperCase();",
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      "  const routes = walkRoutes(ENGINE_ROOT);",
      '  const pages = routeFiles();',
      '  const title = label("x");',
      '  const local = (rel: string) => readFileSync(rel, "utf8");',
      '  const text = local("README.md");',
      "  const later = () => walkRoutes(ENGINE_ROOT);",
      '  it.each(walkRoutes(ENGINE_ROOT))("%s", (r) => {});',
      "  for (const r of routeFiles()) it(r, () => {});",
      "  beforeAll(() => { walkRoutes(ENGINE_ROOT); });",
      '  it("walks in a test", () => { walkRoutes(ENGINE_ROOT); });',
      "  const onlyInEngine = isEngineCheckout ? walkRoutes(ENGINE_ROOT) : [];",
      "  const inverted = isEngineCheckout() ? [] : routeFiles();",
      "});",
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([7, 8, 11, 13, 14, 18]);
  });

  it("follows only a bare call into a helper, not a method that shares the helper's name", () => {
    const src = [
      'function parse(rel: string) { return JSON.parse(readFileSync(rel, "utf8")); }',
      "const get = (rel: string) => readdirSync(rel);",
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      `  const sample = JSON.parse('{"ok":true}');`,
      '  const value = new Map([["a", 1]]).get("a");',
      '  const config = parse("package.json");',
      "});",
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([6]);
  });

  it("does not loop on a helper that calls itself", () => {
    const src = [
      "function count(n: number): number { return n === 0 ? 0 : count(n - 1); }",
      "function walk(dir: string): string[] { return [dir, ...walk(dir)]; }",
      'describe.runIf(isEngineCheckout)("engine", () => {',
      "  const n = count(3);",
      '  const files = walk("x");',
      "});",
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([]);
  });

  it("finds an engine-only describe written as a chain: .sequential, .concurrent, .each (SKIPIF-GUARD-AST-REACH)", () => {
    const src = [
      'describe.skipIf(!isEngineCheckout).sequential("engine", () => {',
      '  const guide = read("docs/migration.md");',
      "});",
      'describe.runIf(isEngineCheckout).concurrent.shuffle("engine", () => {',
      '  const names = readdirSync("lib");',
      "});",
      "describe.skipIf(!isEngineCheckout).each([",
      '  ...readdirSync("lib/woo"),',
      '])("%s", (f) => {',
      '  const text = readFileSync(f, "utf8");',
      '  it("x", () => {});',
      "});",
      'describe.skipIf(!isEngineCheckout).each(["a", "b"])("%s", (f) => {',
      '  const helper = () => read(f);',
      "});",
      'describe.skipIf(!sqlite).sequential("not engine-only", () => {',
      '  const schema = read("prisma/schema.prisma");',
      "});",
      'describe.sequential("not guarded", () => { const x = read("y"); });',
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([2, 5, 7, 10]);
  });

  it("follows a reader or helper passed point-free, and an alias of one (SKIPIF-GUARD-AST-REACH)", () => {
    const src = [
      'import { readFileSync as slurp } from "node:fs";',
      "function walkRoutes(dir: string): string[] { return readdirSync(dir); }",
      "const walk = walkRoutes;",
      "let pick = (dir: string) => [dir];",
      "pick = walkRoutes;",
      "const { statSync: stat } = fs;",
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      '  const routes = ["app", "lib"].flatMap(walkRoutes);',
      '  const texts = ["a.md"].map(readFileSync);',
      '  const walked = walk("app");',
      '  const picked = pick("app");',
      '  const raw = slurp("README.md", "utf8");',
      '  const sizes = ["a"].map(fs.statSync);',
      '  const info = stat("a");',
      '  it.each(["app"].flatMap(walkRoutes))("%s", (r) => {});',
      "  const alias = walkRoutes;",
      "  const reader = fs.readFileSync;",
      '  const later = () => ["app"].flatMap(walkRoutes);',
      "  const typed = [] as ReturnType<typeof walkRoutes>;",
      "});",
      "const slurpFs = fs.readFileSync;",
      'describe.runIf(isEngineCheckout)("module alias", () => { const text = slurpFs("a.md"); });',
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 22]);
  });

  it("a read whose result is used is still a read; a renamed key or a field named read is not (SKIPIF-GUARD-AST-REACH R1)", () => {
    const src = [
      'import { parse as parseUrl } from "node:url";',
      "function walkRoutes(dir: string): string[] { return readdirSync(dir); }",
      'function parse(p: string) { return readFileSync(p, "utf8"); }',
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      '  const count = readdirSync("lib").length;',
      '  const size = fs.statSync("README.md").size;',
      '  const version = JSON.parse(readFileSync("package.json", "utf8")).version;',
      "  const routes = collect({ walkRoutes });",
      '  const texts = Object.values({ readFileSync }).map((fn) => fn("a.md", "utf8"));',
      "  let filled = 0;",
      '  beforeAll(() => { filled = fs.statSync("README.md").size; });',
      "  const label = String(filled);",
      "  const { parse: parseJson } = JSON;",
      '  const url = parseUrl("https://example.com");',
      "  const json = parseJson('{\"x\":1}');",
      "  const flags = [{ read: true }].map(({ read: ok }) => ok);",
      "  const { read: canRead } = perms;",
      "  const shown = String(canRead);",
      "  const unread = messages.filter((m) => !m.read);",
      "});",
      'describe.skipIf(!isEngineCheckout).each(readdirSync("lib"))("%s", (f) => it("x", () => {}));',
      'describe.skipIf(!isEngineCheckout).each(readdirSync("lib"))("%s", defineSuite);',
      'describe.skipIf(!isEngineCheckout)("renamed helper key", () => { const keys = items.map(({ parse: p }) => p); });',
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([5, 6, 7, 8, 9, 21, 22]);
  });

  it("an fs reader counts wherever its value is used; a field or a local named read does not (SKIPIF-GUARD-AST-REACH R2)", () => {
    const src = [
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      '  const texts = Object.values({ fn: fs.readFileSync }).map((fn) => fn("a.md", "utf8"));',
      "  const routes = collect({ reader: fs.readdirSync });",
      '  const raw = fs.readFileSync.call(fs, "README.md", "utf8");',
      '  const sizes = ["a"].map(fs.statSync.bind(fs));',
      '  const entries = (flag ? fs.readFileSync : fs.readdirSync)("lib");',
      '  const bare = (flag ? readFileSync : readdirSync)("lib");',
      '  const own = perms.read("x");',
      "  const shown = String(perms.read);",
      "  const seen = messages.filter((m) => Boolean(m.read));",
      "  const unread = messages.filter(({ read }) => !read);",
      "  const { read } = perms;",
      "  const label = String(read);",
      "  const next = { ...read, priceDkk: null };",
      "  const reader = fs.readFileSync;",
      '  const slurped = reader("a.md");',
      "});",
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([2, 3, 4, 5, 6, 7, 8, 16]);
  });

  it("finds an engine-only describe called through an alias (SKIPIF-GUARD-AST-REACH-b)", () => {
    const src = [
      "const engineDescribe = describe.skipIf(!isEngineCheckout);",
      "let engineOnly = describe.runIf(isEngineCheckout).sequential;",
      "const sqliteDescribe = describe.skipIf(!sqlite);",
      "const nested = engineDescribe;",
      'engineDescribe("engine", () => {',
      '  const guide = readFileSync("docs/migration.md", "utf8");',
      '  const helper = () => read("x");',
      "});",
      'engineOnly("let alias", () => { const names = readdirSync("lib"); });',
      'engineDescribe.sequential("chained", () => { const text = read("a.md"); });',
      'engineDescribe.each(readdirSync("lib/woo"))("%s", (f) => {});',
      'nested("alias of an alias", () => { const size = statSync("a").size; });',
      'sqliteDescribe("not engine-only", () => { const schema = read("prisma/schema.prisma"); });',
      "const plain = describe;",
      'plain("not guarded", () => { const x = read("y"); });',
      'plain.skipIf(!isEngineCheckout)("guarded through a plain alias", () => { const y = read("z"); });',
      "let assigned = describe;",
      "assigned = describe.skipIf(!isEngineCheckout);",
      'assigned("assigned alias", () => { const z = readFileSync("a"); });',
      'sqliteDescribe.each(readdirSync("lib"))("%s", (f) => {});',
      'const keyedChain = describe["runIf"](isEngineCheckout).concurrent;',
      'keyedChain("string-keyed guard, chained alias", () => { const t = fs["readFileSync"]("a"); });',
      "let suite = plain;",
      "suite = plain.skipIf(!isEngineCheckout);",
      'suite("two bindings through one alias", () => { const w = readFileSync("b"); });',
      'let tables = engineDescribe.each(["a"]);',
      'tables = engineDescribe.each(readdirSync("lib"));',
      'tables("%s", () => {});',
      "let other = plain;",
      "other = plain.skipIf(!sqlite);",
      'other("two bindings through one alias, not engine-only", () => { const v = read("q"); });',
      "let selfAssigned = describe;",
      "selfAssigned = selfAssigned.skipIf(!isEngineCheckout);",
      'selfAssigned("reassigned from itself", () => { const s = readFileSync("c"); });',
      "let selfOther = describe;",
      "selfOther = selfOther.skipIf(!sqlite);",
      'selfOther("reassigned from itself, not engine-only", () => { const s = readFileSync("c"); });',
      "let loose = unbound;",
      "loose = loose.skipIf(!isEngineCheckout);",
      'loose("never reaches describe", () => { const s = readFileSync("c"); });',
      "let first = describe;",
      "let second = first;",
      "first = second.skipIf(!isEngineCheckout);",
      'first("a cycle through another name", () => { const s = statSync("d"); });',
      "let tableSelf = describe.skipIf(!isEngineCheckout);",
      'tableSelf = tableSelf.each(readdirSync("lib"));',
      'tableSelf("%s", () => {});',
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([6, 9, 10, 11, 12, 16, 19, 22, 25, 27, 34, 44, 46]);
  });

  it("a member named by a string key counts as the dotted one (SKIPIF-GUARD-AST-REACH-b)", () => {
    const src = [
      'const reader = fs["readFileSync"];',
      'const { "readdirSync": list } = fs;',
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      '  const text = fs["readFileSync"]("a.md", "utf8");',
      "  const names = fs[`readdirSync`](\"lib\");",
      '  const texts = ["a.md"].map(fs["readFileSync"]);',
      '  const own = perms["read"]("x");',
      '  const raw = reader("README.md");',
      '  const listed = list("lib");',
      '  const local = fs["readFileSync"];',
      '  const shown = String(perms["read"]);',
      "  const key = fs[name];",
      '  const later = () => fs["readFileSync"]("a.md");',
      '  const parsed = JSON["parse"]("{}");',
      "});",
      'describe["skipIf"](!isEngineCheckout)("string-keyed guard", () => { const x = fs["statSync"]("a"); });',
      'describe["skipIf"](!sqlite)("string-keyed, not engine-only", () => { const x = fs["statSync"]("a"); });',
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([4, 5, 6, 7, 8, 9, 16]);
  });

  it("a .for(table) and a tagged template table are tables too (SKIPIF-GUARD-AST-REACH-b)", () => {
    const src = [
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      "  let calls: string[] = [];",
      "  beforeAll(() => { calls = sources(); });",
      '  it.for(readdirSync("lib"))("%s", (f) => {});',
      '  test.for(calls)("%s", (c) => {});',
      '  describe.for(["a", "b"])("%s", (x) => {});',
      '  it.each`a | b ${readFileSync("x", "utf8")}`("$a", ({ a }) => {});',
      '  it.each`a | b ${"x"} | ${"y"}`("$a", ({ a }) => {});',
      "  test.concurrent.for([1, 2])(\"%s\", (n) => {});",
      '  it.for`a ${calls}`("$a", ({ a }) => {});',
      "});",
      'describe.skipIf(!isEngineCheckout).for(readdirSync("lib"))("%s", (f) => {});',
      'describe.skipIf(!isEngineCheckout).each`f ${readdirSync("lib")}`("$f", ({ f }) => {});',
      'describe.skipIf(!sqlite).for(readdirSync("lib"))("%s", (f) => {});',
      'describe.skipIf(!isEngineCheckout).for(["a"])("%s", (f) => {});',
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([4, 5, 7, 10, 12, 13]);
  });

  it("a table built through an alias of it/test/describe or after a call is a table too (SKIPIF-GUARD-AST-REACH-c)", () => {
    const src = [
      "const each = it.each;",
      "const forRows = test.for;",
      "const t = test.skipIf(!sqlite);",
      "let later = it;",
      "later = later.concurrent;",
      "const plain = describe;",
      "const engineDescribe = describe.skipIf(!isEngineCheckout);",
      "let either = it;",
      "either = it.each;",
      "let viaLater: typeof it.each;",
      "function wire() { viaLater = laterEach; }",
      "const laterEach = it.each;",
      'const built = it.each(["a"]);',
      'describe.skipIf(!isEngineCheckout)("engine", () => {',
      "  let calls: string[] = [];",
      "  beforeAll(() => { calls = sources(); });",
      '  each(readdirSync("lib"))("%s", (f) => {});',
      '  forRows(calls)("%s", (c) => {});',
      '  t.for(readdirSync("lib"))("%s", (f) => {});',
      '  t.each`a ${readFileSync("x", "utf8")}`("$a", ({ a }) => {});',
      '  later.each(calls)("%s", (c) => {});',
      '  plain.for(readdirSync("lib"))("%s", (f) => {});',
      '  it.skipIf(!sqlite).each(calls)("%s", (c) => {});',
      '  engineDescribe.for(calls)("%s", (c) => {});',
      '  either(readdirSync("lib"))("%s", (f) => {});',
      '  viaLater(readdirSync("lib"))("%s", (f) => {});',
      "  const inner = it.each;",
      '  inner(calls)("%s", (c) => {});',
      '  each(["a", "b"])("%s", (x) => {});',
      '  t.for([1, 2])("%s", (n) => {});',
      '  t("a plain test", () => { readdirSync("lib"); });',
      '  built("prebuilt rows", () => {});',
      '  later("a plain test through the alias", () => {});',
      "});",
      'describe.skipIf(!sqlite)("not engine-only", () => { each(readdirSync("lib"))("%s", (f) => {}); });',
    ].join("\n");
    expect(eagerReadsInGuardedDescribes(src)).toEqual([17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 28]);
  });

  it("no test file under tests/ has one", () => {
    const files = testFiles("tests");
    expect(files.length, "the walk found no test files").toBeGreaterThan(100);
    const sources = files.map((rel) => ({ rel, src: readFileSync(join(ROOT, rel), "utf8") }));
    const guarded = sources.filter(({ src }) => GUARDED.test(src));
    expect(guarded.length, "no engine-only describe found: the probe pattern is stale").toBeGreaterThan(5);
    const hits = sources.flatMap(({ rel, src }) =>
      eagerReadsInGuardedDescribes(src).map((line) => `${rel}:${line}`),
    );
    expect(hits, "move these reads into a beforeAll").toEqual([]);
    // Parses every test file: about 1 s alone, but 5.4 s (over vitest's 5 s default) on a loaded CI runner.
  }, 60_000);
});
