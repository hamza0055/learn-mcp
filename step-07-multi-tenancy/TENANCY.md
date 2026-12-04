# TENANCY.md: how Stockroom keeps companies apart

Stockroom serves many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) serves them all. This file records how their data is kept apart, why, and how we proved it.

## 1. The three isolation models

| | **Pool**: shared tables + row-level security | **Bridge**: a schema per company | **Silo**: a database (or Neon project) per company |
|---|---|---|---|
| **Isolation** | Logical. Every row has `org_id`; Postgres RLS filters every query for the company set in the transaction. A bug in a policy or a role with `BYPASSRLS` can cross the line. | Better. Each company's tables live in its own schema; a query must name the wrong schema (or a wrong `search_path`) to leak. Same database, same roles. | Strongest. Different database, different connection; a query physically cannot reach another company's rows. A Neon project per tenant also separates compute, storage and region. |
| **Cost** | Lowest: one database, one compute, one Hyperdrive config. | Low: one database, but catalog bloat with thousands of schemas. | Highest: one database (and on Neon, ideally one project and compute) per company, plus one Hyperdrive config each. |
| **Migrations** | Run once. | Run once per schema (N times), in one database. | Run once per database (N times), across connections. Needs a script that reaches every tenant database, or they drift. |
| **Noisy neighbours** | One company's heavy query slows everyone on the same compute. Needs per-company limits. | Same as pool: same compute. | Contained: the retailer's load runs on its own database (fully separate compute with a Neon project per tenant). |
| **Backups / restore** | One backup. Restoring ONE company means picking its rows out of a shared backup. | One backup; restoring one schema is possible but fiddly. | Per company: restore (or branch, on Neon) one company's database without touching anyone else. |
| **Compliance** | Hard to prove "our data is in its own database" to an auditor. | Somewhat easier. | Easy to prove, and the company's data can live in its own region, be deleted by dropping one database, and use its own keys. |

Sources: the Neon multitenancy guide (database-per-user, project-per-tenant), PostgreSQL docs on row security policies and schemas, and book lessons 19.7, 19.9, 19.11 and 19.12.

## 2. Decision

- **Shared tier (default, every new company):** pool. Shared tables on the Neon branch `step-07`, row-level security on every business table, company set per transaction with `set_config('app.tenant_id', <org>, true)` (step 6). Cheap, one migration run, good enough isolation when combined with the tests in section 5.
- **Dedicated tier (enterprise, for example the retailer):** silo. Its own Neon database `stockroom_enterprise`, reached through its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`). The same numbered migrations run there, and RLS stays on there too (defence in depth: even inside its own database, every query still runs "as" that company).
  - *Bootcamp shortcut:* the dedicated database lives on the same Neon branch (same compute) to stay inside the free plan. For a real enterprise customer it would be its own Neon project, in the region its contract names, so compute, backups and deletion are separate too. Only the Hyperdrive config changes; no tool code changes.
- **Bridge (schema per company): not used.** It costs nearly as much migration work as a silo but gives neither the compliance story of a silo nor the simplicity of the pool.

The tier of each company is stored in the `tenant` table in the sign-in database (D1): `org_id`, `tier` (`shared` or `dedicated`), `db_binding` (which Hyperdrive binding to use). No row means shared. The **tenant router** (`src/tenant-router.ts`) is the only code that reads it; tools never know which tier they run on.

## 3. Where the company comes from

The company comes **only** from the verified access token (`https://learn-mcp.dev/org_id` claim), chosen by the person when they connect. A person in two companies sees a company picker while connecting; to work in the other company they reconnect. There is no switch-company tool, and no tool, resource or prompt takes an `org_id` or `user_id` as input.

On **every** request `src/tenant.ts` resolves `{ orgId, userId, role, tier, dbBinding, requestId }`:

- `userId` and `orgId` from the verified token,
- `role` from the `member` table in D1, read again on this request (a removed member gets 403 on the next call, a demoted admin loses admin tools on the next call),
- `tier` and `dbBinding` from the `tenant` table.

Membership decides **which company's data** a call may touch; the role decides **what** the call may do there.

## 4. Every place the server touches company data, and how it gets the tenant

