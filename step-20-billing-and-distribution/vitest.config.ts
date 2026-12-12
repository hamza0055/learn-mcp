import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the real Workers runtime (Miniflare), using the
// same cloudflare.config.ts as `cf dev` and `cf deploy`.
export default defineConfig(async () => {
  // Read our D1 migrations here (in Node.js) and hand them to the tests,
  // which apply them to a fresh, empty test database (see test/setup.ts).
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  // Locally, the Hyperdrive binding connects straight to the dev branch as
  // mcp_connector (CONNECTOR_DATABASE_URL in .dev.vars), like `wrangler dev`.
  const devVars = existsSync(".dev.vars") ? readFileSync(".dev.vars", "utf8") : "";
  const connector = devVars.match(/^CONNECTOR_DATABASE_URL=(.+)$/m)?.[1].trim();
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??= connector ?? "postgresql://nobody:nothing@127.0.0.1:5432/none";
  // The dedicated database: same login, other database name (stockroom_enterprise).
  const enterprise = connector ? Object.assign(new URL(connector), { pathname: "/stockroom_enterprise" }).href : undefined;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??= enterprise ?? "postgresql://nobody:nothing@127.0.0.1:5432/none";
  return {
    plugins: [
      cloudflareTest({
        // Step 18: read cloudflare.config.ts (mode "test" -> the local shape,
        // all bindings simulated locally).
        config: true,
        // Never reach Cloudflare from the tests: the AI binding stays local
        // (and unused, because EMBEDDER is "test"), so tests and CI need no
        // network and no Cloudflare login.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests call the Worker at http://localhost, so the auth server
            // must believe that is its address (issuer and /mcp audience).
            BETTER_AUTH_URL: "http://localhost",
            // A fixed, test-only secret. Never used outside the tests.
            BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789",
            // Step 16: the confirmation sealing key (a Wrangler secret when live).
            REQUEST_STATE_KEY: "test-only-request-state-key-0123456789abcdef",
            // Step 20: fake Stripe secrets. The webhook secret signs the test
            // events; the key is not a test key on purpose, so no test can
            // ever reach Stripe's API (src/stripe.ts refuses it).
            STRIPE_WEBHOOK_SECRET: "whsec_test_only_0123456789abcdef",
            STRIPE_SECRET_KEY: "not-a-stripe-key",
            // The Workers test runtime can't load pg, so the billing gate uses
            // this plan instead of Neon (src/index.ts planFromNeon). Team, so
            // the older tests never hit a limit. Never set in cloudflare.config.ts.
            TEST_FIXED_PLAN: "team",
            // The deterministic test embedder, never Workers AI.
            EMBEDDER: "test",
          },
        },
      }),
    ],
    // test/matrix and test/**/*.node.test.ts run separately, in Node.js
    // against Neon (vitest.matrix.config.ts): the Workers test runtime can't load pg.
    test: {
      setupFiles: ["./test/setup.ts"],
      exclude: ["test/matrix/**", "test/**/*.node.test.ts", "node_modules/**"],
    },
  };
});
