import "server-only";

import { prisma, isPostgresDriver } from "@/lib/db";
import { embedTexts, embedQuery, resolveEmbedder } from "@/lib/ai/embeddings";

/**
 * Generating + storing product embeddings (Gap A).
 *
 * `ProductEmbedding.vectorJson` holds a JSON array of floats; `model` holds the
 * provider id so search only compares compatible vectors. The embedding
 * text gathers the fields a customer actually searches on (name, brand, category,
 * description, attributes) into one "haystack".
 */

type ProductForEmbedding = {
  id: string;
  name: string;
  brand: string | null;
  description: string | null;
  attributes: unknown;
  category: { name: string } | null;
};

/** Build the text that is embedded for one product. Exported for tests. */
export function productEmbeddingText(p: ProductForEmbedding): string {
  const parts: string[] = [p.name];
  if (p.brand) parts.push(p.brand);
  if (p.category?.name) parts.push(p.category.name);
  if (p.description) parts.push(p.description);
  // Attributes are JSON ({height, width, color, ...}) — fold the values in so
  // semantic search also catches variants/properties.
  if (p.attributes && typeof p.attributes === "object") {
    for (const v of Object.values(p.attributes as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number") parts.push(String(v));
    }
  }
  return parts.join(" — ");
}

const PRODUCT_SELECT = {
  id: true,
  name: true,
  brand: true,
  description: true,
  attributes: true,
  category: { select: { name: true } },
} as const;

/**
 * Double-write the vector to the real Postgres `vector(768)` column (Gap A-2,
 * only when DATABASE_DRIVER=postgres). Prisma does not know the column (the schema is
 * `sqlite`), so this goes through raw SQL. `vectorJson` stays the portable source;
 * `embedding` is a derived accelerator that the HNSW index searches on. A
 * pgvector text literal is just "[v1,v2,…]" → JSON.stringify produces that format.
 */
async function writePgEmbedding(
  productId: string,
  vector: number[],
): Promise<void> {
  const literal = JSON.stringify(vector);
  await prisma.$executeRaw`
    UPDATE "ProductEmbedding"
    SET embedding = ${literal}::vector
    WHERE "productId" = ${productId}
  `;
}

/**
 * Re-embed one product and save it (upsert). Best-effort: never fails the caller —
 * used as a non-blocking hook after products.create/update.
 */
export async function upsertProductEmbedding(productId: string): Promise<boolean> {
  try {
    const product = await prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      select: PRODUCT_SELECT,
    });
    if (!product) return false;

    const result = await embedTexts([productEmbeddingText(product)]);
    if (!result || result.vectors.length === 0) return false;

    await prisma.productEmbedding.upsert({
      where: { productId },
      create: {
        productId,
        vectorJson: JSON.stringify(result.vectors[0]),
        model: result.modelId,
      },
      update: {
        vectorJson: JSON.stringify(result.vectors[0]),
        model: result.modelId,
      },
    });
    if (isPostgresDriver()) {
      await writePgEmbedding(productId, result.vectors[0] as number[]);
    }
    return true;
  } catch (err) {
    console.error(`[product-embeddings] upsert failed for ${productId}:`, err);
    return false;
  }
}

export type BackfillResult = {
  embedded: number;
  skipped: number;
  total: number;
  modelId: string | null;
};

/**
 * Embed all non-deleted products in one batch. `force=false` skips
 * products that already have an embedding made with the current model.
 * Used by the backfill script + an optional admin action.
 */
export async function backfillProductEmbeddings(
  force = false,
): Promise<BackfillResult> {
  const products = await prisma.product.findMany({
    where: { deletedAt: null },
    select: PRODUCT_SELECT,
  });
  const total = products.length;
  if (total === 0) return { embedded: 0, skipped: 0, total: 0, modelId: null };

  // Resolve the provider FIRST — we need the active model id to decide
  // which products are actually up to date (an old embedding from ANOTHER
  // model must be re-embedded, or search falls back to lexical for good).
  const embedder = await resolveEmbedder();
  if (!embedder) {
    return { embedded: 0, skipped: total, total, modelId: null };
  }

  const existing = force
    ? new Map<string, string>()
    : new Map(
        (
          await prisma.productEmbedding.findMany({
            select: { productId: true, model: true },
          })
        ).map((e) => [e.productId, e.model]),
      );

  // Re-embed when the stored model differs from the active one (or is missing).
  const toEmbed = force
    ? products
    : products.filter((p) => existing.get(p.id) !== embedder.modelId);

  if (toEmbed.length === 0) {
    return { embedded: 0, skipped: total, total, modelId: embedder.modelId };
  }

  const result = await embedTexts(toEmbed.map(productEmbeddingText));
  if (!result) {
    return { embedded: 0, skipped: total, total, modelId: null };
  }

  // Chunked upserts WITHOUT a surrounding $transaction — a single large transaction
  // would lock SQLite/Turso for writes (SQLITE_BUSY on storefront calls)
  // for the whole backfill run on large catalogues.
  const CHUNK = 50;
  const writePg = isPostgresDriver();
  for (let i = 0; i < toEmbed.length; i += CHUNK) {
    await Promise.all(
      toEmbed.slice(i, i + CHUNK).map(async (p, j) => {
        const vec = result.vectors[i + j];
        const vectorJson = JSON.stringify(vec);
        await prisma.productEmbedding.upsert({
          where: { productId: p.id },
          create: { productId: p.id, vectorJson, model: result.modelId },
          update: { vectorJson, model: result.modelId },
        });
        // Double-write the real vector column on Postgres (the HNSW path).
        if (writePg) await writePgEmbedding(p.id, vec);
      }),
    );
  }

  return {
    embedded: toEmbed.length,
    skipped: total - toEmbed.length,
    total,
    modelId: result.modelId,
  };
}

// Re-export so the search layer can import query embedding from one place.
export { embedQuery };
