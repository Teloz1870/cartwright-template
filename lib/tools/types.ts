import "server-only";

import type { z } from "zod";
import type { Scope } from "@/lib/scopes";
import type { AuditActor } from "@/lib/audit";
import type { ToolGate } from "@/lib/surface/gates";

/**
 * A `Tool` is one atomic, typed handler the AI can call — independent of the
 * exposure surface (REST, MCP, in-process). Tool definitions are registered
 * in `lib/tools/registry.ts` and called by all three exposure surfaces via
 * `invokeTool(name, args, ctx)`.
 *
 * **Design principle:** tools only wrap pure business logic from `lib/*.ts`;
 * Zod validation + audit + scope is the ONLY thing tools add on top.
 */
export type ToolCtx = {
  actor: AuditActor;
  requestId?: string;
  ip?: string | null;
  userAgent?: string | null;
  /**
   * Cookies from the incoming request. Used by customer tools to read
   * e.g. last_shipping (an encrypted cookie set after an order with rememberAddress).
   * Populated by /api/assistant/chat — other exposure surfaces leave it
   * undefined (tools must handle that gracefully).
   */
  cookies?: ReadonlyMap<string, string>;
  /**
   * Auth.js session user id, if the customer is signed in. Used by tools that
   * need to fetch user-specific data (e.g. user.get_last_shipping → User.shipping*).
   */
  userId?: string | null;
};

export type ToolDefinition<TInput, TOutput> = {
  /** Canonical name: "<domain>.<verb>" — e.g. "products.create". Unique. */
  name: string;
  /** Human-readable summary. Shown in MCP introspection + /api/mcp/public-tools. */
  description: string;
  /** Scope required to call the tool. */
  scope: Scope;
  /**
   * Further scopes a key must ALSO hold to call this tool, on top of `scope`.
   * For a tool that writes into another domain's data: `marketing.create_campaign`
   * issues a discount code, so it needs `discounts:write` as well. Enforced
   * everywhere `scope` is (invokeTool, the REST dispatcher, the MCP tool list)
   * and published beside it. Helpers: `lib/tools/required-scopes.ts`.
   */
  extraScopes?: readonly Scope[];
  /**
   * When this tool exists for a shop, and for which class of caller: read by
   * `isVisible` (lib/surface/visible.ts). Internal: it is never published in a
   * manifest or schema. No gate means always there, in the `operate` class.
   */
  gate?: ToolGate;
  /** Zod schema that validates the input args. */
  input: z.ZodType<TInput>;
  /**
   * Mandatory Zod schema for the JSON-serialised result, which is published
   * via REST/OpenAPI/MCP. Dates and other runtime values are therefore described in
   * their wire format (e.g. an ISO-8601 string), not as their pre-serialisation type.
   */
  output: z.ZodType;
  /** Implementation. Modtager validated input + audit-context. */
  handler: (args: TInput, ctx: ToolCtx) => Promise<TOutput>;
  /**
   * If true: a destructive tool — requires an explicit `confirm: true` argument
   * in the input, the before-state is snapshotted to audit, and audit.revert can roll
   * it back. Set it ONLY for tools in `SUPPORTED_REVERTS`
   * (lib/tools/audit.ts) — the admin audit page shows a "Roll back" button based on
   * the marker; tests/unit/revertible-matches-audit-revert.test.ts enforces it.
   */
  revertible?: boolean;
  /**
   * If true: the handler does not log args to audit (used for read-only tools
   * that should not clutter the audit log). Default: false.
   */
  skipAudit?: boolean;
  /**
   * Examples of how to call this tool.
   * Exposed in /api/v1/tools?schema=true for agentic discovery.
   */
  examples?: { name: string; body: TInput }[];
};

/**
 * Convenience helper: we use a factory function because TypeScript cannot
 * infer generics from a bare object that has a handler callback.
 *
 *   export const createProduct = defineTool({
 *     name: "products.create",
 *     scope: "products:write",
 *     description: "Create a new product",
 *     input: productSchema,
 *     output: productResultSchema,
 *     handler: async (args, ctx) => { ... },
 *   });
 */
export function defineTool<TInput, TOutput>(
  def: ToolDefinition<TInput, TOutput>,
): ToolDefinition<TInput, TOutput> {
  return def;
}

/**
 * Broader alias used by the registry and the REST/MCP dispatcher. TInput/TOutput
 * are unknown here because we accept tools of every kind.
 */
export type AnyTool = ToolDefinition<unknown, unknown>;
