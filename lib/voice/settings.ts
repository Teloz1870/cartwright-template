import "server-only";

import { prisma } from "@/lib/db";
import { decryptSecret } from "@/lib/secret-encryption";
import { DEFAULT_SESSION_MINUTES } from "@/lib/voice/session-minutes";

/**
 * Voice-shop settings — the central source of truth for the Gemini Live config.
 *
 * Mirrors the pattern from lib/ai/settings.ts (the Local-AI plan):
 *   - DB singleton (IntegrationSettings id=1) is the primary source
 *   - .env fallback (GOOGLE_GENAI_API_KEY) if the DB has no key
 *   - 30s in-memory cache so a token-mint burst does not spam the DB
 *   - invalidateVoiceShopCache() is called from /admin/integrations/actions.ts
 *
 * Voice features require ALL of:
 *   1. brand.features.voiceShop === true (compile-time gate)
 *   2. settings.voiceShopEnabled === true (admin toggle)
 *   3. settings.apiKey !== null (Google Gemini API key configured)
 *   4. Daily cap not reached
 *
 * canStartVoiceSession() consolidates all three runtime checks so the token endpoint
 * and the UI button can share the same rejection logic.
 */

// Default tool subset — discovery > transaction. orders.create is deferred until
// the voice-confirmation UX is proven in practice. The admin can extend it via the UI.
// The names must match the existing CUSTOMER_TOOL_ALLOWLIST in lib/ai/client.ts.
const DEFAULT_ALLOWED_TOOLS = [
  "products.search",
  "products.get",
  "cart.add",
  "cart.get_summary",
  "discounts.try_apply",
] as const;

export type VoiceShopSettings = {
  enabled: boolean;
  apiKey: string | null; // decrypted, null if not configured
  model: string;
  voice: string;
  allowedTools: string[];
  maxMinutesPerSession: number;
  maxMinutesPerDay: number;
  visionEnabled: boolean;
  /** True if enabled + an API key is set. The UI uses it to show the mic button. */
  configured: boolean;
};

export type CanStartResult =
  | { ok: true; minutesRemainingToday: number }
  | {
      ok: false;
      reason: "disabled" | "no-api-key" | "daily-cap-reached";
      retryAt?: Date;
    };

const CACHE_TTL_MS = 30_000;
let cached: { value: VoiceShopSettings; expiresAt: number } | null = null;

const DEFAULT_SETTINGS: VoiceShopSettings = {
  enabled: false,
  apiKey: null,
  model: "gemini-2.5-flash-live",
  voice: "Puck",
  allowedTools: [...DEFAULT_ALLOWED_TOOLS],
  maxMinutesPerSession: DEFAULT_SESSION_MINUTES,
  maxMinutesPerDay: 60,
  visionEnabled: true,
  configured: false,
};

export async function getVoiceShopSettings(): Promise<VoiceShopSettings> {
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  let row: {
    voiceShopEnabled: boolean | null;
    voiceShopModel: string | null;
    voiceShopVoice: string | null;
    voiceShopAllowedToolsJson: string | null;
    voiceShopMaxMinutesPerSession: number | null;
    voiceShopMaxMinutesPerDay: number | null;
    voiceShopVisionEnabled: boolean | null;
    googleGeminiApiKey: string | null;
  } | null = null;

  try {
    row = await prisma.integrationSettings.findUnique({
      where: { id: 1 },
      select: {
        voiceShopEnabled: true,
        voiceShopModel: true,
        voiceShopVoice: true,
        voiceShopAllowedToolsJson: true,
        voiceShopMaxMinutesPerSession: true,
        voiceShopMaxMinutesPerDay: true,
        voiceShopVisionEnabled: true,
        googleGeminiApiKey: true,
      },
    });
  } catch {
    // DB not available — fall back to env
  }

  const dbKey = row?.googleGeminiApiKey
    ? decryptSecret(row.googleGeminiApiKey)
    : null;
  const apiKey = dbKey ?? process.env.GOOGLE_GENAI_API_KEY ?? null;

  const allowedTools = parseAllowedTools(row?.voiceShopAllowedToolsJson);

  const value: VoiceShopSettings = {
    enabled: row?.voiceShopEnabled ?? false,
    apiKey,
    model: row?.voiceShopModel?.trim() || DEFAULT_SETTINGS.model,
    voice: row?.voiceShopVoice?.trim() || DEFAULT_SETTINGS.voice,
    allowedTools,
    maxMinutesPerSession:
      row?.voiceShopMaxMinutesPerSession ?? DEFAULT_SETTINGS.maxMinutesPerSession,
    maxMinutesPerDay:
      row?.voiceShopMaxMinutesPerDay ?? DEFAULT_SETTINGS.maxMinutesPerDay,
    visionEnabled: row?.voiceShopVisionEnabled ?? true,
    configured: !!(row?.voiceShopEnabled && apiKey),
  };

  cached = { value, expiresAt: now + CACHE_TTL_MS };
  return value;
}

