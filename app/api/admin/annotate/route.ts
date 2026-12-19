import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { generateText } from "ai";
import { chatModelResolved, getAnthropicApiKey } from "@/lib/ai/client";
import { invokeTool } from "@/lib/tools/registry";
import { ADMIN_CHAT_SCOPES } from "@/lib/scopes";
import { requireAdminApi } from "@/lib/admin";
import { getFeatures } from "@/lib/brand";
import { adminChatRateLimiter, rateLimitResponse } from "@/lib/rate-limit";
import {
  createPendingConfirmation,
  consumeConfirmation,
  stripConfirm,
  ConfirmationLimitExceeded,
} from "@/lib/confirmation-tokens";
import { withAuditContext } from "@/lib/audit-context";
import {
  parseTarget,
  targetTool,
  targetLabel,
  bounds,
  fetchCurrent,
  buildArgs,
  validateValue,
  parseDirectInput,
} from "@/lib/annotate/targets";
import { isDirectTarget } from "@/lib/annotate/types";
import { buildRewritePrompt, stripQuotesAndTrim } from "@/lib/annotate/prompt";
import { brand } from "@/brand.config";
import { auditClientIp } from "@/lib/audit-client-ip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * In-place AI editing ("Annotations") — a dedicated, narrow endpoint behind the
 * Auth.js admin guard. Two phases:
 *
 *   propose  { phase, target, note }
 *     → auth + flag + rate limit + target allowlist
 *     → fetch the current value authoritatively (genome/Prisma)
 *     → generateText WITHOUT tools (the model is reduced to a text transformer)
 *     → validate the proposal against the target schema → mint a confirmation token
 *     → return { before, after, tool, proposedArgs, confirmationToken } (nothing is written)
 *
 *   apply    { phase, target, tool, proposedArgs, confirmationToken }
 *     → re-derive the tool from the target (never trust the client's tool string)
 *     → consumeConfirmation (the args hash binds propose → apply; tampered copy ⇒ rejected)
 *     → invokeTool(tool, {...args, confirm:true}, ADMIN_CHAT_SCOPES) under withAuditContext
 *     → revalidatePath("/", "layout") → return the new value
 *
 * Security: the model never picks a tool (it is derived deterministically from
 * the target in lib/annotate/targets.ts), and it can never set confirm:true itself —
 * that is added server-side only after a server-issued token has been consumed.
 */
export async function POST(request: NextRequest) {
  // 1. Auth — admin only (defence in depth: never trust the client gate)
  const guard = await requireAdminApi();
  if (guard instanceof Response) return guard;

  // 2. Server-side flag gate (respects the DB override). The client gate is UX only.
  const features = await getFeatures();
  if (!features.annotateEdit) {
    return Response.json({ error: "In-place editing is disabled" }, { status: 403 });
  }

  // 3. Rate-limit per admin-user-id
  const rl = adminChatRateLimiter.check(guard.user.id);
  if (!rl.allowed) return rateLimitResponse(rl);

  // 4. Parse body
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const b = (body ?? {}) as Record<string, unknown>;

  // 5. Target allowlist (anchored genome fields + unknown targets are rejected here).
  //    A tampered data-cw-edit attribute can at most point at another editable
  //    field the admin already has write scope for.
  const target = parseTarget(b.target);
  if (!target) {
    return Response.json({ error: "Unknown or invalid edit target" }, { status: 400 });
  }
  const expectedTool = targetTool(target);

  const ip = auditClientIp(request.headers);
  const userAgent = request.headers.get("user-agent") ?? null;

  // ── CURRENT (direct-edit prefill) ──────────────────────────────────────────
  // Structured fields (price) are edited directly — the overlay fetches the
  // authoritative current value for the input field (the DOM text may be
  // currency-converted/formatted and cannot be trusted).
  if (b.phase === "current") {
    if (!isDirectTarget(target)) {
      return Response.json(
        { error: "Only structured fields support direct editing" },
        { status: 400 },
      );
    }
    const current = await fetchCurrent(target);
    if (current === null) {
      return Response.json({ error: "Edit target not found" }, { status: 404 });
    }
    // product.price: canonical øre → major units for the input field ("249.50").
    // service.price: freeform passthrough.
    if (target.kind === "product" && target.field === "price") {
      const oere = Number(current);
      const rest = oere % 100;
      const value =
        `${Math.floor(oere / 100)}` + (rest ? `.${String(rest).padStart(2, "0")}` : "");
      return Response.json({ value, currency: brand.policies.currency });
    }
    return Response.json({ value: current, currency: null });
  }

  // ── DIRECT (structured field → validate + mint token, no LLM) ──────────
  // Same security path as propose: a server-issued confirmation token binds
  // the exact tool args, and the apply phase consumes the token before invokeTool.
  // The only difference is that "after" comes from the admin's own input instead
  // of the model — a price is data, not copy.
  if (b.phase === "direct") {
    if (!isDirectTarget(target)) {
      return Response.json(
        { error: "This field is copy — use the AI note flow" },
        { status: 400 },
      );
    }
    const raw = typeof b.value === "string" ? b.value : "";
    const parsed = parseDirectInput(target, raw);
    if (!parsed.ok) {
      return Response.json({ error: parsed.error }, { status: 422 });
    }
    const after = parsed.value;

    const before = await fetchCurrent(target);
    if (before === null) {
      return Response.json({ error: "Edit target not found" }, { status: 404 });
    }

    const valid = validateValue(target, after);
    if (!valid.ok) {
      return Response.json({ error: valid.error }, { status: 422 });
    }

    const proposedArgs = await buildArgs(target, after);
    if (!proposedArgs) {
      return Response.json({ error: "Edit target not found" }, { status: 404 });
    }

    let confirmationToken: string;
    try {
      confirmationToken = createPendingConfirmation({
        tool: expectedTool,
        toolArgs: proposedArgs,
        ownerId: guard.user.id,
      });
    } catch (err) {
      if (err instanceof ConfirmationLimitExceeded) {
        return Response.json({ error: err.message }, { status: 429 });
      }
      throw err;
    }

    return Response.json({
      before,
      after,
      tool: expectedTool,
      proposedArgs,
      confirmationToken,
    });
  }

  // ── PROPOSE ────────────────────────────────────────────────────────────────
  if (b.phase === "propose") {
    // Structured fields must NEVER be rewritten by AI — they have their own
    // deterministic "direct" phase above.
    if (isDirectTarget(target)) {
      return Response.json(
        { error: "This field is edited directly, not via AI" },
        { status: 400 },
      );
    }
    const note = typeof b.note === "string" ? b.note.trim() : "";
    if (note.length < 1 || note.length > 500) {
      return Response.json({ error: "Note must be 1–500 characters" }, { status: 400 });
    }

    // The API key is needed only in propose (apply does not call the model).
    const apiKey = await getAnthropicApiKey();
    if (!apiKey) {
      return Response.json(
        { error: "AI is not configured. Add an Anthropic API key in /admin/integrations." },
        { status: 503 },
      );
    }

    const before = await fetchCurrent(target);
    if (before === null) {
      return Response.json({ error: "Edit target not found" }, { status: 404 });
    }

    const { min, max } = bounds(target);
    const { system, prompt } = buildRewritePrompt({
      label: targetLabel(target),
      current: before,
      note,
      min,
      max,
    });

    let after: string;
    try {
      const resolved = await chatModelResolved("chat");
      const out = await generateText({ model: resolved.handle, system, prompt });
      after = stripQuotesAndTrim(out.text);
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : "AI request failed" },
        { status: 502 },
      );
    }

    if (!after) {
      return Response.json(
        { error: "AI returned an empty result — try rephrasing the note." },
        { status: 422 },
      );
    }
    const valid = validateValue(target, after);
    if (!valid.ok) {
      // Return before/after so the UI can show what went wrong without an apply attempt.
      return Response.json(
        { error: `AI produced unusable copy: ${valid.error}`, before, after },
        { status: 422 },
      );
    }

    const proposedArgs = await buildArgs(target, after);
    if (!proposedArgs) {
      return Response.json({ error: "Edit target not found" }, { status: 404 });
    }

    let confirmationToken: string;
    try {
      confirmationToken = createPendingConfirmation({
        tool: expectedTool,
        toolArgs: proposedArgs,
        ownerId: guard.user.id,
      });
    } catch (err) {
      if (err instanceof ConfirmationLimitExceeded) {
        return Response.json({ error: err.message }, { status: 429 });
      }
      throw err;
    }

    return Response.json({
      before,
      after,
      tool: expectedTool,
      proposedArgs,
      confirmationToken,
    });
  }

  // ── APPLY ──────────────────────────────────────────────────────────────────
  if (b.phase === "apply") {
    // NEVER trust the client's 'tool' string — it must match the target's tool.
    if (typeof b.tool !== "string" || b.tool !== expectedTool) {
      return Response.json({ error: "Tool does not match target" }, { status: 400 });
    }
    if (typeof b.confirmationToken !== "string" || !b.confirmationToken) {
      return Response.json({ error: "Missing confirmation token" }, { status: 400 });
    }
    if (b.proposedArgs === null || typeof b.proposedArgs !== "object") {
      return Response.json({ error: "Missing proposed args" }, { status: 400 });
    }

    // stripConfirm mirrors the chat route: confirm may only be added server-side
    // AFTER a server-issued token has been consumed. The hash matches only if the client
    // has round-tripped proposedArgs unchanged (tampered copy ⇒ 409).
    const clean = stripConfirm(b.proposedArgs);
    const verify = consumeConfirmation({
      token: b.confirmationToken,
      tool: expectedTool,
      toolArgs: clean,
      ownerId: guard.user.id,
    });
    if (!verify.ok) {
      return Response.json({ error: `Confirmation rejected: ${verify.reason}` }, { status: 409 });
    }

    const args = { ...(clean as Record<string, unknown>), confirm: true };

    // Provenance for the audit rows. Apply does NOT call the model, so if AI is not
    // configured we fall back to a human stamp instead of failing.
    let provider = "annotation";
    let model = "inline";
    try {
      const resolved = await chatModelResolved("chat");
      provider = resolved.provider;
      model = resolved.model;
    } catch {
      // AI not configured — the edit is still human-confirmed and valid.
    }

    return withAuditContext(
      { provider, model, modality: "text" },
      async () => {
        const result = await invokeTool(
          expectedTool,
          args,
          { actor: `annotation:${guard.user.id}`, requestId: randomUUID(), ip, userAgent },
          ADMIN_CHAT_SCOPES,
        );
        if (!result.ok) {
          return Response.json({ error: result.error }, { status: result.status });
        }
        // Broad revalidation — the same hammer as /admin/genome's server actions:
        // everything under the root layout re-renders, so footer/hero/page/product
        // update regardless of the locale prefix.
        revalidatePath("/", "layout");
        const value = await fetchCurrent(target);
        return Response.json({ ok: true, value });
      },
    );
  }

  return Response.json({ error: "Unknown phase" }, { status: 400 });
}
