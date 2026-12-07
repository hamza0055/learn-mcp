# Step 13 notes: Durable jobs with Cloudflare Workflows

**Live MCP server:** https://learn-mcp-step-13.learn-mcp-step-11.workers.dev/mcp

> Like steps 11 and 12, this step runs on my **second free Cloudflare account** (`account_id` is pinned in `wrangler.jsonc`; its workers.dev subdomain is `learn-mcp-step-11`, which is why that name is in the URL). The first Neon project had used all 10 free branches, so this step starts a **second Neon project, `learn-mcp-2`** (the option `docs/costs-and-cleanup.md` gives), instead of deleting a branch an earlier step may still need: branch `step-13` (live) and `step-13-dev` (tests), with every migration from 001 to 013 run from scratch on both tenant databases.

## What I built

Stockroom's year-end report reads a whole year of orders and must wait for a manager's approval before it is published. That can't fit in one tool call, so it runs as a **Cloudflare Workflow** inside the same Worker that serves `/mcp`:

```
Claude / ChatGPT
   │  start_sales_report(year)                    ← answers at once with a run id
   ▼
Worker /mcp ──(1) INSERT sales_reports row (status running)
            ──(2) env.SALES_REPORT.create({ id: run id, params: { envelope, runId, year } })
   ▼
SalesReportWorkflow  (learn-mcp-step-13-sales-report), each line a saved step:
   1. check the starter          re-check in D1: still a member?
   2. read orders page 1..n      250 orders a page, keyset cursor; saves only the page's TOTALS
      (step.sleep "pause before page n", 2 s, between pages)
   3. compute totals             months, top products, top customers
   4. save the report            UPDATE ... status = awaiting_approval
   5. wait for approval          step.waitForEvent("report-approval", timeout 7 days)
   6. publish                    re-check approver is STILL admin and starter STILL member
                                 → published, or refused with a reason
   (timeout → "mark expired";  a step failing every retry → "record the failure", run errors)

get_report_status(run_id)  → current step, error/reason, short summary once saved
approve_report(run_id)     → admins only; sends the "report-approval" event to the run
```

New tools:

| Tool | Annotations | What it does |
| --- | --- | --- |
| `start_sales_report` | write, not destructive, idempotent | Any member. Records the run, starts the Workflow, returns the run id at once. A second call for the same year while one is running returns that run instead of a duplicate |
| `get_report_status` | read only | The step it is on, or awaiting approval / published / refused / expired / failed with the reason, and once saved a short summary (orders, revenue, average, best month, the 12 months, top 5 products and customers). Only the caller's company; with no id, its 5 latest |
| `approve_report` | write, not destructive, idempotent | Admins only. Checks the run is in the caller's company and waiting, then sends the approval event (the approver is the verified caller, never a name from the model) |

New table (migration `013_sales_reports.sql`, on both tenant databases of `step-13` and `step-13-dev`): `sales_reports`, one row per run, keyed by `(org_id, run_id)`, with `status`, `current_step`, `reason`, the finished `report` (JSON) and `approved_by`. Row-level security is forced, like every business table.

### Workflows in plain words (prompt 2)

