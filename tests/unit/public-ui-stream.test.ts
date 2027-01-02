import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import * as aiSdk from "ai";
import { Experimental_Agent, experimental_streamTextLowMemory, simulateReadableStream, streamText, tool, ToolLoopAgent } from "ai";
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

/** A model that calls `lookup` once, optionally after writing `lead` as text. */
function failingToolModel(lead?: string): MockLanguageModelV4 {
  const text = lead
    ? [
        { type: "text-start" as const, id: "t1" },
        { type: "text-delta" as const, id: "t1", delta: lead },
        { type: "text-end" as const, id: "t1" },
      ]
    : [];
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          ...text,
          { type: "tool-call", toolCallId: "c1", toolName: "lookup", input: "{}" },
          { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
        ],
      }),
    }),
  });
}

/** `lookup` throws an error whose text names the database. */
const failingTools = {
  lookup: tool({ inputSchema: z.object({}), execute: async (): Promise<string> => { throw new Error(SECRET); } }),
};

function failingToolResult(lead?: string) {
  return streamText({ model: failingToolModel(lead), prompt: "order status", tools: failingTools });
}

async function uiStreamText(options?: Parameters<ReturnType<typeof streamText>["toUIMessageStreamResponse"]>[0]): Promise<string> {
  return await failingToolResult().toUIMessageStreamResponse(options).text();
}

/**
 * Every function an object answers to, own or inherited, read by descriptor:
 * the SDK's result classes keep their methods on the prototype (they are not
 * own keys, so `Object.keys` never sees them), the low-memory result keeps
 * them as own fields, and a getter such as `fullStream` is skipped rather than
 * run, so reading the names claims no stream.
 */
function methodNames(value: object): string[] {
  const names = new Set<string>();
  for (let level: object | null = value; level && level !== Object.prototype; level = Object.getPrototypeOf(level) as object | null) {
    for (const key of Object.getOwnPropertyNames(level)) {
      if (typeof Object.getOwnPropertyDescriptor(level, key)?.value === "function") names.add(key);
    }
  }
  return [...names];
}

const UI_STREAM_NAME = /UI(Message)?Stream/;
const TEXT_STREAM_NAME = /TextStream/;

/**
 * The result methods that stream only the model's text. Measured on the
 * failing-tool harness below (PUBLIC-UI-STREAM-RESULT-METHODS): neither carries
 * a failed tool's error text, so neither belongs in UI_STREAM_APIS. A new
 * text-stream method from an SDK upgrade turns the result test red until it is
 * measured the same way.
 */
const TEXT_STREAM_METHODS = new Set(["toTextStreamResponse", "pipeTextStreamToResponse"]);

/**
 * Every result in this SDK that hands out a chat turn as a stream: the
 * `streamText` result the route uses, the low-memory variant (its methods are
 * own fields, not a prototype), and the result of both agent classes'
 * `stream()`. `streamObject` is left out: deprecated in this SDK, and its
 * result has only the text-stream pair.
 */
const STREAM_RESULTS: Array<[string, () => Promise<object>]> = [
  ["streamText", async () => failingToolResult()],
  [
    "experimental_streamTextLowMemory",
    async () => experimental_streamTextLowMemory({ model: failingToolModel(), prompt: "order status", tools: failingTools }),
  ],
  ["ToolLoopAgent#stream", () => new ToolLoopAgent({ model: failingToolModel(), tools: failingTools }).stream({ prompt: "order status" })],
  [
    "Experimental_Agent#stream",
    () => new Experimental_Agent({ model: failingToolModel(), tools: failingTools }).stream({ prompt: "order status" }),
  ],
];

