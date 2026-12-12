# Billing: plans, units and the cost sums

Step 20 charges each **company** (tenant) for what the server does for it, counted in **units**. This page explains the numbers in `src/plans.ts`, so they can be checked and changed on purpose.

## What we charge for, and what we don't

The customer already pays for their own Claude or ChatGPT subscription, so we never charge for the model or the chat. We charge for what costs **us** money on every call:

- a Worker request and its CPU time (Cloudflare),
- the queries it runs through Hyperdrive on Neon (compute time on the branch),
- for some tools, Workers AI embeddings (`bge-m3`), a queue job or a Workflow run.

## Units per tool

| Tool | Units | Why |
| --- | --- | --- |
| `whoami`, `get_my_plan`, `upgrade_plan` | 0 | Never blocked, so a company at its limit can still see why and fix it |
| Most tools (orders, drafts, settings, members...) | 1 | One request, a few small queries |
| `search_sales_policy`, `find_products`, `answer_business_question` | 3 | Adds a Workers AI embedding and a vector search |
| `show_sales_dashboard` | 5 | Up to six panels, each with its own queries |
| `add_policy_document` | 20 | Embeds every passage of the document |
| `bulk_import_orders` | 50 | A queue job that writes many rows (Pro and Team only) |
| `start_sales_report`, `generate_sales_report` | 500 | A Workflow that reads up to 250 pages (Pro and Team only) |

A call that would use 5% or more of the month's limit asks the user first (form elicitation, or the two-call `confirmation_token` fallback).

## Plans

| Plan | Price | Units a month | Imports and reports |
| --- | --- | --- | --- |
| Free | $0 | 300 | No |
| Pro | $29 / month | 10,000 | Yes |
| Team | $99 / month | 50,000 | Yes |

Usage resets on the 1st of each month (UTC). The owner can set a per-company override for a demo or a reviewer account (`npm run billing:limit`); it never changes the plan, which only Stripe's webhook does.

## The cost sums (estimates, not measured bills)

These are **assumptions** for planning, not numbers from a real invoice. Check them against the current price pages before charging real customers:
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), [Neon pricing](https://neon.com/pricing), [Stripe pricing](https://stripe.com/pricing).

1. **One ordinary call (1 unit).** One Worker request plus a few milliseconds of CPU is a tiny fraction of a cent on Workers Paid. The larger share is Neon compute time kept awake by the queries. I budget a **ceiling of $0.0004 per unit**, which is generous for a 1-unit call and covers the heavy tools, which are priced in proportion (a 500-unit report gets a $0.20 budget for reading up to 250 pages).
2. **Worst case per plan** (a company spends every unit, all at the ceiling):

| Plan | Units | Worst-case cost | Price | Cost as share of price |
| --- | --- | --- | --- | --- |
| Free | 300 | $0.12 | $0 | (paid for by the paid plans) |
| Pro | 10,000 | $4.00 | $29 | about 14% |
| Team | 50,000 | $20.00 | $99 | about 20% |

3. **Stripe's fee** on a card payment is a percentage plus a fixed fee per charge (see Stripe's pricing page for your country). On $29 that is roughly a further $1 to $1.50 a month.

So even a company that uses every unit leaves Pro and Team with a margin well above half the price, and Free stays cheap enough to give away. The limits are what make this true: without them, one busy company running reports all month could cost more than it pays.

## How counting stays exact

- Usage lives in one Durable Object per company, `CompanyUsage`, named `org:<orgId>` from the verified token (never tool input). Its storage is synchronous, so 20 calls at once are counted exactly (tested in `test/billing.test.ts`).
- The plan comes from Neon (`company_plans`, row-level security forced), cached in the Durable Object for at most 60 seconds, and pushed in at once after a webhook.
- Only `src/billing.ts` writes `company_plans` (ARCHITECTURE.md R8), and only from a signature-checked, de-duplicated Stripe event whose company comes from **our** checkout record, never from Stripe metadata.
