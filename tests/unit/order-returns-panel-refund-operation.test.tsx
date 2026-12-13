// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PAY4-a, the returns panel. A return's refund operation is derived on the
 * server from the return, so Refund after a failed try is the same refund at
 * Stripe; only the operator's "Start a new refund" asks for a new operation.
 */

const mocks = vi.hoisted(() => ({ refundReturn: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/app/admin/ordrer/actions", () => ({
  createReturn: vi.fn(),
  approveReturn: vi.fn(),
  rejectReturn: vi.fn(),
  receiveAndRestock: vi.fn(),
  refundReturn: mocks.refundReturn,
}));

const { default: OrderReturnsPanel } = await import("@/components/admin/OrderReturnsPanel");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  mocks.refundReturn.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <OrderReturnsPanel
        orderId="order-1"
        items={[]}
        returns={[
          {
            id: "ret-1",
            status: "approved",
            reason: "changed mind",
            refundDkk: 0,
            restocked: false,
            createdAt: "2026-10-01T10:00:00.000Z",
            items: [{ id: "item-1", productName: "Plain Mug", quantity: 1 }],
          },
        ]}
        hasStripePayment
      />,
    );
  });
  const input = container.querySelector<HTMLInputElement>('input[placeholder="kr"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "50");
    input.dispatchEvent(new Event("input", { bubbles: true }));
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

describe("OrderReturnsPanel refund operation", () => {
  it("retries the same operation with Refund, and asks for a new one only with Start a new refund", async () => {
    mocks.refundReturn.mockResolvedValue({ ok: false, error: "Stripe-refund fejlede: timeout" });
    expect(button("Start a new refund")).toBeUndefined();

    await press("Refund");
    await press("Refund");
    await press("Start a new refund");

    expect(mocks.refundReturn.mock.calls).toEqual([
      ["ret-1", 5_000, { newOperation: false }],
      ["ret-1", 5_000, { newOperation: false }],
      ["ret-1", 5_000, { newOperation: true }],
    ]);
  });
});
