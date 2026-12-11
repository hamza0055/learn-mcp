# Release checklist: Stockroom MCP server (step 18)

Two Workers on Cloudflare account 3, built from one `cloudflare.config.ts`:

| | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| URL | https://learn-mcp-step-18-staging.learn-mcp-step-16.workers.dev/mcp | https://learn-mcp-step-18.learn-mcp-step-16.workers.dev/mcp |
| Mode | `--mode staging` | `--mode production` |
| Neon (project learn-mcp-3) | branch `step-18-staging` | branch `step-18` |
| Who deploys | CI, on every push to `main` that passes the tests | CI, after the staging gate **and a person's approval** |

## 1. Versioning and changelog

- [ ] Bump `version` in `package.json` (and the server's `McpServer` version in `src/index.ts`, and `widgets/shared/useWidget.ts`) using semver:
  - **patch** (0.18.0 → 0.18.1): a fix, nothing a client sees changes shape
  - **minor** (0.18.x → 0.19.0): a new tool, a new optional field
  - **major**: a removed or renamed tool, field or argument. Don't ship one in one go: keep the old name working for at least one release, say so in its description, then remove it (a client's saved prompts and code still use the old one)
- [ ] Add an entry at the top of `CHANGELOG.md`: version, date, what changed for the user in plain words, and any migration (Neon or D1)
- [ ] A tool's name, description or schema changed? Then the evals must still pass (they run in CI on staging): descriptions are prompts
- [ ] New Neon migration? Run it on `step-18-staging` first (`npm run migrate:all` with `.dev.vars.staging`), and only after the release is approved on `step-18`. Migrations only add (new column with a default, new table): never drop or rename in the same release as the code that stops using it
- [ ] New D1 migration? `npx cf d1 migrations apply <staging-db-id> --dir migrations`, then the production id after approval
- [ ] New secret? Set it on BOTH Workers yourself before the deploy: `npx cf workers secrets update <NAME> --worker learn-mcp-step-18-staging`, then `--worker learn-mcp-step-18`

## 2. Ship it (the pipeline does this; `.github/workflows/step-18-release.yml`)

1. Push to `main` in GitHub Desktop.
2. **test**: architecture check, typecheck, both modes build, Worker tests, cross-tenant + database suite on a throwaway Postgres.
3. **staging**: `cf build --mode staging`, then `cf deploy --prebuilt` of exactly that build.
4. **staging-gate**: the cross-tenant suite against the staging Worker (`scripts/cross-tenant-live.mjs`, any leak blocks), then the Claude API evals against staging with `--gate` (blocks if the pass rate drops under `evals/release-gate.json`).
5. **production**: waits for approval (GitHub → Actions → the run → **Review deployments** → approve). Before approving:
   - [ ] Run this repo's `TEST-PLAN.md` sections 2 and 3 on **staging** in claude.ai (a widget and a confirmation)
   - [ ] Staging logs show no new `error` lines since the deploy
6. After approval: `cf build --mode production`, `cf deploy --prebuilt`, smoke check.

By hand (no CI), the same commands are `npm run deploy:staging` and `npm run deploy:production`.

## 3. Gradual rollout (for a risky change)

Instead of `cf deploy` (which sends 100% at once), upload the new version without traffic, then move traffic in steps:

```text
npx cf workers versions create --prebuilt --mode production --message "0.18.1: <what changed>"
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<OLD>","percentage":90},{"version_id":"<NEW>","percentage":10}]'
   ... watch for 15 minutes (section 5) ...
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<NEW>","percentage":100}]'
```

`npx cf workers deployments list --worker learn-mcp-step-18` shows which versions take traffic now, newest first. A user's requests can land on either version while the split is active, so both versions must work with the same database schema.

## 4. Rollback (one command)

When production misbehaves after a release, **roll back first, then fix** through the pipeline:

```text
npx cf workers deployments list --worker learn-mcp-step-18      # find the last good version id
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<LAST GOOD>","percentage":100}]'
```

- A rollback changes only the **code**. It doesn't undo a database migration, a changed secret or data already written, which is why migrations only add (section 1). If a secret changed since that version, Cloudflare refuses the rollback; set the old secret back first (don't use `--bypass-deployment-checks` unless you know why).
- Durable Objects and the Workflow keep their stored state; in-flight Workflow runs continue on the version they started on.
- Write what happened in `CHANGELOG.md` under the bad version: "rolled back at <time>, because <symptom>".

### Practice rollback, done on staging (11 Dec 2026, UTC)

| Time (UTC) | Deployment | Traffic | What it was |
| --- | --- | --- | --- |
| 10 Dec 16:13 | `a6e99b08` | version A `2968798b` 100% | first staging deploy |
| 11 Dec 10:27:04 | `4f0e8a11` | A 90% + B `845a5953` 10% | gradual rollout of release B (uploaded with `cf workers versions create`) |
| 11 Dec 10:27:31 | `a3f227e0` | B 100% | promoted B; health check 200 |
| 11 Dec 10:27:44 | `969b770d` | **A 100%** | **rollback**, pretending B was bad; health check 200 |

The rollback took one command and about 10 seconds, and the server answered normally right after it.

## 5. What to watch after each release (the first hour)

Cloudflare dashboard → Workers & Pages → `learn-mcp-step-18`:

| Where | What | Roll back if |
| --- | --- | --- |
| **Metrics** | Requests, errors, CPU time per request | The error rate is clearly above the hour before the release |
| **Logs** (Workers Logs) | `audit_tool_call` lines: filter `result != "ok"`, group by `tool` | One tool suddenly fails for every user (`error`), or `denied` jumps for normal users |
| **Traces** | A slow `tools/call`: which span (`db.transaction`, a fetch, a queue send) takes the time | `tools/call` p95 doubles, or a span is new and slow |
| **Queues** | `npx cf queues metrics get <queue-id>`: backlog and the dead-letter queues | Messages pile up in `-dlq` |
| **Workflows** | `npx cf workflows instances list`: new runs `Errored` | Report runs start failing |

From the command line: `npx cf observability tail --worker learn-mcp-step-18` shows the logs live.

Then run `TEST-PLAN.md` on production in claude.ai, Claude Desktop and ChatGPT, and keep the screenshots.
