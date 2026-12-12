// Step 21 (capstone): Stockroom Inventory, configured for the Cloudflare CLI (cf 1.0).
//
// A NEW product, not the sales server: its own Workers, sign-in databases and
// Neon project (stockroom-inventory). Two stages, like step 18:
//
//   mode          when                                          Worker name                  Neon branch (project stockroom-inventory)
//   development   npm run dev   (cf dev, on this computer)      (local only)                 dev      (CONNECTOR_DATABASE_URL in .dev.vars)
//   test          npm test      (Vitest, on this computer)      (local only)                 dev
//   staging       npm run deploy:staging  (and CI on push)      learn-mcp-step-21-staging    staging
//   production    npm run deploy:production (CI after approval) learn-mcp-step-21            main
//
// What it binds, and why (NOTES.md "Architecture" has the full reasoning):
//   AUTH_DB        D1, sign-in data only (Better Auth + organization plugin)
//   HYPERDRIVE     Neon, the business records, as the least-privilege mcp_connector
//   USER_STATE     Durable Object per user: rate limits + single-use confirmations (extra 2)
//   PO_APPROVAL    Workflow: purchase-order approval, sending and delivery wait (extra 1)
// Nothing else: no KV, no queues, no cron, no Workers AI. The client didn't
// need them (NOTES.md says why for each one we left out).
//
// No secret is in this file: it is committed. Secrets live in .dev.vars
// (local, git-ignored) and in Cloudflare's secret store (deployed).
import { bindings, defineConfig, exports } from "cf/config";
// The Worker's entry module. The "cf-worker" import attribute lets cf type
// the Worker's own exports (exports.default in the tests, the classes).
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The account (third free account; its workers.dev subdomain is
// learn-mcp-step-16). Pinning it means a deploy from this folder can only
// ever go to this account.
const ACCOUNT_ID = "25526ae4164e2c7883b08d004e0bf560";
const SUBDOMAIN = "learn-mcp-step-16.workers.dev";

// Every resource that differs between staging and production, in one table.
// The ids come from the create commands in NOTES.md (cf d1 create,
// npm run connector-role -- --hyperdrive --stage ...).
const STAGES = {
  staging: {
    worker: "learn-mcp-step-21-staging",
    d1: { name: "learn-mcp-step-21-staging-auth", id: "d6fea158-3aea-4eef-8cef-53ad9260e5ea" },
    hyperdrive: "a04d619b79094a698aa54b24731ef95b", // Neon stockroom-inventory / staging / neondb
  },
  production: {
    worker: "learn-mcp-step-21",
    d1: { name: "learn-mcp-step-21-auth", id: "e2b81a71-fd43-4229-bc52-56fac9fd1fdb" },
    hyperdrive: "eca798007912446c865cdacdf84a3cbc", // Neon stockroom-inventory / production / neondb
  },
} as const;

type Stage = keyof typeof STAGES;

export default defineConfig(({ mode }) => {
  // Local modes (cf dev = "development", Vitest = "test") use the STAGING
  // shape, so a local mistake can never point at production. Commands with
  // no mode (cf d1 list ...) get production, the real Worker's name.
  const stage: Stage = mode === "staging" || mode === "development" || mode === "test" ? "staging" : "production";
  if (mode !== undefined && !["development", "test", "staging", "production"].includes(mode)) {
    throw new Error(`Unknown mode "${mode}": use development, test, staging or production.`);
  }
  const s = STAGES[stage];
  const worker = s.worker;
  // The Workflow is named per Worker, so staging runs never mix with production's.
  const workflowName = `${worker}-po-approval`;

  return {
    accountId: ACCOUNT_ID,
    worker: {
      name: worker,
      compatibilityDate: "2026-12-12", // the day this step was created (UTC)
      entrypoint,
      // Workers Logs + traces, every request (sampling 1): structured JSON
      // lines (org, requestId, tool, outcome, ms) and custom spans.
      observability: {
        enabled: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: 1 },
      },
      env: {
        // The Worker's public address: token issuer and the /mcp audience.
        // Locally, .dev.vars overrides it (http://localhost:8788).
        BETTER_AUTH_URL: bindings.text(`https://${worker}.${SUBDOMAIN}`),
        // "staging" or "production", shown by whoami and in every log line.
        STAGE: bindings.text(stage),
        // Deployed with `npx cf workers secrets update <NAME> --worker <worker>`, never in this file.
        BETTER_AUTH_SECRET: bindings.secret(),
        REQUEST_STATE_KEY: bindings.secret(),
        // D1: sign-in data only. Migrations: migrations/ (the default --dir).
        AUTH_DB: bindings.d1({ name: s.d1.name, id: s.d1.id }),
        // Hyperdrive in front of Neon, as mcp_connector, query caching OFF.
        // Locally cf dev and the tests connect straight to the dev branch
        // (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE).
        HYPERDRIVE: bindings.hyperdrive({ id: s.hyperdrive }),
        // One Durable Object per user, named org:<orgId>:user:<userId>.
        USER_STATE: bindings.durableObject({ worker, exportName: "UserState" }),
        // The purchase-order approval Workflow (src/po-workflow.ts).
        PO_APPROVAL: bindings.workflow({ name: workflowName, worker, exportName: "PurchaseOrderWorkflow" }),
      },
      exports: {
        UserState: exports.durableObject({ storage: "sqlite" }),
        PurchaseOrderWorkflow: exports.workflow({ name: workflowName }),
      },
    },
  };
});
