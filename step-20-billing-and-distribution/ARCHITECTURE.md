# Architecture: Stockroom MCP server (step 20)

Live server: https://learn-mcp-step-20.learn-mcp-step-16.workers.dev/mcp (one Worker since step 19, no staging)

Coding agents write most of this server's changes, and nobody reads every line. So instead of reviewing every line, I keep the **shape** of the server fixed: a few boundaries that every change must stay inside, written here, and checked by `scripts/check-architecture.sh` on every push (CI). A change that crosses a boundary fails CI, even when every test passes.

**How rules change.** These rules are mine (Hamza). An agent may *propose* a change to a rule, but a rule and the code it governs never change in the same commit: first a commit that changes the rule (reviewed on its own), then the code. Otherwise a rule could quietly be bent to fit the code that broke it.

## The shape in one picture

```
client (Claude, ChatGPT)
   │  OAuth token
   ▼
src/index.ts ── /mcp ──► guard (src/rate-limit.ts: scope, rate limit, audit log, span)
   │                        │
   │ tenant context         ▼
   │ (src/tenant.ts)     tools, resources, widgets (src/orders.ts, sales.ts, company.ts, ...)
   │                        │  ask for data with forTenant(ctx, sql => ...)
   │                        ▼
   │                     src/tenant-router.ts  ──► which database (shared or dedicated)
   │                        ▼
   │                     src/db.ts  ── the ONLY code that opens a transaction,
   │                                   sets app.tenant_id and imports `pg`
   │                        ▼
   │                     Hyperdrive ─► Neon (row-level security per company)
   ▼
D1 (sign-in only, src/auth.ts) · KV (settings cache, src/company.ts) ·
Durable Objects (named by src/tenant.ts helpers) · Queues · Workflow
```

## The rules

| # | Rule | Allowed only in | Why | Checked by |
|---|---|---|---|---|
| R1 | Only the tenant data module imports the database driver (`pg`), opens a transaction (`BEGIN`/`COMMIT`/`ROLLBACK`) or calls `set_config`. Tools, resources and widgets never touch the driver; they call `forTenant()`. | `src/db.ts` | Every query must run inside a transaction that has the company set, or row-level security sees no company. One place doing it means one place to get right. | `check-architecture.sh` |
| R2 | KV keys, Durable Object names and other per-company names (`org:<orgId>:...`) are built only by the tenant helpers `tenantKey()` and `tenantObjectName()`. Every `idFromName(...)` takes one of them directly. | `src/tenant.ts` | A hand-built name is where one company's key ends up reading another's. | `check-architecture.sh` |
| R3 | Only the company settings module reads or writes Workers KV (plus the demo webhook inbox, keyed by a random URL, not a company). | `src/company.ts`, `src/demo-inbox.ts` | KV is a cache, not a database. Keeping it in one module keeps its keys and expiry in one place. | `check-architecture.sh` |
| R4 | Secrets are read from `env` in one place each: `BETTER_AUTH_SECRET` in the auth module, `REQUEST_STATE_KEY` in `src/index.ts` (handed to `src/confirm.ts`), and (step 20) `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in `src/index.ts` (handed to `src/stripe.ts`). | `src/auth.ts`, `src/index.ts` | A secret read in many files is a secret logged or returned by accident in one of them. | `check-architecture.sh` |
| R5 | Which database a company uses (the `HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE` binding) is decided only by the tenant router. | `src/tenant-router.ts` | Tools must never know or choose the tier; a missing dedicated database fails closed in one place. | `check-architecture.sh` |
| R6 | No tool input schema has a company or user id field (`orgId`, `userId`, `tenantId`, ...). The company comes only from the verified token. | nowhere | An id in the input is an id the model (or an attacker's prompt) can change. | `test/tenancy/tenancy.test.ts` (reads every input schema from `tools/list`), in CI |
| R8 | (step 20) A company's PLAN changes only in the Stripe webhook handler, after a verified signature, from the company found through our own checkout record. No tool or widget writes `company_plans` (the owner script `billing:limit` sets only a demo limit override, never the plan). | `src/billing.ts` | If any other code could set the plan, the model or a crafted call could give a company a paid plan for free. | `check-architecture.sh` |
| R7 | Folders: `widgets/` (browser code) never imports `src/` (server code), and `src/` never imports `test/` or `scripts/`. | | Widgets ship to the browser: server code there could leak secrets or break the bundle. Server code must not depend on test helpers. | `check-architecture.sh` |

## What the check can't see

The script searches text. It can't follow a re-export or an alias, skips comment lines, and can't tell an input schema from an envelope (so R6 is a test instead). Its top comment lists these gaps. It also fails, never passes, if a folder it needs is missing or a search errors.

## Proof it blocks

On 10 Dec 2026 I added `import pg from "pg";` to `src/orders.ts` on purpose (not committed) and ran the check. It failed with:

```
FAIL R1: imports the database driver 'pg' (only src/db.ts may; use forTenant())
     src/orders.ts:1: import pg from "pg"; // DELIBERATE crossing, step 17 demo

Architecture check FAILED: 1 crossing(s). See ARCHITECTURE.md. Change the code, or propose a rule change in its own commit.
```

Then I undid the edit and the check passed again.
