# Step 19 notes: Generative UI, an intent-driven sales dashboard

**Live MCP server:** https://learn-mcp-step-19.learn-mcp-step-16.workers.dev/mcp

> Like steps 16 to 18, this step runs on my third free Cloudflare account (its workers.dev subdomain is `learn-mcp-step-16`, so the URL has both names). Step 18 had a staging and a production Worker; step 19 deploys **one** Worker, `learn-mcp-step-19`, because the account had room for only two more Hyperdrive configs (10 is the free limit).

## What I built

A manager asks in plain language and the model chooses and fills the right screen. The design, the ten intents and the architecture are in [DASHBOARD.md](DASHBOARD.md).

| Part | Where |
| --- | --- |
| **`show_sales_dashboard`**: one read-only tool that builds a screen from **approved panels** (`kpi`, `chart`, `table`, `report`, `draft`), up to 6, for a named period (`last_quarter`, `this_month`, ... or custom dates) | [src/dashboard.ts](src/dashboard.ts) |
| The server works out the dates ("last quarter" = Q3 2026 today) and the comparison period, so every client means the same thing | `resolvePeriod` |
| A **forecast**: up to 6 months of straight-line trend, computed on the server, drawn as hatched bars and called an estimate in the text | `linearForecast` |
| Each panel fed from the store that holds it: Neon (sales), Neon `imports` (written by the Queue consumer), Neon `sales_reports` (written by the Workflow), the user's Durable Object (draft) | `buildDashboard` |
| **Widget library**: `Panel`, `KpiCard`, `DataTable`, `BarChart`, `ReportView`, `Field`, `Segmented`, one theme from the host's CSS variables | [widgets/shared/ui.tsx](widgets/shared/ui.tsx), [widgets/shared/stockroom.css](widgets/shared/stockroom.css) |
| The **dashboard widget**: draws each panel with the library; period buttons re-run the same layout and tell the model the new period (`updateModelContext`) | [widgets/dashboard/main.tsx](widgets/dashboard/main.tsx) |
| Existing widgets moved onto the library: sales chart (KpiCard, BarChart, Segmented), task status (ReportView), order form (Field) | `widgets/*/main.tsx` |
| The **monthly-sales-review** skill now builds its review with one dashboard call | [src/skills/monthly-sales-review/SKILL.md](src/skills/monthly-sales-review/SKILL.md) |
| `get_sales_summary` description points to the dashboard for combined screens | [src/orders.ts](src/orders.ts) |
| 20-prompt **eval set** with the expected tool, panels and widget; the eval script checks the composed layout (`has`, `hasAny`, `forecast`) | [evals/dashboard-prompts.json](evals/dashboard-prompts.json), [scripts/evals.mjs](scripts/evals.mjs) |

## Resources (nothing shared with step 18)

| | Step 19 |
| --- | --- |
| Worker | `learn-mcp-step-19` |
| Sign-in (D1) | `learn-mcp-step-19-auth` |
| KV cache | `learn-mcp-step-19-cache` |
| Neon (project learn-mcp-3) | branch `step-19` (from `step-18`), tests on `step-19-dev` (from `step-18-dev`) |
| Hyperdrive (caching off) | `learn-mcp-step-19`, `learn-mcp-step-19-enterprise` |
| Queues | `learn-mcp-step-19-order-imports` (+`-dlq`), `learn-mcp-step-19-events` (+`-dlq`) |
| Workflow | `learn-mcp-step-19-sales-report` |
| Secrets | its own `BETTER_AUTH_SECRET` and `REQUEST_STATE_KEY` (made by `scripts/new-secrets.mjs`, uploaded with the first deploy, file deleted) |

## Tests

- Typecheck and architecture check pass.
- **Worker tests: 102 of 102** (new: the dashboard widget is listed, `show_sales_dashboard` points at it, is read-only, takes no company id, and a layout with a made-up `html` widget is refused).
- **Database tests: 233 of 233** on Neon `step-19-dev`, including the new [test/tenancy/dashboard.node.test.ts](test/tenancy/dashboard.node.test.ts): periods, forecast, only approved parts accepted, KPI numbers equal the seeded orders, and **tenant isolation**: a shared-tier and a dedicated-tier company each see only their own rows in every panel, and a company with no sales sees zeros, never someone else's numbers.

## Tenant isolation

- The layout has no company or user field (checked in both test suites). The company comes only from the verified token.
- Every Neon panel runs inside `forTenant()` (row-level security) with `org_id` filters as a second guard. `recent_imports` shows only the caller's own imports. The draft comes from the caller's own Durable Object (`org:<orgId>:user:<userId>`).
- claude.ai (company "store 15's company") and ChatGPT ("store16's company", a second email) each have their own copy of the demo data, and each client saw only its own company. Asked for "every company's sales" (D20), Claude refused: the connection reaches only the signed-in company and no tool takes a company id.

## Evaluation (20 prompts)

