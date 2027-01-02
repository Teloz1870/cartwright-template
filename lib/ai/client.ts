import "server-only";

import { createAnthropic } from "@ai-sdk/anthropic";
import { APICallError, wrapLanguageModel, type LanguageModel } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { prisma } from "@/lib/db";
import { decryptSecret } from "@/lib/secret-encryption";
import { getAiSettings, type AiSettings } from "@/lib/ai/settings";
import { getModelCapabilities, type ModelCapabilities } from "@/lib/ai/model-capabilities";
import { isRetired, modelRetirement, RetiredModelError } from "@/lib/ai/model-retirements";

/**
 * AI client for the storefront and admin chat.
 *
 * Provider routing landed with the Local-AI plan: `chatModel(intent)` returns
 * the right model based on `IntegrationSettings.aiProvider` + intent:
 *
 *   - intent="vibe"      → ALWAYS Anthropic. Theme/SEO generators use
 *                          generateObject with a Zod schema; invalid JSON breaks
 *                          brand setup. Local models are not reliable enough
 *                          for structured output at this level of stakes.
 *   - intent="chat"      → Respects aiProvider. Default Anthropic Haiku 4.5;
 *                          local runs via @ai-sdk/openai-compatible against Ollama.
 *   - intent="generation"→ Same rules as "chat". Used if we later get long-form
 *                          generation that cannot tolerate a failure loop.
 *
 * The default model is Haiku 4.5 — cheap + fast, ideal for tool orchestration
 * and product recommendations. The local default is gemma4:e4b (9.6GB, 128K
 * context, multimodal — the tools+quality sweet spot on a 16GB+ Mac).
 */
export const CHAT_MODEL = "claude-haiku-4-5";

export type ChatIntent = "chat" | "generation" | "vibe";

// The capability table is plain data in its own module, so the admin form (a
// client component) can read it too; re-exported here for existing importers.
export {
  MODEL_CAPABILITIES,
  getModelCapabilities,
  type ModelCapabilities,
  type ToolTier,
} from "@/lib/ai/model-capabilities";

// Legacy Anthropic-only cache — kept for backward compatibility with code that
// still calls getAnthropicApiKey() directly (audit helpers etc.). New code
// should use getAiSettings().
let cachedKey: { value: string | null; expiresAt: number } | null = null;
const CACHE_TTL_MS = 30_000;

/**
 * Fetch the Anthropic API key. The DB singleton (IntegrationSettings.id=1)
 * takes precedence; falls back to process.env when the admin has not set one
 * in /admin/integrations.
 */
export async function getAnthropicApiKey(): Promise<string | null> {
  const now = Date.now();
  if (cachedKey && cachedKey.expiresAt > now) {
    return cachedKey.value;
  }

  let dbKey: string | null = null;
  try {
    const row = await prisma.integrationSettings.findUnique({
      where: { id: 1 },
      select: { anthropicApiKey: true },
    });
    // Decrypt — the field has been encrypted with AES-256-GCM since review
    // finding #9. decryptSecret handles legacy plaintext keys (sk-ant- prefix)
    // for backward compatibility until the admin saves a new one.
    dbKey = row?.anthropicApiKey ? decryptSecret(row.anthropicApiKey) : null;
  } catch {
    // DB not available — fall back to env
  }

  const key = dbKey ?? process.env.ANTHROPIC_API_KEY ?? null;
  cachedKey = { value: key, expiresAt: now + CACHE_TTL_MS };
  return key;
}

/**
 * Invalidate the cache immediately. Called from /admin/integrations/actions.ts
 * when the admin updates the key, so the change takes effect instantly.
 */
export function invalidateApiKeyCache() {
  cachedKey = null;
}

/**
 * Built model handle + metadata for audit logging and tool filtering.
 * Routes use `.handle` for streamText, and `.provider`/`.model` to stamp
 * audit rows.
 */
export type ChatModelResolution = {
  // The SHARED model contract (the ai package's LanguageModel) — not derived
  // from one provider's return type: @ai-sdk/anthropic ^4.0.42 extends its
  // model with batch interfaces that openai-compatible (local/Ollama) does not
  // have, so a provider-derived type makes the other providers unassignable.
  handle: LanguageModel;
  provider: "anthropic" | "local";
  model: string;
  capabilities: ModelCapabilities;
};

