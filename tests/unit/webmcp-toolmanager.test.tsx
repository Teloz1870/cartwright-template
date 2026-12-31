// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WEBMCP_ANNOTATIONS,
  registerWebMcpTools,
  resolveModelContext,
  type ToolManagerTool,
  type WebMcpToolDescriptor,
} from "@/lib/model-context";

/**
 * TREND79: the WebMCP spec moved registration to `window.toolManager`
 * (webmachinelearning/webmcp fe892a9, 2026-12-14; 2821e35, 2026-12-18):
 *
 *   window.toolManager.registerTool(
 *     { name, execute, naturalLanguageProperties: { description, inputSchema,
 *       outputSchema, annotations } },
 *     { signal },
 *   ) → Promise<undefined>   (rejects on a duplicate name or an aborted signal;
 *                             the signal's abort unregisters the tool)
 *
 * and left `document.modelContext` with discovery only. What this pins:
 * 1. With `window.toolManager`, every tool goes there in the new shape, and
 *    execute behaves like the old path (same input in, same result out, same
 *    rejection).
 * 2. Without it, the old `modelContext.registerTool(descriptor, { signal })`
 *    call is unchanged — the very descriptor object, the very options.
 * 3. With both, only the new one is used (never a double registration).
 * 4. The abort unregisters on the new path too.
 */

vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
}));

vi.mock("@/app/[locale]/cart/actions", () => ({
  getCartSummaryAction: vi.fn(async () => ({ count: 0, currency: "DKK", items: [] })),
}));

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type Win = { toolManager?: unknown };
type Doc = { modelContext?: unknown };
type Nav = { modelContext?: unknown };

/**
 * A fake that follows the spec's registerTool steps that matter here: a
 * duplicate name rejects, an already-aborted signal rejects, and the signal's
 * abort removes the tool.
 */
function fakeToolManager() {
  const registered = new Map<string, ToolManagerTool>();
  const calls: { tool: ToolManagerTool; options: { signal?: AbortSignal } | undefined }[] = [];
  const registerTool = vi.fn(
    async (tool: ToolManagerTool, options?: { signal?: AbortSignal }) => {
      calls.push({ tool, options });
      if (registered.has(tool.name)) throw new DOMException("duplicate", "InvalidStateError");
      if (options?.signal?.aborted) throw options.signal.reason;
      registered.set(tool.name, tool);
      options?.signal?.addEventListener("abort", () => registered.delete(tool.name), {
        once: true,
      });
    },
  );
  return { registerTool, registered, calls };
}

function descriptor(name: string, execute: WebMcpToolDescriptor["execute"]): WebMcpToolDescriptor {
  return {
    name,
    description: `The ${name} tool, described for an agent.`,
    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    execute,
    annotations: WEBMCP_ANNOTATIONS.read,
  };
}

afterEach(() => {
  delete (window as unknown as Win).toolManager;
  delete (document as unknown as Doc).modelContext;
  delete (navigator as unknown as Nav).modelContext;
  vi.clearAllMocks();
});

describe("resolveModelContext — feature detection", () => {
  it("prefers window.toolManager and reports it as the source", () => {
    (window as unknown as Win).toolManager = fakeToolManager();
    expect(resolveModelContext()?.source).toBe("toolManager");
  });

  it("ignores a toolManager without a registerTool function", () => {
    (window as unknown as Win).toolManager = {};
    const registerTool = vi.fn();
    (document as unknown as Doc).modelContext = { registerTool };
    const resolved = resolveModelContext();
    expect(resolved?.source).toBe("document");
    expect(resolved?.context).toBe((document as unknown as Doc).modelContext);
  });

  it("without toolManager the old namespaces resolve exactly as before", () => {
    expect(resolveModelContext()).toBeNull();
    const navContext = { registerTool: vi.fn() };
    (navigator as unknown as Nav).modelContext = navContext;
    expect(resolveModelContext()).toEqual({ context: navContext, source: "navigator" });
    const docContext = { registerTool: vi.fn() };
    (document as unknown as Doc).modelContext = docContext;
    expect(resolveModelContext()).toEqual({ context: docContext, source: "document" });
  });
});