| Place | What it touches | How it gets the tenant |
|---|---|---|
| `whoami` | token + D1 member | the tenant context |
| `list_company_members` (admin) | D1 `member` + `user` | `WHERE organizationId = ctx.orgId` |
| `list_my_companies` | D1 `member` + `organization` for the user | `WHERE userId = ctx.userId`; marks the token's company |
| `get_company_settings` | KV cache, Neon `company_settings` | `tenantKey(ctx, "settings")` in KV, `forTenant()` in Neon |
| `update_company_settings` (admin) | Neon `company_settings`, KV | `forTenant()`, then deletes `tenantKey(ctx, "settings")` |
| `invite_member` (admin) | D1 `invitation` | `organizationId = ctx.orgId`, written through Better Auth's adapter |
| `remove_member` (admin) | D1 `member` | `organizationId = ctx.orgId` |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary`, `create_order` | Neon business tables | `forTenant(ctx)` through the tenant router: RLS + `WHERE org_id = ctx.orgId` |
| Resources / prompts | none in this server yet | would receive the same tenant context |
| Logs | `console.error` JSON lines | every line starts with `org` and `requestId`, never row values |
| Later steps: Durable Objects, queues, Workflows, tasks, events | | `tenantObjectName(ctx)` and the `TenantEnvelope { orgId, userId, requestId }`, re-checked with `recheckEnvelope()` before acting |

## 5. Invitations: the limit we accept

The server sends no email. So nobody's email address is ever **verified** by us. An invitation is accepted on the server's own `/invite` page only when:

1. the person is signed in to Stockroom, and
2. the signed-in account's email equals the invitation's email (Better Auth checks this), and
3. they hold the invitation id: a long random id the admin passes to them directly (chat, phone). Better Auth treats that opaque id as the proof, which is why its own "verified email required" check is off by default for random ids.

**Limit:** someone who registers the invitee's email address first *and* gets hold of the link could join that company. A production server must send a verification email (Better Auth `emailVerification`) and set `requireEmailVerificationOnInvitation: true`. We wrote this down instead of pretending the check exists.

## 6. Cross-tenant suite results (4 Dec 2026, dev branch `step-07-dev`)

`npm test` runs everything. Two companies in every run: **SHOP** (shared tier) and **RETAIL** (dedicated tier, its own database).

| Suite | Where it runs | Result |
|---|---|---|
| `test/tenancy/tenancy.test.ts`: sign-in, tenant context, members, picker, invite, demote, remove | Workers runtime (real Worker, D1) | 14 / 14 pass |
| `test/tenancy/helpers.test.ts`: `tenantKey`, `tenantObjectName`, `TenantEnvelope`, `recheckEnvelope` | Workers runtime | 9 / 9 pass |
| `test/tenancy/data.node.test.ts`: both databases, every data tool, raw SQL, settings + KV | Node.js against Neon (shared + dedicated) | 41 / 41 pass |
| `test/matrix/` (from step 6) and the step 6 auth/order tests | Node.js / Workers | 86 / 86 and 10 / 10 pass |

What each attempt to cross the line tried, and what happened (every one was refused):

| Attempt | Result |
|---|---|
| Guessed order id of the other company (`get_order`), both directions | "not found in your company", nothing about the order |
| Every data tool (`list_orders`, `get_sales_summary`, `describe_schema`, all 10 `answer_business_question`s) | only the caller's own rows; secret words of the other company never appear |
| `create_order` with the other company's customer and product | refused, lists only the caller's own customers |
| Query with its `WHERE org_id` removed (`SELECT * FROM orders`) | RLS still returns only the caller's rows |
| Shared company's connection pointed at the dedicated database (a router bug) | sees nothing there |
| No company set on the connection | both databases return no rows |
| Writing a row into the other company (business table and `company_settings`) | refused by `WITH CHECK` |
| Reading another company's settings row; a poisoned KV entry under the other company's key | never read; every KV key is `org:<orgId>:settings` |
| Dedicated company whose binding is missing or names a non-Hyperdrive binding | 503 / error: fails closed, never falls back to the shared database |
| Tool argument `org_id` / `user_id` naming the other company | ignored; no tool schema has such a field (checked over every tool) |
| Choosing, on the company picker, a company you don't belong to | Better Auth refuses; the token is for one of your own companies |
| A person in two companies | asked once (`/choose-company` then `/consent`, no loop); the picker lists only their own companies with their role in each; reconnecting and picking the other works |
| A browser still signed in as another person | the consent page shows the signed-in email and offers "Use a different account"; the new token is for the new person's company |
| Invitation link used by someone signed in with another email | 403 |
| Member calling `update_company_settings`, `invite_member`, `remove_member`, `list_company_members` | 403 Forbidden, nothing written |
| Admin demoted in the database, same token | 403 on the next admin call |
| Member removed with `remove_member`, same token | 403 on the very next call; their other company still works |
| Admin of RETAIL removing a SHOP member by email | "not a member of your company" |
| Background envelope after demotion / removal / for a company never joined | re-check returns the new role / nothing |

**Does the suite catch a leak? We planted three bugs, ran it, and put the code back:**

| Planted bug | Tests that failed |
|---|---|
| `tenantKey()` forgets the company (`org:settings` for everyone) | 3 helper tests + 3 settings/KV tests |
| The tenant router sends every company to the shared database | 5 data tests (router, dedicated rows, every RETAIL tool) |
| The role is taken as `admin` instead of being re-read from the member table | 4 tests (member 403s, demoted admin, re-checked envelope) |

**What this does not prove** (book lesson 19.10): RLS can't stop a leak through a tool that copies data into a shared place we haven't built yet (logs we print, a future shared cache, an email). Our logs carry only the company id, request id and error codes, never row values.
