# Step 14 notes: Long-running work with Tasks

**Live MCP server:** https://learn-mcp-step-14.learn-mcp-step-11.workers.dev/mcp

> Like steps 11 to 13, this step runs on my **second free Cloudflare account** (`account_id` is pinned in `wrangler.jsonc`; its workers.dev subdomain is `learn-mcp-step-11`, which is why that name is in the URL), and on the second Neon project **`learn-mcp-2`**: branch `step-14` (live, made from `step-13`) and `step-14-dev` (tests), with the new migration 014 run on both tenant databases of each.

## What I built

Step 13 made the year-end report a Cloudflare Workflow, but the model had to know my own tools (`start_sales_report`, then `get_report_status` again and again). Step 14 puts the **standard MCP Tasks face** on the same Workflow, so a client that supports Tasks starts the job, watches it, answers its question and fetches the result with standard protocol methods:

```
Client with Tasks (spec 2026-07-28, io.modelcontextprotocol/tasks)
  │ tools/call generate_sales_report {year, from_month?, months?}
  ▼
Worker /mcp ── INSERT sales_reports row ── env.SALES_REPORT.create({ id: run id, params })
  │ ◄── AT ONCE: { resultType: "task", taskId: <run id>, status: "working", pollIntervalMs: 3000 }
  │
  │ tasks/get {taskId}      → reads the row + the Workflow instance status
  │      working            "45%: reading orders, page 2 of 3"  (real progress from the steps)
  │      input_required     a report over 12 months: an elicitation FORM that states the size
  │ tasks/update {taskId, inputResponses}  → sends the answer to the waiting Workflow
  │      completed          result = the report (text + structuredContent + TaskStatus widget)
  │      failed / cancelled with a clear reason
  │ tasks/cancel {taskId}   → row marked cancelled, then the Workflow instance is TERMINATED
```

**One task = one Workflow run = one row.** The task id *is* the run id *is* the Workflow instance id (`rep_` + 32 hex characters = 128 random bits, because the Tasks spec treats a task id almost like a password). Nothing about a task is kept in memory: `tasks/get` works it out from the `sales_reports` row in Neon and the instance's status, so any copy of the Worker can answer for any task.

### The task lifecycle (prompt 2)

| Task status | When | From the Workflow / row |
| --- | --- | --- |
| `working` | building | row `running` (counting orders, reading page n of m, adding up, saving) |
| `input_required` | a report over 12 months waits for the starter's yes | row `awaiting_confirmation`, the Workflow is in `step.waitForEvent("report-size-confirmation")` |
| `completed` | the report is saved | row `awaiting_approval` or `published` (or saved and later expired unapproved: a finished task never changes state) |
| `failed` | a step kept failing, or the instance errored | row `failed`, or row `running` but instance `errored`/`terminated` → `error: { code: -32603, message: reason }` |
| `cancelled` | `tasks/cancel`, the user said no, or the user was removed while it waited | row `cancelled` (or `refused` before anything was built) |

`working → input_required → working → completed` is the long-report path; `completed`, `failed` and `cancelled` are final.

### What is new in the code

| File | What |
| --- | --- |
| `src/tasks.ts` | The Tasks extension: declares `io.modelcontextprotocol/tasks` in `server/discover`, the tool `generate_sales_report`, and the three methods `tasks/get`, `tasks/update`, `tasks/cancel`, plus `toTask()` (row → task) |
| `src/sales-report.ts` | A report can now cover a **period** (1 to 36 months from any month, default one calendar year). The first step also **counts** the period's orders, the page steps write "page n of m", and a report over 12 months **asks to confirm the size** first: `ask to confirm the size` → `wait for confirmation (round n)` (1 hour each, up to 24) → `check the confirmation` |
| `db/migrations/014_report_tasks.sql` | `from_month`, `months`, `size_orders`, `pages_done`, and two new statuses `awaiting_confirmation`, `cancelled` |
| `widgets/task-status/` | The **TaskStatus** widget: a progress bar from the real steps, then the finished report (months chart, top products and customers). It follows the run by calling `get_report_status` every 3 seconds, so it works with or without Tasks support |
| `scripts/smoke.mjs` | `--task`, `--task long`, `--task cancel`: talks to the live Worker the way a Tasks client does |

New tool:

| Tool | Annotations | What it does |
| --- | --- | --- |
| `generate_sales_report` | write, not destructive, idempotent | With Tasks: returns a task handle at once. Without Tasks: a normal result with the run id (follow it with `get_report_status`). The same period again returns the run already going |

