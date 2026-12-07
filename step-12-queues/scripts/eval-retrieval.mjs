// MEASURES RETRIEVAL with the fixed question set (evals/retrieval.json).
//
//   npm run eval:retrieval                       bge-m3 (the real model), dev branch
//   npm run eval:retrieval -- --embedder test    the test embedder (what CI runs)
//   ... -- --check                               exit 1 if a number is below evals/baseline.json
//   ... -- --sweep                               also print the numbers for other thresholds
//
// It runs the SAME searchPolicy()/findProducts() code the tools run, as the
// connector role (CONNECTOR_DATABASE_URL), inside forTenant(): so row-level
// security is on, exactly as in the Worker. The test companies must be loaded
// first with: npm run embed -- --eval-companies [--embedder test]
//
// Two numbers decide pass or fail:
//   found in top 3   of the questions the policies answer, how many returned
//                    the expected document and line among the (at most three)
//                    passages above the threshold
//   abstentions      of the questions the policies do NOT answer, how many
//                    abstained (returned nothing)
import { readFileSync } from "node:fs";
import { setting } from "./env.mjs";
import { scriptEmbedder } from "./embedder.mjs";
import { forTenant } from "../src/db.ts";
import { findProducts, nearestPassages, POLICY_THRESHOLD } from "../src/retrieval/search.ts";

const argv = process.argv.slice(2);
const set = JSON.parse(readFileSync(new URL("../evals/retrieval.json", import.meta.url), "utf8"));
const baseline = JSON.parse(readFileSync(new URL("../evals/baseline.json", import.meta.url), "utf8"));
const connectionString = setting("CONNECTOR_DATABASE_URL");

const { embedder, close } = await scriptEmbedder(process.argv);
try {
  const threshold = POLICY_THRESHOLD[embedder.model];
  // Embed every question once and keep the three nearest passages with their
  // similarity, so other thresholds can be tried without calling the model again.
  const vectors = await embedder.embed(set.questions.map((q) => q.question));
  const results = [];
  for (const [i, q] of set.questions.entries()) {
    const nearest = await forTenant({ orgId: q.orgId, connectionString }, (sql) => nearestPassages(sql, embedder.model, vectors[i]));
    results.push({ q, nearest });
  }

  const score = (t) => {
    let found = 0, answerable = 0, abstained = 0, offTopic = 0;
    const rows = [];
    for (const { q, nearest } of results) {
      const kept = nearest.filter((p) => p.similarity >= t);
      let ok;
      if (q.expect === "abstain") {
        offTopic++;
        ok = kept.length === 0;
        if (ok) abstained++;
      } else {
        answerable++;
        ok = kept.some((p) => p.document === q.expect.document && p.line === q.expect.line);
        if (ok) found++;
      }
      rows.push({ id: q.id, ok, expect: q.expect === "abstain" ? "abstain" : `${q.expect.document}:${q.expect.line}`, got: kept.map((p) => `${p.document}:${p.line} (${p.similarity})`).join(", ") || `abstained (closest ${nearest[0]?.similarity ?? "-"})` });
    }
    return { found, answerable, abstained, offTopic, top3: found / answerable, abstention: abstained / offTopic, rows };
  };

  const main = score(threshold);
  console.log(`\nModel ${embedder.model}, threshold ${threshold}\n`);
  for (const r of main.rows) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.id.padEnd(3)} expect ${r.expect.padEnd(16)} got ${r.got}`);
  console.log(`\nFound in top 3: ${main.found}/${main.answerable} (${(main.top3 * 100).toFixed(0)}%)`);
  console.log(`Abstentions:    ${main.abstained}/${main.offTopic} (${(main.abstention * 100).toFixed(0)}%)`);

  if (argv.includes("--sweep")) {
    console.log("\nThreshold sweep (found in top 3 / abstentions):");
    for (let t = 0.2; t <= 0.751; t += 0.05) {
      const s = score(Math.round(t * 100) / 100);
      console.log(`  ${t.toFixed(2)}  ${s.found}/${s.answerable}  ${s.abstained}/${s.offTopic}`);
    }
  }

  // Products: by meaning only, then hybrid (meaning + exact code match).
  console.log("\nProducts (find_products):");
  let meaningOnly = 0, hybrid = 0, codeMeaning = 0, codeHybrid = 0, codes = 0;
  for (const p of set.productQuestions) {
    const run = (h) => forTenant({ orgId: p.orgId, connectionString }, (sql) => findProducts(sql, embedder, p.query, { limit: 3, hybrid: h }));
    const a = (await run(false)).map((x) => x.sku);
    const b = (await run(true)).map((x) => x.sku);
    const okA = a.includes(p.expectSku), okB = b.includes(p.expectSku);
    meaningOnly += okA; hybrid += okB;
    if (p.code) { codes++; codeMeaning += okA; codeHybrid += okB; }
    console.log(`  ${p.id}  ${p.expectSku.padEnd(13)} meaning only: ${okA ? "found" : "MISSED"} [${a.join(", ")}]   hybrid: ${okB ? "found" : "MISSED"} [${b.join(", ")}]`);
  }
  console.log(`  meaning only ${meaningOnly}/${set.productQuestions.length} (codes ${codeMeaning}/${codes}), hybrid ${hybrid}/${set.productQuestions.length} (codes ${codeHybrid}/${codes})`);

  if (argv.includes("--check")) {
    const want = baseline[embedder.model];
    if (!want) throw new Error(`evals/baseline.json has no entry for ${embedder.model}.`);
    const problems = [];
    if (main.top3 < want.top3) problems.push(`found in top 3 dropped: ${main.top3.toFixed(2)} < ${want.top3}`);
    if (main.abstention < want.abstention) problems.push(`abstentions dropped: ${main.abstention.toFixed(2)} < ${want.abstention}`);
    if (hybrid / set.productQuestions.length < want.products) problems.push(`products dropped: ${hybrid}/${set.productQuestions.length} < ${want.products}`);
    if (problems.length) {
      console.error(`\nRETRIEVAL GOT WORSE:\n  ${problems.join("\n  ")}`);
      process.exitCode = 1;
    } else {
      console.log(`\nCheck passed against evals/baseline.json (${embedder.model}).`);
    }
  }
} finally {
  await close();
}