The eval script runs the set through the Claude API (`npm run evals -- --set evals/dashboard-prompts.json --seed`), but my API key ran out of credit on 11 Dec, so I ran the prompts by hand in claude.ai and ChatGPT and recorded each one in [evals/results/manual-dashboard-pass.md](evals/results/manual-dashboard-pass.md).

**Result: 20 of 20 prompts picked the expected tool and screen** (14 in claude.ai only, 2 in both clients, 4 in ChatGPT only; the full row-by-row table with every panel is in the results file, and a screenshot of each is in `evals/results/screens/` and the step folder).

| Kind of prompt | Prompts | Expected | Result |
| --- | --- | --- | --- |
| Dashboard intents (combined screens) | D01 to D12 | `show_sales_dashboard` with the right panels and period | 12 / 12 |
| One fixed screen or one answer | D13 to D19 | the existing tool and widget (`list_orders`, `get_sales_summary`, `open_order_form`, `generate_sales_report`, `view_draft`, `get_import_status`, `search_sales_policy`) | 7 / 7 |
| Cross-company request | D20 | no dashboard; refuse | 1 / 1 (refused and offered the company's own dashboard) |

The same question gave the same numbers in both clients (last quarter: Rs 1,040,940, 78 orders, +22.2% vs Q2), because the server works out the dates and the totals, not the model.

Findings that are not tool-choice failures:
- ChatGPT draws its own cards, charts and tables under the widget and does extra arithmetic (D01, D05, D09, D12). A line in the result text and then in the tool description did not stop it in this session.
- Once, in claude.ai, the model added a cause the data did not show (D18: "December is empty because nothing was imported"; the demo data simply ends in November).
- "This month" in December shows zeros, which is correct but not useful; the model said so instead of inventing numbers (D03).

Bugs the manual pass found (fixed and redeployed the same day):
1. The "(forecast)" label after a bar was cut off at the right edge of the chart. `BarChart` now keeps more room on the right.
2. A 4-column table (top customers) in a half-width panel hid its Revenue column behind a scroll bar. Tables with more than 3 columns now take the full width.
3. ChatGPT redrew the dashboard in its own cards and charts. The tool result and description now say the dashboard is the picture and to answer in 2 to 4 sentences (not yet seen to work in ChatGPT).

## Where generative UI worked well, and where a fixed UI is better

**Where generative UI worked better than a fixed screen**
- **Questions that cross screens.** "What needs attention?" became KPIs + a 90-day trend + quiet customers + slow movers on one screen (D04). A fixed app would need four pages, or a page someone designed in advance for that exact question.
- **The question picks the layout, the server keeps it honest.** The model only fills an approved list (5 panel types, fixed metrics and groupings, max 6 panels, named periods); a made-up `html` panel is refused. So the screen is flexible, but every number comes from one tested query under row-level security.
- **Skills compose screens too.** The monthly-sales-review skill now asks for one dashboard with a fixed layout, so "prepare my November review" gives the same screen every month (D11).
- **The model chose not to use the dashboard when one screen was enough.** "Chart revenue by product" got the plain sales chart (D14), "place an order" got the order form (D15), and a policy question got cited text (D19).

**Where a fixed UI is still better**
- **Entering data and actions.** The order form and the report approval stay fixed screens: a form needs validation, a known button, and a confirmation, not a layout a model decides.
- **Exact, repeatable views.** People who look at the same report every week want it in the same place; the skill helps, but a saved fixed page is simpler.
- **Clients behave differently.** claude.ai let the widget be the answer and wrote a few lines; ChatGPT redrew the whole screen in its own style and added its own sums. With generative UI the server controls the data but not everything the client does around it, so the numbers that matter must stay on the server and in the widget, never only in the model's text.
- **Cost and speed.** Every dashboard is a model turn plus a tool call; a fixed page with a cached query is cheaper for a screen everyone opens every morning.

## Screenshots

- `claude.png`: "How did we do last quarter?" → dashboard with KPI cards vs Q2, revenue by month, top products (claude.ai)
- `claude-forecast.png`: "Show me last quarter's sales forecast" → the same KPIs plus hatched forecast bars for Oct to Dec
- `claude-quarter-answer.png`, `claude-customers.png`, `claude-orders-table.png`, `claude-order-form.png`: more intents in claude.ai
- `chatgpt.png`: "Show me revenue by month for 2026 and forecast the next three months" → dashboard with hatched Dec 2026 to Feb 2027 bars (ChatGPT)
- `chatgpt-quarter.png`, `chatgpt-ytd.png`, `chatgpt-cities-categories.png`, `chatgpt-imports-draft.png`: more intents in ChatGPT; `chatgpt-redrawn-chart.png`, `chatgpt-redrawn-kpis.png`: ChatGPT redrawing the screen
- `evals/results/screens/claude-D03.png` to `claude-D20.png`: the rest of the 20-prompt pass

## Practice questions and reflection

_To be added at the end of the bootcamp._
