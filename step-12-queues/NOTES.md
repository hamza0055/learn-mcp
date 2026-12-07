# Step 12 notes: Background work with Queues

**Live MCP server:** https://learn-mcp-step-12.learn-mcp-step-11.workers.dev/mcp

> Like step 11, this step runs on my **second free Cloudflare account** (`account_id` is pinned in `wrangler.jsonc`). The account's workers.dev subdomain is `learn-mcp-step-11`, which is why that name also appears in this step's URL. Neon is the same project: branch `step-12`, made from `step-11`, and `step-12-dev` for local tests.

## What I built

Stockroom's customers arrive with years of orders in a CSV file. Inserting thousands of rows in one tool call would time out and leave a half-finished import, so the work goes through a **Cloudflare Queue**:

```
Claude / ChatGPT
   │  bulk_import_orders(csv)            ← answers in about a second
   ▼
Worker /mcp  ──(1) INSERT imports row (Neon)──►  imports
   │         ──(2) sendBatch: 50 rows per message, each in the tenant envelope
   ▼
learn-mcp-step-12-order-imports  (queue)
   │  up to 5 messages per batch, max 2 consumers at once
   ▼
Worker queue()  → re-check user in D1 → save rows through the tenant router (RLS)
   │  throws (database asleep)  → retry after 10 s, 20 s, 40 s
   ▼  after 3 retries
learn-mcp-step-12-order-imports-dlq  → queue() again: rows marked failed, import finishes

get_import_status(import_id)  → rows done, rows failed + reasons, finished?
```

New tools:

| Tool | Annotations | What it does |
| --- | --- | --- |
| `bulk_import_orders` | write, not destructive, not idempotent | Admins only. Checks the header (`order_date,customer,product,quantity`) and limits (100,000 characters, 1,000 rows), records the import in Neon, queues batches of 50 rows, returns an import id at once |
| `get_import_status` | read only | Rows done, rows failed with the first 10 reasons, whether it finished; only the caller's own imports. With no id, the caller's 5 latest imports |

New table pair (migration `012_order_imports.sql`, applied to both tenant databases on `step-12` and `step-12-dev`): `imports` (one row per import: who started it, total rows, `queued` / `finished` / `refused` / `failed`, reason) and `import_rows` (one row per CSV line handled: `done` with its order id, or `failed` with a reason). Both have `org_id` in the key and forced row-level security, like every business table.

### Queues in plain words (prompt 2)

- **Producer:** whoever puts a message on the queue. Here, the `bulk_import_orders` tool (`env.ORDER_IMPORTS.sendBatch`).
- **Consumer:** whoever takes messages off and does the work. Here, the `queue()` handler in `src/index.ts`, in the same Worker that serves `/mcp`.
- **Batching:** the consumer gets several messages in one call (`max_batch_size: 5`, or whatever arrived within `max_batch_timeout: 5` seconds), so fewer database round trips.
- **At-least-once delivery:** every message is delivered, but sometimes **twice** (for example if the consumer crashed after writing but before acknowledging). So every write must be safe to repeat.
- **Retries:** if the handler calls `message.retry()` (here: when it throws because the database is unreachable), the message comes back later. I wait 10 s, 20 s, then 40 s to give a sleeping Neon time to wake up.
- **Dead-letter queue (DLQ):** after `max_retries: 3` the message is moved to `learn-mcp-step-12-order-imports-dlq` instead of being lost. The DLQ has its own consumer that marks those rows failed, so the import still finishes. (A DLQ with no consumer keeps messages for 4 days, then deletes them.)

### The message shape

```json
{ "v": 1,
  "envelope": { "orgId": "<from the token>", "userId": "<from the token>", "requestId": "..." },
  "importId": "imp_3f9a...", "batch": 2,
  "rows": [ { "row": 52, "order_date": "2026-10-01", "customer": "City Mart", "product": "Cooking Oil 1L", "quantity": "12" } ] }
```

`row` is the line number in the CSV (the header is line 1), so a failure says exactly which line of the user's spreadsheet to fix.

### How the consumer stays idempotent

Each CSV row is recorded in `import_rows` under the key **(company, import id, row number)**, in the **same transaction** as the order it becomes. A second delivery of the same batch first reads which rows are already recorded and skips them. Two deliveries at the same moment take turns on the same Postgres advisory lock that `create_order` uses for order numbers, so the second one sees the first one's rows. The test "the same batch delivered twice (even at the same moment)" proves the order count doesn't change.

### Which errors retry and which don't

| Error | What happens | Why |
| --- | --- | --- |
| Bad row (invalid date, future date, bad quantity, unknown customer or product, wrong number of fields) | Recorded in `import_rows` as failed with a reason; message acked | Retrying can't fix the file; the user can |
| User removed, or no longer an admin | Import marked `refused` with a reason; message acked; later batches skipped | Authority at run time: the right is gone |
| Message for an import that isn't in the envelope's company, or a different user | Dropped (acked), logged | Never write across companies |
| Malformed message | Dropped (acked), logged | A retry would fail the same way |
| Database asleep / unreachable, Hyperdrive error | Handler throws → `retry()` with back-off → DLQ after 3 | A later try may work |

## Tenant isolation

