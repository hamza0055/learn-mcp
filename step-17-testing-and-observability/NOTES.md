# Step 17 notes: Testing and observability

**Live MCP server:** https://learn-mcp-step-17.learn-mcp-step-16.workers.dev/mcp

> Like step 16, this step runs on my **third free Cloudflare account** (its workers.dev subdomain is `learn-mcp-step-16`, so the URL has both names). It has its own D1 (`learn-mcp-step-17-auth`), KV, two Hyperdrive configs (shared tier and the enterprise company), four queues and the `learn-mcp-step-17-sales-report` Workflow. The data is on the Neon project **`learn-mcp-2`**: branch `step-17` (live, made from `step-16`) and `step-17-dev` (tests). The project already had 10 of 10 branches, so I deleted the old `step-13-dev` branch first.

## What I built

| Part | Where |
| --- | --- |
| Structured logs | One `audit_tool_call` JSON line per tool call: `event`, `kind` (read or write), `tool`, `org`, `user`, `requestId`, `result`, `ms`, and `errorType` when a tool throws. Never arguments, emails, tokens or error messages. Field list and filters in [OBSERVABILITY.md](OBSERVABILITY.md) |
| Traces | Workers Logs and traces turned on in `wrangler.jsonc` (100% sampling while I am the only user). Custom spans through `src/observability.ts`: `tool <name>`, `db.transaction`, `db.connect`, `queue.send`, `queue.sendBatch`, `workflow.create`. Spans carry the company and request id, and on failure only the error type |
| Metrics | The Worker's Metrics tab (requests, errors, CPU time) plus counts from the log fields (calls per tool, error rate per tool) |
| Tests in the Workers runtime | Vitest with `@cloudflare/vitest-plugin`; new `test/observability.test.ts` (span attributes, error type only, an audit line for a crashed call, the eval set matches `tools/list`) |
| Evals | `evals/prompts.json` (30 prompts, E01 to E30, each with the expected tool, argument rules and widget) and `npm run evals` (`scripts/evals.mjs`) |
| Architecture as the control | [ARCHITECTURE.md](ARCHITECTURE.md) (rules R1 to R7) and `scripts/check-architecture.sh` |
| CI | `.github/workflows/step-17-tests.yml` at the repo root: a throwaway pgvector Postgres, the migrations, the architecture check, the typecheck, the Worker tests and the Postgres tests. It needs no secrets |

## Testing

On 10 December 2026, on my machine:

- Worker tests (`npx vitest run`): **101 of 101 pass** in 13 files (95 from step 16 plus 6 new).
- Postgres tests (`vitest.matrix.config.ts` against `step-17-dev`): **225 pass**. One file failed first: the secrets guard found a fake `postgres://` string in my own new test, so I changed the string. That is the guard doing its job.
- Typecheck and the architecture check pass.
- CI runs on GitHub Actions on every push. The first three runs failed and run #4 passed. Each failure taught me something:
  1. **Typecheck:** `wrangler types` reads the secret names from `.dev.vars`, which is git-ignored, so CI had no `BETTER_AUTH_SECRET` or `REQUEST_STATE_KEY` on `Env`. CI now borrows `.dev.vars.example` (placeholders only) for the typecheck.
  2. **A real bug:** `test/skills.test.ts` asked for `skill://stockroom/monthly-sales-review/../company-playbook/SKILL.md` and got the company playbook back. The SDK parses skill URIs with `new URL()`, which resolves `..` to another skill. It could only reach the caller's own company's skills, so nothing leaked across tenants, but a URI should never escape its skill. The server now refuses any skill URI with `.` or `..` segments before the SDK sees it (`src/index.ts`). The test passed on my machine but failed in CI, which is exactly why CI matters.
  3. **Two database tests assumed my machine.** The secrets test reads the real secrets from `.dev.vars` to check none is committed; CI has no real secrets, so that one test now skips there (the other secret checks still run). The TRUNCATE test expected the owner role to lack TRUNCATE, which is true on Neon (`neondb_owner`) but not for CI's superuser `postgres`, who ignores privileges; there it now checks only the connector. The trigger that refuses TRUNCATE for everyone is still tested in both places.

## Evals

### Automated run (Claude API, MCP connector)

`npm run evals -- --seed` signs up a throwaway user on the live server, seeds its company, then runs two parts with `claude-opus-5-5`:

1. **Tool choice:** all 30 prompts, with the server's real tool list; nothing runs.
2. **Live:** the 16 read-only prompts through the Claude API's MCP connector against the deployed server, with only the 18 read-only tools allowed, so the eval can't change data.

