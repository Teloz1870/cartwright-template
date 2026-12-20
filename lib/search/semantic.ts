import "server-only";

import { cosineSimilarity } from "ai";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma, isPostgresDriver } from "@/lib/db";
import { embedQuery } from "@/lib/ai/embeddings";
import { normaliseForSearch, searchTokens } from "@/lib/search/lexical";

/**
 * Hybrid product search (Gap A): semantic cosine similarity + lexical boost.
 *
 * Design principle — NEVER a regression: returns `null` when semantic search
 * cannot run (no embedding provider, the query cannot be embedded, or no
 * candidate has an embedding made with the current model). The caller then uses its
 * existing lexical `contains` search unchanged. Semantics are additive.
 *
 * SQLite/libSQL has no native vector type, so cosine is computed in TS. Fine as long as
 * the catalogue is < ~10,000 products (see the `ProductEmbedding` comment).
 */

export type HybridCandidate = {
  id: string;
  /** name + brand + description, lowercased — for the lexical boost */
  haystack: string;
};

// Lexical boost added on top of the cosine score (0..1). An exact substring hit on
// the whole query weighs most; single-token overlap weighs little. Kept low so
// semantic relevance dominates but exact name matches still come out on top.
const PHRASE_BOOST = 0.15;
const TOKEN_BOOST = 0.03;

function lexicalBoost(haystack: string, q: string, tokens: string[]): number {
  let boost = 0;
  if (haystack.includes(q)) boost += PHRASE_BOOST;
  for (const t of tokens) {
    if (t.length >= 2 && haystack.includes(t)) boost += TOKEN_BOOST;
  }
  return boost;
}

/**
 * Rank `candidates` by relevance to `query`. Returns ordered product ids
 * (up to `limit`), or `null` if semantic search is not available.
 */
export async function hybridRankProducts(
  query: string,
  candidates: HybridCandidate[],
  limit: number,
): Promise<string[] | null> {
  const q = query.trim();
  if (!q || candidates.length === 0) return null;

  const embedded = await embedQuery(q);
  if (!embedded) return null; // no provider → lexical fallback

  // Normalised with the SAME helper that built the haystacks. Lowercasing and
  // splitting on whitespace was enough while callers passed raw
  // `name + brand + description`; they now pass `productHaystack(p)`, which is
  // folded and punctuation-split. Leaving the query raw would have quietly
  // killed the lexical boost for exactly the queries it exists to serve:
  // "pour-over" against a haystack reading "pour over", or "Café" against
  // "cafe" — the phrase and token bonuses would never fire, and an exact
  // lexical match could fall below the result limit.
  const qLower = normaliseForSearch(q);
  const tokens = searchTokens(q);

  // Postgres/pgvector (opt-in, DATABASE_DRIVER=postgres): let the HNSW index do
  // the ANN search in the database instead of scoring the whole catalogue in TS. Same
  // score formula (cosine + lexical boost) → parity with the TS branch below.
  if (isPostgresDriver()) {
    return pgRankProducts(embedded, candidates, qLower, tokens, limit);
  }

  // --- Turso/SQLite: cosine in TS (unchanged baseline path) ---
  // Fetch only embeddings made with the SAME model as the query vector — vectors
  // from different models are not comparable.
  const rows = await prisma.productEmbedding.findMany({
    where: {
      productId: { in: candidates.map((c) => c.id) },
      model: embedded.modelId,
    },
    select: { productId: true, vectorJson: true },
  });
  if (rows.length === 0) return null; // catalogue not embedded yet → fallback

  const vectorById = new Map<string, number[]>();
  for (const r of rows) {
    try {
      const v = JSON.parse(r.vectorJson);
      if (Array.isArray(v) && v.length === embedded.vector.length) {
        vectorById.set(r.productId, v as number[]);
      }
    } catch {
      // corrupt vector — ignore it; the product falls back to the lexical boost alone
    }
  }
  if (vectorById.size === 0) return null;

  const scored = candidates.map((c) => {
    const vec = vectorById.get(c.id);
    const sem = vec ? cosineSimilarity(embedded.vector, vec) : 0;
    return { id: c.id, score: sem + lexicalBoost(c.haystack, qLower, tokens) };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.id);
}

/**
 * The Postgres/pgvector branch of the hybrid ranking (Gap A-2). Lets the database find
 * the nearest vectors via the HNSW cosine index (`embedding <=> $query`) instead
 * of fetching + scoring the whole catalogue in TS. We over-fetch (`limit*4`) on pure
 * cosine distance and THEN add the existing lexical boost on top in TS, so
 * the final ranking uses exactly the same formula (`sem + lexicalBoost`) as the
 * SQLite branch — that parity is what makes the two paths verifiably equal.
 *
 * The `embedding` column + the HNSW index are created outside Prisma (see
 * scripts/pgvector-setup.ts); hence raw SQL here. We never SELECT the
 * vector itself (the pg adapter would return it as a string) — only id + scalar distance.
 */
async function pgRankProducts(
  embedded: { vector: number[]; modelId: string },
  candidates: HybridCandidate[],
  qLower: string,
  tokens: string[],
  limit: number,
): Promise<string[] | null> {
  // A pgvector text literal is just "[v1,v2,…]" → JSON.stringify produces that format.
  const vecLiteral = JSON.stringify(embedded.vector);
  const ids = candidates.map((c) => c.id);
  const k = Math.min(ids.length, Math.max(limit, limit * 4));

  let rows: { productId: string; distance: number }[];
  try {
    rows = await prisma.$queryRaw<{ productId: string; distance: number }[]>`
      SELECT "productId", embedding <=> ${vecLiteral}::vector AS distance
      FROM "ProductEmbedding"
      WHERE "productId" IN (${Prisma.join(ids)})
        AND "model" = ${embedded.modelId}
        AND embedding IS NOT NULL
      ORDER BY embedding <=> ${vecLiteral}::vector
      LIMIT ${k}
    `;
  } catch (err) {
    // Missing extension/column/index, a dimension mismatch etc. → fall back softly
    // to lexical search (same contract as the other null returns).
    console.error(
      "[semantic] pgvector-forespørgsel fejlede — falder til leksikalsk:",
      err,
    );
    return null;
  }
  if (rows.length === 0) return null; // catalogue not embedded yet → fallback

  const haystackById = new Map(candidates.map((c) => [c.id, c.haystack]));
  const scored = rows.map((r) => {
    const sem = 1 - Number(r.distance); // cosine distance → cosine similarity
    const haystack = haystackById.get(r.productId) ?? "";
    return {
      id: r.productId,
      score: sem + lexicalBoost(haystack, qLower, tokens),
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.id);
}
