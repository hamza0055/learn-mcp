# Changelog: Stockroom MCP server

Newest first. Each entry says what changed for the people using the server, and any migration. See RELEASE.md for how a release ships.

## 0.18.0 (11 Dec 2026)

- **Staging and production.** The server now runs as two separate Workers from one `cloudflare.config.ts`: `learn-mcp-step-18-staging` (Neon branch `step-18-staging`) and `learn-mcp-step-18` (Neon branch `step-18`), each with its own sign-in database, cache, queues, Workflow, Durable Objects and secrets. Accounts made on staging don't exist on production.
- **Built and deployed with the Cloudflare CLI (`cf` 1.0)** instead of Wrangler. The Worker is now bundled by Vite; widgets and skills are imported with `?raw`.
- **Release pipeline**: tests, staging deploy, cross-tenant suite and evals against staging, then a manual approval for production.
- No change to any tool, field or argument. Migrations: none new (Neon 001 to 016, D1 0001 to 0003, applied fresh on the new Neon project `learn-mcp-3`).

## 0.17.0 (10 Dec 2026)

Step 17: tests in the Workers runtime, the eval set, structured logs and traces.
