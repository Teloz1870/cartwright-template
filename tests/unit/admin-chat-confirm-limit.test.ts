import { beforeEach, describe, expect, it, vi } from "vitest";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { AiSettings } from "@/lib/ai/settings";
import { CHAT_MODEL } from "@/lib/ai/client";
import {
  _resetPendingConfirmations,
  createPendingConfirmation,
  ConfirmationLimitExceeded,
} from "@/lib/confirmation-tokens";
import { createAdminToolExecutor } from "@/lib/ai/admin-chat-executor";
// Module-level so the registry (every tool module) loads at collection, not inside a 5 s test.
import { POST } from "@/app/api/admin/chat/route";

/**
 * ADMIN-CHAT-CONFIRM-LIMIT-UNCAUGHT — an owner may hold five open plan cards
 * (lib/confirmation-tokens.ts, MAX_PENDING_PER_OWNER). The operator chat's
 * executor let the sixth throw ConfirmationLimitExceeded out of the tool's
 * execute. The SDK caught it, so nothing crashed, but the admin's tool card got
 * `tool-output-error` masked to "An error occurred." and rendered as an empty
 * "show result". It now returns `{ error }` with the limit's own message, the
 * way the customer chat (app/api/assistant/chat/route.ts) does, and the panel's
 * general error branch shows it.
 *
 * Driven through the REAL AI SDK (only the model is a MockLanguageModelV4), as
 * tests/unit/admin-chat-tier-stream.test.ts does.
 */

const mocks = vi.hoisted(() => ({
  invokeTool: vi.fn(),
  auditCreate: vi.fn(),
  settings: { current: null as unknown },
  model: { current: null as unknown },
  createThrows: { current: null as Error | null },
}));

vi.mock("@/lib/admin", () => ({
  requireAdminApi: async () => ({ user: { id: "admin-1", role: "admin" } }),
}));
vi.mock("@/lib/rate-limit", () => ({
  adminChatRateLimiter: { check: () => ({ allowed: true }) },
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));
vi.mock("@/lib/db", () => ({ prisma: { auditLog: { create: mocks.auditCreate } } }));
vi.mock("@/lib/ai/usage", () => ({ recordAiUsage: vi.fn() }));
vi.mock("@/lib/ai/settings", () => ({ getAiSettings: async () => mocks.settings.current }));
vi.mock("@/lib/ai/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/client")>();
  return {
    ...actual,
    getAnthropicApiKey: async () => "sk-test",
    chatModelResolved: async (...args: Parameters<typeof actual.chatModelResolved>) => ({
      ...(await actual.chatModelResolved(...args)),
      handle: mocks.model.current,
    }),
  };
});
vi.mock("@/lib/tools/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tools/registry")>()),
  invokeTool: mocks.invokeTool,
}));
// The real token store; one test makes the issue call fail some other way.
vi.mock("@/lib/confirmation-tokens", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/confirmation-tokens")>();
  return {
    ...actual,
    createPendingConfirmation: (...args: Parameters<typeof actual.createPendingConfirmation>) => {
      if (mocks.createThrows.current) throw mocks.createThrows.current;
      return actual.createPendingConfirmation(...args);
    },
  };
});

