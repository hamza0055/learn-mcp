// Loads a company's sales policies for search by meaning: splits each document
// in db/policies/<set>/ into one passage per rule, embeds every passage, and
// stores it (replacing the previous version). Then embeds the company's
// product descriptions for find_products.
//
//   npm run embed -- <orgId> --policies standard
//   npm run embed -- <orgId> --policies premium --tenant-db enterprise
//   npm run embed -- --eval-companies [--embedder test]
//       the two test companies of evals/retrieval.json (dev branch only):
//       copies the demo catalogue into them, then loads their policies.
//
// Database: DATABASE_URL (the OWNER role) from the environment or .dev.vars,
// so on the production branch run it with $env:DATABASE_URL set first.
// The owner role skips row-level security, so every write here names the
// company explicitly (see src/retrieval/search.ts).
// Embedder: bge-m3 on Workers AI by default; see scripts/embedder.mjs.
import { readFileSync, readdirSync } from "node:fs";
import { setting, hostOf } from "./env.mjs";
import { TENANT_DATABASES, withDatabase } from "./tenant-databases.mjs";
import { scriptEmbedder } from "./embedder.mjs";
import { forTenant } from "../src/db.ts";
import { embedProducts, prepareDocument, storeDocument } from "../src/retrieval/search.ts";

const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const evalSet = JSON.parse(readFileSync(new URL("../evals/retrieval.json", import.meta.url), "utf8"));

let jobs;
if (argv.includes("--eval-companies")) {
  jobs = evalSet.companies.map((c) => ({ orgId: c.orgId, policies: c.policies, tenantDb: "shared", copyCatalogue: true }));
} else {
  const orgId = argv[0];
  const policies = opt("--policies");
  if (!orgId || orgId.startsWith("--") || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || !policies) {
    console.error("Usage: npm run embed -- <orgId> --policies standard|premium [--tenant-db enterprise] [--embedder test]");
    process.exit(1);
  }
  jobs = [{ orgId, policies, tenantDb: opt("--tenant-db") ?? "shared", copyCatalogue: false }];
}

const { embedder, close } = await scriptEmbedder(process.argv);
try {
  for (const job of jobs) {
    const tenantDb = TENANT_DATABASES.find((t) => t.name === job.tenantDb);
    if (!tenantDb) throw new Error(`Unknown tenant database "${job.tenantDb}".`);
    const url = withDatabase(setting("DATABASE_URL"), tenantDb.database);
    const dir = new URL(`../db/policies/${job.policies}/`, import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    if (files.length === 0) throw new Error(`No policy documents in db/policies/${job.policies}/`);
    console.log(`Company ${job.orgId}: policies "${job.policies}" -> ${hostOf(url)}${new URL(url).pathname}`);

    // Embed first (no transaction open while the model works) ...
    const prepared = [];
    for (const file of files) {
      prepared.push(await prepareDocument(embedder, file.replace(/\.md$/, ""), readFileSync(new URL(file, dir), "utf8")));
    }
    // ... then store everything for this company in ONE transaction.
    await forTenant({ orgId: job.orgId, connectionString: url }, async (sql) => {
      if (job.copyCatalogue) {
        // Test companies get the demo catalogue (no customers or orders).
        await sql`INSERT INTO categories (org_id, category_id, name) SELECT ${job.orgId}, category_id, name FROM categories WHERE org_id = 'demo' ON CONFLICT DO NOTHING`;
        await sql`INSERT INTO products (org_id, product_id, name, category_id, price, description, sku)
                  SELECT ${job.orgId}, product_id, name, category_id, price, description, sku FROM products WHERE org_id = 'demo' ON CONFLICT DO NOTHING`;
      }
      // A company seeded before migration 008 has no Cool Box and no
      // descriptions yet: bring its catalogue up to the demo's.
      await sql`INSERT INTO products (org_id, product_id, name, category_id, price, description, sku)
                SELECT ${job.orgId}, d.product_id, d.name, c.category_id, d.price, d.description, d.sku
                FROM products d
                JOIN categories dc ON dc.org_id = d.org_id AND dc.category_id = d.category_id
                JOIN categories c  ON c.org_id = ${job.orgId} AND c.name = dc.name
                WHERE d.org_id = 'demo' ON CONFLICT DO NOTHING`;
      for (const p of prepared) {
        const saved = await storeDocument(sql, job.orgId, p.doc, p.embedded, "npm run embed");
        console.log(`  ${p.doc.documentId}: ${saved.passages} passages (version ${saved.version}, ${embedder.model})`);
      }
      const products = await embedProducts(sql, job.orgId, embedder);
      console.log(`  products: ${products} descriptions embedded`);
    });
  }
  console.log("Done.");
} finally {
  await close();
}
