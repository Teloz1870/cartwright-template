/**
 * PAY-F1-a: the payment-provider contract. Types only, nothing runs here, so a
 * client component may import a type from it.
 *
 * One provider today (Stripe, `lib/payments/stripe/provider.ts`). Every verb of
 * the Stripe adapter calls exactly the `lib/stripe.ts` function its call site
 * calls today, with the same arguments, so moving a caller onto the contract
 * (PAY-F1-b, F1-d) changes nothing a shop or Stripe can see.
 *
 * Two kinds of provider. On the "status" axis (Stripe) the order's `status` is
 * the money state and the webhook writes it. On the "columns" axis (a redirect
 * PSP, PAY-F2) the money state lives in its own columns and is read back from
 * the provider; nothing implements that axis yet, it is declared so F2 builds
 * against a fixed shape.
 */
import type { SetupItem } from "@/lib/setup-status";

/** An integer amount in the charge currency's smallest unit. */
export type Minor = number;
/** Stripe: the PaymentIntent id. A redirect PSP: its charge handle. */
export type PaymentRef = string;
export type CaptureRetry = "same-operation" | "new-operation" | "no";

export type OpenPaymentInput = {
  orderId: string;
  email: string;
  /** The caller's figure; an adapter never converts it (Stripe: create.ts's `convertMinor`, as today). */
  amountMinor: Minor;
  currency: string;
  /** Redirect providers only; filled by `openPaymentForOrder` (PAY-F2). Stripe ignores it. */
  window?: {
    orderNumber: number | null;
    currentRef: PaymentRef | null;
    customerName: string;
    phone: string | null;
    locale: string;
    acceptUrl: string;
    cancelUrl: string;
  };
};

export type OpenedPayment =
  | { ui: "stripe-element"; ref: PaymentRef; clientSecret: string; publishableKey: string }
  | { ui: "redirect"; ref: PaymentRef; url: string }
  /** The payment is already secured: sync it, do not charge again. */
  | { ui: "already-secured"; ref: PaymentRef };

export type RefundInput = {
  orderId: string;
  ref: PaymentRef;
  /** Left out ⇒ a full refund. */
  amountMinor?: Minor;
  reason?: string;
  /**
   * The refund OPERATION (PAY4-a, `lib/refund-operation-id.ts`): one operation
   * is one idempotency key. Required, for every provider: there is no fallback
   * to a key made from the order and the amount.
   */
  operationId: string;
};

export type RefundResult = { refundId: string; amount: Minor; status: string | null };

export interface PaymentProviderBase {
  /** What `Order.paymentProvider` holds for this provider. */
  readonly name: string;
  readonly displayName: string;
  isReady(): Promise<boolean>;
  describeSetup(): Promise<SetupItem[]>;
  /** Throws when the payment cannot be opened; the caller restocks and refuses the order. */
  openPayment(input: OpenPaymentInput): Promise<OpenedPayment>;
  /** Throws on any failure, "not configured" included. */
  cancelPayment(ref: PaymentRef): Promise<"canceled" | "already_canceled" | "succeeded">;
  /** `null` ⇒ the provider is not configured. */
  refund(input: RefundInput): Promise<RefundResult | null>;
  /**
   * Looks a refund OPERATION up at the provider, so a lost answer is found
   * before a new operation may run (PAY4-a). `{ refund: null }` ⇒ the provider
   * has no refund for it; `null` ⇒ not configured; an error throws and must
   * never be read as "not found".
   */
  findRefund(a: { ref: PaymentRef; operationId: string }): Promise<{ refund: RefundResult | null } | null>;
}

export interface StatusAxisProvider extends PaymentProviderBase {
  readonly axis: "status";
}

/** The only input the PAY-F2 reducer reads. */
export type PaymentSnapshot = {
  ref: PaymentRef;
  state: "open" | "authorised" | "settled" | "failed" | "cancelled";
  /** Never null on authorised/settled: the adapter writes "unknown". */
  method: string | null;
  currency: string;
  authorisedMinor: Minor;
  settledMinor: Minor;
  refundedMinor: Minor;
  surchargeMinor: Minor;
  authorisedAt: Date | null;
  settledAt: Date | null;
  failure: { code: string; kind: "hard" | "soft" | "processing" } | null;
};

export type CaptureResult =
  | { ok: true; snapshot: PaymentSnapshot }
  | { ok: false; snapshot: PaymentSnapshot | null; code: string; retry: CaptureRetry };

/** Says that something changed, never what. */
export type Doorbell =
  | { kind: "ignore"; reason: string }
  | { kind: "rejected"; status: 400 | 401; reason: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "ring"; ref: PaymentRef; deliveryId: string; eventType: string; disputeRef?: string; refundRef?: string };

/** Declared for PAY-F2; nothing implements it yet. */
export interface ColumnAxisProvider extends PaymentProviderBase {
  readonly axis: "columns";
  readonly reservationDays: Readonly<Record<string, number>>;
  /** `null` ⇒ no charge yet. */
  readPayment(ref: PaymentRef): Promise<PaymentSnapshot | null>;
  capture(i: { ref: PaymentRef; amountMinor: Minor; operationId: string; text: string }): Promise<CaptureResult>;
  parseDoorbell(rawBody: string, headers: Headers): Promise<Doorbell>;
  readDispute(id: string): Promise<{ ref: PaymentRef; state: string; outcome: string | null } | null>;
  readRefund(id: string): Promise<{ ref: PaymentRef; state: "refunded" | "failed" | "processing"; amountMinor: Minor } | null>;
  listPayments(a: { state: "authorised" | "settled"; from: Date; cursor?: string }): Promise<{ rows: PaymentSnapshot[]; next?: string }>;
  listRefundActivity(a: { from: Date; cursor?: string }): Promise<{
    rows: { ref: PaymentRef; refundId: string; state: string }[];
    next?: string;
  }>;
  listMethods?(): Promise<string[]>;
  recentDeliveries?(): Promise<string[]>;
}

export type PaymentProvider = StatusAxisProvider | ColumnAxisProvider;

/** The order columns that say who took the payment and under which reference. */
export type OrderPaymentRef = {
  paymentProvider?: string | null;
  paymentRef?: string | null;
  stripePaymentIntentId?: string | null;
};

/**
 * What checkout does: `mock` ⇒ the order is paid at once (a shop with no
 * payment keys at all); `provider` ⇒ open a payment there; `unavailable` ⇒
 * refuse the order (`PAYMENT_INIT_FAILED`), never mock.
 */
export type CheckoutRoute =
  | { mode: "mock" }
  | { mode: "provider"; provider: PaymentProvider }
  | { mode: "unavailable" };
