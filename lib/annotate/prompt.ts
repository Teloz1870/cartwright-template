/**
 * Prompt builder for in-place copy editing. Kept deliberately minimal: the model gets
 * NO tools (the propose phase calls generateText without a tool surface) — it is
 * reduced to a pure text transformer. Its only job is to rewrite one
 * piece of copy following an instruction, in the same language and within a length budget.
 * No server-only dependencies: a pure function, trivially unit-testable.
 */

export type RewritePromptInput = {
  /** Human label for what is being edited, e.g. "hero heading". */
  label: string;
  /** Current text (context for the rewrite). */
  current: string;
  /** The admin's instruction ("make it shorter", "friendlier", ...). */
  note: string;
  /** Character limits from targets.bounds() — given to the model as a budget. */
  min: number;
  max: number;
};

export function buildRewritePrompt(input: RewritePromptInput): {
  system: string;
  prompt: string;
} {
  const system = [
    "You rewrite a single piece of copy for an online store / website.",
    "Return ONLY the new copy text — no preamble, no explanation, no surrounding quotes, no markdown fences, no labels.",
    `Keep it between ${input.min} and ${input.max} characters.`,
    "Write in the SAME language as the current text (Danish stays Danish, English stays English).",
    "Match the tone and voice of the current text. Do not invent facts, prices, names, or legal claims.",
  ].join(" ");

  const prompt = [
    `You are editing the ${input.label}.`,
    "",
    "Current text:",
    `"""${input.current}"""`,
    "",
    `Instruction: ${input.note}`,
    "",
    "Return only the rewritten text.",
  ].join("\n");

  return { system, prompt };
}

/**
 * Cleans model output: trims whitespace, removes markdown code fences and one
 * surrounding pair of quotation marks the model may add despite the system
 * prompt.
 */
export function stripQuotesAndTrim(raw: string): string {
  let s = raw.trim();
  // Remove ```...``` code fences.
  if (s.startsWith("```")) {
    s = s
      .replace(/^```[a-zA-Z]*\n?/, "")
      .replace(/\n?```$/, "")
      .trim();
  }
  // Remove one surrounding pair of matching quotation marks.
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"], // “ ”
    ["«", "»"], // « »
  ];
  for (const [open, close] of pairs) {
    if (s.length >= open.length + close.length && s.startsWith(open) && s.endsWith(close)) {
      s = s.slice(open.length, s.length - close.length).trim();
      break;
    }
  }
  return s;
}
