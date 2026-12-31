import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

/**
 * IP-TRUST-SWEEP part 2 (+ CONSENT-LOG-IP, ADMIN-CHAT-AUDIT-IP).
 *
 * Every row that STORES a client address — the consent proof, the agent
 * guardian's audit row, the voice dispatch and admin audit rows — reads it
 * through `auditClientIp`, which is `trustedClientIp` with "unknown" stored as
 * `null`. Before, these routes stored `X-Forwarded-For` as sent: self-hosted
 * without CARTWRIGHT_TRUST_PROXY_IP_HEADERS that header is the caller's own
 * text, so `/api/consent/log` — unauthenticated — filed a consent proof under
 * any address, or any string, the caller liked; on Vercel it stored the whole
 * proxy chain in a column named `ip`.
 *
 * The last block keeps it that way: no file may read a forwarding header
 * itself. `lib/trusted-client-ip.ts` is the one reader.
 */

const mocks = vi.hoisted(() => ({
  logConsentDecision: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/gdpr/consent-log", () => ({
  logConsentDecision: mocks.logConsentDecision,
}));

import { auditClientIp } from "@/lib/audit-client-ip";
import { POST as consentLog } from "@/app/api/consent/log/route";

const SELF_HOSTED = { vercel: "", trustProxyIpHeaders: "" };
const DECLARED_PROXY = { vercel: "", trustProxyIpHeaders: "true" };
const VERCEL = { vercel: "1", trustProxyIpHeaders: "" };

describe("auditClientIp — an address the server can stand behind, or null", () => {
  it("self-hosted without a declared proxy: null, whatever the caller sent", () => {
    const headers = new Headers({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "198.51.100.2" });
    expect(auditClientIp(headers, SELF_HOSTED)).toBeNull();
  });

  it("behind a declared proxy: the first hop, and only an IP literal", () => {
    expect(auditClientIp(new Headers({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }), DECLARED_PROXY)).toBe(
      "203.0.113.7",
    );
    expect(auditClientIp(new Headers({ "x-forwarded-for": "drop table;--" }), DECLARED_PROXY)).toBeNull();
    expect(auditClientIp(new Headers(), DECLARED_PROXY)).toBeNull();
  });

  it("on Vercel: Vercel's own header wins over X-Forwarded-For", () => {
    const headers = new Headers({ "x-vercel-forwarded-for": "192.0.2.44", "x-forwarded-for": "203.0.113.7" });
    expect(auditClientIp(headers, VERCEL)).toBe("192.0.2.44");
  });
});