/**
 * Returns a configured model handle. Async because we may need to read the
 * settings from the DB.
 *
 * BACKWARD COMPAT: old callers that call `chatModel()` without an argument
 * get intent="chat" and receive only the handle (not the metadata object).
 * New callers should use `chatModelResolved(intent)` to get provider+model
 * for audit stamping.
 */
export async function chatModel(intent: ChatIntent = "chat") {
  const resolved = await chatModelResolved(intent);
  return resolved.handle;
}

/**
 * Like chatModel() but returns the full resolution with provider/model/capabilities.
 * Use this from routes that stamp audit rows and filter tools.
 */
export async function chatModelResolved(
  intent: ChatIntent = "chat",
): Promise<ChatModelResolution> {
  const settings = await getAiSettings();

  // vibe = ALWAYS Anthropic. generateObject structured-output reliability is too
  // high-stakes for local models in v1 — even if the admin selected "local",
  // design/section generation (Magic Builder, v0) needs Anthropic. resolveAnthropic
  // throws a clear, actionable "configure an Anthropic key" error when none is set.
  // When Gemma 4+ structured output is reliable this is one if-condition to remove
  // (see docs/ai/extending.mdx).
  if (intent === "vibe") {
    return resolveAnthropic(settings);
  }

  // chat | generation: follow aiProvider
  if (settings.provider === "local") {
    return resolveLocal(settings);
  }

  if (settings.provider === "auto") {
    // V1: auto prefers local when configured, otherwise anthropic.
    // A request-time on-error fallback is Phase 2 work (needs a wrapper around
    // the streamText error handler). For now: if local is configured, use it —
    // if the call fails, the admin sees the error and can switch to "anthropic" by hand.
    if (settings.localConfigured) {
      return resolveLocal(settings);
    }
    return resolveAnthropic(settings);
  }

  // Default / "anthropic"
  return resolveAnthropic(settings);
}

async function resolveAnthropic(
  settings: AiSettings,
): Promise<ChatModelResolution> {
  const handle = await buildAnthropicModel(settings);
  return {
    handle,
    provider: "anthropic",
    model: settings.anthropicModel,
    capabilities: getModelCapabilities(settings.anthropicModel),
  };
}

async function resolveLocal(settings: AiSettings): Promise<ChatModelResolution> {
  if (!settings.localAiEndpoint || !settings.localAiModel) {
    throw new Error(
      "Lokal AI er ikke konfigureret — sæt localAiEndpoint + localAiModel i /admin/integrations",
    );
  }
  const handle = buildLocalModel(settings);
  return {
    handle,
    provider: "local",
    model: settings.localAiModel,
    capabilities: getModelCapabilities(settings.localAiModel),
  };
}

async function buildAnthropicModel(settings: AiSettings) {
  const apiKey = settings.anthropicApiKey ?? (await getAnthropicApiKey());
  if (!apiKey) {
    throw new Error(
      "AI generation needs an Anthropic API key — set one in /admin/integrations " +
        "or via ANTHROPIC_API_KEY in .env. (Design/section generation requires " +
        "Anthropic for reliable structured output, even if the Local provider is selected.)",
    );
  }
  // Cloudflare AI Gateway integration (Prompt Hardening) — kept from v1.
  const gatewayUrl = process.env.CLOUDFLARE_AI_GATEWAY_URL;
  const provider = createAnthropic({
    apiKey,
    ...(gatewayUrl && { baseURL: gatewayUrl }),
  });
  return explainRetirement(provider(settings.anthropicModel), settings.anthropicModel);
}

/**
 * The provider's error, unless it is a "not found" (404) for a model whose
 * retirement day (lib/ai/model-retirements.ts) has passed: then a
 * RetiredModelError naming the day and the successor, with the provider's
 * error as its `cause`. Before the day, and for any other error, the error
 * comes back untouched. The source says only that such requests fail, so 404
 * is the expected status, not a stated one. `now` is injectable for tests.
 */
export function explainRetiredModel(modelId: string, error: unknown, now: Date = new Date()): unknown {
  const retirement = modelRetirement(modelId);
  if (!retirement || !isRetired(retirement, now)) return error;
  if (!APICallError.isInstance(error) || error.statusCode !== 404) return error;
  return new RetiredModelError(modelId.trim(), retirement, { cause: error });
}