- Every message carries the **tenant envelope** (`orgId`, `userId`, `requestId`) built by `envelopeOf(ctx)` from the verified token, never from the CSV. The CSV has no company column, and a header with one is refused.
- The consumer reads the import **inside the envelope's company** (row-level security). A message whose envelope names another company finds nothing and is dropped, so an import can't write into another company.
- Before writing each batch, the consumer calls `recheckEnvelope` (D1 membership, right now). Removed or demoted → `refused`, nothing written. Writes go through the step 7 tenant router, so the dedicated-tier company's rows go to its own database.
- `get_import_status` shows only imports the signed-in user started, in their own company.
- Customer and product names in the CSV are looked up only inside the company, so another company's names simply fail.
- Imported text is **data**: it is stored and shown, never followed as instructions, and admin tools still check the caller's role on the server.

## Testing

### Automated (`npm test`)

`npm run typecheck` passes. `npm test`: **59 Workers-runtime tests + 171 Node/Postgres tests pass** (19 of them new in `imports.node.test.ts`; `test/user-state.test.ts` now also checks that `bulk_import_orders` is covered by the step 11 write-tool rate limit).

`test/tenancy/imports.node.test.ts` (Node, real Postgres on `step-12-dev`, both the shared and the dedicated company) fakes the queue so it can deliver messages twice, remove or demote the user between batches, forge envelopes and dead-letter a batch:

- CSV reading: quotes, CRLF, wrong header, a `company` column, empty file, more than 1,000 rows
- a member can't start an import
- good rows saved, bad rows recorded with reasons, import finished
- **duplicate delivery** (twice at once, and again later) → order count unchanged
- **user removed mid-import** → batch 2 refused, batch 3 skipped, only batch 1's orders exist
- **admin demoted mid-import** → refused, nothing written
- DLQ marks the dead batch's rows failed and the import finishes (and a repeated DLQ delivery is harmless)
- cross-tenant: forged envelope (other company, other user) dropped; other company's product names fail; status shows only your own imports

### Live

Smoke test against the deployed Worker (`node scripts/smoke.mjs <url> --seed --import`, a throwaway user and company on branch `step-12`): `bulk_import_orders` answered at once with an import id, and about 9 seconds later `get_import_status` said **finished: 7 of 12 rows saved as orders, 5 failed**, each with its reason (row 6 invalid date, row 8 unknown customer, row 9 unknown product, row 10 bad quantity, row 12 future date).

Both clients were given the same 12-row CSV (the one in `samples/`) in one message, with "import it in the background, then keep checking until it finishes and show me which rows failed and why". Each client used its own account and its own company, both seeded with the demo data.

| Client | Company | Result | Screenshots |
| --- | --- | --- | --- |
| Claude (claude.ai) | `LXzZk3O2...` (admin, shared tier) | Called `bulk_import_orders`, then `get_import_status` until finished: **7 saved, 5 failed**, a table of lines 6, 8, 9, 10, 12 with each reason. It also warned not to send the whole file again (that would import the 7 rows twice) and offered to re-import only the fixed lines | `claude.png`, `claude-whoami.png` |
| ChatGPT | `RSfjaHxe...` (admin, shared tier, a different account) | Same: import id, **7 saved, 5 failed, 12 total**, each failed CSV row with its reason, "Finished. No rows remain pending." | `chatgpt.png`, `chatgpt-whoami.png` |

The database agrees for both: each company has one import, `finished`, 7 `done` and 5 `failed` rows in `import_rows`, and neither company can see the other's import.

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context; that is why there is a 100,000-character, 1,000-row limit with a clear error. When clients support MCP's File Uploads extension, `bulk_import_orders` would change to:

1. A first call returns an upload target: a pre-signed URL for Cloudflare R2, under a key like `org:<orgId>:imports:<importId>.csv`, valid for a few minutes and only for that key.
2. The client uploads the file straight to R2 over HTTPS; the bytes never pass through the model.
3. The tool (or an R2 event notification) reads the file from R2 in the Worker, streams it line by line, and queues the same 50-row messages. The size limit could then go up to many megabytes, and the consumer would not change at all.

## Queue or Workflow?

A **Queue** fits this job because the rows are many independent pieces: any batch can run in any order, on any copy of the Worker, and fail without affecting the others. A **Workflow** (step 13) fits one job with ordered steps, waits and one status, for example "import, then recalculate the monthly summary, then wait for a manager's approval, then email the report".

## Resources for this step

| Resource | Name / id |
| --- | --- |
| Worker | `learn-mcp-step-12` (account 2) |
| D1 (sign-in only) | `learn-mcp-step-12-auth` (`791d0cbe-3936-48ed-b135-6ef548c45ca7`) |
| KV (settings cache) | `e4024622348b4c8da2c561824b5819d4` |
| Hyperdrive | `learn-mcp-step-12` (`1daccd62...`), `learn-mcp-step-12-enterprise` (`f11e8f49...`), caching off |
| Queues | `learn-mcp-step-12-order-imports`, `learn-mcp-step-12-order-imports-dlq` |
| Neon branches | `step-12` (live), `step-12-dev` (tests). Deleted with my OK to make room: `step-10-dev`, `step-11-dev` |

Sample file for testing: [`samples/orders-import-sample.csv`](samples/orders-import-sample.csv) (12 rows, 5 of them deliberately wrong).

## Practice questions

(To do at the end of the bootcamp.)

## Reflection

(To do at the end of the bootcamp.)