describe("POST /api/consent/log — the consent proof's address (CONSENT-LOG-IP)", () => {
  beforeEach(() => {
    mocks.logConsentDecision.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function storedIp(headers: Record<string, string>): Promise<unknown> {
    const res = await consentLog(
      new Request("http://localhost/api/consent/log", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ analytics: true }),
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(mocks.logConsentDecision).toHaveBeenCalledTimes(1);
    return mocks.logConsentDecision.mock.calls[0]![1].ip;
  }

  it("self-hosted without a declared proxy: no address, not the one the caller claimed", async () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");
    expect(await storedIp({ "x-forwarded-for": "203.0.113.7" })).toBeNull();
  });

  it("behind a declared proxy: the client's hop, not the chain and not free text", async () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "true");
    expect(await storedIp({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" })).toBe("203.0.113.7");
    mocks.logConsentDecision.mockClear();
    expect(await storedIp({ "x-forwarded-for": "someone-else@example.test" })).toBeNull();
  });
});

describe("no file reads a client-address header itself", () => {
  const ROOT = process.cwd();

  /** The one reader; everything else goes through trustedClientIp. */
  const READER = "lib/trusted-client-ip.ts";

  const HEADERS = [
    "x-forwarded-for",
    "x-real-ip",
    "x-vercel-forwarded-for",
    "cf-connecting-ip",
    "true-client-ip",
    "x-client-ip",
    "fly-client-ip",
    "forwarded",
  ];
  const HEADER_NAME = new Set(HEADERS);
  // No text pre-filter: a file can spell a name without the name ever appearing in its
  // source — `"x\x2dforwarded-for"`, `"x-forwarded-" + "for"`. Parsing every file the
  // walk reads (1,375 when measured) made the sweep ~1–1.5 s slower, so every file is parsed.

  /** `headers.set("x-forwarded-for", ip)` writes a header; it does not read one. */
  const WRITE_METHODS = new Set(["set", "append", "delete"]);

  const SKIP_DIRS = new Set(["node_modules", "tests", "coverage", "graphify-out", "public", "out", "dist"]);
  const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

  function sourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue; // .next, .git, .claude worktrees …
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) out.push(...sourceFiles(full));
      } else if (SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
    return out;
  }

  /** Syntax that wraps a value without changing it: `(x)`, `x as T`, `x satisfies T`, `x!`, `<T>x`. */
  type Wrapper =
    | ts.ParenthesizedExpression
    | ts.AsExpression
    | ts.SatisfiesExpression
    | ts.NonNullExpression
    | ts.TypeAssertion;
  const isWrapper = (node: ts.Node): node is Wrapper =>
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node);

  /** The value inside every wrapper: `("x-forwarded-" as const)` is the literal. */
  function unwrap(node: ts.Expression): ts.Expression {
    while (isWrapper(node)) node = node.expression;
    return node;
  }

  /** The outermost wrapper around a node, or the node itself — what its real parent sees. */
  function outermost(node: ts.Node): ts.Node {
    while (isWrapper(node.parent)) node = node.parent;
    return node;
  }

  function propertyName(name: ts.PropertyName): string | undefined {
    if (ts.isComputedPropertyName(name)) {
      const key = unwrap(name.expression);
      return ts.isStringLiteralLike(key) ? key.text : undefined;
    }
    return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
  }

  /**
   * An object literal that is really a pattern: `({ "x-forwarded-for": xff } = Object.fromEntries(headers))`
   * parses as an object literal on the left of `=`, and it reads.
   */
  function isAssignmentTarget(node: ts.Node): boolean {
    let child: ts.Node = node;
    let parent = node.parent;
    while (
      ts.isObjectLiteralExpression(parent) ||
      ts.isArrayLiteralExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isSpreadAssignment(parent) ||
      ts.isSpreadElement(parent) ||
      ts.isParenthesizedExpression(parent)
    ) {
      child = parent;
      parent = parent.parent;
    }
    if (ts.isBinaryExpression(parent)) {
      return parent.left === child && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    }
    return (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === child;
  }

  /**
   * A header name that is written, not read: a key of the object handed to `headers:`
   * or to `new Headers(…)` — the fixture shape `headers: { "x-forwarded-for": "…" }` —
   * or the first argument of `.set` / `.append` / `.delete`. The name may sit inside
   * wrappers (`.set(("x-forwarded-" + "for"), ip)`, `name as string`) or a computed key
   * (`{ ["x-forwarded-" + "for"]: ip }` — the only way a built name can be a key).
   */
  function isWrite(name: ts.Expression): boolean {
    let node: ts.Node = outermost(name);
    if (ts.isComputedPropertyName(node.parent)) node = node.parent;
    const parent = node.parent;
    if (ts.isPropertyAssignment(parent) && parent.name === node) {
      const object = parent.parent;
      if (!ts.isObjectLiteralExpression(object) || isAssignmentTarget(object)) return false;
      // `headers: { … } as const`, `new Headers({ … } as Record<string, string>)`
      const value = outermost(object);
      const holder = value.parent;
      if (ts.isPropertyAssignment(holder) && holder.initializer === value) {
        return propertyName(holder.name) === "headers";
      }
      return (
        ts.isNewExpression(holder) &&
        ts.isIdentifier(holder.expression) &&
        holder.expression.text === "Headers"
      );
    }
    return (
      ts.isCallExpression(parent) &&
      parent.arguments[0] === node &&
      ts.isPropertyAccessExpression(parent.expression) &&
      WRITE_METHODS.has(parent.expression.name.text)
    );
  }

  const isPlus = (node: ts.Node): node is ts.BinaryExpression =>
    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

  /**
   * A string built in place, folded: its constant parts in order, `null` for each piece
   * the walk cannot know (an identifier, a call, a number), plus the string literals it
   * used. `undefined` when the node is not built from a literal at all (`a + b`).
   */
  interface Folded {
    parts: (string | null)[];
    literals: ts.StringLiteralLike[];
  }

  function fold(node: ts.Expression): Folded | undefined {
    if (isWrapper(node)) return fold(node.expression);
    if (ts.isStringLiteralLike(node)) return { parts: [node.text], literals: [node] };
    const unknown: Folded = { parts: [null], literals: [] };
    if (ts.isTemplateExpression(node)) {
      const out: Folded = { parts: [node.head.text], literals: [] };
      for (const span of node.templateSpans) {
        const inner = fold(span.expression) ?? unknown;
        out.parts.push(...inner.parts, span.literal.text);
        out.literals.push(...inner.literals);
      }
      return out;
    }
    if (isPlus(node)) {
      const left = fold(node.left);
      const right = fold(node.right);
      if (!left && !right) return undefined;
      return {
        parts: [...(left ?? unknown).parts, ...(right ?? unknown).parts],
        literals: [...(left ?? unknown).literals, ...(right ?? unknown).literals],
      };
    }
    return undefined;
  }

  /** `String.raw` (or `globalThis.String.raw`): the one tag known to join its parts into one string. */
  function isStringRaw(tag: ts.Expression): boolean {
    const raw = unwrap(tag);
    if (!ts.isPropertyAccessExpression(raw) || raw.name.text !== "raw") return false;
    const owner = unwrap(raw.expression);
    if (ts.isIdentifier(owner)) return owner.text === "String";
    return (
      ts.isPropertyAccessExpression(owner) &&
      owner.name.text === "String" &&
      ts.isIdentifier(owner.expression) &&
      owner.expression.text === "globalThis"
    );
  }

  /**
   * A template its tag gets in pieces, not as one string: the literal parts as one array and
   * each `${…}` as its own argument (`` sql`…` ``, `` read`…` ``). `String.raw` joins them, so its
   * template is one string, like an untagged one.
   */
  function isSplitTemplate(node: ts.Node): node is ts.TemplateExpression {
    const tagged = node.parent;
    return (
      ts.isTemplateExpression(node) &&
      ts.isTaggedTemplateExpression(tagged) &&
      tagged.template === node &&
      !isStringRaw(tagged.tag)
    );
  }

  /**
   * The `+` chain or template a node is the top of — not a piece of a bigger one. A split
   * template is never a root, and each of its substitutions is one
   * (`` read`client ${"x-forwarded-" + "for"}` ``).
   */
  function isFoldRoot(node: ts.Node): node is ts.Expression {
    if (!ts.isTemplateExpression(node) && !isPlus(node)) return false;
    if (isSplitTemplate(node)) return false;
    const parent = outermost(node).parent;
    if (ts.isTemplateSpan(parent)) return isSplitTemplate(parent.parent);
    return !isPlus(parent);
  }

  const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  /**
   * Does a folded string spell a header name? All constant: the folded text is one.
   * With unknown pieces: some header name fits around the constant parts
   * (`"x-forwarded-" + kind`, `` `x-${kind}-for` ``), and those parts carry at least two
   * letters: `` `${slug}-${n}` `` fits nearly every name, and 22 strings in the tree have a
   * shape like it (measured); with the two-letter floor the tree has none.
   */
  function spellsHeader({ parts }: Folded): boolean {
    if (parts.every((part) => part !== null)) return HEADER_NAME.has(parts.join("").toLowerCase());
    const constant = parts.filter((part) => part !== null).join("");
    if (constant.replace(/[^a-z]/gi, "").length < 2) return false;
    const shape = new RegExp(`^${parts.map((part) => (part === null ? "[\\s\\S]*" : escapeRegExp(part))).join("")}$`, "i");
    return HEADERS.some((name) => shape.test(name));
  }

  /**
   * Every place a file spells a client-address header name, read from the syntax tree,
   * so a comment is not a read: `.get("x-forwarded-for")`, `.get?.(…)`, `["x-real-ip"]`,
   * a constant `const H = "x-forwarded-for"` used anywhere, a property
   * `{ client: "true-client-ip" }`, a loop comparing names, `Reflect.get`, a destructuring
   * key — and a name escaped in its literal (`"x\x2dforwarded-for"`: the tree holds the
   * decoded text) or built in place from pieces (`isFoldRoot` / `spellsHeader`):
   * `"x-forwarded-" + "for"`, `` `x-forwarded-${"for"}` ``, `"x-forwarded-" + kind`.
   * The exceptions are writes (`isWrite`) and a type, which has no value at run time.
   *
   * Where the line is: folding is syntactic — literals, templates and `+` in one
   * expression, through any wrapper (`("x-forwarded-" as const) + "for"`). A name joined from two identifiers (`A + B`, `` `${A}${B}` ``), or made
   * by a call (`.concat`, `[…].join("-")`, `String.fromCharCode`), is not seen; nor is a
   * name a tag of our own joins from its parts (a `dedent` helper): every tag but
   * `String.raw` is taken to get them apart. That is review's job, not this walk's.
   */
  function rawReads(file: string, source: string): string[] {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    /** Literals a folded root already answered for, read or write: not counted again. */
    const answered = new Set<ts.Node>();
    const report = (node: ts.Node): void => {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      found.push(`${file}:${line + 1}`);
    };
    const visit = (node: ts.Node): void => {
      if (isFoldRoot(node)) {
        const folded = fold(node);
        const write = isWrite(node);
        // a write answers for its pieces whatever it builds: `.set("x-forwarded-for" + "-debug", v)`
        if (folded && (write || spellsHeader(folded))) {
          for (const literal of folded.literals) answered.add(literal);
          if (!write) report(node);
        }
      } else if (isSplitTemplate(node)) {
        // each literal part reaches the tag as its own string: a part that is a whole name is one
        for (const part of [node.head, ...node.templateSpans.map((span) => span.literal)]) {
          if (HEADER_NAME.has(part.text.toLowerCase())) report(part);
        }
      } else if (
        ts.isStringLiteralLike(node) &&
        !answered.has(node) &&
        HEADER_NAME.has(node.text.toLowerCase()) &&
        !ts.isLiteralTypeNode(node.parent) &&
        !isWrite(node)
      ) {
        report(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    return found;
  }

  const reads = (source: string): number => rawReads("probe.ts", source).length;

  it("the walk catches every way a route reads one", () => {
    expect(reads(`request.headers.get("x-forwarded-for")`)).toBe(1);
    expect(reads(`req.headers.get( 'X-Real-IP' )`)).toBe(1);
    expect(reads("(await headers()).get(`cf-connecting-ip`)")).toBe(1);
    expect(reads(`req.headers["x-forwarded-for"]`)).toBe(1);
    expect(reads(`request.headers.get?.("x-forwarded-for")`)).toBe(1);
    expect(reads(`request.headers?.has("forwarded")`)).toBe(1);
    // a constant, at module scope or local, read anywhere
    expect(reads(`const H = "x-forwarded-for";\nexport function ip(r: Request) { return r.headers.get(H); }`)).toBe(1);
    expect(reads(`export function ip(r: Request) { const h = "X-Vercel-Forwarded-For"; return r.headers.get(h); }`)).toBe(1);
    expect(reads(`const NAMES = { client: "true-client-ip" } as const;\nheaders.get(NAMES.client);`)).toBe(1);
    expect(reads(`const KNOWN = { "fly-client-ip": true };\nfor (const [k] of headers) if (k in KNOWN) ip = k;`)).toBe(1);
    expect(reads(`const CFG = { trusted: { "x-forwarded-for": 1 } };\nheaders.forEach((v, k) => CFG.trusted[k]);`)).toBe(1);
    expect(reads(`new Map([["x-real-ip", 1]]);\nnew Headers(Object.entries({ "x-client-ip": "" }));`)).toBe(2);
    expect(reads(`new URLSearchParams({ "x-forwarded-for": "" });\nlookup.set(key, "cf-connecting-ip");`)).toBe(2);
    // a loop over the headers that filters by name
    expect(reads(`for (const [name, value] of headers.entries()) if (name === "x-real-ip") ip = value;`)).toBe(1);
    expect(reads(`headers.forEach((value, name) => { if (name.toLowerCase() === "x-client-ip") ip = value; });`)).toBe(1);
    expect(reads(`Reflect.get(Object.fromEntries(headers), "cf-connecting-ip")`)).toBe(1);
    // destructuring, declared or assigned — including under a `headers:` key
    expect(reads(`const { "x-forwarded-for": xff } = Object.fromEntries(headers);`)).toBe(1);
    expect(reads(`let xff; ({ "x-forwarded-for": xff } = Object.fromEntries(headers));`)).toBe(1);
    expect(reads(`let xff; ({ headers: { "x-forwarded-for": xff } } = req);`)).toBe(1);
    expect(reads(`const { headers: { "x-real-ip": ip } } = req;`)).toBe(1);
    // escaped in the literal: the source never spells the name, the tree does
    expect(reads(String.raw`request.headers.get("x\x2dforwarded-for")`)).toBe(1);
    expect(reads(String.raw`req.headers["x\u002dreal-ip"]`)).toBe(1);
    expect(reads(String.raw`headers.get("cf-connecting-\u{69}p")`)).toBe(1);
    // built from constant pieces, once per expression
    expect(reads(`request.headers.get("x-forwarded-" + "for")`)).toBe(1);
    expect(reads(`request.headers.get("x-" + ("real" + "-ip"))`)).toBe(1);
    expect(reads("request.headers.get(`x-forwarded-${\"for\"}`)")).toBe(1);
    expect(reads("const H = `true-${'client'}-ip`;\nheaders.get(H);")).toBe(1);
    expect(reads(`request.headers.get("X-Forwarded-" + "For")`)).toBe(1);
    // built around a piece the walk cannot know
    expect(reads(`request.headers.get("x-forwarded-" + kind)`)).toBe(1);
    expect(reads("request.headers.get(`x-${kind}-for`)")).toBe(1);
    expect(reads("const PREFIX = \"x-vercel-\";\nrequest.headers.get(PREFIX + \"forwarded-for\")")).toBe(1);
    expect(reads(`request.headers.get("x-forwarded-for" + suffix)`)).toBe(1);
    // a computed key or a wrapper is still a read when it is not a write
    expect(reads(`const { ["x-forwarded-" + "for"]: xff } = Object.fromEntries(headers);`)).toBe(1);
    expect(reads(`let xff; ({ ["x-forwarded-for"]: xff } = Object.fromEntries(headers));`)).toBe(1);
    expect(reads(`request.headers.get(("x-forwarded-" + "for") as string)`)).toBe(1);
    expect(reads(`out.headers.set("x-ip-" + req.headers.get("x-forwarded-for"), "1");`)).toBe(1);
    // a wrapper inside the pieces is folded through, not a piece the walk cannot know
    expect(reads(`request.headers.get(("x-forwarded-" as const) + ("for" as const))`)).toBe(1);
    expect(reads(`request.headers.get(("x-forwarded-" as const) + kind)`)).toBe(1);
    expect(reads("request.headers.get(`${\"x-forwarded-\" as const}${\"for\" as const}`)")).toBe(1);
    expect(reads("request.headers.get(`x-${`forwarded-${\"for\"}` as const}`)")).toBe(1);
    // a tagged template hands its tag each substitution on its own: each is folded alone
    expect(reads("read`client ${\"x-forwarded-\" + \"for\"}`")).toBe(1);
    expect(reads("read`client ${`x-forwarded-${\"for\"}`}`")).toBe(1);
    expect(reads("read`client ${\"x-forwarded-for\"}`")).toBe(1);
    // …and each literal part as its own string: a part that is a whole name is one
    expect(reads("read`x-forwarded-for${\"\"}`")).toBe(1);
    expect(reads("read`x-forwarded-for${fallback}`")).toBe(1);
    expect(reads("read`${prefix}x-real-ip`")).toBe(1);
    expect(reads("read`${a}cf-connecting-ip${b}`")).toBe(1);
    // String.raw joins its parts into one string, like an untagged template
    expect(reads("request.headers.get(String.raw`x-forwarded-${\"for\"}`)")).toBe(1);
    expect(reads("request.headers.get(globalThis.String.raw`x-forwarded-${kind}`)")).toBe(1);
    // .tsx and .mjs parse too
    expect(rawReads("page.tsx", `export const P = () => <p>{h.get("x-real-ip")}</p>;`)).toHaveLength(1);
    expect(rawReads("proxy.mjs", `export default (req) => req.headers["x-forwarded-for"];`)).toHaveLength(1);
  });

  it("the walk does not count a comment, a sentence, a type, or a header the code writes", () => {
    expect(reads(`// trustedClientIp, ikke rå x-forwarded-for: headers.get("x-forwarded-for")`)).toBe(0);
    expect(reads(`/** Reads \`headers.get("x-real-ip")\` — no, never. */\nexport const a = 1;`)).toBe(0);
    expect(reads(`throw new Error("never trust x-forwarded-for as sent");`)).toBe(0);
    expect(reads(`fetch(url, { headers: { "x-forwarded-for": "203.0.113.7" } });`)).toBe(0);
    expect(reads(`new Request(url, { method: "POST", headers: { "X-Real-IP": "198.51.100.2" } });`)).toBe(0);
    expect(reads(`new Headers({ "x-vercel-forwarded-for": "192.0.2.44" });`)).toBe(0);
    expect(reads(`out.headers.set("x-forwarded-for", ip); out.headers.delete("x-real-ip");`)).toBe(0);
    expect(reads(`type Hop = "forwarded" | "direct";`)).toBe(0);
    // pieces: a comment, a write, a type, and a key that only looks like a name's shape
    expect(reads(`// headers.get("x-forwarded-" + "for")\nexport const a = 1;`)).toBe(0);
    expect(reads(`out.headers.set("x-forwarded-" + "for", ip);`)).toBe(0);
    expect(reads("out.headers.append(`x-${kind}-for`, ip);")).toBe(0);
    expect(reads(`out.headers.set("x-forwarded-for" + "", ip);`)).toBe(0);
    // a write's name behind a computed key or a wrapper, built or whole
    expect(reads(`const req = { headers: { ["x-forwarded-" + "for"]: "192.0.2.1" } };`)).toBe(0);
    expect(reads("new Headers({ [`x-${kind}-for`]: \"192.0.2.1\" });")).toBe(0);
    expect(reads(`new Headers({ ["x-forwarded-for"]: "192.0.2.1" });`)).toBe(0);
    expect(reads(`fetch(url, { ["headers"]: { "x-real-ip": "192.0.2.1" } });`)).toBe(0);
    expect(reads(`out.headers.set(("x-forwarded-" + "for"), ip);`)).toBe(0);
    expect(reads(`out.headers.set(("x-forwarded-for") as string, ip);`)).toBe(0);
    expect(reads(`out.headers.set("x-forwarded-for" + "-debug", ip);`)).toBe(0);
    expect(reads(`out.headers.set(("x-forwarded-for" as string) + "-debug", ip);`)).toBe(0);
    expect(reads(`out.headers.set((("x-forwarded-" + "for") as string) + "-debug", ip);`)).toBe(0);
    expect(reads(`fetch(url, { [("headers" as const)]: { "x-real-ip": "192.0.2.1" } });`)).toBe(0);
    expect(reads(`fetch(url, { headers: { "x-real-ip": "192.0.2.1" } as const });`)).toBe(0);
    expect(reads(`new Headers({ "x-real-ip": "192.0.2.1" } as Record<string, string>);`)).toBe(0);
    expect(reads("type Hop = `x-${string}-for`;")).toBe(0);
    expect(reads("const key = `${block.type}-${index}`;")).toBe(0);
    expect(reads(`const label = "x-" + name;`)).toBe(0);
    // a tagged template's literal text and its substitutions are separate arguments, not one name
    expect(reads("sql`x-${table}-for`")).toBe(0);
    expect(reads("sql`x-forwarded-${\"for\"}`")).toBe(0);
    // …but String.raw's parts are one string, a sentence here
    expect(reads("throw new Error(String.raw`never trust ${\"x-forwarded-\" + \"for\"} as sent`);")).toBe(0);
    expect(reads(`throw new Error("never trust " + "x-forwarded-" + "for" + " as sent");`)).toBe(0);
    expect(reads(`throw new Error("never trust " + (("x-forwarded-" + "for") as string) + " as sent");`)).toBe(0);
  });

  /** The files the sweep reads, repo-relative with `/`; both tests below go through it. */
  function walked(): string[] {
    return sourceFiles(ROOT)
      .map((file) => relative(ROOT, file).split(sep).join("/"));
  }

  it("only lib/trusted-client-ip.ts reads X-Forwarded-For and its siblings", () => {
    const offenders = walked()
      .filter((rel) => rel !== READER)
      .flatMap((rel) => rawReads(rel, readFileSync(join(ROOT, rel), "utf8")));
    expect(
      offenders,
      "Read the client's address through trustedClientIp (a rate-limit key: \"unknown\" is the shared bucket) " +
        "or auditClientIp (a stored address: null when it cannot be trusted) — never the raw header, which is the " +
        "caller's own text on a self-hosted server without CARTWRIGHT_TRUST_PROXY_IP_HEADERS. A string that only " +
        "happens to spell a header name (a status called \"forwarded\") gets another spelling.",
    ).toEqual([]);
    // it parses every walked file (no text pre-filter): ~1–2 s alone, 7 s seen under a loaded machine
  }, 30_000);

  it("the reader itself is still seen by the walk, so the sweep is not vacuous", () => {
    // Through the same disk walk as the sweep: an empty walk (a wrong ROOT, `lib` or `app`
    // in SKIP_DIRS, a broken SOURCE) would leave the sweep green with nothing read.
    const files = walked();
    expect(files).toContain(READER);
    // the route this file imports above, so it exists wherever this test runs
    expect(files).toContain("app/api/consent/log/route.ts");
    expect(rawReads(READER, readFileSync(join(ROOT, READER), "utf8")).length).toBeGreaterThan(0);
  });
});
