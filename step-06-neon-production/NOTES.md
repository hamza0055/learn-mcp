# Step 06 notes: production data tools on Neon

**Live MCP server:** https://learn-mcp-step-06.hamza0055.workers.dev/mcp

## What this step adds

| Piece | Where | What it does |
| --- | --- | --- |
| Hyperdrive | `wrangler.jsonc` (`HYPERDRIVE`) | A connection pool in front of the Neon branch `step-06`. Query caching is **off**. |
| `pg` driver | `src/db.ts` | The Worker talks to Postgres over TCP through Hyperdrive (step 05 used Neon's HTTP driver). |
| `forTenant(ctx, fn)` | `src/db.ts` | The only way to the database: opens a transaction, sets `app.tenant_id` to the company from the verified token with `set_config(..., $1, true)`, runs the tool's queries, commits. |
| Two roles | `db/migrations/005_connector_role.sql` | `neondb_owner` runs migrations from my machine. `mcp_connector` is the only role the Worker uses: read/write business rows, no schema changes, no TRUNCATE, no BYPASSRLS. |
| Row-level security | `db/migrations/006_row_level_security.sql` | ENABLE + FORCE on all five business tables, one policy per table for `mcp_connector` with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`. |
| New tools | `src/orders.ts` | `list_orders` (filters + cursor paging), `get_order`, `get_sales_summary` (by month, product or customer), `create_order` (one transaction). |
| Data matrix | `test/matrix/matrix.test.ts` | 86 checks acting as one company against every table and tool, on the real dev branch. |

Neon branches: `step-06` (production, from `step-05`) and `step-06-dev` (from `step-06`, used locally and by the tests).

## Why the pieces are there

- **Pooling.** Without Hyperdrive every request opens a new TCP + TLS connection to Singapore and logs in, which costs several round trips. Hyperdrive keeps warm connections next to the database, so a request only borrows one. Because a pooled connection is reused by the next request, the company is set with `set_config(..., true)`, which lasts only until COMMIT. A session-wide `SET` could leak one company's id into another company's request.
- **Caching off.** Hyperdrive's cache keys on the SQL text and parameters. Our queries are filtered by row-level security using `app.tenant_id`, which is *not* part of the query text, so a cache could hand company B the rows it stored for company A (book lesson 19.9).
- **Two roles.** Row-level security does not apply to roles with BYPASSRLS, and Neon's owner role has it. So the Worker never uses the owner; it logs in as `mcp_connector`, which can't change the schema or turn RLS off.
- **No company set = nothing.** `current_setting('app.tenant_id', true)` returns NULL or `''` when nothing is set, and the policies compare `org_id` to it, so a forgotten `forTenant` returns zero rows instead of everybody's rows. A `CHECK (org_id <> '')` makes sure `''` can never be a real company.

## Gaps from lesson 19.10, and how they are closed

- **Same "not found" for missing and someone else's.** `get_order` and `create_order` return one wording either way, and the matrix compares the two answers character by character.
- **SECURITY DEFINER functions, unsafe views, materialized views.** None exist that the connector can reach; `EXECUTE` on new functions is revoked from PUBLIC by default; the matrix checks the catalog on every run.
- **TRUNCATE.** The connector never had it; it is revoked from the owner too, and a `BEFORE TRUNCATE` trigger refuses it for everyone (row-level security doesn't cover TRUNCATE).
- **Rows out of logs and errors.** A database error is logged as its Postgres code only (for example `23505`), never the message or detail, which can quote row values. The model gets a generic "nothing was changed" message. Input mistakes get a specific, fixable message instead.

## The data matrix and the three planted bugs

`npm test` runs the Workers tests (10) and then the matrix (86) against `step-06-dev`. Each run creates two throwaway companies, A (the demo data plus secret rows) and B (one row per table), acts as B, and deletes both at the end. It checks every tool twice (as `mcp_connector`, and as the owner so our own `WHERE org_id = ...` guards are tested without RLS), raw reads and writes on every table, and the database settings.

I planted three bugs, one at a time; the matrix caught each one, and I removed it again:

| Planted bug | What caught it |
| --- | --- |
| 1. `list_orders` with `WHERE true` instead of the company filter | 2 failures: "list_orders pages through only B's orders" and "list_orders filters can't reach A's rows", in owner mode (RLS was still hiding the leak in connector mode, which is exactly why both layers are tested) |
| 2. `orders` policies split per command, with the INSERT policy `WITH CHECK (true)` (`scripts/_plant2.mjs`) | 2 failures: "as B, can't INSERT a row for A > orders" and "every policy that lets the connector write has a WITH CHECK" |
| 3. `list_orders` running its query outside `forTenant` | 1 failure: "list_orders pages through only B's orders" (with no company set it saw nothing, not even B's own order) |

A first try at bug 2 used an INSERT policy with no WITH CHECK at all; Postgres then refused *every* insert (fails closed), which the matrix also caught through `create_order`. One matrix run right after restoring the policy failed with connection errors and passed on the next three runs; I treat it as a one-off connection blip, not a bug.

Known limit: the Workers test runtime can't load the `pg` package from this folder, so `test/orders.test.ts` covers the tool list and input errors only. Database calls through the real Worker are checked with `node scripts/smoke.mjs` against `wrangler dev` and against the live URL.

## How I know requests go through Hyperdrive

1. After calling a tool on the live server, Neon shows the connector's connections coming from Hyperdrive:
   `SELECT usename, application_name FROM pg_stat_activity WHERE usename = 'mcp_connector';` returned `mcp_connector | Cloudflare Hyperdrive`.
2. Cloudflare dashboard: **Storage & Databases > Hyperdrive > learn-mcp-step-06 > Metrics** shows the queries.
3. The Worker has no database password at all; its only route to Neon is the `HYPERDRIVE` binding.

## Prompts to try in Claude and ChatGPT

1. "Show me my latest 5 orders." then "Show me the next page."
2. "List Hamid Kiryana's orders in October 2026."
3. "Give me a sales summary by product for 2026."
4. "What were sales by month this year?"
5. "Create an order for City Mart: 3 Basmati Rice 5kg and 2 Sugar 1kg." (it should confirm first, then show the new order number and the prices it copied)

Screenshots (4 Dec 2026, live server):

- `claude.png`: my latest 5 orders; `claude-next-page.png`: the next page (orders 6 to 10, through the cursor)
- `claude-create-order.png`: SO-1296 for City Mart, prices copied from the products table
- `chatgpt.png`: latest 5 orders in ChatGPT, with SO-1296 from Claude on top (same company, same database)
- `chatgpt-confirm-order.png`: ChatGPT asked for confirmation before calling create_order; `chatgpt-create-order.png`: SO-1297 for Karachi Foods

Checked in the database afterwards: SO-1296 and SO-1297 each exist once, in my company.

## Reflection

<!-- In my own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