/** A ServerResponse stand-in that collects what a `pipe…ToResponse` writes. */
class CollectingResponse extends EventEmitter {
  destroyed = false;
  writableFinished = false;
  private readonly chunks: string[] = [];
  private finish: (body: string) => void = () => {};
  readonly body = new Promise<string>((resolve) => {
    this.finish = resolve;
  });
  setHeaders(): void {}
  writeHead(): void {}
  write(chunk: Uint8Array | string): boolean {
    this.chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }
  end(): void {
    this.writableFinished = true;
    this.finish(this.chunks.join(""));
  }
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

/**
 * The AI SDK functions and result methods that build a UI message stream, or a
 * Response or pipe of one, the agent variants included. The tests "names every
 * UI-stream export of the installed SDK" and "names every UI-stream method of a
 * … result" below turn red when an SDK upgrade adds a function or a result
 * method that is missing here.
 */
const UI_STREAM_APIS = new Set([
  "toUIMessageStreamResponse",
  "toUIMessageStream",
  "pipeUIMessageStreamToResponse",
  "createUIMessageStream",
  "createUIMessageStreamResponse",
  "createAgentUIStream",
  "createAgentUIStreamResponse",
  "pipeAgentUIStreamToResponse",
]);

/** UI-stream exports of `ai` that read a stream or name an error rather than build one. */
const NOT_A_UI_STREAM_BUILDER = new Set(["readUIMessageStream", "UIMessageStreamError"]);

/** `<expr>.toUIMessageStreamResponse(…)`, called right there: the one form whose arguments the pin reads. */
function isDirectResponseCall(node: ts.Node): boolean {
  const access = node.parent;
  return (
    ts.isIdentifier(node) &&
    node.text === "toUIMessageStreamResponse" &&
    ts.isPropertyAccessExpression(access) &&
    access.name === node &&
    ts.isCallExpression(access.parent) &&
    access.parent.expression === access
  );
}

/**
 * PUBLIC-UI-STREAM-CALL-FORMS: every name or string in the route that spells a
 * UI-stream API, except a direct `.toUIMessageStreamResponse(…)` call. An
 * element access (`result["toUIMessageStreamResponse"]()`), a destructured or
 * renamed method, `.call`/`.apply`/`.bind`, and the sibling APIs
 * (`toUIMessageStream`, `createUIMessageStreamResponse`, …) each build a stream
 * whose options the argument check below never sees, so each one is reported.
 */
function otherUiStreamForms(file: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && UI_STREAM_APIS.has(node.text) && !isDirectResponseCall(node)) {
      found.push(`${node.text} in ${ts.SyntaxKind[node.parent.kind]} at line ${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const parse = (source: string): ts.SourceFile => ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true);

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

    // …and no UI stream leaves the route by a form the call scan above cannot read.
    expect(otherUiStreamForms(file)).toEqual([]);
  });

  it.each([
    ["an element access", 'return result["toUIMessageStreamResponse"]();'],
    ["an element access with a template literal", "return result[`toUIMessageStreamResponse`]();"],
    ["a destructured method", "const { toUIMessageStreamResponse } = result;\nreturn toUIMessageStreamResponse();"],
    ["a renamed destructured method", "const { toUIMessageStreamResponse: respond } = result;\nreturn respond();"],
    [".call", "return result.toUIMessageStreamResponse.call(result);"],
    [".bind", "const respond = result.toUIMessageStreamResponse.bind(result);\nreturn respond();"],
    ["toUIMessageStream", "return new Response(result.toUIMessageStream());"],
    ["pipeUIMessageStreamToResponse", "result.pipeUIMessageStreamToResponse(res);"],
    ["the method passed as an argument", "return Reflect.apply(result.toUIMessageStreamResponse, result, []);"],
    ["the method handed to a helper", "return respond(result.toUIMessageStreamResponse);"],
    ["createUIMessageStream", "return new Response(createUIMessageStream({ execute() {} }));"],
    ["createUIMessageStreamResponse", "return createUIMessageStreamResponse({ stream });"],
    ["createAgentUIStreamResponse", "return createAgentUIStreamResponse({ agent, uiMessages });"],
    ["createAgentUIStream", "return new Response(await createAgentUIStream({ agent, uiMessages }));"],
    ["pipeAgentUIStreamToResponse", "pipeAgentUIStreamToResponse({ response: res, agent, uiMessages });"],
  ])("reports a UI stream built through %s", (_form, source) => {
    expect(otherUiStreamForms(parse(source))).not.toEqual([]);
  });

  it("names every UI-stream export of the installed SDK", () => {
    const exported = Object.keys(aiSdk).filter((name) => /UI(Message)?Stream/.test(name) && !NOT_A_UI_STREAM_BUILDER.has(name));
    expect(exported.length).toBeGreaterThan(0);
    expect(exported.filter((name) => !UI_STREAM_APIS.has(name))).toEqual([]);
  });

  // PUBLIC-UI-STREAM-RESULT-METHODS: the route builds its stream from a method
  // on a streamText result, which the export scan above never reads.
  it.each(STREAM_RESULTS)("names every UI-stream method of a %s result", async (_source, build) => {
    const methods = methodNames(await build());
    const uiStream = methods.filter((name) => UI_STREAM_NAME.test(name));
    expect(uiStream.length).toBeGreaterThan(0);
    expect(uiStream.filter((name) => !UI_STREAM_APIS.has(name))).toEqual([]);
    expect(methods.filter((name) => TEXT_STREAM_NAME.test(name) && !TEXT_STREAM_METHODS.has(name))).toEqual([]);
  });

  // The agents themselves have no stream methods in this SDK (only generate/stream,
  // whose result is covered above); one added later must be in UI_STREAM_APIS.
  it.each([
    ["ToolLoopAgent", ToolLoopAgent],
    ["Experimental_Agent", Experimental_Agent],
  ])("names every UI-stream method of a %s", (_name, Agent) => {
    const methods = methodNames(new Agent({ model: failingToolModel(), tools: failingTools }));
    expect(methods).toContain("stream");
    expect(methods.filter((name) => UI_STREAM_NAME.test(name) && !UI_STREAM_APIS.has(name))).toEqual([]);
  });

  it("reads a method off the prototype chain and an own field, and runs no getter", () => {
    class Base {
      toUIMessageStreamFromBase(): void {}
    }
    class Result extends Base {
      toUIMessageStreamLater(): void {}
      get fullStream(): never {
        throw new Error("a getter ran");
      }
    }
    const names = methodNames(Object.assign(new Result(), { toUIMessageStreamOwn: (): void => {} }));
    expect(names).toEqual(expect.arrayContaining(["toUIMessageStreamFromBase", "toUIMessageStreamLater", "toUIMessageStreamOwn"]));
    expect(names).not.toContain("fullStream");
  });

  // Measured, not assumed: the text-stream pair carries the model's text and
  // nothing of the failed tool, so it stays out of UI_STREAM_APIS and the route scan.
  it("streams only the model's text through the text-stream pair, never a failed tool's error text", async () => {
    const lead = "Checking your order";
    // Control: on the same harness a UI stream without PUBLIC_UI_STREAM does carry the error text.
    expect(await failingToolResult(lead).toUIMessageStreamResponse().text()).toContain("SQLITE_BUSY");

    const response = await failingToolResult(lead).toTextStreamResponse().text();
    const piped = new CollectingResponse();
    void failingToolResult(lead).pipeTextStreamToResponse(piped as unknown as ServerResponse);
    expect([response, await piped.body]).toEqual([lead, lead]);
  });

  it("leaves the direct call alone, optional chaining included", () => {
    expect(otherUiStreamForms(parse("return result.toUIMessageStreamResponse(PUBLIC_UI_STREAM);"))).toEqual([]);
    expect(otherUiStreamForms(parse("return result?.toUIMessageStreamResponse(PUBLIC_UI_STREAM);"))).toEqual([]);
  });
});
