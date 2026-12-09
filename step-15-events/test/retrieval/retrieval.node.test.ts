// SEARCH BY MEANING against REAL Postgres + pgvector (dev branch, or the
// Postgres service in CI), with the deterministic test embedder.
//
// The most important test here: one company's search NEVER returns another
// company's passage, even when the question is that other company's rule
// word for word (so its passage would be the nearest one by far if the
// company filter were missing). Row-level security is the only thing in the
// way, which is the point: the search query has no WHERE org_id at all.
//
// Runs in Node.js (vitest.matrix.config.ts) as part of `npm test`.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantCtx } from "../../src/db";
import { checkVectors, DIMENSIONS, testEmbedder, toVectorLiteral, BGE_M3 } from "../../src/retrieval/embedder";
import { splitPolicy } from "../../src/retrieval/split";
import { embedProducts, findProducts, prepareDocument, searchPolicy, storeDocument } from "../../src/retrieval/search";
import { setting } from "../../scripts/env.mjs";

const run = randomBytes(4).toString("hex");
const A = `retrieval_a_${run}`; // shared database
const B = `retrieval_b_${run}`; // shared database
const R = `retrieval_r_${run}`; // the dedicated database (stockroom_enterprise)

const withDb = (url: string, db: string) => Object.assign(new URL(url), { pathname: `/${db}` }).href;
const OWNER = setting("DATABASE_URL");
const CONNECTOR = setting("CONNECTOR_DATABASE_URL");
const dedicated = process.env.SKIP_DEDICATED !== "1"; // CI has only the shared database
const OWNER_R = withDb(OWNER, "stockroom_enterprise");
const CONNECTOR_R = withDb(CONNECTOR, "stockroom_enterprise");

const embedder = testEmbedder();
const as = (orgId: string, connectionString = CONNECTOR): TenantCtx => ({ orgId, connectionString });

const A_DISCOUNTS = "# Discount policy\n\n1. New customers get at most 10% off their first order.\n2. Cooking oil is never discounted.";
const B_DISCOUNTS = "# Discount policy\n\n1. Zebra-striped customers get exactly 37% off every purple invoice.\n2. Bulk orders of 500 units get 3% extra.";
const R_DISCOUNTS = "# Discount policy\n\n1. Enterprise stores get 20% off seasonal stock.";

async function load(orgId: string, documentId: string, text: string, owner = OWNER) {
  const p = await prepareDocument(embedder, documentId, text);
  // Loaded as the OWNER, like npm run embed (the owner skips RLS, so the
  // writes in storeDocument name the company themselves).
  return forTenant({ orgId, connectionString: owner }, (sql) => storeDocument(sql, orgId, p.doc, p.embedded, "test"));
}

beforeAll(async () => {
  await load(A, "discounts", A_DISCOUNTS);
  await load(B, "discounts", B_DISCOUNTS);
  if (dedicated) await load(R, "discounts", R_DISCOUNTS, OWNER_R);
});

afterAll(async () => {
  for (const [url, orgs] of [[OWNER, [A, B]], ...(dedicated ? [[OWNER_R, [R]]] : [])] as [string, string[]][]) {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DELETE FROM policy_documents WHERE org_id = ANY($1)", [orgs]);
    await c.query("DELETE FROM products WHERE org_id = ANY($1)", [orgs]);
    await c.query("DELETE FROM categories WHERE org_id = ANY($1)", [orgs]);
    await c.end();
  }
});

