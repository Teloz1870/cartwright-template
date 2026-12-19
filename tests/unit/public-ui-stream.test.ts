import { readFileSync } from "node:fs";
import { join } from "node:path";
import { simulateReadableStream, streamText, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { PUBLIC_UI_STREAM } from "@/lib/ai/ui-stream";

/**
 * The storefront chat's UI stream must not hand a shopper a failed tool's error text.
 * `ai` 7.0.171 made the client receive the model's error text by default; the public
 * chat restores the earlier redaction with PUBLIC_UI_STREAM. Driven through the
 * installed SDK, with only the model mocked.
 */
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const SECRET = "SQLITE_BUSY: database is locked at /var/data/shop.db";

async function uiStreamText(options?: Parameters<ReturnType<typeof streamText>["toUIMessageStreamResponse"]>[0]): Promise<string> {
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "tool-call", toolCallId: "c1", toolName: "lookup", input: "{}" },
          { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
        ],
      }),
    }),
  });
  const result = streamText({
    model,
    prompt: "order status",
    tools: { lookup: tool({ inputSchema: z.object({}), execute: async (): Promise<string> => { throw new Error(SECRET); } }) },
  });
  return await result.toUIMessageStreamResponse(options).text();
}

const ROUTE = join(__dirname, "..", "..", "app", "api", "assistant", "chat", "route.ts");
const UI_STREAM_MODULE = "@/lib/ai/ui-stream";

/**
 * Every `PUBLIC_UI_STREAM` in the route that is neither the import's own name
 * nor the argument of a `toUIMessageStreamResponse(` call. An allowlist of
 * positions rather than a list of declaration kinds: a `const`, a parameter, a
 * destructured name, a function or class (declared or a named expression), an
 * enum, a namespace or an `import … =` all bind the name over the import, and
 * every one of them is an occurrence outside these two places.
 */
function otherOccurrences(file: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "PUBLIC_UI_STREAM") {
      const parent = node.parent;
      const isImportName = ts.isImportSpecifier(parent) && parent.name === node;
      const isCallArgument =
        ts.isCallExpression(parent) &&
        parent.arguments.includes(node) &&
        ts.isPropertyAccessExpression(parent.expression) &&
        parent.expression.name.text === "toUIMessageStreamResponse";
      if (!isImportName && !isCallArgument) {
        found.push(`${ts.SyntaxKind[parent.kind]} at line ${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("PUBLIC_UI_STREAM", () => {
  it("keeps a failed tool's error text out of the stream a shopper reads", async () => {
    const body = await uiStreamText(PUBLIC_UI_STREAM);
    expect(body).toContain("tool-output-error");
    expect(body).not.toContain("SQLITE_BUSY");
    // The shopper is told something failed, in the SDK's generic words.
    expect(body).toContain("An error occurred.");
  });

  it("is needed: without it this SDK sends the error text through", async () => {
    expect(await uiStreamText()).toContain("SQLITE_BUSY");
  });

  // PUBLIC-UI-STREAM-TEST-PIN: read as code, not as text, so a comment that
  // spells the right call, or a local `PUBLIC_UI_STREAM` that shadows the
  // import, cannot stand in for the real argument.
  it("is what every UI stream the storefront chat route returns is given", () => {
    const file = ts.createSourceFile(ROUTE, readFileSync(ROUTE, "utf8"), ts.ScriptTarget.Latest, true);

    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "toUIMessageStreamResponse"
      ) {
        calls.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.arguments.map((a) => a.getText(file))).toEqual(["PUBLIC_UI_STREAM"]);
    }

    // The name is the constant imported under its own name from lib/ai/ui-stream…
    // A type-only import is erased at runtime, so the call would get `undefined`:
    // `import type { … }` marks the clause, `import { type … }` the specifier.
    const imported = file.statements
      .filter(ts.isImportDeclaration)
      .filter((d) => ts.isStringLiteral(d.moduleSpecifier) && d.moduleSpecifier.text === UI_STREAM_MODULE)
      .flatMap((d) => {
        const clause = d.importClause;
        const bindings = clause?.namedBindings;
        return clause && bindings && ts.isNamedImports(bindings)
          ? bindings.elements.map((specifier) => ({ clause, specifier }))
          : [];
      })
      .filter(({ specifier }) => specifier.name.text === "PUBLIC_UI_STREAM");
    expect(imported).toHaveLength(1);
    const [{ clause, specifier }] = imported;
    expect(specifier.propertyName?.text ?? "PUBLIC_UI_STREAM").toBe("PUBLIC_UI_STREAM");
    expect(clause.isTypeOnly).toBe(false);
    expect(specifier.isTypeOnly).toBe(false);

    // …and the name appears nowhere else, so nothing in the route binds it over the import.
    expect(otherOccurrences(file)).toEqual([]);
  });
});
