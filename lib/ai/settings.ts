import "server-only";

import { prisma } from "@/lib/db";
import { decryptSecret } from "@/lib/secret-encryption";

/**
 * AI provider settings — the central source of truth for which model `chatModel()`
 * returns for each intent. Kept separate from `lib/ai/client.ts` so imports
 * from UI components (forms, status pill) do not pull in the whole Anthropic SDK
 * via tree-shake-unfriendly ESM imports.
 *
 * Mirrors the pattern from getAnthropicApiKey():
 *   - the DB singleton (IntegrationSettings id=1) is the primary source
 *   - .env fallback for each field if the DB has no value
 *   - 30s in-memory cache so a chat burst does not spam the DB
 *   - invalidateAiSettingsCache() is called from /admin/integrations/actions.ts
 *     when the admin saves new settings → the change takes effect instantly
 */

export type AiProvider = "anthropic" | "local" | "auto";
export type LocalAiFallbackMode = "off" | "on-error" | "after-3-failures";

export type AiSettings = {
  provider: AiProvider;
  anthropicModel: string;
  anthropicApiKey: string | null; // decrypted, null if not configured
  localAiEndpoint: string | null; // typically "http://localhost:11434/v1"
  localAiModel: string | null; // fx "gemma4:e4b"
  localAiFallbackMode: LocalAiFallbackMode;
  lastDegradedAt: Date | null;
  /** Convenience flag for the UI: can the provider actually be used right now? */
  anthropicConfigured: boolean;
  localConfigured: boolean;
};

const CACHE_TTL_MS = 30_000;
let cached: { value: AiSettings; expiresAt: number } | null = null;

const DEFAULT_SETTINGS: AiSettings = {
  provider: "anthropic",
  anthropicModel: "claude-haiku-4-5",
  anthropicApiKey: null,
  localAiEndpoint: null,
  localAiModel: null,
  localAiFallbackMode: "on-error",
  lastDegradedAt: null,
  anthropicConfigured: false,
  localConfigured: false,
};

/**
 * Read all AI-related settings in one go. Used by chatModel(),
 * LocalAiForm, AiStatusPill and the health endpoint. Never returns null —
 * the fallback to hardcoded defaults ensures the chat flow cannot break because
 * a column is missing.
 */
export async function getAiSettings(): Promise<AiSettings> {
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  let row: {
    aiProvider: string | null;
    anthropicModel: string | null;
    anthropicApiKey: string | null;
    localAiEndpoint: string | null;
    localAiModel: string | null;
    localAiFallbackMode: string | null;
    lastDegradedAt: Date | null;
  } | null = null;

  try {
    row = await prisma.integrationSettings.findUnique({
      where: { id: 1 },
      select: {
        aiProvider: true,
        anthropicModel: true,
        anthropicApiKey: true,
        localAiEndpoint: true,
        localAiModel: true,
        localAiFallbackMode: true,
        lastDegradedAt: true,
      },
    });
  } catch {
    // DB not available — fall back to env
  }

  const dbAnthropicKey = row?.anthropicApiKey
    ? decryptSecret(row.anthropicApiKey)
    : null;
  const anthropicApiKey = dbAnthropicKey ?? process.env.ANTHROPIC_API_KEY ?? null;

  const localAiEndpoint =
    row?.localAiEndpoint?.trim() ||
    process.env.OLLAMA_BASE_URL?.trim() ||
    null;
  const localAiModel =
    row?.localAiModel?.trim() || process.env.OLLAMA_MODEL?.trim() || null;

  const value: AiSettings = {
    provider: normalizeProvider(row?.aiProvider) ?? DEFAULT_SETTINGS.provider,
    anthropicModel:
      row?.anthropicModel?.trim() || DEFAULT_SETTINGS.anthropicModel,
    anthropicApiKey,
    localAiEndpoint,
    localAiModel,
    localAiFallbackMode:
      normalizeFallbackMode(row?.localAiFallbackMode) ??
      DEFAULT_SETTINGS.localAiFallbackMode,
    lastDegradedAt: row?.lastDegradedAt ?? null,
    anthropicConfigured: !!anthropicApiKey,
    localConfigured: !!(localAiEndpoint && localAiModel),
  };

  cached = { value, expiresAt: now + CACHE_TTL_MS };
  return value;
}

/**
 * Invalidate the cache immediately. Called from /admin/integrations/actions.ts
 * when the admin saves a new provider config, so the change takes effect instantly.
 */
export function invalidateAiSettingsCache(): void {
  cached = null;
}

/**
 * Written when auto-fallback detects that the local provider is down.
 * Used by AiStatusPill to show a "degraded" badge for 1 hour after the last
 * failure, so the admin knows their local config has a problem to fix.
 */
export async function markLocalDegraded(): Promise<void> {
  try {
    await prisma.integrationSettings.upsert({
      where: { id: 1 },
      update: { lastDegradedAt: new Date() },
      create: { id: 1, lastDegradedAt: new Date() },
    });
    invalidateAiSettingsCache();
  } catch (err) {
    // The audit write must never fail the whole request
    console.error("[ai-settings] markLocalDegraded failed:", err);
  }
}

function normalizeProvider(value: string | null | undefined): AiProvider | null {
  if (value === "anthropic" || value === "local" || value === "auto") {
    return value;
  }
  return null;
}

function normalizeFallbackMode(
  value: string | null | undefined,
): LocalAiFallbackMode | null {
  if (value === "off" || value === "on-error" || value === "after-3-failures") {
    return value;
  }
  return null;
}
