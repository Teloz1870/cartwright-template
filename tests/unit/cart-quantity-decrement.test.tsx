// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/messages/en.json";

/**
 * UNPAID-ORDER-HOLD-a: the server refuses any cart quantity above
 * MAX_CART_LINE_QUANTITY (999), and CartQuantity ignores the action's result.
 * A line already above it (a guest cart merged into an account cart, a row from
 * before the ceiling) is the line checkout tells the customer to lower, so the
 * − button must send a quantity the server takes — not quantity - 1, which it
 * refuses, leaving the button doing nothing.
 */

const mocks = vi.hoisted(() => ({
  updateCartItemAction: vi.fn(),
  removeCartItemAction: vi.fn(),
}));
vi.mock("@/app/[locale]/cart/actions", () => ({
  updateCartItemAction: mocks.updateCartItemAction,
  removeCartItemAction: mocks.removeCartItemAction,
}));

const { CartQuantity } = await import("@/components/CartQuantity");

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  mocks.updateCartItemAction.mockReset();
  mocks.updateCartItemAction.mockResolvedValue({ ok: true });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function clickMinus(quantity: number): Promise<void> {
  await act(async () => {
    root.render(
      <NextIntlClientProvider locale="en" messages={en}>
        <CartQuantity cartItemId="ci_1" quantity={quantity} max={5000} />
      </NextIntlClientProvider>,
    );
  });
  const minus = container.querySelector<HTMLButtonElement>('button[aria-label="Decrease quantity"]')!;
  await act(async () => {
    minus.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("CartQuantity − on a line above the ceiling (UNPAID-ORDER-HOLD-a)", () => {
  it("steps a line of 1200 down to 999, a quantity the server takes", async () => {
    await clickMinus(1200);
    expect(mocks.updateCartItemAction).toHaveBeenCalledWith("ci_1", 999);
  });

  it("at or under the ceiling, − still takes one off (guard)", async () => {
    await clickMinus(999);
    expect(mocks.updateCartItemAction).toHaveBeenCalledWith("ci_1", 998);
  });
});
