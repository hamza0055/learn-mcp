# Release checklist: Stockroom Inventory (step 21)

Two Workers on Cloudflare account 3, built from one `cloudflare.config.ts`:

| | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| URL | https://learn-mcp-step-21-staging.learn-mcp-step-16.workers.dev/mcp | https://learn-mcp-step-21.learn-mcp-step-16.workers.dev/mcp |
| Mode | `--mode staging` | `--mode production` |
| Neon (project stockroom-inventory) | branch `staging` | branch `production` |
| Sign-in (D1) | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Hyperdrive (caching off) | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| Workflow | `learn-mcp-step-21-staging-po-approval` | `learn-mcp-step-21-po-approval` |
| Secrets | its own `BETTER_AUTH_SECRET`, `REQUEST_STATE_KEY` | its own (different) values |
| Who deploys | CI, on every push to `main` that passes the tests | CI, after the staging gate **and a person's approval** |

Local development uses the Neon branch `dev` (`.dev.vars`).

## 1. Before a release

- [ ] Bump `version` in `package.json`, the `McpServer` version in `src/index.ts` and `widgets/shared/useWidget.ts` (semver: patch = a fix; minor = a new tool or optional field; major = a removed or renamed tool or argument, kept working for one release first, because clients' saved prompts use the old name)
- [ ] Add a `CHANGELOG.md` entry: version, date, what changed for the user in plain words, any migration
- [ ] A tool's name, description or schema changed? Re-run the eval set (descriptions are prompts): `evals/prompts.json`, by hand in claude.ai and ChatGPT, or `npm run evals` with an API key
- [ ] New Neon migration? `$env:STAGE="staging"; npm run migrate` first, and `$env:STAGE="production"; npm run migrate` only after the release is approved. Migrations only ADD (a new column with a default, a new table); never drop or rename in the same release as the code that stops using it
- [ ] New D1 migration? `npx cf d1 migrations apply <staging id> --dir migrations`, then the production id after approval
- [ ] New secret? Set it on BOTH Workers yourself before the deploy (`npx cf workers secrets update <NAME> --worker learn-mcp-step-21-staging`, then `--worker learn-mcp-step-21`)

## 2. Ship it (`.github/workflows/step-21-release.yml`)

1. Push to `main` in GitHub Desktop.
2. **test**: architecture check, typecheck, both builds, Worker tests (76), database + cross-tenant suite (35) on a throwaway Postgres.
3. **staging**: `cf build --mode staging`, then `cf deploy --prebuilt` of exactly that build.
4. **staging-gate**: smoke check, then the live cross-tenant suite against staging (any leak blocks the release); the Claude API evals too when an API key secret is set.
5. **production**: waits for approval (GitHub → Actions → the run → **Review deployments**). Before approving:
   - [ ] In claude.ai on **staging**: "show me our stock" (stock table), "what should I reorder?" (reorder form), approve a big order (PO card), "how is the stockroom doing?" (dashboard)
   - [ ] Cancel an order: the confirmation asks you to type the number
   - [ ] Staging logs (Workers & Pages → `learn-mcp-step-21-staging` → Logs) show no new `error` lines since the deploy
6. After approval: build for production, deploy that build, smoke check (`node scripts/smoke.mjs <production url>`).

7. A tool's schema or description changed? ChatGPT keeps its own copy of the tool list: refresh the app (ChatGPT → Settings → Apps → Stockroom Inventory → Refresh), and tell clients to do the same. claude.ai reads the list again on the next chat.

By hand (no CI): `npm run deploy:staging`, `npm run deploy:production`.

## 3. Gradual rollout (for a risky change)

```text
npx cf workers versions create --prebuilt --mode production --message "0.21.1: <what changed>"
npx cf workers deployments create --worker learn-mcp-step-21 --strategy percentage --versions '[{"version_id":"<OLD>","percentage":90},{"version_id":"<NEW>","percentage":10}]'
   ... watch for 15 minutes (section 5) ...
npx cf workers deployments create --worker learn-mcp-step-21 --strategy percentage --versions '[{"version_id":"<NEW>","percentage":100}]'
```

While the split is active a user's requests can land on either version, so both must work with the same database schema.

## 4. Rollback (one command)

When production misbehaves after a release, **roll back first, then fix** through the pipeline:

```text
npx cf workers deployments list --worker learn-mcp-step-21          # the last good version id
npx cf workers deployments create --worker learn-mcp-step-21 --strategy percentage --versions '[{"version_id":"<LAST GOOD>","percentage":100}]'
node scripts/smoke.mjs https://learn-mcp-step-21.learn-mcp-step-16.workers.dev
```

- A rollback changes only the code. It doesn't undo a migration, a changed secret or data already written: that is why migrations only add. If a secret changed since that version, set the old one back first.
- Purchase-order Workflow runs already in flight keep going on the version they started on; their state is safe.
- Bad data (for example a wrong stock movement) is never deleted: the ledger is append-only, so record a correcting movement (`record_stock_movement` with reason `adjustment` or `count`).
- Database emergency: Neon keeps history, so a branch can be restored to a time before the problem (Neon console → Backup & Restore). Restore **staging** first to check, and tell the client before touching production data.
- Write what happened in `CHANGELOG.md` under the bad version.

### Practice rollout and rollback, done on staging (12 Dec 2026, UTC)

| Time (UTC) | Deployment | Traffic | What it was |
| --- | --- | --- | --- |
| 13:55:36 | `4420daf0` | version A `9d010834` 100% | first staging deploy |
| 14:01:52 | `5cd65822` | A 90% + B `074bdc05` 10% | gradual rollout of release B (`cf workers versions create`) |
| 14:02:03 | `2b22bdeb` | B 100% | promoted B; health check answered (401 = sign-in required, as expected) |
| 14:02:14 | `93e369e0` | **A 100%** | **rollback**, pretending B was bad; health check answered |

Each step was one command and took about 10 seconds.

## 5. What to watch in the first hour

Cloudflare dashboard → Workers & Pages → `learn-mcp-step-21` → Observability / Logs:

| What | Roll back if |
| --- | --- |
| Error rate on `/mcp` | more than a few `error` lines a minute, or any `TenantRoutingError` |
| `audit_tool_call` lines with `result: "exception"` | any new `errorType` that wasn't there before |
| Workflows → `learn-mcp-step-21-po-approval` | runs stuck in `errored` |
| A sign-in in claude.ai | it fails |
