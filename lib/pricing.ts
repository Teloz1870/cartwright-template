import { brand } from "@/brand.config";

/**
 * Backward-kompat re-exports der nu læser fra `brand.policies` i stedet for
 * hardcoded constants. Cartwright-forks ændrer disse værdier i brand.config.ts,
 * IKKE ved at editere denne fil.
 */
export const SHIPPING_FEE_OERE = brand.policies.shippingDefaultDkk;
export const FREE_SHIPPING_THRESHOLD_OERE = brand.policies.shippingFreeThresholdDkk;

/** What a line is priced from. Structural, so any cart row or selection fits. */
export type UnitPriceSource = {
  product: { priceDkk: number };
  variant?: { priceDkk: number } | null;
};

/**
 * The one unit price of a line, in minor units: its variant's price when it has
 * a variant, else its product's. `??`, not `||`: a variant priced 0 is free.
 * A line total multiplies this. An OrderItem's stored `unitPriceDkk` is the
 * snapshot of it, taken when the order was placed.
 */
export function unitPriceDkk(line: UnitPriceSource): number {
  return line.variant?.priceDkk ?? line.product.priceDkk;
}

export type PriceLine = { unitPriceDkk: number; quantity: number };
export type DiscountInput = { type: "percent" | "fixed"; value: number } | null;
export type PriceBreakdown = {
  subtotalDkk: number;
  discountDkk: number;
  shippingDkk: number;
  totalDkk: number;
};

/** Summen af alle kurvlinjer i øre. */
export function calcSubtotal(lines: PriceLine[]): number {
  return lines.reduce((sum, l) => sum + l.unitPriceDkk * l.quantity, 0);
}

/**
 * Fragt i øre: fast sats fra brand.policies, gratis ved/over tærsklen.
 *
 * This is the flat rate. Cart and checkout do not call it directly: they price
 * through priceCart → resolveShipping (lib/shipping/zones.ts), which charges a
 * zone rate when the shippingZones flag is on and a zone covers the shop's
 * country, and this flat rate otherwise. The ShippingSettings row
 * (lib/tools/settings.ts) is stored only; neither this nor checkout reads it.
 */
export function calcShipping(subtotalDkk: number): number {
  return subtotalDkk >= brand.policies.shippingFreeThresholdDkk
    ? 0
    : brand.policies.shippingDefaultDkk;
}

/** Rabatbeløb i øre, anvendt på subtotal — aldrig mere end subtotal. */
export function calcDiscount(subtotalDkk: number, discount: DiscountInput): number {
  if (!discount) return 0;
  const raw =
    discount.type === "percent"
      ? Math.round((subtotalDkk * discount.value) / 100)
      : discount.value;
  return Math.min(Math.max(raw, 0), subtotalDkk);
}

/** Fuld prisopdeling. Fragt beregnes ud fra subtotal FØR rabat. */
export function calcPriceBreakdown(
  lines: PriceLine[],
  discount: DiscountInput,
): PriceBreakdown {
  const subtotalDkk = calcSubtotal(lines);
  const discountDkk = calcDiscount(subtotalDkk, discount);
  const shippingDkk = calcShipping(subtotalDkk);
  const totalDkk = subtotalDkk - discountDkk + shippingDkk;
  return { subtotalDkk, discountDkk, shippingDkk, totalDkk };
}
