"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  resendConfirmation,
  sendShippingNotification,
  issueRefund,
} from "@/app/admin/ordrer/actions";
import { newRefundOperationId } from "@/lib/refund-operation-id";

/**
 * Order actions on the detail page: resend receipt, send shipping
 * notification, and manual refund (full or partial). `fulfillmentPdf` and
 * `returns` have their own panels — these are the core actions under orderWorkspace.
 */
export default function OrderActionButtons({
  orderId,
  hasStripePayment,
}: {
  orderId: string;
  hasStripePayment: boolean;
}) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [refundKr, setRefundKr] = useState("");
  const [refundReason, setRefundReason] = useState("");
  // PAY4-a: one id per refund operation. A failed try keeps it, so pressing
  // again is the same refund at Stripe; it is replaced only after a refund went
  // through or when the operator starts a new refund on purpose.
  const [refundOperationId, setRefundOperationId] = useState(newRefundOperationId);
  const [refundFailed, setRefundFailed] = useState(false);
  const [busy, startTransition] = useTransition();

  function run(
    fn: () => Promise<{ ok: boolean; error?: string }>,
    okMsg: string,
    after?: (ok: boolean) => void,
  ) {
    setMessage(null);
    // Async, as in OrderReturnsPanel: `busy` holds until the answer is in,
    // whatever the router does with the action, and a throw is shown, not lost.
    startTransition(async () => {
      try {
        const res = await fn();
        setMessage(res.ok ? okMsg : (res.error ?? "Something went wrong"));
        after?.(res.ok);
        if (res.ok) router.refresh();
      } catch {
        setMessage("Something went wrong. Reload the order and check what was saved before trying again.");
      }
    });
  }

  function startNewRefund() {
    setRefundOperationId(newRefundOperationId());
    setRefundFailed(false);
    setMessage("New refund started. The earlier try is checked at Stripe before this one is sent.");
  }

  function doRefund() {
    const trimmed = refundKr.trim();
    let amountOere: number | undefined;
    if (trimmed) {
      const kr = Number(trimmed.replace(",", "."));
      if (!Number.isFinite(kr) || kr <= 0) {
        setMessage("Invalid refund amount");
        return;
      }
      amountOere = Math.round(kr * 100);
    }
    const operationId = refundOperationId;
    run(
      () => issueRefund(orderId, { amountOere, reason: refundReason || undefined, operationId }),
      amountOere ? "Partial refund issued" : "Full refund issued",
      (ok) => {
        setRefundFailed(!ok);
        if (ok) setRefundOperationId(newRefundOperationId());
      },
    );
  }

  return (
    <section className="rounded-2xl border border-sol-ink/10 bg-sol-sand p-5 shadow-sm">
      <h2 className="mb-4 text-xl font-black text-sol-ink">Actions</h2>

      <div className="flex flex-wrap gap-3">
        <button
          onClick={() => run(() => resendConfirmation(orderId), "Receipt resent")}
          disabled={busy}
          className="rounded-lg border border-sol-ink/15 px-4 py-2 text-sm font-black text-sol-ink transition hover:bg-sol-cream/60 disabled:opacity-50"
        >
          Resend receipt
        </button>
        <button
          onClick={() =>
            run(() => sendShippingNotification(orderId), "Shipping notification sent")
          }
          disabled={busy}
          className="rounded-lg border border-sol-ink/15 px-4 py-2 text-sm font-black text-sol-ink transition hover:bg-sol-cream/60 disabled:opacity-50"
        >
          Send shipping notification
        </button>
      </div>

      <div className="mt-5 border-t border-sol-ink/10 pt-4">
        <h3 className="mb-2 text-sm font-black uppercase text-sol-muted">Refund</h3>
        {hasStripePayment ? (
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col">
              <label className="mb-1 text-xs font-bold text-sol-muted">
                Amount (kr) — empty = full refund
              </label>
              <input
                value={refundKr}
                onChange={(e) => setRefundKr(e.target.value)}
                placeholder="e.g. 199.00"
                className="w-40 rounded-lg border border-sol-ink/15 bg-transparent px-3 py-2 text-sm font-semibold text-sol-ink focus:border-sol-accent focus:outline-none focus:ring-2 focus:ring-sol-accent/25"
              />
            </div>
            <div className="flex flex-col">
              <label className="mb-1 text-xs font-bold text-sol-muted">Reason</label>
              <input
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                className="w-56 rounded-lg border border-sol-ink/15 bg-transparent px-3 py-2 text-sm font-semibold text-sol-ink focus:border-sol-accent focus:outline-none focus:ring-2 focus:ring-sol-accent/25"
              />
            </div>
            <button
              onClick={doRefund}
              disabled={busy}
              className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-black text-white transition hover:brightness-95 disabled:opacity-50"
            >
              {busy ? "Processing…" : "Issue refund"}
            </button>
            {refundFailed && (
              <button
                onClick={startNewRefund}
                disabled={busy}
                className="rounded-lg border border-sol-ink/15 px-4 py-2 text-sm font-black text-sol-ink transition hover:bg-sol-cream/60 disabled:opacity-50"
              >
                Start a new refund
              </button>
            )}
          </div>
        ) : (
          <p className="text-sm font-semibold text-sol-muted">
            No Stripe payment on this order — refund manually.
          </p>
        )}
        <p className="mt-2 text-xs text-sol-muted">
          A refund returns the money. The status is finalized by the Stripe webhook.
          Stock is NOT restocked by a refund — use the returns panel for that.
        </p>
      </div>

      {message && (
        <p className="mt-4 text-sm font-bold text-sol-muted">{message}</p>
      )}
    </section>
  );
}
