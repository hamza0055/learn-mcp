# Step 18 notes: Deploying and testing on claude.ai, Claude Desktop and ChatGPT

**Live MCP server (production):** https://learn-mcp-step-18.learn-mcp-step-16.workers.dev/mcp

**Staging:** https://learn-mcp-step-18-staging.learn-mcp-step-16.workers.dev/mcp

> Like steps 16 and 17, this step runs on my **third free Cloudflare account** (its workers.dev subdomain is `learn-mcp-step-16`, so the URLs have both names). Both Neon projects I had were at 10 of 10 branches, so instead of deleting a branch an earlier step may still need for grading, this step starts a **new Neon project, `learn-mcp-3`** (the option `docs/costs-and-cleanup.md` gives), with every migration from 001 to 016 run from scratch.

## What changed in this step

| Part | Where |
| --- | --- |
| **Cloudflare CLI (`cf` 1.0)** instead of Wrangler | The bootcamp moved to `cf` on 8 Dec 2026. I copied step 17, ran `npx cf migrate --dry-run`, then `npx cf migrate`, and resolved what it listed: Durable Object `migrations` became `exports.durableObject({ storage: "sqlite" })`, the Workflow became `exports.workflow()` + `bindings.workflow()`, D1 migrations are applied with `cf d1 migrations apply <id> --dir migrations`. `wrangler.jsonc` is deleted |
| Vite bundler | `cf` builds the Worker with Vite and `@cloudflare/vite-plugin` (`vite.config.ts`). Wrangler's `rules` (import `.html` and `.md` as text) don't exist in Vite, so the widget and skill imports now end in `?raw` |
| **Three modes in one file** | [cloudflare.config.ts](cloudflare.config.ts) is a function of the mode: `development` (`cf dev`) and `test` (Vitest) are local only; `staging` and `production` are separate Workers. Resource ids are in one `STAGES` table |
| Typed bindings | `cf workers types` generates `Env` from the config (`.cloudflare/types`). The entry module is imported with `with { type: "cf-worker" }` so the tests' `exports.default` is typed. Durable Object bindings declared by name are typed `DurableObjectNamespace<undefined>`, so `userStateFor` and `companyEventsFor` apply the class in one place |
| npm scripts | `npm run deploy:staging`, `npm run deploy:production` (each: build widgets, `cf build --mode X`, `cf deploy --prebuilt --mode X`) |
| CI/CD | [.github/workflows/step-18-release.yml](../.github/workflows/step-18-release.yml): test → staging → staging gate → **manual approval** → production |
| Cross-tenant suite against a live server | [scripts/cross-tenant-live.mjs](scripts/cross-tenant-live.mjs) |
| Eval release gate | `npm run evals -- --seed --gate` with [evals/release-gate.json](evals/release-gate.json) |
| Test plan | [TEST-PLAN.md](TEST-PLAN.md): every tool and widget in claude.ai, Claude Desktop and ChatGPT |
| Release checklist | [RELEASE.md](RELEASE.md): versioning, changelog, gradual rollout, rollback, what to watch; [CHANGELOG.md](CHANGELOG.md) |

## Environments: nothing shared between staging and production

| | Development (my machine) | Staging | Production |
| --- | --- | --- | --- |
| Worker | none (`cf dev`, local) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Sign-in (D1) | local simulation | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV cache | local | `learn-mcp-step-18-staging-cache` | `learn-mcp-step-18-cache` |
| Neon (learn-mcp-3) | branch `step-18-dev` | branch `step-18-staging` | branch `step-18` |
| Hyperdrive (caching off) | direct to dev branch | `learn-mcp-step-18-staging`, `-staging-enterprise` | `learn-mcp-step-18`, `-enterprise` |
| Queues | local | `learn-mcp-step-18-staging-order-imports` (+`-dlq`), `-events` (+`-dlq`) | `learn-mcp-step-18-order-imports` (+`-dlq`), `-events` (+`-dlq`) |
| Workflow | local | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Durable Objects | local | belong to the staging Worker | belong to the production Worker |
| Secrets | `.dev.vars` (git-ignored) | its own `BETTER_AUTH_SECRET`, `REQUEST_STATE_KEY` | different values |

So a company, a user, a token or a sealed confirmation made on staging is worthless on production: different sign-in database, different signing secret, different Neon branch.

**How the secrets were set without anyone seeing them:** `scripts/new-secrets.mjs <stage>` wrote two random values to a git-ignored `.secrets.<stage>.json`, the first deploy uploaded them with `cf deploy --secrets-file`, and I deleted the files. The Hyperdrive passwords: `npm run connector-role -- --hyperdrive --stage <stage>` gives `mcp_connector` a new random password on that branch and creates the Hyperdrive configs through `cf hyperdrive create --body`, passing the body as one argument and never printing it.

