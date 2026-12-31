import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * Who reads a Prisma model, told from the syntax tree rather than a regex
 * (SHIP-SETTINGS-GUARD-NITS): a comment or a sentence in a string is not a read,
 * and every way of reaching the model is, whatever it is spelled as.
 *
 * A read is any place the source reaches the model except a write whose result
 * is thrown away:
 *   - `x.<delegate>` and `x["<delegate>"]`, unless it is a write method called
 *     as a statement (`await prisma.m.upsert({...});`). A write whose result is
 *     kept counts as a read: `upsert({ update: {} })` hands back the row;
 *   - destructuring the delegate (`const { <delegate> } = prisma`), since what
 *     is done with it afterwards is no longer visible by name;
 *   - raw SQL in a string or template (`$queryRaw`, `$queryRawUnsafe`) that
 *     names the table as a word anywhere after a FROM or JOIN, or in a
 *     statement with RETURNING, without regard to case: quoting (`"T"`,
 *     `` `T` ``, `[T]`, escaped or not), a schema prefix (`public."T"`,
 *     `main.T`) and lower-case SQL all count. The string is read as its value
 *     (escapes decoded), so `"SELECT *\nFROM T"` counts as well.
 * Fail-closed: anything it cannot tell is counted. A key computed at run time
 * (`prisma[name]`) or a table name passed in as `${…}` is out of its reach.
 */

export type ModelRef = { delegate: string; table: string };

const WRITE_METHODS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;

/** Where `prisma/schema.prisma` generates the client, relative to the root. */
const PRISMA_CLIENT = "app/generated";

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (/\.(js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

const isWrapper = (node: ts.Node): node is ts.Expression & { expression: ts.Expression } =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isTypeAssertionExpression(node);

/** The expression with every cast and parenthesis around it. */
function outermost(node: ts.Expression): ts.Expression {
  let cur = node;
  while (isWrapper(cur.parent)) cur = cur.parent;
  return cur;
}

/** The member name of `a.b` or `a["b"]`, when the source spells it out. */
function memberName(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return null;
}

/** `<delegate>.<write>(…)` whose result nothing keeps: a statement, awaited or voided at most. */
function isDiscardedWrite(delegate: ts.Expression): boolean {
  const access = outermost(delegate).parent;
  if (!(ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access))) return false;
  if (access.expression !== outermost(delegate)) return false;
  const method = memberName(access);
  if (!method || !WRITE_METHODS.has(method)) return false;
  const call = outermost(access).parent;
  if (!ts.isCallExpression(call) || call.expression !== outermost(access)) return false;
  let cur: ts.Node = outermost(call);
  while (ts.isAwaitExpression(cur.parent) || ts.isVoidExpression(cur.parent)) cur = outermost(cur.parent);
  return ts.isExpressionStatement(cur.parent);
}

function bindsName(node: ts.BindingElement, name: string): boolean {
  const key = node.propertyName ?? node.name;
  return (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === name;
}

/**
 * The text a string or template holds, as SQL would see it: escapes decoded
 * (`\n`, `\t`, ` `, `\"`), since the source spelling of `\nFROM` hides the
 * word FROM from a `\b`. A `${…}` keeps its source text with a space either side,
 * so `${schema}."T"` and `${"T"}` still name the table. Not a string: null.
 */
function sqlText(node: ts.Node, sf: ts.SourceFile): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return null;
  return node.templateSpans.reduce(
    (text, span) => `${text} ${span.expression.getText(sf)} ${span.literal.text}`,
    node.head.text,
  );
}

/** The lines of a source where it reads the model. */
export function modelReadLines(source: string, file: string, model: ModelRef): number[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file));
  const table = `\\b${model.table}\\b`;
  const sqlRead = new RegExp(`\\b(?:FROM|JOIN)\\b[\\s\\S]*?${table}`, "i");
  const returning = [new RegExp(table, "i"), /\bRETURNING\b/i];
  const readsSql = (text: string) => sqlRead.test(text) || returning.every((re) => re.test(text));
  const lines: number[] = [];
  const at = (node: ts.Node) => lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && memberName(node) === model.delegate) {
      if (!isDiscardedWrite(node)) at(node);
    } else if (ts.isBindingElement(node) && bindsName(node, model.delegate)) {
      at(node);
    } else {
      const text = sqlText(node, sf);
      if (text !== null && readsSql(text)) at(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return lines;
}

/**
 * Every file under `root` that reads the model, as a sorted list of
 * root-relative paths: the files directly in `root`, then each folder in
 * `folders`, recursively, dot folders included. Skipped: `node_modules`, the
 * Prisma client at `app/generated`, and a top-level folder the profile does not
 * have; any other error while walking (a file that cannot be read) is thrown,
 * never taken to mean "no reader here".
 */
export function modelReaders(root: string, folders: readonly string[], model: ModelRef): string[] {
  const readers: string[] = [];
  const check = (full: string) => {
    const text = readFileSync(full, "utf8");
    // Only a cheap skip: case-blind, since SQL may spell the table in any case.
    const lower = text.toLowerCase();
    if (!lower.includes(model.delegate.toLowerCase()) && !lower.includes(model.table.toLowerCase())) return;
    if (modelReadLines(text, full, model).length) readers.push(relative(root, full).split("\\").join("/"));
  };
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      // Prisma's generated client (schema.prisma `output`) names every model and
      // reads nothing itself. Only that path is skipped: a dot folder such as
      // app/.well-known holds route handlers, and any other `generated` folder is ours.
      if (relative(root, full).split("\\").join("/") === PRISMA_CLIENT) continue;
      if (entry.isDirectory()) walk(full);
      else if (SOURCE_FILE.test(entry.name)) check(full);
    }
  };
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() && SOURCE_FILE.test(entry.name)) check(join(root, entry.name));
  }
  for (const folder of folders) {
    const top = join(root, folder);
    if (!existsSync(top)) continue; // a profile without this folder has no reader in it
    walk(top);
  }
  return readers.sort();
}