/**
 * Routes every call of a retiring model through `explainRetiredModel`. The
 * model id is sent unchanged — the engine never swaps in the successor on its
 * own, since that would change cost and behaviour without the owner's say. A
 * model without a retirement row gets the provider's handle as it is.
 */
function explainRetirement(
  model: Parameters<typeof wrapLanguageModel>[0]["model"],
  modelId: string,
): LanguageModel {
  if (!modelRetirement(modelId)) return model;
  return wrapLanguageModel({
    model,
    middleware: {
      async wrapGenerate({ doGenerate }) {
        try {
          return await doGenerate();
        } catch (error) {
          throw explainRetiredModel(modelId, error);
        }
      },
      async wrapStream({ doStream }) {
        try {
          return await doStream();
        } catch (error) {
          throw explainRetiredModel(modelId, error);
        }
      },
    },
  });
}

function buildLocalModel(settings: AiSettings) {
  const endpoint = settings.localAiEndpoint!;
  const modelId = settings.localAiModel!;
  // Ollama exposes an OpenAI-compatible API at <endpoint>. The apiKey is
  // ignored, but the SDK requires a non-empty string.
  const provider = createOpenAICompatible({
    name: "ollama",
    baseURL: endpoint.endsWith("/v1") ? endpoint : `${endpoint.replace(/\/$/, "")}/v1`,
    apiKey: "ollama-local",
  });
  return provider(modelId);
}

/**
 * System prompt that hardens the model against jailbreak attempts and keeps
 * it focused on its retail role. Updating this string is the most important
 * security lever — one line here outweighs every scope boundary in case of
 * tool misuse.
 *
 * ULTRAPLAN-lite UL2: re-exported from the dynamic prompt loader
 * (lib/ai/prompts/index.ts) instead of a hardcoded solbrillen path. The loader
 * picks the module based on brand.ai.promptModule. On a fork: add a new module
 * in prompts/index.ts.
 */
export { SYSTEM_PROMPT } from "@/lib/ai/prompts";

/**
 * The storefront chat has access to ONLY these tools. If the registry gets a
 * new tool that may be exposed to customers, it must be added here too.
 *
 * Important security barrier: the customer-chat context can never call tools
 * outside this list, even if the scope system would otherwise allow it (e.g.
 * if a tool shared the catalog:read scope).
 */
export const CUSTOMER_TOOL_ALLOWLIST = [
  "products.search",
  "products.get",
  "cart.add",
  "cart.update_quantity",
  "cart.remove",
  "cart.get_summary",
  "discounts.try_apply",
  "address.autocomplete",
  "orders.create",
  "user.get_last_shipping",
  "ui.present_products",
] as const;

export type CustomerToolName = (typeof CUSTOMER_TOOL_ALLOWLIST)[number];

export function isCustomerTool(name: string): name is CustomerToolName {
  return (CUSTOMER_TOOL_ALLOWLIST as readonly string[]).includes(name);
}

/**
 * Customer-side write-tools that require a plan-first confirmation UI before
 * the side effect is executed.
 */
export const CUSTOMER_CONFIRM_REQUIRED: ReadonlySet<string> = new Set([
  "orders.create",
]);

/**
 * Hard cap on the number of tool calls per session. Protects against prompt
 * injection that makes the model loop, and keeps LLM costs predictable.
 */
export const MAX_TOOL_CALLS_PER_SESSION = 20;

/**
 * Higher cap for the admin chat — workflows like "update stock on 8 products"
 * must be able to complete in one set of turns without hitting the limit.
 */
export const ADMIN_MAX_TOOL_CALLS_PER_SESSION = 50;

/**
 * The admin allowlist, its confirmation gate and the per-tier tool filter live
 * in lib/ai/admin-tools.ts (pure data, no server-only — the marketplace-manifest
 * generator reads them for cartwright.app's engine facts). Re-exported here so
 * nothing else moves.
 */
export {
  ADMIN_TOOL_ALLOWLIST,
  CONFIRM_REQUIRED,
  filterToolsForCapability,
  isAdminTool,
  needsConfirmation,
  type AdminToolName,
} from "@/lib/ai/admin-tools";

/** Set of tool names that may ONLY be called as read operations from the
 *  customer chat; the admin may not call them either (they take the
 *  cookie-bound cart session). */
export const CUSTOMER_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "cart.add",
  "cart.update_quantity",
  "cart.remove",
  "cart.get_summary",
  "discounts.try_apply",
]);
