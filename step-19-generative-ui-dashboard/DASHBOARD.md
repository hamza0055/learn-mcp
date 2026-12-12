# Step 19: the intent-driven sales dashboard (design)

Live server: https://learn-mcp-step-19.learn-mcp-step-16.workers.dev/mcp

## The brief

A manager asks in plain language ("how did we do last quarter?") and gets the right screen, filled with live data from the company's own Neon branch, in Claude and in ChatGPT. No menus: the request is the navigation.

## Architecture: approved parts, composed by the model

```
user's question
   │
   ▼
model (Claude / ChatGPT) ── reads tool descriptions + the monthly-sales-review skill
   │  picks ONE of:
   │   • a single-view tool (list_orders, get_sales_summary, open_order_form, generate_sales_report)
   │   • show_sales_dashboard { period, panels: [kpi | chart | table | report | draft] }
   ▼
MCP server (learn-mcp-step-19)
   │  1. Zod checks the layout: only 5 panel types, enums for every data source,
   │     max 6 panels, no HTML, no SQL, no company or user id
   │  2. the tenant comes from the verified token (never from the layout)
   │  3. each panel is fed from the store that holds it:
   │       kpi / chart / most tables ──► Neon (forTenant + row-level security)
   │       table recent_imports     ──► Neon `imports` (written by the Queue consumer, step 12)
   │       report, recent_reports   ──► Neon `sales_reports` (written by the Workflow, step 13)
   │       draft                    ──► the user's UserState Durable Object (step 11)
   ▼
tool result = text summary (every number, for clients without widgets)
            + structuredContent { title, period, layout, panels }
   │
   ▼
ui://stockroom/dashboard.html (React, MCP Apps) draws each panel with the
widget library (widgets/shared/ui.tsx). Period buttons re-run the same layout
through the host and tell the model the new period (updateModelContext).
```

Why "approved parts" and not "open screens" (book lesson 20.10): the model chooses and orders the panels, but every panel is a component we wrote, tested and themed, and every number comes from a fixed query. The model never writes HTML or SQL, so a prompt-injected product name can't add a script or read another company's rows.

## The widget library (`widgets/shared/ui.tsx`)

| Component | Props (all plain data) | Used by |
| --- | --- | --- |
| `KpiCard` | `label, value, format, previous?` | dashboard `kpi` panel, sales chart, report |
| `DataTable` | `columns[{key,label,format}], rows, onRowClick?` | dashboard `table` and `draft` panels, report |
| `BarChart` | `bars[{label,value,projected?}], format` | dashboard `chart` panel (hatched bars = forecast), sales chart, report |
| `ReportView` | `s: ReportSummary` | dashboard `report` panel, task-status widget |
| `Field` | `label, htmlFor, children` | order form |
| `Panel`, `Segmented` | frame and button group | everywhere |

One theme (`stockroom.css`) built only from the host's CSS variables, so the same components look native in Claude and ChatGPT, light or dark. `format` is `"rupees"` or `"count"`: the server sends numbers, the library formats them. All text is rendered by React as text (no `dangerouslySetInnerHTML` anywhere).

## Ten intents mapped to tools, skills and widgets

| # | The user says | Tool (skill) | Widgets on the screen | Data from |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_sales_dashboard` (period `last_quarter`) | KPI cards vs the quarter before, chart by month, top products table | Neon |
| 2 | "Show me last quarter's sales forecast" | `show_sales_dashboard` | KPI cards, chart by month with `forecast_months: 3` (hatched bars) | Neon (trend computed on the server) |
| 3 | "Compare this month with last month" | `show_sales_dashboard` (`this_month`) | KPI cards with the change, chart by product | Neon |
| 4 | "What needs my attention?" | `show_sales_dashboard` | slow movers table, inactive customers table, KPI cards | Neon |
| 5 | "Monthly sales review for November" | `show_sales_dashboard` via the **monthly-sales-review** skill (+ `company-playbook` skill for the target) | KPI cards, chart by product, top customers, slow movers | Neon |
| 6 | "Who should I call this week?" | `show_sales_dashboard` | inactive customers + top customers tables | Neon |
| 7 | "My pending imports and my draft order" | `show_sales_dashboard` | draft panel + recent imports table | Durable Object + Neon `imports` (Queue) |
| 8 | "Our latest report next to this year's sales" | `show_sales_dashboard` | report panel + chart by month | Neon `sales_reports` (Workflow) + Neon |
| 9 | "Show me last month's orders, I want to click into some" | `list_orders` | orders table (click a row → lines, Load more) | Neon |
| 10 | "I want to place an order for Hamid Kiryana" | `open_order_form` | order form (fixed UI) | Neon |
| (+) | "Build the 2026 year-end report" | `generate_sales_report` | task status → report view | Workflow + Neon |

Rules the model gets from the descriptions: a dashboard for open, manager-style questions; a single-view tool for one simple view; the order form stays a **fixed** screen because clerks use it many times a day with the same fields.

## Governance

- **Auth and tenancy:** the company comes only from the token; the layout has no company or user field (tested). Imports are only the caller's own, like `get_import_status`. Row-level security applies to every Neon query.
- **Annotations:** `show_sales_dashboard` is read-only (`readOnlyHint: true`); it can't change data, so hosts may run it without asking. The writes stay behind their own tools (order form → `create_order`, rate-limited; destructive tools need a confirmation from step 16).
- **The model sees what the widget tells it:** the text result carries every number; when the user changes the period in the widget, the widget sends the new period and its KPIs with `updateModelContext`.
- **Small payloads:** totals are computed in the database; at most 6 panels, 24 bars and 20 rows per table.

## Evaluation

`evals/dashboard-prompts.json`: 20 prompts with the expected tool, arguments, panels and widget. `npm run evals -- --set evals/dashboard-prompts.json --seed` runs them against the live server (choice + live through the Claude API's MCP connector). Results in `evals/results/` and `NOTES.md`.
