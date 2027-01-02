/**
 * UNPAID-ORDER-HOLD-a: the most of one product (or one variant) that a single
 * cart line — and therefore a single order — may hold.
 *
 * Why a bound at all: a Stripe-mode order is created `pending_payment` and
 * takes its stock at once (lib/orders/create.ts); only the daily reconcile
 * cron gives an unpaid order's stock back. Before this, a line's quantity had
 * no ceiling below the stock itself, so one unpaid order could hold every unit
 * of a product for up to a day. With the placeOrder rate limit
 * (`placeOrderPerIpLimiter`, lib/rate-limit.ts) one client can hold at most
 * this many units per line per order, and only a handful of orders.
 *
 * Why 999 and not the 99 the add action and the agent tools use: the
 * storefront deliberately lets a customer step above 99 in the cart
 * (`updateCartItemAction`) — a trade or bulk shop sells boards, posts and
 * fittings by the hundred — and a 99 ceiling would refuse those orders. 999 is
 * above any order line those shops take, keeps the number of digits a person
 * types, and still stops the absurd quantities a script sends. A shop that
 * stocks fewer than 999 units is already bounded by its stock.
 *
 * Plain module (no `server-only`): the cart's quantity stepper stops its +
 * button at the same ceiling the server enforces, and the add button and the
 * checkout form name it in their messages.
 */
export const MAX_CART_LINE_QUANTITY = 999;
