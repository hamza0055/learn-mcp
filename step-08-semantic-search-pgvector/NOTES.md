# Step 08 notes: search by meaning with pgvector

**Live MCP server:** https://learn-mcp-step-08.hamza0055.workers.dev/mcp

**Project defence video:** _to be recorded at the end (placeholder)_

## What I built

The step 7 multi-tenant sales server, now answering questions from each company's own policy documents:

| Tool | Who | What it does |
| --- | --- | --- |
| `search_sales_policy` | everyone, read only | Embeds the question with bge-m3, finds the 3 nearest policy passages **of the signed-in company only**, returns each with document, line and similarity. Below the threshold it returns `abstained: true` and tells the model to say the policies don't cover it. |
| `find_products` | everyone, read only | Finds products by meaning from their one-sentence description, plus an exact match on product codes (hybrid search, kept because the question set showed it helps). |
| `add_policy_document` | admins only | Splits a document into one passage per rule, embeds it through the Worker's `AI` binding, and replaces the old version in one transaction. Members get 403; too-large documents get a clear error. |

Pieces:

- `db/migrations/008_policy_search.sql`: `CREATE EXTENSION vector`, `policy_documents` and `policy_passages` (`org_id` in every key, `embedding vector(1024)`), `products.description`, `sku`, `description_embedding`, a new sample product (Insulated Cool Box 25L). Row-level security FORCED with USING and WITH CHECK, exactly like step 6.
- `db/migrations/009_vector_indexes.sql`: HNSW indexes (`vector_cosine_ops`).
- `db/policies/standard/` and `db/policies/premium/`: discounts, returns, credit terms as numbered rules. New-customer discount: **10%** (standard) vs **15%** (premium).
- `src/retrieval/embedder.ts` (bge-m3 + a deterministic test embedder, fails loudly unless every vector has 1,024 numbers), `split.ts` (one passage per rule, with the document's own line number), `search.ts` (search, threshold, hybrid product search, store/replace).
- `npm run embed` loads policies and product embeddings for a company; `npm run eval:retrieval` measures; `npm run explain` shows the query plan.
- `.github/workflows/step-08-retrieval.yml`: CI with a throwaway Postgres + pgvector and the test embedder.

## Why the question and the passages use the same model

An embedding model draws its own "map" of meaning. bge-m3 puts "discount" at one place on its map; another model (even one that also makes 1,024 numbers) puts it somewhere else on a different map. Comparing a question from one map with passages from another is like comparing a Karachi street address with a Lahore one: the numbers look similar but mean nothing together. So every stored vector records its `model`, and the search only compares passages with the same model name.

## Tenant isolation

- Passages and embeddings live in the same Neon database under the same rules as orders: `org_id` in every key, RLS forced, the connector role has no `BYPASSRLS`, the company is set per transaction by `forTenant()` from the verified token.
- The search query has **no** `WHERE org_id`: only RLS keeps companies apart, so the test proves RLS itself.
- The dedicated-tier company's passages live in its own database (`stockroom_enterprise`), reached only through the tenant router.
- `npm run embed` runs as the owner (which skips RLS), so every write it does names the company explicitly.
- Test: `test/retrieval/retrieval.node.test.ts` "a company's search never returns another company's passage, even asked word for word": company A asks company B's rule word for word and must never see it, while B finds it first. Also: no company set → 0 passages; writing a passage into another company → error 42501; the dedicated company's passages are not in the shared database.
- **Planted bug, caught:** running the same tests as a role that bypasses RLS (the owner) fails 6 of the 11 tests, including the word-for-word one.

## Retrieval measurement (evals/retrieval.json)

Twelve questions, six per company (five answered, one off-topic), asked in a user's own words, against two test companies on the dev branch.

| Embedder | Threshold | Found in top 3 | Correct abstentions | Products (hybrid) |
| --- | --- | --- | --- | --- |
| bge-m3 (real model, my machine) | **0.53** | **10/10** | **2/2** | 6/6 |
| test-hash-v1 (CI) | 0.25 | 7/10 | 2/2 | 6/6 |

**Choosing the threshold (bge-m3 sweep):**

| Threshold | 0.45 | 0.50 | 0.55 | 0.60 | 0.65 | 0.70 |
| --- | --- | --- | --- | --- | --- | --- |
| Found in top 3 | 10/10 | 10/10 | 10/10 | 9/10 | 7/10 | 3/10 |
| Abstentions | 1/2 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 |

The off-topic questions came as close as 0.497 ("What time does the warehouse open on Sundays?"), and the weakest right answer was 0.565 ("Can we knock something off the price of cooking oil?"). I chose **0.53**, between the two. With only twelve questions the gap is small, so new questions should be added before trusting it more.

The test embedder only matches shared words, not meaning, so it scores lower (7/10). CI uses it to catch changes in splitting, line numbers, the threshold logic and RLS without a network or a Cloudflare login. `evals/baseline.json` holds the lowest allowed numbers for both; `--check` fails if any drops.

**Search by words beside search by meaning (product codes):** with meaning only, 2 of 3 code questions found the product (`SR-HALD-200` was missed); with an exact code match added, 3/3. So hybrid search stays in `find_products`. Policies have no codes, so they stay meaning-only.

## Index, EXPLAIN and cost

`npm run explain` (dev branch, 33 passages in the table, 18 for one company):

- As the planner chooses: `Seq Scan on policy_passages`, filter `org_id = current_setting('app.tenant_id')`, then a top-N sort. **0.3 ms.**
- Even with sequential and bitmap scans off, Postgres picks the primary key (`org_id` first) and sorts the company's 18 rows exactly, not HNSW: narrowing to one company first is cheaper than walking the HNSW graph of everyone's vectors.
- HNSW starts to matter when one company has tens of thousands of passages. Then also set `hnsw.iterative_scan = relaxed_order` (pgvector 0.8), because RLS filters after the index: the index could return 40 near candidates that all belong to other companies.

Cost per 1,000 passages:

- **Storage:** each vector is about 4,100 bytes, so about 4 MB of vectors per 1,000 passages, plus the text and roughly the same again for an HNSW index (about 8 to 9 MB in all). Neon's free plan has 0.5 GB per project.
- **Workers AI:** bge-m3 costs 1,075 neurons per million input tokens ($0.012 per million). A rule is about 30 tokens, so 1,000 passages is about 30,000 tokens, about 32 neurons, about $0.0004. The free allowance is 10,000 neurons a day, about 9 million tokens a day. Each search embeds one question (about 15 tokens).

## Testing

- `npm test`: 36 Workers-runtime tests + 138 Node tests against real Neon (including 11 new retrieval tests). All pass.
- `npm run eval:retrieval -- --check` passes for both embedders.
- Live smoke (`node scripts/smoke.mjs <live URL> --seed --embed standard`): cited answer (discounts, line 3, 0.714), abstain on the warehouse question, Cool Box by meaning, Turmeric by code `SR-HALD-200`. (It leaves one throwaway smoke user in the step 08 sign-in database.)

### Claude and ChatGPT (5 Dec 2026)

Two companies, signed up separately: company A in Claude (shared tier, "standard" policies, new-customer limit 10%) and company B in ChatGPT (dedicated tier, its own database `stockroom_enterprise`, "premium" policies, limit 15%).

| Client | Question | Result | Screenshot |
| --- | --- | --- | --- |
| Claude (A) | Can I give 15% off to a shop ordering for the first time? | "No", 10% at most, cites **discounts, line 3** (also credit-terms line 3, discounts line 4) | `claude.png` |
| Claude (A) | What time does our warehouse open on Sundays? | Abstained: the policies don't say, ask your manager | `claude-abstain.png` |
| Claude (A) | Do we sell anything for keeping vaccines cold? | Insulated Cool Box 25L (SR-COOL-25L), Rs 3,200, by meaning | `claude-find-products.png` |
| Claude (A) | What is the price of SR-HALD-200? | Turmeric 200g, Rs 240, by exact code | `claude-product-code.png` |
| ChatGPT (B) | The same 15% question | "Yes", up to 15%, source **Discount Policy, line 3**: B's own rule, not A's | `chatgpt.png` |
| ChatGPT (B) | Do we offer free delivery to Lahore? | Abstained: no documented rule, confirm with your manager | `chatgpt-abstain.png` |
| ChatGPT (B) | whoami | Admin, dedicated database | `chatgpt-whoami.png` |

The same question asked by each company got each company's own rule.

## Practice questions

_To do at the end._

## Reflection

_To write at the end, in my own words._