- **Durable execution:** the job is split into named steps. When a step finishes, Cloudflare saves its result. If the Worker crashes or I redeploy, the run starts again from the top, but every finished step just hands back its saved result instead of running again, so the job continues where it stopped.
- **`step.do(name, config, fn)`:** one saved step. If `fn` throws, the engine retries it (here up to 3 more times, 10 s, 20 s, 40 s apart, 2 minutes per try).
- **Retries mean a step can run twice**, so each step must be idempotent.
- **`step.sleep`:** pause the run for a while; a sleeping run uses no CPU and costs nothing.
- **`step.waitForEvent`:** pause until something outside sends an event (here the admin's approval) or a timeout passes.
- **Only step results are saved.** Code between steps runs again on every replay, so it only decides what to do next from saved results; all reading and writing of Neon is inside steps.

### Why each step is safe to run twice (prompt 3)

| Step | Why a second run changes nothing |
| --- | --- |
| check the starter | Reads only; its one write is an `UPDATE ... WHERE status = 'running'` of the progress text |
| read orders page n | Keyset paging (`order_id > cursor`, ordered, `LIMIT 250`): the same cursor always gives the same orders, and it only reads |
| compute totals | Pure arithmetic on saved pages; ties sorted by name, so the order of pages doesn't matter |
| save the report | `UPDATE` of this run's one row `WHERE status = 'running'`: the second run finds it already `awaiting_approval` and updates nothing. There is never a second copy |
| publish | `UPDATE ... WHERE status = 'awaiting_approval'`: published once; a retry sees `published` and returns the same answer |
| mark expired / record the failure | `UPDATE ... WHERE status IN ('running', 'awaiting_approval')` |

### What happens while it waits (prompt 5)

After "save the report" the instance reaches `step.waitForEvent` and **sleeps**: it is not running in any Worker, uses no CPU and isn't billed for duration; Cloudflare keeps its saved steps. When `approve_report` calls `instance.sendEvent({ type: "report-approval", payload })`, the engine wakes the run, replays it (all finished steps come from storage) and runs the publish step. If no approval comes within 7 days, `waitForEvent` throws, and the run marks the report `expired`.

## Tenant isolation

- The run's params carry the **tenant envelope** (`orgId`, `userId`, `requestId`) built by `envelopeOf(ctx)` from the verified token; the tools take no company or user id.
- Every step's query runs through `forTenant()` for the envelope's company, through the step 7 tenant router (the dedicated-tier company's report is read from and saved to its own database), so row-level security applies.
- `get_report_status` and `approve_report` only find runs **in the caller's company** (`WHERE org_id = ...` and RLS). Another company's run id, even guessed exactly, gives "No report ... was found in your company" and no event is sent.
- A forged envelope (a user who didn't start that run) is refused at the first step before any order is read.
- **Authority at run time:** the publish step looks both people up again in D1 right before publishing. Approver demoted or removed, or starter removed → `refused` with a clear reason, not published.

## Testing

### Automated (`npm test`)

`npm run typecheck` passes. **62 Workers-runtime tests** pass (3 new in `test/report-workflow.test.ts`; `test/user-state.test.ts` now also checks `start_sales_report` and `approve_report` are covered by the write-tool rate limit) and **186 Node/Postgres tests** pass, **15 of them new** in `test/tenancy/reports.node.test.ts`.

`test/report-workflow.test.ts` runs the **real Workflow class on the real (local) Workflows engine** with `introspectWorkflowInstance`, mocking the steps that need Postgres:
- a page step **fails twice and is retried** by the engine, the run waits for the approval event and completes as published
- no approval in time → `expired`
- a step failing every try → the failure is recorded and the run ends `errored`

`test/tenancy/reports.node.test.ts` runs the Workflow body against real Postgres on `step-13-dev` (a shared company and a dedicated one), with a fake engine that saves step results by name so it can **replay** a run:
- the whole job: run id at once, the envelope in the params, 2 pages read (260 orders), only that year's orders counted, a member's approval refused, an admin's approval → published
- same year started twice → the run already going, no second job
- **tenant isolation:** another company (dedicated tier, and a third shared one) can't see or approve the run; RLS hides the row even without a WHERE and refuses a forged insert; a forged envelope is refused before reading
- **approver demoted between approval and publish → refused, not published**; approver removed, starter removed → refused
- a step failing twice is retried; failing every time → `failed` with the step name and "Start a new report", no raw error text
- **a crash halfway, then a replay:** the finished steps (including both page reads) do not run again, and the report is saved once
- save and publish run twice → still one row, published once

### Live

Smoke test against the deployed Worker (`node scripts/smoke.mjs <url> --seed --report 2026`, a throwaway user and company on branch `step-13`): `start_sales_report` answered at once with a run id; 3 seconds later `get_report_status` said **built and saved, waiting for approval: 274 orders, revenue Rs 3,715,255, best month 2026-03, top product Basmati Rice 5kg, top customer Lahore Traders**; `approve_report` sent the approval and the next status said **published**.

Then each client, with its own account and its own company (both seeded with the demo sales), was asked to "start the 2026 year-end sales report, keep checking its status until it is waiting for approval and show me the summary", then to "approve that report, then check again until it is published".

| Client | Company | Result | Screenshots |
| --- | --- | --- | --- |
| Claude (claude.ai) | `ZFy8Edg2...` (admin, shared tier) | `start_sales_report` then `get_report_status`: waiting for approval, **273 orders, Rs 3,713,875, average Rs 13,603.94, best month March 2026, top product Basmati Rice 5kg, top customer Lahore Traders**. It asked before approving; after "approve" it called `approve_report` and confirmed **published** with the same figures | `claude.png`, `claude-approve.png`, `claude-whoami.png` |
| ChatGPT | `ibz2f2y4...` (admin, shared tier, a different account) | Same run: waiting for approval with the same totals, a monthly revenue chart, top 5 products and customers; then approved and **published** (`rep_e76ed98e...`) | `chatgpt.png`, `chatgpt-approve.png`, `chatgpt-whoami.png` |
| ChatGPT, cross-company | `ibz2f2y4...` asking for Claude's company's run `rep_ef0fb5da...` | **"No report with this ID was found in your company."** | `chatgpt-other-company.png` |

The database agrees: each company has one `sales_reports` row for 2026, `published`, with `approved_by` = that company's own admin, and neither can see the other's. (After the Claude test I added the top 5 products and customers to the status text, because Claude noticed it only saw the top one; ChatGPT's test ran on that version.)

### Watching runs in the Cloudflare dashboard

Cloudflare dashboard (account 2) → **Compute (Workers)** → **Workflows** → `learn-mcp-step-13-sales-report`. Each run is listed by its run id (`rep_...`), with its status (Running, Waiting, Complete, Errored). Opening one shows every step in order with its result, how many attempts it took, and the sleep and the wait for the approval event. From the command line: `npx wrangler workflows instances list learn-mcp-step-13-sales-report` and `npx wrangler workflows instances describe learn-mcp-step-13-sales-report <run id>`.

### How to see a failed step being retried

- **In tests (repeatable):** `test/report-workflow.test.ts` makes "read orders page 1" throw twice with `mockStepError(..., 2)`; the engine retries and the run completes. `npx vitest run test/report-workflow.test.ts`.
- **Live (by hand):** start a report, then within a second or two suspend the `step-13` branch's compute in the Neon console (or pause it) so the page step can't connect; in the dashboard the step shows failed attempts and retries 10, 20, 40 s apart; resume the compute and the next retry succeeds. If it stays down past the last retry, `get_report_status` reports the failed step and says to start a new report.

## Limits and pricing (Workers Free plan)

Workflows is included in the Workers free plan. The limits that matter here (see the [limits](https://developers.cloudflare.com/workflows/reference/limits/) and [pricing](https://developers.cloudflare.com/workflows/reference/pricing/) pages): a step's saved result can be at most 1 MiB (why a page step saves totals, not orders), there is a cap on steps per instance (a 2026 report is about 6 steps; `MAX_PAGES` = 250 keeps even a huge year well inside it), a cap on instances running at once, and CPU time per step. A run that sleeps or waits for an event uses no CPU, so waiting days for approval costs nothing. Runs and their saved state are kept for a limited time after they finish, which is why the report itself is saved in Neon, not only in the Workflow.

## Resources for this step

| Resource | Name / id |
| --- | --- |
| Worker | `learn-mcp-step-13` (account 2) |
| Workflow | `learn-mcp-step-13-sales-report` (binding `SALES_REPORT`, class `SalesReportWorkflow`) |
| D1 (sign-in only) | `learn-mcp-step-13-auth` (`9c3f1489-1408-4c07-a17b-bef7cf7efd99`) |
| KV (settings cache) | `83198f01400c461ea3ad02566574a435` |
| Hyperdrive | `learn-mcp-step-13` (`f03fc608...`), `learn-mcp-step-13-enterprise` (`7e04fc33...`), caching off |
| Queues | `learn-mcp-step-13-order-imports`, `learn-mcp-step-13-order-imports-dlq` |
| Neon | new project `learn-mcp-2`: branches `step-13` (live) and `step-13-dev` (tests). The first project is untouched, so steps 05 to 12 keep working |

## Practice questions

(To do at the end of the bootcamp.)

## Reflection

(To do at the end of the bootcamp.)
