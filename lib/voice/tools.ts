import "server-only";

import { zodGeminiParameters } from "@/lib/zod-json-schema";
import { getTool } from "@/lib/tools/registry";
import { CUSTOMER_TOOL_ALLOWLIST } from "@/lib/ai/client";

/**
 * Converts the registry's Zod-based tool schemas to Gemini Live's
 * function-declaration format. Used by /api/live/token to pack the
 * tool defs into the `setup` message so Google knows which functions the model
 * can call.
 *
 * Gemini convention:
 *   - Tool names: match /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/ (no ".")
 *     → we map the registry's "domain.verb" to "domain_verb".
 *   - Parameters are JSON Schema, not Zod. We use the same zod-to-json-schema
 *     as /api/v1/tools already does, so the schema format is consistent.
 *
 * Security barrier:
 *   - Returns ONLY tools that are both in CUSTOMER_TOOL_ALLOWLIST AND in
 *     `allowedToolNames` (voiceShopAllowedTools from the DB).
 *   - The token endpoint locks this list via Gemini's
 *     lockAdditionalFields=["tools"], so the browser cannot
 *     extend the allowlist after the token has been issued.
 */

type GeminiFunctionDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

type GeminiToolSet = {
  functionDeclarations: GeminiFunctionDeclaration[];
};

export type VoiceToolBundle = {
  geminiTools: GeminiToolSet[];
  /** snake_case → registry dot.name */
  nameMap: Record<string, string>;
  /** The actually validated names that got through (a subset of allowedToolNames). */
  effectiveTools: string[];
};

export function buildVoiceShopTools(
  allowedToolNames: readonly string[],
): VoiceToolBundle {
  const declarations: GeminiFunctionDeclaration[] = [];
  const nameMap: Record<string, string> = {};
  const effective: string[] = [];

  // Defence in depth: filter the allowed list through CUSTOMER_TOOL_ALLOWLIST.
  // If the admin saved a tool in the DB that was later removed from the customer
  // allowlist (a template update), it is excluded here instead of
  // blowing up at the registry lookup.
  const customerSet = new Set<string>(CUSTOMER_TOOL_ALLOWLIST);

  for (const registryName of allowedToolNames) {
    if (!customerSet.has(registryName)) continue;
    const reg = getTool(registryName);
    if (!reg) continue;

    const apiName = registryName.replace(/\./g, "_");
    // Zod v4 input schema → Gemini-compatible (OpenAPI-3 subset) parameters.
    // zodGeminiParameters converts via Zod's native z.toJSONSchema and strips
    // the keys Gemini rejects ($schema/$defs/additionalProperties/default) —
    // see lib/zod-json-schema. The old zod-to-json-schema@3 returned {} for our
    // v4 schemas, so Gemini was receiving empty param contracts.
    const parameters = zodGeminiParameters(reg.input);

    declarations.push({
      name: apiName,
      description: reg.description,
      parameters,
    });
    nameMap[apiName] = registryName;
    effective.push(registryName);
  }

  return {
    geminiTools: [{ functionDeclarations: declarations }],
    nameMap,
    effectiveTools: effective,
  };
}

/**
 * Inverse lookup used by /api/live/tool-dispatch when the browser POSTs a
 * tool call: Gemini sends the snake_case name, and we have to map it back to the
 * registry's dot format. We do not keep the nameMap between requests (the token
 * is stateless), so dispatch rebuilds it from the DB allowedToolNames.
 */
export function registryNameFor(
  bundle: VoiceToolBundle,
  apiName: string,
): string | undefined {
  return bundle.nameMap[apiName];
}
