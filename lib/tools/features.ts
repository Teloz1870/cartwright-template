import "server-only";

import { z } from "zod";
import { defineTool, type ToolCtx } from "@/lib/tools/types";
import { ToolRefusal } from "@/lib/tools/refusal";
import { withAudit } from "@/lib/audit";
import { applyFeatureOverride } from "@/lib/feature-flags/apply";
import { getFeatureView } from "@/lib/feature-flags/status";
import {
  BOUNDING_FLAG_KEYS,
  FEATURE_MANIFEST,
  RUNTIME_TOGGLEABLE_KEYS,
  type FeatureKey,
} from "@/lib/feature-flags/manifest";

/**
 * AI tools for feature management. They mirror the admin UI through the same
 * shared applyFeatureOverride/getFeatureView, so the AI and the operator always
 * see and change feature state through ONE code path (same allowlist,
 * validation, audit).
 *
 * Scopes: features:read (get) + features:write (set). Both are in
 * ADMIN_CHAT_SCOPES but NOT in CUSTOMER_CHAT_SCOPES — storefront customers can
 * never toggle features.
 */

const runtimeKeys = Array.from(RUNTIME_TOGGLEABLE_KEYS) as [string, ...string[]];
const featureKeys = FEATURE_MANIFEST.map((feature) => feature.key) as [
  string,
  ...string[],
];
const featureKeyOutput = z.enum(featureKeys);

const featurePreconditionOutput = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("minCurrencies"),
      value: z.number(),
    })
    .strict(),
  z.object({ kind: z.literal("ecommerce") }).strict(),
]);

const featureStatusOutput = z
  .object({
    key: featureKeyOutput,
    label: z.string(),
    description: z.string(),
    group: z.string(),
    tier: z.enum(["runtime", "compile-time", "identity"]),
    runtimeToggleable: z.boolean(),
    dependsOn: z.array(featureKeyOutput).optional(),
    precondition: featurePreconditionOutput.optional(),
    requiresRedeployNote: z.string().optional(),
    implemented: z.boolean(),
    enabled: z.boolean(),
    configDefault: z.boolean(),
    overridden: z.boolean(),
    blockedReason: z.string().nullable(),
  })
  .strict();

const featureViewOutput = z
  .object({
    features: z.array(featureStatusOutput),
    identity: z.array(
      z
        .object({
          key: z.enum(["mode", "ecommerceEnabled", "industryTemplate"]),
          label: z.string(),
          description: z.string(),
          value: z.union([z.string(), z.boolean()]),
        })
        .strict(),
    ),
  })
  .strict();

const setFeatureOutput = z
  .object({
    ok: z.literal(true),
    key: z.enum(runtimeKeys),
    enabled: z.boolean(),
    reset: z.boolean(),
  })
  .strict();

/**
 * B120 = b (TRUST2-BOUNDING-FLAGS): a flag that bounds API keys is switched off
 * by the admin only. The caller class is told exactly as the bounds themselves
 * tell it (lib/tools/discount-bounds.ts): REST and MCP stamp an authenticated
 * key `apikey:<id>`; the admin chat is `operator-chat:<id>`, and /admin/features
 * calls applyFeatureOverride directly, never this tool.
 */
function apiKeyMayNotSwitchOff(key: string, ctx: ToolCtx): boolean {
  return ctx.actor.startsWith("apikey:") && BOUNDING_FLAG_KEYS.has(key as FeatureKey);
}

export const getFeaturesTool = defineTool({
  name: "features.get",
  description:
    "List all shop features with their resolved on/off state, tier (runtime/compile-time/identity), whether they can be toggled live, dependency status, and shop identity. Read-only.",
  scope: "features:read",
  input: z.object({}),
  output: featureViewOutput,
  skipAudit: true,
  handler: async () => getFeatureView(),
});

export const setFeatureTool = defineTool({
  name: "features.set",
  description:
    "Turn a runtime-toggleable feature on or off. Only features whose tier is 'runtime' can be set (see features.get); compile-time and identity flags cannot be changed here. Dependencies/preconditions are enforced. Requires confirm: true. Not revertible via audit.revert. A flag that bounds what an API key may do (apiDiscountBounds) can be switched on with an API key but not off: that call is refused with 409 bounding_flag_admin_only and changes nothing; only the shop's admin switches it off, in /admin/features or the admin chat.",
  scope: "features:write",
  gate: { surface: "build" },
  revertible: false, // audit.revert has no restore path for this tool (SUPPORTED_REVERTS in lib/tools/audit.ts)
  input: z.object({
    key: z.enum(runtimeKeys, {
      error: "key must be a runtime-toggleable feature (see features.get)",
    }),
    enabled: z.boolean(),
    confirm: z.literal(true, { error: "Requires confirm: true" }),
  }),
  output: setFeatureOutput,
  examples: [
    {
      name: "Enable product reviews",
      body: { key: "reviews", enabled: true, confirm: true },
    },
  ],
  handler: async (args, ctx) => {
    if (!args.enabled && apiKeyMayNotSwitchOff(args.key, ctx)) {
      // Audited as a failed call (withAudit writes ok:false with the refusal's
      // text), and nothing is read or written: the answer depends on the caller
      // and the key alone, so a database outage cannot turn it into a yes.
      return withAudit(
        {
          actor: ctx.actor,
          tool: "features.set",
          args: { key: args.key, enabled: args.enabled },
          requestId: ctx.requestId,
          ip: ctx.ip,
          userAgent: ctx.userAgent,
        },
        async (): Promise<never> => {
          throw new ToolRefusal(
            "bounding_flag_admin_only",
            `'${args.key}' bounds what an API key may do, so an API key cannot switch it off. ` +
              `Nothing was changed. The shop's admin can switch it off in /admin/features.`,
          );
        },
      );
    }
    const result = await applyFeatureOverride(args.key, args.enabled, ctx.actor);
    if (!result.ok) {
      // Validation refused it (allowlist/dependency/precondition) → bubble it up
      // as an error so the AI gets a clear message. Refused attempts are not
      // audited (applyFeatureOverride audits only the actual DB write).
      throw new Error(result.error);
    }
    return result;
  },
});

export const featuresTools = [getFeaturesTool, setFeatureTool];
