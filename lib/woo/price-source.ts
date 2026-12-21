import { DUPLICATE_IN_SOURCE } from "@/lib/migration/checks/data";
import type { PriceSourceList, PriceSourceRow } from "@/lib/migration/checks/data-prices";
import { wooTypeSkip } from "@/lib/woo/counts";
import { htmlDecoder, mapWooCatalog, priceDkkOf } from "@/lib/woo/map-catalog";
import { sourceVerdicts, type WooPolicy } from "@/lib/woo/plan";
import type { WooSnapshot, WooStoreProduct } from "@/lib/woo/types";

/**
 * MIGD-5b — the shop's side of `data.prices` (lib/migration/checks/data-prices.ts):
 * every simple product the snapshot lists, priced as the IMPORTER prices it.
 * Nothing is re-derived here: the price is `mapWooCatalog`'s (the mapping a
 * run writes), the regular price goes through the same `priceOf`, and a price
 * the import holds back carries the plan's own L2 verdict (`sourceVerdicts`:
 * another currency, a tax basis that is unstated or differs, or a price it
 * would have to round). A product that is not simple is not imported (data.counts says so)
 * and is left out. Async only because the importer's HTML decoder is loaded
 * on first use; it reads and writes nothing.
 */

/** A price in øre as the importer reads it (`priceOf`, the function `mapProduct` prices with), null when it would write none. */
const asImported = (product: WooStoreProduct, price: string): number | null => priceDkkOf({ ...product.prices, price });

export async function wooPriceSource(snapshot: WooSnapshot, policy: WooPolicy): Promise<PriceSourceList> {
  const mapped = mapWooCatalog(snapshot, await htmlDecoder());
  const verdicts = sourceVerdicts(snapshot, mapped, policy).products;
  const priceOf = new Map(mapped.products.map((p) => [p.externalId, p.priceDkk]));
  // The paged read keeps the copy read last of a product it was answered twice, differently: that copy is no fact.
  const twice = new Set((snapshot.differing?.products ?? []).map(String));
  const rows = snapshot.products.flatMap((product): PriceSourceRow[] => {
    if (wooTypeSkip(product.type)) return [];
    const externalId = String(product.id);
    const priceDkk = priceOf.get(externalId) ?? null;
    const regular = asImported(product, product.prices.regular_price);
    const verdict = verdicts.get(externalId);
    const held = twice.has(externalId)
      ? DUPLICATE_IN_SOURCE
      : verdict?.action === "blocked" ? { code: verdict.reason.split(":")[0], reason: verdict.reason } : undefined;
    return [{ externalId, priceDkk, regularDkk: regular !== null && regular !== priceDkk ? regular : null, ...(held && { held }) }];
  });
  const { complete, total } = snapshot.meta.products;
  return { complete, total, rows };
}
