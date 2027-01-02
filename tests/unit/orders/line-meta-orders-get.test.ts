/**
 * TIL1-b — orders.get and a line's metadata (OrderItem.metaJson, schema batch E).
 * The orders.* schemas are frozen at module load (B22 = b), so each state of the
 * `quotes` flag is a fresh import under a config that says so.
 *
 * Off: the stored text is never in the answer, and what tools/list publishes for
 * orders.get is what it published before the column (the line keys below are
 * origin/main's before TIL1-b). On: a line carries `meta`, the parsed whitelist,
 * also on a custom line that has no product. Either way the answer passes the
 * strict output schema the MCP route validates it against.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { order: { findUnique: vi.fn() } },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/audit", () => ({
  withAudit: (_meta: unknown, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/brand", () => ({
  getBrand: async () => ({ url: "https://shop.example.test", storeName: "Shop", features: {} }),
}));

const CTX = { actor: "apikey:k1", requestId: "r1" } as never;
// Each load() imports the whole tool registry afresh: a cold import takes seconds.
vi.setConfig({ testTimeout: 60_000 });

/** What the MCP route validates: the result after JSON (dates become strings). */
const wire = (x: unknown) => JSON.parse(JSON.stringify(x)) as unknown;

/** orders.get's line keys on origin/main before TIL1-b, in order. */
const LINE_KEYS_BEFORE = [
  "id",
  "orderId",
  "productId",
  "productName",
  "sku",
  "unitPriceDkk",
  "quantity",
  "variantId",
  "variantSku",
  "variantAttributes",
  "optionSelections",
];

type Manifest = { name: string; outputJsonSchema: unknown }[];
type ItemsSchema = { properties: { items: { items: { properties: Record<string, unknown>; required?: string[] } } } };

async function load(quotes: boolean) {
  vi.resetModules();
  vi.doMock("@/brand.config", async () => {
    const actual = await vi.importActual<typeof import("@/brand.config")>("@/brand.config");
    return { ...actual, brand: { ...actual.brand, features: { ...actual.brand.features, quotes } } };
  });
  const registry = await import("@/lib/tools/registry");
  const manifest = registry.buildToolManifest() as unknown as Manifest;
  const entry = manifest.find((t) => t.name === "orders.get");
  if (!entry) throw new Error("no orders.get");
  return { ...registry, entry };
}

const ORDER = {
  id: "o1",
  userId: null,
  email: "a@example.test",
  status: "quote",
  shippingName: "A",
  shippingAddress: "Vej 1",
  shippingZip: "6780",
  shippingCity: "Skærbæk",
  billingName: null,
  billingAddress: null,
  billingZip: null,
  billingCity: null,
  billingCountry: null,
  phoneNumber: null,
  subtotalDkk: 1250000,
  shippingDkk: 0,
  discountDkk: 0,
  totalDkk: 1250000,
  vatOere: null,
  invoiceProvider: null,
  invoiceId: null,
  invoicePdfUrl: null,
  discountCode: null,
  isAiGenerated: false,
  aiAgentSource: null,
  carrier: null,
  trackingNumber: null,
  trackingUrl: null,
  estDeliveryFrom: null,
  estDeliveryTo: null,
  createdAt: new Date("2026-11-29T10:00:00.000Z"),
  stripePaymentIntentId: null,
  paymentMethod: null,
  paidAt: null,
  currency: "DKK",
  fxRate: 1,
  channel: "web",
  acpSessionId: null,
  confirmationEmailSentAt: null,
  refundedAt: null,
  disputedAt: null,
  orderNumber: 1001,
  termsVersion: null,
  termsAcceptedAt: null,
  externalId: null,
  source: null,
  paymentProvider: null,
  paymentRef: null,
  cvr: null,
  ean: null,
  reference: null,
  shippingRateId: null,
  shippingMethod: null,
  shippingCarrier: null,
  shipmentTemplateId: null,
  pickupPointId: null,
  pickupPointName: null,
  pickupPointAddress: null,
};

const line = (id: string, productId: string | null, metaJson: string | null) => ({
  id,
  orderId: "o1",
  productId,
  productName: id === "i1" ? "Hegn på mål" : "Panel",
  sku: null,
  unitPriceDkk: 1000000,
  quantity: 1,
  variantId: null,
  variantSku: null,
  variantAttributes: null,
  optionSelections: null,
  metaJson,
});

const STORED = JSON.stringify({ kind: "custom", widthMm: 2400, lengthM: 12.5, note: "Inkl. montage", internalNote: "kostpris 7000", secret: "x" });

beforeEach(() => {
  mocks.prisma.order.findUnique.mockReset().mockResolvedValue({
    ...ORDER,
    items: [line("i1", null, STORED), line("i2", "p1", null)],
  });
});

describe("orders.get with the quotes flag off", () => {
  it("never returns the stored text, and the answer is the order as it was before the column", async () => {
    const { invokeTool, getTool } = await load(false);
    const r = await invokeTool("orders.get", { orderId: "o1" }, CTX, ["orders:read"]);
    expect(r.ok).toBe(true);
    const result = (r as { result: { items: Record<string, unknown>[] } }).result;
    for (const item of result.items) expect(Object.keys(item)).toEqual(LINE_KEYS_BEFORE);
    expect(JSON.stringify(result)).not.toContain("kostpris");
    expect(getTool("orders.get")!.output!.safeParse(wire(result)).success).toBe(true);
  });

  it("publishes the line keys it published before TIL1-b, and no meta", async () => {
    const { entry } = await load(false);
    const items = (entry.outputJsonSchema as ItemsSchema).properties.items.items;
    expect(Object.keys(items.properties)).toEqual(LINE_KEYS_BEFORE);
  });
});

describe("orders.get with the quotes flag on", () => {
  it("a custom line without a product carries its parsed, whitelisted meta; a plain line carries null", async () => {
    const { invokeTool, getTool } = await load(true);
    const r = await invokeTool("orders.get", { orderId: "o1" }, CTX, ["orders:read"]);
    expect(r.ok).toBe(true);
    const result = (r as { result: { items: Record<string, unknown>[] } }).result;
    expect(result.items[0]).toMatchObject({ id: "i1", productId: null });
    expect(result.items[0].meta).toEqual({ kind: "custom", widthMm: 2400, lengthM: 12.5, note: "Inkl. montage", internalNote: "kostpris 7000" });
    expect(result.items[1].meta).toBeNull();
    for (const item of result.items) expect(item).not.toHaveProperty("metaJson");
    expect(getTool("orders.get")!.output!.safeParse(wire(result)).success).toBe(true);
  });

  it("publishes meta beside the same line keys, and nothing else in orders.get changes", async () => {
    const on = (await load(true)).entry.outputJsonSchema as ItemsSchema;
    const off = (await load(false)).entry.outputJsonSchema as ItemsSchema;
    expect(Object.keys(on.properties.items.items.properties)).toEqual([...LINE_KEYS_BEFORE, "meta"]);
    const withoutMeta = structuredClone(on);
    const items = withoutMeta.properties.items.items;
    delete items.properties.meta;
    if (items.required) items.required = items.required.filter((k) => k !== "meta");
    expect(withoutMeta).toEqual(off);
  });
});