export function invalidateVoiceShopCache(): void {
  cached = null;
}

/**
 * Read the daily-usage row + check whether a voice session can start.
 *
 * Returns a structured rejection where relevant, so the token endpoint can
 * map it straight to an HTTP status (disabled→404, no-api-key→503,
 * daily-cap-reached→429-with-retry-at).
 */
export async function canStartVoiceSession(): Promise<CanStartResult> {
  const settings = await getVoiceShopSettings();

  if (!settings.enabled) {
    return { ok: false, reason: "disabled" };
  }
  if (!settings.apiKey) {
    return { ok: false, reason: "no-api-key" };
  }

  const usage = await readDailyUsage();
  const remaining = settings.maxMinutesPerDay - usage.minutesUsed;
  if (remaining <= 0) {
    return {
      ok: false,
      reason: "daily-cap-reached",
      retryAt: startOfNextDay(),
    };
  }

  return { ok: true, minutesRemainingToday: remaining };
}

/**
 * Atomic-ish increment of daily usage. The session posts the minutes used when
 * it ends (the session-end endpoint). A date flip resets the counter automatically.
 *
 * Note: SQLite has no true atomic JSON update. Two concurrent session ends
 * can theoretically race; the cap is soft. For v1's threat model (single shop,
 * single admin) that is acceptable. Multi-instance prod moves to a
 * dedicated VoiceShopDailyUsage table with row-level locking.
 */
export async function incrementDailyUsage(minutes: number): Promise<void> {
  if (minutes <= 0) return;

  const today = todayKey();
  const row = await prisma.integrationSettings.findUnique({
    where: { id: 1 },
    select: { voiceShopLastDailyUsageJson: true },
  });

  const current = parseDailyUsage(row?.voiceShopLastDailyUsageJson);
  const next =
    current.date === today
      ? { date: today, minutesUsed: current.minutesUsed + minutes }
      : { date: today, minutesUsed: minutes };

  await prisma.integrationSettings.upsert({
    where: { id: 1 },
    update: { voiceShopLastDailyUsageJson: JSON.stringify(next) },
    create: {
      id: 1,
      voiceShopLastDailyUsageJson: JSON.stringify(next),
    },
  });
  invalidateVoiceShopCache();
}

/**
 * Read the current daily usage without mutation. Used by the status pill and
 * canStartVoiceSession. A date flip is handled by returning {date:today,
 * minutesUsed:0} if the stored date does not match.
 */
export async function readDailyUsage(): Promise<{
  date: string;
  minutesUsed: number;
}> {
  const row = await prisma.integrationSettings.findUnique({
    where: { id: 1 },
    select: { voiceShopLastDailyUsageJson: true },
  });
  const parsed = parseDailyUsage(row?.voiceShopLastDailyUsageJson);
  if (parsed.date !== todayKey()) {
    return { date: todayKey(), minutesUsed: 0 };
  }
  return parsed;
}

function parseAllowedTools(json: string | null | undefined): string[] {
  if (!json) return [...DEFAULT_ALLOWED_TOOLS];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
      return parsed as string[];
    }
  } catch {
    // fall through
  }
  return [...DEFAULT_ALLOWED_TOOLS];
}

function parseDailyUsage(json: string | null | undefined): {
  date: string;
  minutesUsed: number;
} {
  if (!json) return { date: todayKey(), minutesUsed: 0 };
  try {
    const parsed = JSON.parse(json) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      "date" in parsed &&
      "minutesUsed" in parsed &&
      typeof (parsed as { date: unknown }).date === "string" &&
      typeof (parsed as { minutesUsed: unknown }).minutesUsed === "number"
    ) {
      return parsed as { date: string; minutesUsed: number };
    }
  } catch {
    // fall through
  }
  return { date: todayKey(), minutesUsed: 0 };
}

function todayKey(): string {
  // ISO date in UTC. The cap window is per UTC day; good enough for v1.
  return new Date().toISOString().slice(0, 10);
}

function startOfNextDay(): Date {
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  tomorrow.setUTCHours(0, 0, 0, 0);
  return tomorrow;
}
