import {
  RUNTIME_TOGGLEABLE_KEYS,
  getDescriptor,
  type FeatureDescriptor,
  type FeatureKey,
} from "./manifest";
import type { MergedBrand } from "@/lib/brand";

/**
 * Synchronous check of whether a feature MAY be turned on right now (dependencies +
 * precondition met). Returns an explanatory reason if blocked, otherwise null. Shared
 * by validateToggle (the apply path, the admin module) and the status view
 * (lib/feature-flags/status.ts) so the admin UI's "disabled" state and
 * server validation always agree. Lives in the READ layer (B3): status must
 * compile in profiles without the admin module's write path.
 */
export function enableBlockReason(
  desc: FeatureDescriptor,
  brand: MergedBrand,
): string | null {
  for (const dep of desc.dependsOn ?? []) {
    if (!brand.features[dep]) {
      const depDesc = getDescriptor(dep);
      return `Requires '${depDesc?.label ?? dep}' to be enabled first.`;
    }
  }
  if (desc.precondition?.kind === "ecommerce" && !brand.ecommerceEnabled) {
    return 'Requires webshop mode (e-commerce). Set mode: "webshop" in brand.config.ts and redeploy.';
  }
  if (desc.precondition?.kind === "minCurrencies") {
    const count = Object.keys(brand.policies?.supportedCurrencies ?? {}).length;
    if (count < desc.precondition.value) {
      return `Requires at least ${desc.precondition.value} currencies in supportedCurrencies (currently ${count}).`;
    }
  }
  return null;
}

/**
 * Merges DB feature overrides on top of the brand.config defaults.
 *
 * SECURITY INVARIANT (the features equivalent of the identity guard in lib/brand.ts):
 * an override is honoured ONLY if (a) the key is on the RUNTIME_TOGGLEABLE_KEYS
 * allowlist AND (b) the value is a boolean. Everything else is silently ignored —
 * a contaminated/hostile `featureOverridesJson` with e.g. `ecommerceEnabled:true`,
 * `a2a:true` or junk types can NEVER flip identity or compile-time
 * gates. That is the structural guarantee against a repeat of the Phase G bug.
 *
 * Fail-soft: null/unparseable JSON → return the defaults unchanged (same philosophy
 * as getBrand's fallback paths).
 */
export function mergeFeatureOverrides<T extends Record<string, boolean>>(
  defaults: T,
  json: string | null | undefined,
): T {
  if (!json) return { ...defaults };

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ...defaults };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...defaults };
  }

  const merged: T = { ...defaults };
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "boolean") continue;
    if (!RUNTIME_TOGGLEABLE_KEYS.has(key as FeatureKey)) continue;
    // Only allowlisted, existing keys with a boolean value get this far.
    if (!(key in defaults)) continue;
    (merged as Record<string, boolean>)[key] = value;
  }
  return merged;
}