describe("tenant isolation for passages and embeddings", () => {
  it("a company's search never returns another company's passage, even asked word for word", async () => {
    // B's rule, word for word, asked by A: A must get only A's passages or abstain.
    const asA = await forTenant(as(A), (sql) => searchPolicy(sql, embedder, "Zebra-striped customers get exactly 37% off every purple invoice.", 0));
    expect(asA.passages.length).toBeGreaterThan(0);
    for (const p of asA.passages) expect(p.text).not.toContain("Zebra");
    // And B, asking the same, finds its own rule first (so the test is real).
    const asB = await forTenant(as(B), (sql) => searchPolicy(sql, embedder, "Zebra-striped customers get exactly 37% off every purple invoice."));
    expect(asB.abstained).toBe(false);
    expect(asB.passages[0]).toMatchObject({ document: "discounts", line: 3 });
    expect(asB.passages[0].similarity).toBeGreaterThan(0.85); // not 1: the stored vector also embeds the title
  });

  it("each company gets its OWN rule for the same question", async () => {
    const q = "How much discount can a new customer get?";
    const a = await forTenant(as(A), (sql) => searchPolicy(sql, embedder, q));
    expect(a.abstained).toBe(false);
    expect(a.passages[0].text).toContain("10%");
    const b = await forTenant(as(B), (sql) => searchPolicy(sql, embedder, q, 0));
    for (const p of b.passages) expect(p.text).not.toContain("10%");
  });

  it("with no company set, the connector sees no passages at all", async () => {
    const c = new pg.Client({ connectionString: CONNECTOR });
    await c.connect();
    try {
      const { rows } = await c.query("SELECT count(*)::int AS n FROM policy_passages");
      expect(rows[0].n).toBe(0);
    } finally {
      await c.end();
    }
  });

  it("WITH CHECK: a company can't write a passage into another company", async () => {
    const vector = toVectorLiteral((await embedder.embed(["x"]))[0]);
    await expect(
      forTenant(as(A), (sql) => sql`INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES (${B}, 'sneaky', 'x', 'test')`),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      forTenant(as(A), (sql) => sql`INSERT INTO policy_passages (org_id, document_id, line, content, model, embedding) VALUES (${B}, 'discounts', 99, 'x', 'test-hash-v1', ${vector}::vector)`),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("replacing a document as one company leaves the other's document untouched", async () => {
    const p = await prepareDocument(embedder, "discounts", "# Discount policy\n\n1. No discounts at all this month.");
    const saved = await forTenant(as(A), (sql) => storeDocument(sql, A, p.doc, p.embedded, "test"));
    expect(saved).toMatchObject({ version: 2, passages: 1 });
    const b = await forTenant(as(B), (sql) => searchPolicy(sql, embedder, "Bulk orders of 500 units get 3% extra."));
    expect(b.passages[0]).toMatchObject({ document: "discounts", line: 4 });
    await load(A, "discounts", A_DISCOUNTS); // put A back for the other tests
  });

  it.runIf(dedicated)("the dedicated company's passages live only in its own database", async () => {
    const own = await forTenant(as(R, CONNECTOR_R), (sql) => searchPolicy(sql, embedder, "Enterprise stores get 20% off seasonal stock."));
    expect(own.passages[0]).toMatchObject({ document: "discounts", line: 3 });
    // The same company id on the SHARED database finds nothing: not stored there.
    const misrouted = await forTenant(as(R), (sql) => searchPolicy(sql, embedder, "Enterprise stores get 20% off seasonal stock.", 0));
    expect(misrouted.passages).toEqual([]);
  });

  it("products by meaning and by code stay inside the company", async () => {
    const owner = new pg.Client({ connectionString: OWNER });
    await owner.connect();
    try {
      for (const org of [A, B]) {
        await owner.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Household')", [org]);
      }
      await owner.query(
        "INSERT INTO products (org_id, product_id, name, category_id, price, description, sku) VALUES ($1, 1, 'Cool Box', 1, 3200, 'An insulated box that keeps vaccines and milk cold.', 'SR-COOL-25L')",
        [A],
      );
      await owner.query(
        "INSERT INTO products (org_id, product_id, name, category_id, price, description, sku) VALUES ($1, 1, 'Secret Freezer', 1, 99000, 'A freezer that keeps vaccines frozen.', 'SR-FRZ-1')",
        [B],
      );
    } finally {
      await owner.end();
    }
    await forTenant({ orgId: A, connectionString: OWNER }, (sql) => embedProducts(sql, A, embedder));
    await forTenant({ orgId: B, connectionString: OWNER }, (sql) => embedProducts(sql, B, embedder));
    const byMeaning = await forTenant(as(A), (sql) => findProducts(sql, embedder, "keep vaccines cold", { limit: 5, threshold: 0 }));
    expect(byMeaning.map((p) => p.sku)).toEqual(["SR-COOL-25L"]);
    const byCode = await forTenant(as(A), (sql) => findProducts(sql, embedder, "do we sell SR-FRZ-1?", { limit: 5, threshold: 0 }));
    expect(byCode.map((p) => p.sku)).not.toContain("SR-FRZ-1");
  });
});

describe("embedding and splitting rules", () => {
  it("fails loudly unless every vector has 1,024 numbers", () => {
    expect(() => checkVectors([new Array(768).fill(0)], 1, BGE_M3)).toThrow(/768 numbers/);
    expect(() => checkVectors([], 1, BGE_M3)).toThrow(/0 vectors for 1 texts/);
    expect(checkVectors([new Array(DIMENSIONS).fill(0.1)], 1, BGE_M3)).toHaveLength(1);
  });

  it("the database refuses a vector of the wrong size", async () => {
    await expect(
      forTenant({ orgId: A, connectionString: OWNER }, (sql) => sql`SELECT ${toVectorLiteral(new Array(768).fill(0))}::vector(1024)`),
    ).rejects.toMatchObject({ code: "22000" });
  });

  it("the test embedder is deterministic", async () => {
    const [x] = await embedder.embed(["Unopened items can be returned within 14 days."]);
    const [y] = await embedder.embed(["Unopened items can be returned within 14 days."]);
    expect(x).toEqual(y);
  });

  it("one passage per rule, with the document's own line numbers", () => {
    const doc = splitPolicy("# Returns policy\n\n1. First rule.\n\n2) Second rule.\n- Third rule.", "returns");
    expect(doc.title).toBe("Returns policy");
    expect(doc.passages).toEqual([
      { line: 3, content: "First rule." },
      { line: 5, content: "Second rule." },
      { line: 6, content: "Third rule." },
    ]);
  });
});