describe("registerWebMcpTools on window.toolManager", () => {
  it("registers every tool in the ToolManagerTool shape, with the caller's signal", async () => {
    const manager = fakeToolManager();
    (window as unknown as Win).toolManager = manager;
    const a = descriptor("tool_a", () => ({ ok: "a" }));
    const b = { ...descriptor("tool_b", () => ({ ok: "b" })), annotations: WEBMCP_ANNOTATIONS.cartChange };
    const controller = new AbortController();
    await registerWebMcpTools(resolveModelContext()!.context, [a, b], controller.signal);

    expect(manager.calls.map((c) => c.tool.name)).toEqual(["tool_a", "tool_b"]);
    for (const [call, source] of [
      [manager.calls[0], a],
      [manager.calls[1], b],
    ] as const) {
      expect(Object.keys(call.tool).sort()).toEqual(["execute", "name", "naturalLanguageProperties"]);
      expect(call.tool.naturalLanguageProperties).toEqual({
        description: source.description,
        inputSchema: source.inputSchema,
        outputSchema: {},
        annotations: source.annotations,
      });
      expect(call.tool.naturalLanguageProperties.inputSchema).toBe(source.inputSchema);
      expect(call.options).toEqual({ signal: controller.signal });
      expect(call.options?.signal).toBe(controller.signal);
    }
  });

  it("execute hands our handler the same input and returns the same result", async () => {
    const manager = fakeToolManager();
    (window as unknown as Win).toolManager = manager;
    const handler = vi.fn((input: Record<string, unknown>) => ({ echoed: input, n: 3 }));
    await registerWebMcpTools(
      resolveModelContext()!.context,
      [descriptor("echo", handler)],
      new AbortController().signal,
    );
    const input = { q: "espresso" };
    const execSignal = new AbortController().signal;
    // The browser calls execute(inputObject, { signal }); our handler sees the input only.
    const execute = manager.registered.get("echo")!.execute as (
      input: Record<string, unknown>,
      options: { signal: AbortSignal },
    ) => Promise<unknown>;
    const result = await execute(input, { signal: execSignal });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]).toEqual([input]);
    expect(handler.mock.calls[0][0]).toBe(input);
    expect(result).toEqual({ echoed: input, n: 3 });
  });

  it("execute rejects with the handler's own error, sync or async", async () => {
    const manager = fakeToolManager();
    (window as unknown as Win).toolManager = manager;
    const syncErr = new Error("sync boom");
    const asyncErr = new Error("async boom");
    await registerWebMcpTools(
      resolveModelContext()!.context,
      [
        descriptor("sync_throw", () => {
          throw syncErr;
        }),
        descriptor("async_throw", async () => {
          throw asyncErr;
        }),
      ],
      new AbortController().signal,
    );
    const syncCall = manager.registered.get("sync_throw")!.execute({ q: "x" });
    expect(syncCall).toBeInstanceOf(Promise);
    await expect(syncCall).rejects.toBe(syncErr);
    await expect(manager.registered.get("async_throw")!.execute({ q: "x" })).rejects.toBe(asyncErr);
  });

  it("aborting the signal unregisters every tool registered through the manager", async () => {
    const manager = fakeToolManager();
    (window as unknown as Win).toolManager = manager;
    const controller = new AbortController();
    await registerWebMcpTools(
      resolveModelContext()!.context,
      [descriptor("one", () => ({})), descriptor("two", () => ({}))],
      controller.signal,
    );
    expect([...manager.registered.keys()]).toEqual(["one", "two"]);
    controller.abort();
    expect(manager.registered.size).toBe(0);
    // The same names can be registered again after the abort (a remount).
    await registerWebMcpTools(
      resolveModelContext()!.context,
      [descriptor("one", () => ({})), descriptor("two", () => ({}))],
      new AbortController().signal,
    );
    expect([...manager.registered.keys()]).toEqual(["one", "two"]);
  });

  it("one rejecting registration does not drop the tools after it", async () => {
    const manager = fakeToolManager();
    manager.registerTool.mockImplementationOnce(async () => {
      throw new DOMException("bad", "InvalidStateError");
    });
    (window as unknown as Win).toolManager = manager;
    const spy = vi.spyOn(console, "debug").mockImplementation(() => {});
    await registerWebMcpTools(
      resolveModelContext()!.context,
      [descriptor("first", () => ({})), descriptor("second", () => ({}))],
      new AbortController().signal,
    );
    spy.mockRestore();
    expect([...manager.registered.keys()]).toEqual(["second"]);
  });

  it("discovery is read from document.modelContext, where the spec left it", async () => {
    (window as unknown as Win).toolManager = fakeToolManager();
    const getTools = vi.fn(async () => [{ name: "from_discovery" }]);
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    (document as unknown as Doc).modelContext = { getTools, addEventListener, removeEventListener };
    const context = resolveModelContext()!.context;
    await expect(context.getTools?.()).resolves.toEqual([{ name: "from_discovery" }]);
    const listener = () => {};
    context.addEventListener?.("toolchange", listener);
    context.removeEventListener?.("toolchange", listener);
    expect(addEventListener).toHaveBeenCalledWith("toolchange", listener);
    expect(removeEventListener).toHaveBeenCalledWith("toolchange", listener);
  });
});

