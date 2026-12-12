# Architecture: Stockroom Inventory (step 21 capstone)

Two Workers from the same code: `learn-mcp-step-21-staging` (staging) and `learn-mcp-step-21` (production). The live URLs are at the top of `NOTES.md`.

Coding agents write most of this server's changes, and nobody reads every line. So I keep the **shape** of the server fixed instead: a few boundaries that every change must stay inside, written here, and checked by `scripts/check-architecture.sh` on every push (CI). A change that crosses a boundary fails CI, even when every test passes.

**How rules change.** These rules are mine (Hamza). An agent may *propose* a change to a rule, but a rule and the code it governs never change in the same commit: first the rule (reviewed on its own), then the code.

## The shape in one picture

```mermaid
flowchart TD
  C[Claude / ChatGPT] -->|OAuth token, audience = /mcp| I[src/index.ts /mcp]
  I --> T[src/tenant.ts: company, user, role from token + D1, every request]
  I --> G[src/rate-limit.ts guard: scope, rate limit, audit line, span]
  G --> TL[tools: src/tools.ts, src/company.ts]
  G --> R[resources + prompts: src/resources.ts]
  G --> W[widgets: src/widgets.ts, 4 ui:// pages]
  TL --> D[src/inventory.ts, purchasing.ts, dashboard.ts]
  D -->|forTenant ctx, sql| DB[src/db.ts: the ONLY code that imports pg, opens a transaction, sets app.tenant_id]
  DB --> TR[src/tenant-router.ts: which database]
  TR --> H[Hyperdrive, caching off] --> N[(Neon: 6 tables, RLS forced)]
  TL -->|create / sendEvent / terminate| WF[PurchaseOrderWorkflow src/po-workflow.ts + po-flow.ts]
  WF -->|re-checks the approver in D1 before sending| DB
  G --> DO[UserState Durable Object: rate limits, spent confirmation nonces]
  T --> D1[(D1: sign-in only)]
```

## The rules

| # | Rule | Allowed only in | Why | Checked by |
|---|---|---|---|---|
| R1 | Only the tenant data module imports `pg`, opens a transaction or calls `set_config`. Everything else calls `forTenant()`. | `src/db.ts` | Every query must run in a transaction that has the company set, or row-level security sees no company. | `check-architecture.sh` |
| R2 | Per-company names (`org:<orgId>:...`) are built only by `tenantKey()` and `tenantObjectName()`; every `idFromName(...)` takes one of them. | `src/tenant.ts` | A hand-built name is where one company's object ends up reading another's. | `check-architecture.sh` |
| R3 | No Workers KV. Company settings live in Neon under row-level security. | nowhere | Fewer stores, fewer places to scope by company. KV was left out on purpose (NOTES.md, "Left out"). | `check-architecture.sh` |
| R4 | Secrets are read from `env` in one place each: `BETTER_AUTH_SECRET` in `src/auth.ts`, `REQUEST_STATE_KEY` in `src/index.ts` (handed to `src/confirm.ts`). | `src/auth.ts`, `src/index.ts` | A secret read in many files is a secret logged by accident in one of them. | `check-architecture.sh` |
| R5 | Which database a company uses is decided only by the tenant router. A company marked "dedicated" is refused (fails closed), never sent to the shared database. | `src/tenant-router.ts` | Tools never choose a database. | `check-architecture.sh`, `test/tenancy/tenancy.test.ts` |
| R6 | No tool input has a company or user id field. The company comes only from the verified token. | nowhere | An id in the input is an id the model, or an injected prompt, can change. | `test/tenancy/tenancy.test.ts`, `test/widgets.test.ts` |
| R7 | `widgets/` never imports `src/`, and `src/` never imports `test/` or `scripts/`. | | Widgets ship to the browser. | `check-architecture.sh` |
| R8 | A purchase order's status changes only in the purchasing module and the approval Workflow, always with a guarded `UPDATE ... WHERE status = <expected>`. | `src/purchasing.ts`, `src/po-flow.ts` | Two places to audit for "who can approve, send, receive or cancel", and no double transition. | `check-architecture.sh` |
| R9 | Stock on hand is a ledger: only the inventory and purchasing modules add stock movements, and nothing updates or deletes one (the database role can't either). | `src/inventory.ts`, `src/purchasing.ts` | Stock can always be explained line by line; a mistake is fixed with a new movement, not by rewriting history. | `check-architecture.sh`, `test/tenancy/inventory.node.test.ts` (permission denied) |

## What the check can't see

The script searches text. It can't follow a re-export or an alias, skips comment lines, and can't tell an input schema from an envelope (so R6 is a test instead). It fails, never passes, if a folder it needs is missing or a search errors.
