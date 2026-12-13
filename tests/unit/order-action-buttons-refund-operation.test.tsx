// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PAY4-a, the manual refund form. The form holds one operation id: a failed
 * try keeps it, so pressing again is the same refund at Stripe; a refund that
 * went through, or the operator's "Start a new refund", replaces it.
 */

const mocks = vi.hoisted(() => ({ issueRefund: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/app/admin/ordrer/actions", () => ({
  issueRefund: mocks.issueRefund,
  resendConfirmation: vi.fn(),
  sendShippingNotification: vi.fn(),
}));

const { default: OrderActionButtons } = await import("@/components/admin/OrderActionButtons");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  mocks.issueRefund.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<OrderActionButtons orderId="ord-1" hasStripePayment />);
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function button(label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label);
}
async function press(label: string): Promise<void> {
  await act(async () => {
    button(label)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}
function operationIdOf(call: number): string {
  return (mocks.issueRefund.mock.calls[call][1] as { operationId: string }).operationId;
}

describe("OrderActionButtons refund operation id", () => {
  it("sends the same operation id again after a failed try, whatever the error said", async () => {
    mocks.issueRefund.mockResolvedValue({ ok: false, error: "Stripe-refund fejlede: Your card was declined." });

    await press("Issue refund");
    await press("Issue refund");

    expect(operationIdOf(0)).toMatch(/^[0-9a-f]{32}$/);
    expect(operationIdOf(1)).toBe(operationIdOf(0));
  });

  it("starts a new operation only when the operator asks for one after a failed try", async () => {
    mocks.issueRefund.mockResolvedValue({ ok: false, error: "Stripe-refund fejlede: timeout" });
    expect(button("Start a new refund")).toBeUndefined();

    await press("Issue refund");
    await press("Start a new refund");
    await press("Issue refund");

    expect(operationIdOf(1)).not.toBe(operationIdOf(0));
  });

  it("starts a new operation after a refund went through", async () => {
    mocks.issueRefund.mockResolvedValue({ ok: true });

    await press("Issue refund");
    await press("Issue refund");

    expect(operationIdOf(1)).not.toBe(operationIdOf(0));
  });
});

describe("OrderActionButtons while an action runs (PAY4-a follow-up, ADMIN-ORDER-RUN-CATCH)", () => {
  it("keeps the buttons disabled until the action has answered, as the returns panel does", async () => {
    let answer!: (r: { ok: boolean; error?: string }) => void;
    mocks.issueRefund.mockReturnValue(new Promise((r) => (answer = r)));

    await press("Issue refund");

    expect(button("Processing…")?.disabled).toBe(true);
    expect(button("Resend receipt")?.disabled).toBe(true);
    await act(async () => answer({ ok: false, error: "Stripe-refund fejlede: timeout" }));
    expect(button("Issue refund")?.disabled).toBe(false);
  });

  it("tells the operator when the action throws, instead of losing it", async () => {
    mocks.issueRefund.mockRejectedValue(new Error("network down"));

    await press("Issue refund");

    expect(container.textContent).toContain("Something went wrong. Reload the order and check what was saved before trying again.");
    expect(button("Issue refund")?.disabled).toBe(false);
  });
});
