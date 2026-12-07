// SEARCH BY MEANING, inside one company.
//
// Every function here takes `sql`, the query function forTenant() hands out
// (src/db.ts). That means it ALWAYS runs inside the transaction where the
// company is set, and Postgres row-level security (migration 008) shows it
// only that company's passages and products. On purpose there is NO
// "WHERE org_id = ..." in the search queries: the company comes only from the
// verified token, through forTenant, and the cross-company test proves RLS
// alone keeps companies apart. WRITES do name org_id: a new row must say
// whose it is (WITH CHECK refuses any other company), and `npm run embed`
// runs as the owner role, which skips RLS, so its DELETE and UPDATE must be
// limited to one company by hand.
//
// Imports are type-only or end in .ts, so the Node.js scripts (embed, eval)
// can load this same file: the eval measures exactly the code the tool runs.
import type { Sql } from "../db";
import { BGE_M3, TEST_MODEL, toVectorLiteral, type Embedder } from "./embedder.ts";
import { embeddingText, splitPolicy } from "./split.ts";

// ---------------------------------------------------------------------------
// THE THRESHOLD: the lowest similarity (1 - cosine distance) we accept.
// Below it the search ABSTAINS: it returns no passage at all, because the
// closest rule is still not about the question, and a wrong rule shown with
// confidence is worse than "the policies don't cover this".
// Each model has its own scale, so each has its own threshold, chosen with
// the question set (evals/retrieval.json, `npm run eval:retrieval`).
// See NOTES.md for the numbers behind each choice.
// ---------------------------------------------------------------------------
export const POLICY_THRESHOLD: Record<string, number> = {
  [BGE_M3]: 0.53,
  [TEST_MODEL]: 0.25,
};
export const PRODUCT_THRESHOLD: Record<string, number> = {
  [BGE_M3]: 0.45,
  [TEST_MODEL]: 0.2,
};

export const TOP_K = 3;

export type PolicyHit = { document: string; title: string; line: number; text: string; similarity: number };
export type PolicySearchResult =
  | { abstained: false; passages: PolicyHit[] }
  | { abstained: true; passages: []; closestSimilarity: number | null };

const round = (n: number) => Math.round(n * 1000) / 1000;

/** The nearest passages to an already-embedded question, before the threshold. */
export async function nearestPassages(sql: Sql, model: string, vector: number[], k = TOP_K): Promise<PolicyHit[]> {
  const literal = toVectorLiteral(vector);
  // <=> is cosine distance: 0 = same direction, 2 = opposite. We show
  // similarity = 1 - distance, so bigger is closer (1 = identical meaning).
  // ORDER BY the distance itself (not the similarity) so a vector index on
  // (embedding vector_cosine_ops) can be used when the table is large.
  const rows = await sql`
    SELECT p.document_id, d.title, p.line, p.content,
           1 - (p.embedding <=> ${literal}::vector) AS similarity
    FROM policy_passages p
    JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
    WHERE p.model = ${model}
    ORDER BY p.embedding <=> ${literal}::vector
    LIMIT ${k}`;
  return rows.map((r) => ({
    document: String(r.document_id),
    title: String(r.title),
    line: Number(r.line),
    text: String(r.content),
    similarity: round(Number(r.similarity)),
  }));
}

/** search_sales_policy: up to three cited passages, or an abstain. */
export async function searchPolicy(sql: Sql, embedder: Embedder, question: string, threshold = POLICY_THRESHOLD[embedder.model]): Promise<PolicySearchResult> {
  if (threshold === undefined) throw new Error(`No policy threshold is set for model ${embedder.model}.`);
  const [vector] = await embedder.embed([question]);
  const nearest = await nearestPassages(sql, embedder.model, vector);
  const kept = nearest.filter((p) => p.similarity >= threshold);
  if (kept.length === 0) return { abstained: true, passages: [], closestSimilarity: nearest[0]?.similarity ?? null };
  return { abstained: false, passages: kept };
}

// ---------------------------------------------------------------------------
// Products by meaning (their one-sentence description), plus search by WORDS
// for product codes. Embeddings turn "SR-TEA-950" into fuzzy meaning and can
// rank the right product low; an exact code match can't miss. The question
// set decided whether this hybrid earns its place: see NOTES.md.
// ---------------------------------------------------------------------------
export type ProductHit = { productId: number; name: string; sku: string | null; description: string | null; price: number; similarity: number | null; matchedBy: "code" | "meaning" };

const CODE = /\b[A-Z]{2,}(?:-[A-Z0-9]+)+\b/gi;