describe("old path pinned: modelContext.registerTool(descriptor, { signal })", () => {
  it("passes the descriptor object itself and the caller's signal, nothing else", async () => {
    const registerTool = vi.fn(async () => {});
    (document as unknown as Doc).modelContext = { registerTool };
    const tool = descriptor("old_tool", () => ({}));
    const controller = new AbortController();
    await registerWebMcpTools(resolveModelContext()!.context, [tool], controller.signal);
    expect(registerTool).toHaveBeenCalledTimes(1);
    const [passedTool, passedOptions] = registerTool.mock.calls[0] as unknown as [
      WebMcpToolDescriptor,
      { signal: AbortSignal },
    ];
    expect(passedTool).toBe(tool);
    expect(passedOptions).toEqual({ signal: controller.signal });
    expect(passedOptions.signal).toBe(controller.signal);
  });
});

describe("both APIs present: only toolManager is used", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("the site-wide registrar registers every tool once, on the manager, and unmount unregisters them", async () => {
    const manager = fakeToolManager();
    (window as unknown as Win).toolManager = manager;
    const oldRegisterTool = vi.fn(async () => {});
    (document as unknown as Doc).modelContext = { registerTool: oldRegisterTool };
    const navRegisterTool = vi.fn(async () => {});
    (navigator as unknown as Nav).modelContext = { registerTool: navRegisterTool };

    const { default: WebMcpRegistrar, WEBMCP_TOOL_BINDINGS } = await import(
      "@/components/WebMcpRegistrar"
    );
    await act(async () => {
      root.render(<WebMcpRegistrar />);
    });
    const expected = Object.keys(WEBMCP_TOOL_BINDINGS);
    await act(async () => {
      await vi.waitFor(() => expect(manager.registered.size).toBe(expected.length), {
        timeout: 4_000,
      });
    });

    expect(manager.calls.map((c) => c.tool.name)).toEqual(expected);
    expect(oldRegisterTool).not.toHaveBeenCalled();
    expect(navRegisterTool).not.toHaveBeenCalled();

    act(() => root.unmount());
    expect(manager.registered.size).toBe(0);
    root = createRoot(container);
  });

  it("the /webmcp-check panel names window.toolManager and lists the discovered tools", async () => {
    (window as unknown as Win).toolManager = fakeToolManager();
    (document as unknown as Doc).modelContext = {
      registerTool: vi.fn(),
      getTools: async () => [{ name: "search_products" }],
    };
    const { default: WebMcpCheck } = await import("@/components/WebMcpCheck");
    await act(async () => {
      root.render(<WebMcpCheck />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain("WebMCP available via window.toolManager.");
    expect(container.textContent).toContain("search_products");
  });
});
