// Step 18: the Worker's configuration for the Cloudflare CLI (cf 1.0).
// It replaces step 17's wrangler.jsonc (converted with `npx cf migrate`).
//
// ONE file, THREE modes. cf calls the function below with the mode:
//
//   mode          when                                         Worker name                   Neon branch (project learn-mcp-3)
//   development   npm run dev   (cf dev, on this computer)     (local only, never deployed)  step-18-dev     (CONNECTOR_DATABASE_URL in .dev.vars)
//   test          npm test      (Vitest, on this computer/CI)  (local only, never deployed)  step-18-dev / CI's throwaway Postgres
//   staging       npm run deploy:staging  (cf deploy --mode staging)    learn-mcp-step-18-staging     step-18-staging
//   production    npm run deploy:production (cf deploy --mode production) learn-mcp-step-18           step-18
//
// Staging and production share NOTHING: each has its own Worker, sign-in
// database (D1), KV cache, Hyperdrive configs (so its own Neon branch), queues,
// Workflow, Durable Objects (they belong to the Worker) and secrets
// (BETTER_AUTH_SECRET, REQUEST_STATE_KEY: set per Worker with
// `npx cf workers secrets update <NAME> --worker <worker name>`). So a
// company, a user or a token made on staging can never reach production.
//
// Durable Objects and the Workflow are classes of THIS Worker, so each mode's
// Worker gets its own copies automatically; only names that are global in the
// account (queues, the Workflow name) carry the mode.
//
// No secret is in this file: it is committed. Secrets live in .dev.vars
// (local, git-ignored) and in Cloudflare's secret store (deployed).
import { bindings, defineConfig, exports, triggers } from "cf/config";
// The Worker's entry module. The "cf-worker" import attribute lets cf type
// the Worker's own exports (exports.default in the tests, the classes).
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The account (third free account, hamza.hanif0044; its workers.dev subdomain
// is learn-mcp-step-16). Pinning it means a deploy from this folder can only
// ever go to this account.
const ACCOUNT_ID = "25526ae4164e2c7883b08d004e0bf560";
const SUBDOMAIN = "learn-mcp-step-16.workers.dev";

// Every resource that differs between staging and production, in one table.
// The ids come from the create commands in NOTES.md (cf d1 create,
// cf kv namespaces create, npm run connector-role -- --hyperdrive ...).
const STAGES = {
  staging: {
    worker: "learn-mcp-step-18-staging",
    d1: { name: "learn-mcp-step-18-staging-auth", id: "5f38c598-5c48-4f7a-87f0-a90dfd3b42c7" },
    kv: "eb9b8d732d2b408ea5612b3aa92b1172",
    hyperdrive: "7f62a4bf08994fc2a4a22905e887735c", //            Neon learn-mcp-3 / step-18-staging / neondb
    hyperdriveEnterprise: "c1482dc6fc4449db98b52d849855c2a6", // ... / stockroom_enterprise
    // Custom domain: none on staging; it is tested on its workers.dev URL.
    domains: [] as string[],
  },
  production: {
    worker: "learn-mcp-step-18",
    d1: { name: "learn-mcp-step-18-auth", id: "f2a53b58-0f95-43df-84c0-f9e509a814de" },
    kv: "8fa42974110143fcbb0cd2ae89b8edeb",
    hyperdrive: "3cea80427d924733892c3ba21b630506", //          Neon learn-mcp-3 / step-18 / neondb
    hyperdriveEnterprise: "80159a38535e4be9800ca058fed605fc",
    // Custom domain: put the hostname here (for example "mcp.example.com",
    // a zone in this Cloudflare account) and `cf deploy` attaches it. Then
    // change BETTER_AUTH_URL below to it: tokens name the URL they were
    // issued for, so clients must reconnect after the switch.
    domains: [] as string[],
  },
} as const;

type Stage = keyof typeof STAGES;

export default defineConfig(({ mode }) => {
  // Local modes (cf dev = "development", Vitest = "test") use the STAGING
  // shape: nothing they do leaves this computer (local D1, KV, queues and
  // Workflow are simulated; Hyperdrive goes to the dev branch), and a
  // mistake can never point at production. Commands that run with no mode
  // (cf d1 list, cf auth ...) get production, the real Worker's name.
  const stage: Stage = mode === "staging" || mode === "development" || mode === "test" ? "staging" : "production";
  if (mode !== undefined && !["development", "test", "staging", "production"].includes(mode)) {
    throw new Error(`Unknown mode "${mode}": use development, test, staging or production.`);
  }
  const s = STAGES[stage];
  const worker = s.worker;
  // Queues and the Workflow are named per Worker: a queue has ONE consumer,
  // so if staging and production shared a queue, one would eat the other's messages.
  const q = {
    imports: `${worker}-order-imports`,
    importsDlq: `${worker}-order-imports-dlq`,
    events: `${worker}-events`,
    eventsDlq: `${worker}-events-dlq`,
  };
  const workflowName = `${worker}-sales-report`;

  return {
    accountId: ACCOUNT_ID,
    worker: {
      name: worker,
      compatibilityDate: "2026-12-04", // the newest date the bundled workerd supports
      // Step 15: webhook deliveries go out over the public internet, even to
      // this Worker's own /demo-inbox (without it Cloudflare refuses: 1042).
      compatibilityFlags: ["global_fetch_strictly_public"],
      entrypoint,
      domains: [...s.domains],
      // Step 17: Workers Logs + traces, every request (sampling 1).
      observability: {
        enabled: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: 1 },
      },
      triggers: [
        // Step 15: the outbox safety net, every 10 minutes.
        triggers.scheduled({ schedule: "*/10 * * * *" }),
        // Step 12: bulk order imports (5 x 50 rows per batch, gentle on Neon).
        triggers.queue({ name: q.imports, maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 3, maxConcurrency: 2, deadLetterQueue: q.importsDlq }),
        triggers.queue({ name: q.importsDlq, maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 5 }),
        // Step 15: events, small batches sent quickly.
        triggers.queue({ name: q.events, maxBatchSize: 10, maxBatchTimeout: 2, maxRetries: 4, maxConcurrency: 5, deadLetterQueue: q.eventsDlq }),
        triggers.queue({ name: q.eventsDlq, maxBatchSize: 10, maxBatchTimeout: 5 }),
      ],
      env: {
        // The Worker's public address: token issuer and the /mcp audience.
        // Locally, .dev.vars overrides it (http://localhost:8788).
        BETTER_AUTH_URL: bindings.text(`https://${worker}.${SUBDOMAIN}`),
        // Which embedder: "workers-ai" (bge-m3) live, "test" in the tests.
        EMBEDDER: bindings.text("workers-ai"),
        // Deployed with `npx cf workers secrets update`, never in this file.
        BETTER_AUTH_SECRET: bindings.secret(),
        REQUEST_STATE_KEY: bindings.secret(),
        // D1: sign-in data only. Migrations: migrations/ (the default --dir),
        // applied with `npx cf d1 migrations apply <id>` (remote unless --local).
        AUTH_DB: bindings.d1({ name: s.d1.name, id: s.d1.id }),
        // Hyperdrive in front of Neon, as the least-privilege mcp_connector,
        // query caching OFF. Locally cf dev and the tests connect straight to
        // the dev branch (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>).
        HYPERDRIVE: bindings.hyperdrive({ id: s.hyperdrive }),
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: s.hyperdriveEnterprise }),
        // KV: per-company settings cache (keys start with org:<orgId>:).
        CACHE: bindings.kv({ id: s.kv }),
        ORDER_IMPORTS: bindings.queue({ name: q.imports }),
        EVENTS: bindings.queue({ name: q.events }),
        // Step 11 and 15: Durable Objects of this Worker.
        USER_STATE: bindings.durableObject({ worker, exportName: "UserState" }),
        COMPANY_EVENTS: bindings.durableObject({ worker, exportName: "CompanyEvents" }),
        // Step 13: the year-end sales report Workflow.
        SALES_REPORT: bindings.workflow({ name: workflowName, worker, exportName: "SalesReportWorkflow" }),
        // Workers AI: bge-m3 embeddings.
        AI: bindings.ai({}),
      },
      // The classes this Worker exports. (wrangler.jsonc's Durable Object
      // "migrations" v1 and v2 become these entries.)
      exports: {
        UserState: exports.durableObject({ storage: "sqlite" }),
        CompanyEvents: exports.durableObject({ storage: "sqlite" }),
        SalesReportWorkflow: exports.workflow({ name: workflowName }),
      },
    },
  };
});
