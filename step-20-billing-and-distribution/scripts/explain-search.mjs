// Shows HOW Postgres runs search_sales_policy's query, with EXPLAIN ANALYZE,
// as the connector role and one company (row-level security on), exactly as
// the Worker runs it:
//
//   npm run explain                        an eval company on the dev branch
//   npm run explain -- <orgId>
//
// It runs the plan twice: as the planner chooses, and with other scans
// switched off (to show the HNSW index CAN be used, and what it costs).
// Then it prints the table sizes, for the cost estimate in NOTES.md.
import pg from "pg";
import { setting } from "./env.mjs";
import { testVector } from "../src/retrieval/embedder.ts";

const orgId = process.argv[2] ?? "eval-company-standard";
const vector = `[${testVector("Can I give a discount to a new customer?").join(",")}]`;
const query = `
  SELECT document_id, line, 1 - (embedding <=> $1::vector) AS similarity
  FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 3`;

const c = new pg.Client({ connectionString: setting("CONNECTOR_DATABASE_URL") });
await c.connect();
try {
  for (const [label, extra] of [["As the planner chooses", ""], ["With sequential and bitmap scans switched off", "SET LOCAL enable_seqscan = off; SET LOCAL enable_bitmapscan = off"]]) {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    if (extra) await c.query(extra);
    const { rows } = await c.query(`EXPLAIN (ANALYZE, COSTS OFF, TIMING ON) ${query}`, [vector]);
    await c.query("ROLLBACK");
    console.log(`\n${label}:`);
    // The 1,024 numbers of the question vector are shortened for reading.
    for (const r of rows) console.log("  " + r["QUERY PLAN"].replace(/'\[[^\]]*\]'/g, "'[...1024 numbers...]'"));
  }
} finally {
  await c.end();
}

const owner = new pg.Client({ connectionString: setting("DATABASE_URL") });
await owner.connect();
try {
  const { rows } = await owner.query(`
    SELECT count(*)::int AS passages,
           pg_size_pretty(pg_total_relation_size('policy_passages')) AS table_total,
           pg_size_pretty(pg_relation_size('policy_passages_embedding_hnsw')) AS hnsw_index,
           round(avg(pg_column_size(embedding))) AS bytes_per_vector
    FROM policy_passages`);
  console.log("\nSizes (all companies on this database):", rows[0]);
} finally {
  await owner.end();
}