`start_sales_report`, `get_report_status` and `approve_report` from step 13 stay as the **fallback**. `get_report_status` now also shows progress (percent) and the TaskStatus widget.

### Progress, cancellation and the size question (prompt 4)

- **Progress is real:** the first step counts the period's orders, so every page step knows "page 2 of 3". `tasks/get` puts it in `statusMessage`; the widget draws it as a bar. Nothing is faked with a timer.
- **Cancel stops the work:** `tasks/cancel` first marks the row `cancelled` (guarded by status), then calls `terminate()` on the Workflow instance. Even if terminate failed for a moment, every later step finds the row cancelled and changes nothing. A finished task is left as it is.
- **The size question:** a report over 12 months goes to `input_required` with an elicitation form that states the period and the number of orders ("This sales report covers 2025-07 to 2026-12 (18 months) … 1,234 orders … Build the full report?"). The Workflow waits with `step.waitForEvent`; the client's answer comes through `tasks/update` and is sent to the instance as the event.
- **Who may answer, and authority at run time:** only the user who started the task may answer (`tasks/update` checks it, and the Workflow checks it again). That user's membership is re-checked when the answer arrives, and also after every hour of waiting: a user removed while the task waits gets the task **cancelled** with the reason "the user who started this report was removed from the company while it waited", and nothing is built.
- **The model can't skip the question:** with Tasks, a big report always asks the user through the form, even if the model passes `confirmed: true`. Without Tasks (no form), the fallback is the plain two-call pattern: the first call only states the size, and the model must call again with `confirmed: true` after the user says yes.

## Tenant isolation

- Every `tasks/get`, `tasks/update` and `tasks/cancel` looks the task up **inside the caller's company** (`WHERE org_id = …` plus row-level security). Another company's task id, even the exact one, gets the **same** error as a made-up id: `-32602 "Failed to retrieve task: Task not found"`, so the task's existence doesn't leak. Tested for a dedicated-tier company and a third shared one.
- Inside the company: anyone may read a task, only the starter may answer its question, and the starter or a company admin may cancel it.
- The Workflow's params carry the tenant envelope (company, user, request id) from the verified token, never from tool input. No tool or task method takes a company or user id.

## Client support (from the client matrix, December 2026)

- **Claude:** Anthropic made Tasks generally available in Claude and Claude Code on 24 November 2026 (Pro, Max and Ultra; rolling out to Team and Enterprise). Claude Code needs v2.1.304 or later and protocol 2026-07-28.
  The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 8 Dec 2026) marks Tasks as supported in **Claude (web)** and **Claude Code**, but **not yet in Claude Desktop**. In Claude Desktop the rest of the server still works and the fallback tools do the job.
  **What I saw myself (9 Dec 2026):** claude.ai did not declare Tasks on my account's requests (see "In Claude" below), so support is still rolling out per account.
- **ChatGPT:** the client matrix does **not** mark Tasks as supported in ChatGPT yet. The fallback (`generate_sales_report` answering with a run id, then `get_report_status`, or `start_sales_report`) works there.

## Testing

### Automated (`npm test`)

- `npm test` (Workers runtime): **10 files, 66 tests, all passing.**
- `npm run test:matrix` (real Postgres on the `step-14-dev` branch, every tenant database): **7 files, 200 tests, all passing.** On one run, 5 tests in the step 12 imports file failed only on network errors to Neon (`ETIMEDOUT`, `ENOTFOUND`, `ECONNRESET`). That file was not changed in this step, and it passed 19 of 19 when run again.

New in this step:

- `test/tenancy/tasks.node.test.ts` (real Postgres on `step-14-dev`, fake Workflow engine): the task handle comes back at once and `tasks/get` returns the finished report; real progress mid-run ("5%: counting orders", "10%: reading orders, page 1 of 2"); **another company's task id refused by all three methods exactly like a made-up id**; **cancel terminates the Workflow run** (no orders read afterwards); a member can't cancel someone else's task but an admin can; the size form states the period and order count, only the starter can answer, yes continues and no cancels; **a user removed while the task waits in `input_required` → cancelled**, both when their answer arrives after removal and when there is no answer at all; the fallback without Tasks, the two-call confirmation, and that the model can't skip the question with Tasks.
- `test/tasks.test.ts` (Workers runtime, the real `/mcp` on protocol 2026-07-28): `server/discover` declares the extension, `generate_sales_report` is listed with the widget, unknown task → `-32602`, a client without the Tasks capability → `-32021`, no token → 401, and `terminate()` on a **real** Workflow instance waiting for the confirmation.
- `test/tenancy/report-engine.ts`: the fake engine and test data, now shared by the step 13 and step 14 report tests (it gained confirmation rounds and `terminate()`).

