/**
 * System prompt for the operator chat (/admin/ai).
 *
 * ULTRAPLAN-lite UL2: re-export from the dynamic prompt loader. Automatically picks
 * the correct brand module based on brand.ai.promptModule. When forking: add a new
 * module in lib/ai/prompts/index.ts and update brand.config.
 *
 * Key principles (apply to ALL brand prompt modules):
 * 1. Plan-first: the AI does NOT run write tools directly; it ASKS for confirmation
 *    via plan cards in the UI (the server enforces this via the CONFIRM_REQUIRED gate, but
 *    the AI must also say so).
 * 2. Explainable: every tool call should carry a short reason for the admin.
 * 3. Audit-aware: the AI knows that all its actions are logged visibly for
 *    the auditor — that makes it precise and conservative.
 */
export { OPERATOR_SYSTEM_PROMPT } from "@/lib/ai/prompts";