export async function findProducts(
  sql: Sql,
  embedder: Embedder,
  query: string,
  { limit = 3, threshold = PRODUCT_THRESHOLD[embedder.model], hybrid = true }: { limit?: number; threshold?: number; hybrid?: boolean } = {},
): Promise<ProductHit[]> {
  if (threshold === undefined) throw new Error(`No product threshold is set for model ${embedder.model}.`);
  const hits: ProductHit[] = [];
  if (hybrid) {
    // Search by words: any code-shaped token in the query, compared exactly
    // (case-insensitive) with products.sku.
    const codes = [...new Set((query.match(CODE) ?? []).map((c) => c.toUpperCase()))];
    if (codes.length) {
      const rows = await sql`
        SELECT product_id, name, sku, description, price FROM products
        WHERE upper(sku) = ANY(${codes}::text[]) ORDER BY name LIMIT ${limit}`;
      for (const r of rows) hits.push({ ...productOf(r), similarity: null, matchedBy: "code" });
    }
  }
  const [vector] = await embedder.embed([query]);
  const literal = toVectorLiteral(vector);
  // The model name is not stored per product, so the query embedder must be
  // the one `npm run embed` used (the Worker and the script both use bge-m3;
  // tests load products with the test embedder into test companies only).
  const rows = await sql`
    SELECT product_id, name, sku, description, price,
           1 - (description_embedding <=> ${literal}::vector) AS similarity
    FROM products
    WHERE description_embedding IS NOT NULL
    ORDER BY description_embedding <=> ${literal}::vector
    LIMIT ${limit}`;
  for (const r of rows) {
    const similarity = round(Number(r.similarity));
    if (similarity < threshold) continue;
    if (hits.some((h) => h.productId === Number(r.product_id))) continue;
    hits.push({ ...productOf(r), similarity, matchedBy: "meaning" });
  }
  return hits.slice(0, limit);
}

function productOf(r: Record<string, unknown>) {
  return {
    productId: Number(r.product_id),
    name: String(r.name),
    sku: r.sku == null ? null : String(r.sku),
    description: r.description == null ? null : String(r.description),
    price: Number(r.price),
  };
}

// ---------------------------------------------------------------------------
// Loading documents and product embeddings (npm run embed, add_policy_document).
// ---------------------------------------------------------------------------

/**
 * Split, embed and store one document for the company set on `sql`'s
 * transaction, REPLACING any previous version (its old passages are deleted
 * and the new ones inserted in the same transaction, so a search never sees
 * half of each). Embed BEFORE calling this when you can (embedFirst below):
 * a slow model call should not hold a database transaction open.
 */
export async function storeDocument(
  sql: Sql,
  orgId: string,
  doc: { documentId: string; title: string; passages: { line: number; content: string }[] },
  embedded: { model: string; vectors: number[][] },
  updatedBy: string,
): Promise<{ version: number; passages: number }> {
  const [saved] = await sql`
    INSERT INTO policy_documents (org_id, document_id, title, updated_by)
    VALUES (${orgId}, ${doc.documentId}, ${doc.title}, ${updatedBy})
    ON CONFLICT (org_id, document_id) DO UPDATE
      SET title = EXCLUDED.title, version = policy_documents.version + 1,
          updated_at = now(), updated_by = EXCLUDED.updated_by
    RETURNING version`;
  await sql`DELETE FROM policy_passages WHERE org_id = ${orgId} AND document_id = ${doc.documentId}`;
  for (const [i, p] of doc.passages.entries()) {
    await sql`
      INSERT INTO policy_passages (org_id, document_id, line, content, model, embedding)
      VALUES (${orgId}, ${doc.documentId}, ${p.line}, ${p.content}, ${embedded.model}, ${toVectorLiteral(embedded.vectors[i])}::vector)`;
  }
  return { version: Number(saved.version), passages: doc.passages.length };
}

/** Split and embed a document (no database). */
export async function prepareDocument(embedder: Embedder, documentId: string, text: string, fallbackTitle = documentId) {
  const { title, passages } = splitPolicy(text, fallbackTitle);
  const vectors = await embedder.embed(passages.map((p) => embeddingText(title, p.content)));
  return { doc: { documentId, title, passages }, embedded: { model: embedder.model, vectors } };
}

/** Embed every product description of the company set on `sql`. */
export async function embedProducts(sql: Sql, orgId: string, embedder: Embedder): Promise<number> {
  const rows = await sql`SELECT product_id, name, description FROM products WHERE org_id = ${orgId} AND description IS NOT NULL ORDER BY product_id`;
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(rows.map((r) => `${r.name}: ${r.description}`));
  for (const [i, r] of rows.entries()) {
    await sql`UPDATE products SET description_embedding = ${toVectorLiteral(vectors[i])}::vector WHERE org_id = ${orgId} AND product_id = ${r.product_id}`;
  }
  return rows.length;
}
