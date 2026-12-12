# Changelog: Stockroom MCP server

Newest first. Each entry says what changed for the people using the server, and any migration. See RELEASE.md for how a release ships.

## 0.20.0 (12 Dec 2026)

- **Plans and usage limits.** Every company is on Free (300 units a month), Pro ($29, 10,000) or Team ($99, 50,000). Each tool call costs units (most 1, the dashboard 5, search 3, imports 50, reports 500). At the limit a tool returns `usage_limit_reached` with the usage, the reset date and how to upgrade. Imports and sales reports need Pro or Team.
- **New tools:** `get_my_plan` (plan and usage, with a widget) and `upgrade_plan` (admins only; sends the user to Stripe's own checkout page through URL elicitation or a plain link). Neither costs units.
- **Stripe (test mode) webhook** at `/stripe/webhook`: signature checked, each event applied once, older events ignored. Pages `/billing/done` and `/billing/cancelled`.
- **Directory listing:** `LISTING_MODE` (`direct` or `chatgpt_directory`); in the ChatGPT directory mode no prices, plans or upgrade links are shown. See DISTRIBUTION.md.
- Migrations: Neon `017_billing.sql` (company_plans, checkout_sessions, stripe_events, two narrow lookup functions for the webhook). D1 unchanged.

## 0.18.0 (11 Dec 2026)

- **Staging and production.** The server now runs as two separate Workers from one `cloudflare.config.ts`: `learn-mcp-step-18-staging` (Neon branch `step-18-staging`) and `learn-mcp-step-18` (Neon branch `step-18`), each with its own sign-in database, cache, queues, Workflow, Durable Objects and secrets. Accounts made on staging don't exist on production.
- **Built and deployed with the Cloudflare CLI (`cf` 1.0)** instead of Wrangler. The Worker is now bundled by Vite; widgets and skills are imported with `?raw`.
- **Release pipeline**: tests, staging deploy, cross-tenant suite and evals against staging, then a manual approval for production.
- No change to any tool, field or argument. Migrations: none new (Neon 001 to 016, D1 0001 to 0003, applied fresh on the new Neon project `learn-mcp-3`).

## 0.17.0 (10 Dec 2026)

Step 17: tests in the Workers runtime, the eval set, structured logs and traces.
