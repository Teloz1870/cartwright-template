/**
 * The per-session minutes the voice shop actually uses — one clamp for every
 * reader of `IntegrationSettings.voiceShopMaxMinutesPerSession`.
 *
 * The admin form (`saveVoiceShopSettings`) only accepts 1–60, but the row is
 * read without a clamp and a SitePack restore writes the stored integer back
 * as is (`lib/sitepack/redact.ts`), so 0 or 120 can reach the storefront. Two
 * readers depend on the number and must agree:
 *   - the ephemeral token's session cut (`app/api/live/token/route.ts`) —
 *     Google refuses an `expireTime` 20 h or more ahead;
 *   - the overlay's countdown (`components/voice/VoiceShopMount.tsx`) — at 0 it
 *     never closes, at 120 Google cuts the session long before it reaches 0.
 *
 * A value that is not a finite number (NaN, ±Infinity) falls back to the
 * default rather than becoming an `Invalid Date` that throws a 500.
 */
export const MIN_SESSION_MINUTES = 1;
export const MAX_SESSION_MINUTES = 60;
export const DEFAULT_SESSION_MINUTES = 5;

export function clampSessionMinutes(minutes: number): number {
  if (!Number.isFinite(minutes)) return DEFAULT_SESSION_MINUTES;
  return Math.min(MAX_SESSION_MINUTES, Math.max(MIN_SESSION_MINUTES, minutes));
}
