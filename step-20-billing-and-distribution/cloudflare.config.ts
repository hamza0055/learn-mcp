// Step 20: the Worker's configuration for the Cloudflare CLI (cf 1.0),
// copied from step 19. Like step 19 it deploys ONE Worker, learn-mcp-step-20
// (the free account allows only 10 Hyperdrive configs). Step 20 adds billing:
// Stripe secrets, the /stripe/webhook route and the per-company usage meter
// (a Durable Object named org:<orgId>).
//
//   mode          when                                         Worker name           Neon branch (project learn-mcp-3)
//   development   npm run dev   (cf dev, on this computer)     (local only)          step-20-dev  (CONNECTOR_DATABASE_URL in .dev.vars)
//   test          npm test      (Vitest, on this computer)     (local only)          step-20-dev
//   production    npm run deploy (cf deploy --mode production)  learn-mcp-step-20     step-20
//
// Nothing here is shared with step 19: own sign-in database (D1), KV cache,
// Hyperdrive configs (so its own Neon branch), queues, Workflow, Durable
// Objects (they belong to the Worker) and secrets (BETTER_AUTH_SECRET,
// REQUEST_STATE_KEY: `npx cf workers secrets update <NAME> --worker learn-mcp-step-20`;
// step 20 adds STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET, test mode only).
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

// Every resource id, in one table. The ids come from the create commands in
// NOTES.md (cf d1 create, cf kv namespaces create,
// npm run connector-role -- --hyperdrive).
const STAGES = {
  production: {
    worker: "learn-mcp-step-20",
    d1: { name: "learn-mcp-step-20-auth", id: "45eeb81f-11f5-4c4a-8666-06416aeedd4c" },
    kv: "d1c7442a10d549398ee2d240016a725a",
    hyperdrive: "c45d8a9e98334d94a456b19504c1287d", //                      Neon learn-mcp-3 / step-20 / neondb
    hyperdriveEnterprise: "c9c14228b6374f8e9ae9f2e40a094121", // ... / stockroom_enterprise
    domains: [] as string[],
  },
} as const;

type Stage = keyof typeof STAGES;

export default defineConfig(({ mode }) => {
  // Local modes (cf dev = "development", Vitest = "test") use the same shape,
  // but nothing they do leaves this computer: local D1, KV, queues and
  // Workflow are simulated, and Hyperdrive goes to the dev branch.
  const stage: Stage = "production";
  if (mode !== undefined && !["development", "test", "production"].includes(mode)) {
    throw new Error(`Unknown mode "${mode}": use development, test or production.`);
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
      compatibilityDate: "2026-12-04", // the newest date the bundled workerd supports (checked again for step 19)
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
        // Step 20: Stripe, TEST MODE keys only (src/stripe.ts refuses live keys).
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),
        // Step 20: "direct" (our own listing and custom connectors: plans and
        // upgrade links shown) or "chatgpt_directory" (OpenAI's directory rules:
        // same limits, no plans, prices or checkout links).
        LISTING_MODE: bindings.text("direct"),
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
        // Step 20: one usage meter per company, named org:<orgId>.
        COMPANY_USAGE: bindings.durableObject({ worker, exportName: "CompanyUsage" }),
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
        CompanyUsage: exports.durableObject({ storage: "sqlite" }),
        SalesReportWorkflow: exports.workflow({ name: workflowName }),
      },
    },
  };
});
