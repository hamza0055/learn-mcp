# Step 20 notes: Billing and distribution

**Live MCP server:** https://learn-mcp-step-20.learn-mcp-step-16.workers.dev/mcp

> Like steps 16 to 19, this step runs on my third free Cloudflare account (its workers.dev subdomain is `learn-mcp-step-16`). Stripe runs in **test mode only** (a sandbox account; Stripe doesn't open accounts in Pakistan, so the sandbox uses another country, which doesn't matter for test mode).

## What I built

Stockroom can now charge each company for what the server does for it, and is ready for a directory listing.

| Part | Where |
| --- | --- |
| **Plans** Free (300 units), Pro ($29, 10,000), Team ($99, 50,000), the units each tool costs, and the cost sums behind them | [src/plans.ts](src/plans.ts), [BILLING.md](BILLING.md) |
| **Usage meter**: one Durable Object per company (`org:<orgId>`) with synchronous storage, so concurrent calls are counted exactly; the plan is cached at most 60 s and pushed in right after a webhook | [src/usage-meter.ts](src/usage-meter.ts) |
| **Billing gate** in front of every tool (after the rate limit): limit reached → `usage_limit_reached` with used, limit, reset date and how to upgrade; imports and reports need Pro or Team; a call using 5% or more of the month asks first (form elicitation or two-call fallback) | [src/billing-tools.ts](src/billing-tools.ts), [src/rate-limit.ts](src/rate-limit.ts), [src/confirm.ts](src/confirm.ts) |
| **`get_my_plan`** (with the plan-and-usage widget) and **`upgrade_plan`** (admins only; URL-mode elicitation to Stripe Checkout, or a plain link) | [src/billing-tools.ts](src/billing-tools.ts), [widgets/plan-usage](widgets/plan-usage) |
| **Stripe**: Checkout sessions by plain `fetch` (test keys only), webhook signature (HMAC-SHA256 on the raw body, 5-minute tolerance) | [src/stripe.ts](src/stripe.ts) |
| **Webhook handling**: company taken from OUR checkout record (never Stripe metadata), each event applied once (`stripe_events`), older events ignored (`plan_event_at`), plan pushed to the meter after commit | [src/billing.ts](src/billing.ts) |
| **Queued work re-checks the plan**: imports and sales reports stop with a clear reason if the company was downgraded or canceled | [src/imports.ts](src/imports.ts), [src/sales-report.ts](src/sales-report.ts), [src/background.ts](src/background.ts) |
| Neon migration: `company_plans`, `checkout_sessions`, `stripe_events` (row-level security forced) and two narrow lookups for the webhook | [db/migrations/017_billing.sql](db/migrations/017_billing.sql) |
| **Directory listing** checklist (Claude and ChatGPT), privacy policy and terms drafts, reviewer test account, listing text, test cases; `LISTING_MODE` hides plans and links in the ChatGPT directory | [DISTRIBUTION.md](DISTRIBUTION.md) |
| Scripts: `npm run stripe:setup` (prices and webhook in test mode), `npm run billing:limit` (demo or reviewer limit) | [scripts/](scripts/) |
| Architecture rule R8: only `src/billing.ts` writes `company_plans`; R4 now covers the Stripe secrets | [ARCHITECTURE.md](ARCHITECTURE.md), [scripts/check-architecture.sh](scripts/check-architecture.sh) |

## Resources (nothing shared with step 19)

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-20` |
| D1 (sign-in) | `learn-mcp-step-20-auth` |
| KV (cache) | `learn-mcp-step-20-cache` |
| Neon branches (project `learn-mcp-3`) | `step-20` (production, from `step-19`), `step-20-dev` (tests, from `step-19-dev`) |
| Hyperdrive | `learn-mcp-step-20`, `learn-mcp-step-20-enterprise` (caching off) |
| Queues | `learn-mcp-step-20-order-imports` (+ `-dlq`), `learn-mcp-step-20-events` (+ `-dlq`) |
| Durable Objects | `UserState`, `CompanyEvents`, `CompanyUsage` (new) |
| Stripe (test mode) | prices `stockroom_pro_monthly`, `stockroom_team_monthly`; webhook endpoint `/stripe/webhook` |
| Secrets | own `BETTER_AUTH_SECRET`, `REQUEST_STATE_KEY`, `STRIPE_SECRET_KEY` (restricted test key), `STRIPE_WEBHOOK_SECRET` |

To make room on the free plans: the step 18 **staging** Worker's two Hyperdrive configs and its cron were removed (step 18 production is untouched).

## Tests

- Worker runtime (Vitest + Cloudflare plugin): **122 passed**, including `test/billing.test.ts` (20): 20 concurrent calls can't pass the limit, companies counted apart, month reset, plan versions, webhook signature (bad, old, wrong secret), the gate, `upgrade_plan` refused for a member, every tool has annotations.
- Node against the Neon dev branch: **241 passed**, including `test/tenancy/billing.node.test.ts`: a checkout for company A can't change company B (even with B's id in Stripe metadata), a forged session id is ignored, row-level security on the three billing tables, a duplicate event (and two at once) applied once, an out-of-order event ignored, a cancellation stops a queued import and a running report.
- `bash scripts/check-architecture.sh`: R1 to R8 pass.

## Tenant isolation

Plans and usage are per company: the meter is named from the verified company id, never tool input; `company_plans` has forced row-level security; the webhook finds the company only through our own `checkout_sessions` row or the subscription id we stored; a test proves company A's usage never counts against company B.

## Claude and ChatGPT

**Claude (claude.ai):**
1. `get_my_plan`: Free plan, 0 of 15 (a demo limit set with `npm run billing:limit`) ([claude-plan-free.png](claude-plan-free.png)).
2. The sales dashboard (5 units) three times, then a fourth: refused with the usage, the reset date (1 Jan 2027) and the upgrade path ([claude-limit-reached.png](claude-limit-reached.png), [claude-plan-used-up.png](claude-plan-used-up.png)).
3. "Upgrade to Pro": Stripe's test checkout with card 4242, "Payment received" page ([stripe-payment-received.png](stripe-payment-received.png)); the webhook applied `checkout.session.completed` and the company became Pro (checked in Neon).
4. `get_my_plan` after the upgrade: **Pro, 15 of 10,000** ([claude.png](claude.png)).

5. A costly action asks first: "make the 2025 sales report" (500 units, 5% of Pro) showed a form, *"will use 500 of your company's 10000 monthly units ... 9485 would be left. Go ahead?"*; after approving, the report ran ([claude-cost-confirm.png](claude-cost-confirm.png), [claude-report.png](claude-report.png)).

**ChatGPT (Plugins, custom MCP server), a second account and company:**
1. The sales dashboard widget works ([chatgpt-dashboard.png](chatgpt-dashboard.png)).
2. With a demo limit of 15, the fourth dashboard was refused: "Monthly limit reached", Free 15/15, reset 1 January 2027, Pro as the alternative ([chatgpt-limit-reached.png](chatgpt-limit-reached.png)).
3. "Upgrade to Pro" gave the Stripe test checkout link; paid with 4242; the webhook applied the second `checkout.session.completed`.
4. `get_my_plan` after the upgrade: **Pro, 15 of 10,000** ([chatgpt.png](chatgpt.png)).

Both companies were upgraded separately; each one's usage (15) stayed its own.

## Practice questions and reflection

PRACTICE_PLACEHOLDER

REFLECTION_PLACEHOLDER