**Custom domain:** I don't own a domain on Cloudflare, so both Workers use workers.dev. The config is ready for one: put the hostname in `STAGES.production.domains` and `cf deploy` attaches it. `BETTER_AUTH_URL` must change to it too, and every client must reconnect, because a token names the URL it was issued for (its audience).

## Deployed and tested (10 and 11 Dec 2026)

- **Staging deployed** with `cf deploy --prebuilt --mode staging` (version `2968798b`). Smoke test against it (`node scripts/smoke.mjs <staging> --seed --report 2026`): new user signs up through OAuth, demo data loaded on `step-18-staging`, `create_order` made order SO-1296, `start_sales_report` ran the Workflow (274 orders, Rs 3,715,255), `approve_report` published it.
- **Cross-tenant suite against staging** (`scripts/cross-tenant-live.mjs`): two new companies; A gets the demo sales, B nothing. B's order list is empty, B can't open A's order SO-1295, finds nothing for A's customer "Faisal General Store", B's 2026 summary is empty, no A name in B's answers. **6 of 6 pass.**
- **Production deployed** with `cf deploy --prebuilt --mode production` (version `2381000c`); smoke test passed.
- **Typecheck** pass, **architecture check** pass, **Worker tests 101 of 101** pass (now reading `cloudflare.config.ts` through `config: true`).
- **Database tests** (`vitest.matrix.config.ts`, cross-tenant suite included) on Neon `learn-mcp-3` / `step-18-dev`: **225 of 225 pass** in 10 files (15 minutes, all in one run).
- **Practice rollback on staging** (11 Dec): uploaded release B with `cf workers versions create` (no traffic), sent it 10%, then 100%, then rolled back to A with one `cf workers deployments create` command. Table in [RELEASE.md](RELEASE.md#practice-rollback-done-on-staging-11-dec-2026-utc).

## CI/CD

`.github/workflows/step-18-release.yml`:

1. **test** (every push and pull request touching step 18): architecture check, typecheck, `cf build` in both modes, Worker tests, cross-tenant and database suite on a throwaway Postgres. No secrets.
2. **staging** (push to `main` only): build once with `cf build --mode staging`, deploy that build with `cf deploy --prebuilt`.
3. **staging-gate**: the cross-tenant suite against the staging Worker, then the Claude API evals against staging with `--gate`. A leak, or a pass rate under the gate, stops the pipeline.
4. **production**: GitHub environment `production` with me as required reviewer, so it waits for my approval; then build, deploy and a smoke check.

Repository secrets: `CLOUDFLARE_API_TOKEN` (account 3 only), `STAGING_DATABASE_URL` (only to load demo data into the throwaway test companies), `ANTHROPIC_API_KEY` (a key used only for these evals).

**First run (11 Dec 2026, run 48779887774): passed end to end on the first try.** test, staging and staging-gate (cross-tenant suite against the live staging Worker, then the evals gate) all green; production waited for my approval, then built, deployed and passed its smoke check (a fresh sign-up answering MCP). Screenshot: `ci.png`.

## Cross-client test plan results

On 11 Dec 2026, on **production**, with two fresh sign-ups (two separate companies), each loaded with the demo data:

| Check | claude.ai (company A) | ChatGPT, Plugins (company B) |
| --- | --- | --- |
| `whoami` after a new sign-up | ✓ | ✓ |
| Latest orders (orders table widget) | ✓ | ✓ widget, 10 newest, Load more |
| Revenue by month 2026 (sales chart widget) | ✓ Rs 3,713,875, 273 orders | ✓ same numbers |
| Order form widget | ✓ customer and product pickers | not run |
| Returns policy for damaged stock | ✓ cites returns, line 6 | ✓ cites returns, line 6 |
| Book an order | ✓ SO-1296 created (Rs 1,380) | not run |
| **Isolation:** B asks for A's order SO-1296 | | ✓ "couldn't find order SO-1296" |

Claude Desktop uses the same claude.ai connector; I did not run it separately this time. The full checklist for all 31 tools is in [TEST-PLAN.md](TEST-PLAN.md).

## Tenant isolation

- Staging and production share no data store, secret or sign-in database (table above), so no tenant data or setting crosses environments.
- The cross-tenant suite runs twice before every production release: the database suite on a real Postgres with row-level security (test job), and the live suite against the staging Worker (staging gate). Either failing blocks the release.

## Screenshots

- `claude.png`: the sales chart widget in claude.ai on production
- `claude-order-form.png`: the order form widget in claude.ai
- `chatgpt.png`: the orders table widget in ChatGPT on production
- `chatgpt-isolation.png`: ChatGPT (company B) can't find company A's order SO-1296
- `ci.png`: the release pipeline, all four jobs green

## Project defence video (milestone)

_To be added: the recorded project defence (milestone)._

## Practice questions and reflection

_To be added at the end of the bootcamp._