### Live

With `npm run smoke -- --task long` and `--task cancel` against the deployed Worker, speaking 2026-07-28 with the Tasks capability:

- `generate_sales_report` for 18 months returned the task handle at once (`resultType: "task"`, `status: "working"`).
- `tasks/get` went to `input_required` with the form: 299 orders, 2 pages.
- `tasks/update` with "yes" was accepted, and the task went `working` and then `completed` with the report (Rs 4,084,800).
- `tasks/cancel` marked the task `cancelled`, and `wrangler workflows instances describe` shows that Workflow instance as **Terminated**.
- A bug found only live: the SDK moves `inputResponses` out of the `tasks/update` params into `ctx.mcpReq.inputResponses`, so my first handler saw nothing. I fixed it, added a test, and deployed again.

### In Claude (claude.ai web), 9 December 2026

I connected a new custom connector "Stockroom step 14", signed up again, and asked for an 18-month report from July 2025 (`claude-confirm.png`, `claude.png`).

- claude.ai speaks protocol 2026-07-28 (`server/discover`, then `tools/call`), but on `tools/call` it declared only the MCP Apps extension. My log line shows `"asTask": false, "clientExtensions": ["io.modelcontextprotocol/ui"]`. It did **not** declare `io.modelcontextprotocol/tasks`, so my server rightly did not return a task (the spec says never return a task to a client that didn't declare it).
- So Claude got the **fallback**: the first call only stated the size ("298 orders … Nothing has started"), Claude asked me in chat, I said yes, it called again with `confirmed: true`, then followed the run with `get_report_status`, and the TaskStatus widget showed the finished report (298 orders, Rs 4,083,420, months chart, top products and customers).
- A second try (24 months from January 2025, new chat) gave the same result: `clientExtensions` had only `io.modelcontextprotocol/ui`.
- Lesson: support for an extension is decided per client and per account, and the only proof is what the client actually declares on the request. That is why the server logs it, and why the fallback matters.

### In ChatGPT, 9 December 2026

I added the server in ChatGPT with my second email (a new company, "store 5's company") and asked for the 2026 report (`chatgpt.png`, `chatgpt-started.png`).

- ChatGPT also declared only `io.modelcontextprotocol/ui`, no Tasks, so it got the fallback too.
- A 12-month report needs no confirmation, so `generate_sales_report` started the run at once and answered with the run id, "Running, 5%, Starting".
- The TaskStatus widget then followed the run by itself (it calls `get_report_status` every 3 seconds) and showed the finished report: 273 orders, Rs 3,713,875, best month 2026-03, waiting for an admin to approve it. I did not have to ask for the status again.

### Summary

| Client | Declared Tasks? | What happened |
| --- | --- | --- |
| My smoke client (2026-07-28 + Tasks) | yes | task handle, `input_required` form, `tasks/update`, `completed`; `tasks/cancel` terminated the Workflow |
| Claude (claude.ai web) | no (only `ui`) | fallback: two-call size confirmation, then the widget with the report |
| ChatGPT | no (only `ui`) | fallback: run id at once, the widget followed it to the finished report |

The server is ready for Tasks, and every client that doesn't declare it still gets the whole feature through the fallback.

## Resources for this step

| Resource | Name / id |
| --- | --- |
| Worker | `learn-mcp-step-14` (account 2) |
| D1 (sign-in) | `learn-mcp-step-14-auth` `ce796f00-bf7d-4038-8dbe-623f2b858392` |
| KV (cache) | `2ebb01ffca2a4d109c9c3c48dba1000d` |
| Queues | `learn-mcp-step-14-order-imports`, `learn-mcp-step-14-order-imports-dlq` |
| Workflow | `learn-mcp-step-14-sales-report` (binding `SALES_REPORT`) |
| Hyperdrive | `learn-mcp-step-14` `0e52ce08…`, `learn-mcp-step-14-enterprise` `498390af…` (caching off) |
| Neon | project `learn-mcp-2`: branches `step-14` (live) and `step-14-dev` (tests) |
| Secret | its own `BETTER_AUTH_SECRET` |

## Practice questions

(to do)

## Reflection

(to do: three lines in my own words)