function localSettings(model: string): AiSettings {
  return {
    provider: "local",
    anthropicModel: CHAT_MODEL,
    anthropicApiKey: "sk-test",
    localAiEndpoint: "http://localhost:11434/v1",
    localAiModel: model,
    localAiFallbackMode: "off",
    lastDegradedAt: null,
    anthropicConfigured: true,
    localConfigured: true,
  };
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** Step 1: the model calls `toolName`. Step 2: it answers in text. */
function modelCalling(toolName: string, args: Record<string, unknown>) {
  const step = (chunks: unknown[]) => ({
    stream: simulateReadableStream({ chunks: [{ type: "stream-start", warnings: [] }, ...chunks] }),
  });
  return new MockLanguageModelV4({
    doStream: [
      step([
        { type: "tool-call", toolCallId: "call-1", toolName, input: JSON.stringify(args) },
        { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
      ]),
      step([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Done." },
        { type: "text-end", id: "t1" },
        { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
      ]),
    ] as never,
  });
}

type UiChunk = { type: string; output?: Record<string, unknown>; errorText?: string };

/** Drives POST to the end of the stream (gemma4:e4b: pages.upsert is in its tier and confirm-gated). */
async function chat(args: Record<string, unknown>) {
  mocks.settings.current = localSettings("gemma4:e4b");
  const model = modelCalling("pages_upsert", args);
  mocks.model.current = model;
  const res = await POST(
    new Request("http://localhost/api/admin/chat", {
      method: "POST",
      body: JSON.stringify({
        messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "Lav en om-os side" }] }],
      }),
    }) as never,
  );
  expect(res.status).toBe(200);
  const chunks: UiChunk[] = (await res.text())
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice("data: ".length)));
  expect(model.doStreamCalls).toHaveLength(2);
  return {
    toolOutput: chunks.filter((c) => c.type.startsWith("tool-output")),
    secondPrompt: JSON.stringify(model.doStreamCalls[1].prompt),
  };
}

const page = { slug: "om-os", title: "Om os", body: "Velkommen til vores butik." };
const LIMIT_MESSAGE = new ConfirmationLimitExceeded().message;

function fillOpenCards(ownerId: string) {
  for (let i = 0; i < 5; i++) {
    createPendingConfirmation({ tool: "pages.upsert", toolArgs: { i }, ownerId });
  }
}

beforeEach(() => {
  _resetPendingConfirmations();
  mocks.createThrows.current = null;
  mocks.auditCreate.mockReset().mockResolvedValue({});
  mocks.invokeTool.mockReset().mockResolvedValue({ ok: true, result: { done: true } });
});

describe("the operator chat at the open-plan-card limit (real streamText)", () => {
  it("under the limit the write returns its plan card (control)", async () => {
    const { toolOutput } = await chat(page);
    expect(toolOutput).toHaveLength(1);
    expect(toolOutput[0].type).toBe("tool-output-available");
    expect(toolOutput[0].output).toMatchObject({ requiresConfirmation: true, tool: "pages.upsert" });
    expect(mocks.invokeTool).not.toHaveBeenCalled();
  });

  it("with five cards open the sixth is the limit's own message on the tool card, not a masked tool error", async () => {
    fillOpenCards("admin-1");
    const { toolOutput, secondPrompt } = await chat(page);

    expect(toolOutput).toEqual([
      expect.objectContaining({ type: "tool-output-available", output: { error: LIMIT_MESSAGE } }),
    ]);
    expect(toolOutput.some((c) => c.type === "tool-output-error")).toBe(false);
    expect(secondPrompt).toContain(LIMIT_MESSAGE);
    expect(mocks.invokeTool).not.toHaveBeenCalled();
  });

  it("another owner's open cards do not count against this admin", async () => {
    fillOpenCards("admin-2");
    const { toolOutput } = await chat(page);
    expect(toolOutput[0].output).toMatchObject({ requiresConfirmation: true });
  });
});

describe("the executor catches only the limit", () => {
  const run = () =>
    createAdminToolExecutor({
      offered: ["pages.upsert"],
      tier: "low-risk-writes",
      adminUserId: "admin-1",
      ip: null,
      userAgent: null,
    });

  it("returns { error } with no token and runs nothing at the limit", async () => {
    fillOpenCards("admin-1");
    expect(await run()("pages.upsert", page)).toEqual({ error: LIMIT_MESSAGE });
    expect(mocks.invokeTool).not.toHaveBeenCalled();
  });

  it("any other failure to issue the token still throws", async () => {
    mocks.createThrows.current = new Error("token store broke");
    await expect(run()("pages.upsert", page)).rejects.toThrow("token store broke");
    expect(mocks.invokeTool).not.toHaveBeenCalled();
  });
});
