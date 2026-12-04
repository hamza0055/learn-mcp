# Step 07 notes: multi-tenant MCP server

**Live MCP server:** https://learn-mcp-step-07.hamza0055.workers.dev/mcp

The full decision record (three isolation models, the choice, every place the server touches company data, the invitation limit and the cross-tenant test results) is in [TENANCY.md](TENANCY.md).

## What this step adds

| Piece | Where | What it does |
| --- | --- | --- |
| Tenant module | `src/tenant.ts` | Resolves `{ orgId, userId, role, tier, dbBinding, requestId }` once per request: company and user from the verified token, role and tier read from D1 on this very request. Also `tenantKey()`, `tenantObjectName()`, `TenantEnvelope` and `recheckEnvelope()` for later steps. |
| Tenant directory | `migrations/0003_tenants.sql` (D1) | Which companies are on the dedicated tier, and which Hyperdrive binding reaches their database. No row = shared. |
| Tenant router | `src/tenant-router.ts` | The only code that picks a database: `HYPERDRIVE` (shared) or e.g. `HYPERDRIVE_ENTERPRISE` (a company's own). Fails closed if a dedicated binding is missing. |
| Dedicated database | Neon database `stockroom_enterprise` on branch `step-07`, Hyperdrive `learn-mcp-step-07-enterprise` | Same migrations, RLS still on. |
| All tenant databases migrated together | `db/tenant-databases.json`, `npm run migrate:all` | Runs every pending migration on every tenant database in one go, so none drifts behind. |
| Company settings | `db/migrations/007_company_settings.sql`, `src/company.ts` | Currency, fiscal year start, large-sale threshold. Stored in Neon with RLS, cached in Workers KV under `org:<orgId>:settings`, cache cleared on update. |
| Company tools | `src/company.ts` | `list_my_companies`, `list_company_members` (admin), `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin), `remove_member` (admin, destructive). |
| Company picker | `/choose-company` (`src/pages.ts`), `postLogin` in `src/auth.ts` | People in two or more companies pick one while connecting. To work in another company they reconnect; no tool switches company. |
| Invitations | `/invite?id=...` (`src/pages.ts`) | The invitee signs in with the invited email and accepts (Better Auth's own accept endpoint checks the email). |
| Cross-tenant suite | `test/tenancy/` | Two companies, one shared and one dedicated; every attempt to cross over must fail. Runs with `npm test`. |

Neon: branch `step-07` (production, from `step-06`) and `step-07-dev` (from `step-07`, for local work and tests), each with the databases `neondb` (shared) and `stockroom_enterprise` (dedicated).

## Why the company picker can't loop

After the person picks a company, the page calls `/oauth2/continue` with `postLogin: true`. Better Auth then asks `shouldRedirect` again, this time with `isContinuation: true`. Our `shouldRedirect` answers "no" on a continuation. If it answered "yes" (for example "this user has two companies, show the picker"), Better Auth would send the browser straight back to the picker, forever. The test `a person in two companies is asked to choose ... with no loop` checks the pages visited are exactly `/choose-company` then `/consent`.

## How to see which database a company's queries reached

1. `whoami` shows the tier: `shared` (shared database) or `dedicated` (own database).
2. In Neon, the company's rows exist in only one database. On the `step-07` branch, in the SQL editor, pick the database (`neondb` or `stockroom_enterprise`) and run `SELECT org_id, count(*) FROM orders GROUP BY org_id;`. Each company appears in exactly one of the two.
3. Live connections: `SELECT datname, usename, application_name FROM pg_stat_activity WHERE usename = 'mcp_connector';` shows which database Hyperdrive is connected to while you use each company.

## Tests

`npm test` (both parts) on 4 Dec 2026: Workers runtime 33 / 33, Node against Neon 127 / 127 (tenancy 41 + matrix 86). Three planted bugs (KV key without the company, router sending everyone to the shared database, role not re-read) each made the suite fail; details in TENANCY.md.

## Testing in Claude and ChatGPT (4 Dec 2026, live server)

Three users, three companies:

| Who | Client | Company | Tier | Role |
| --- | --- | --- | --- | --- |
| first account | Claude | company A (`...HM5`) | shared | admin |
| second account | ChatGPT | company B (`...x10`) | dedicated (`stockroom_enterprise`) | admin |
| `hamza.member@example.com` (invited) | ChatGPT | company A **and** its own personal company | shared | member in A, admin in its own |

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | Company A in Claude: admin, shared tier, its own orders SO-1291 to SO-1295. |
| `chatgpt.png` | Company B in ChatGPT: admin, dedicated database, its own orders SO-5291 to SO-5295, and company A's order SO-1295 refused ("No order ... was found in your company"). |
| `claude-cross-company.png` | Company A asks for company B's order SO-5295: not found. Admin changes the currency to USD (allowed). Admin invites a member (link returned, no email sent). |
| `chatgpt-member-refused.png` | The invited person, connected to company A after choosing it on the picker: role member, sees company A's orders, and the currency change is refused (admin only). |
| `chatgpt-picker-before-fix.png` | A real bug found while testing: both companies were called "Hamza Hanif's company" and the first was pre-selected, so the person connected to the wrong one. Fixed: the picker now shows your role, the number of people and the end of the id, and nothing is pre-selected (tested in `test/tenancy/tenancy.test.ts`). |

Also found while testing: ChatGPT connected as the first account because the browser was still signed in from the Claude sign-up. Fixed: the consent page now says which email is signed in and has "Use a different account" (tested too).

Which database each company reached: company B's rows exist only in `stockroom_enterprise` (0 rows in the shared `neondb`), and `whoami` reports `dedicated` for B and `shared` for A.

## Practice questions

Practice: (my answers, written without AI, go here)

## Reflection

(My own three lines go here: what I learned, what was hard and how I got past it, what I will learn next on my own.)