| Run | Tool choice (30) | Live (16) | Cost | File |
| --- | --- | --- | --- | --- |
| First | 25 pass, 3 acceptable, 2 fail | 16 pass | $1.19 | `evals/results/2026-12-10-10-52-claude-opus-5-5.md` |
| Final | **28 pass, 2 acceptable, 0 fail** | **16 pass** | $1.18 | `evals/results/2026-12-10-11-05-claude-opus-5-5.md` |

What changed between them:

- **E08 and E22 were bugs in my eval file, not in the tools.** E08 asked for "order 42" and expected the number 42, but order ids are strings like `SO-1042`. E22 used `rep_7f3a2c`, which is shorter than the run id pattern allows, so the model correctly left it out. I fixed both prompts.
- **E20 found real overlap.** For "build the year-end sales report for 2025" the model chose the older `start_sales_report` (step 13) instead of `generate_sales_report` (step 14), which does the same and more. I kept the old tool so nothing that calls it breaks, but its title and description now say it is the older tool and send new requests to `generate_sales_report`. In the final run E20 passed.
- A run in between crashed on my connection to the API (`ConnectTimeoutError`), so I added retries for network errors to the script. In that run E09 ("book an order for Hamid Kiryana...") chose `find_products` first to check the names, which is a sensible first step, so I added it to E09's acceptable tools.
- The rest of the tool set: I checked the other pairs that could be confused (`list_orders` vs `list_recent_events` for "what's new", `view_draft` vs `submit_draft`). The model picked correctly or reasonably, so I left them alone.

The Anthropic SDK install (`npm install @anthropic-ai/sdk`) was blocked by my Claude Code permission settings, so the script calls the Messages API with plain `fetch`. My API key stays in the git-ignored `.dev.vars`.

### Manual pass in claude.ai and ChatGPT

10 prompts that show a widget, a form or a confirmation, which the MCP connector can't show. I read which tool ran from the server's own audit log, not from the chat. Details in [evals/manual-pass-results.md](evals/manual-pass-results.md); the full 30-prompt list is in [evals/manual-pass.md](evals/manual-pass.md).

- **claude.ai:** 10 pass of 10.
- **ChatGPT:** 9 pass, 1 acceptable (for "book an order" it opened the order form instead of booking).

## Logs, a trace and metrics

From the Cloudflare dashboard for `learn-mcp-step-17`, for the manual-pass calls:

- `trace.jpg`: the trace of ChatGPT's `generate_sales_report` call (3.59 s, 28 spans): the sign-in checks on D1, the rate limit in the user's Durable Object, then `tool generate_sales_report` with its `db.transaction` and `db.connect` spans.
- `logs.jpg`: one `audit_tool_call` event (ChatGPT's `whoami`), showing the structured fields.
- `metrics.jpg`: 327 requests in 24 hours, 1 error (the `remove_member` call for a member who doesn't exist, prompt 9).

## The architecture check

The rules are in [ARCHITECTURE.md](ARCHITECTURE.md); CI runs the check on every push. To prove it works, I added `import pg from "pg";` to `src/orders.ts` (a tool file) and ran it:

```text
FAIL R1: imports the database driver 'pg' (only src/db.ts may; use forTenant())
     src/orders.ts:1: import pg from "pg";
Architecture check FAILED: 1 crossing(s). See ARCHITECTURE.md. Change the code, or propose a rule change in its own commit.
exit 1
```

Then I undid the edit, checked the file was the same as step 16's again, and the check passed.

## Tenant isolation

- The cross-tenant suite (`test/tenancy/`) runs in CI on every push, against its own Postgres with the real row-level security policies and the connector role without `BYPASSRLS`.
- Every log line and span carries the company (`org`) and request id, so I can filter one company's calls, and none carries another company's data, emails or arguments.
- The eval uses its own throwaway company for each run, and the live part can only call read-only tools.

## Screenshots

- `claude.png` (plus `claude-chart-2.png`, `claude-chart-3.png`): prompt 1 in claude.ai, the sales chart from `get_sales_summary`.
- `chatgpt.png` (plus `chatgpt-2.png` to `chatgpt-4.png`): prompt 1 in ChatGPT.
- `trace.jpg`, `logs.jpg`, `metrics.jpg`: as above.
- `ci.jpg`: the passing CI run on GitHub Actions (run #4, 10 December 2026): architecture check, typecheck, Worker tests, cross-tenant and database tests, all green.

## Practice questions and reflection

Deferred: I will do the practice questions and write my reflection at the end of the bootcamp.
