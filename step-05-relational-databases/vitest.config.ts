import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the real Workers runtime (Miniflare), using the
// same wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // Read our D1 migrations here (in Node.js) and hand them to the tests,
  // which apply them to a fresh, empty test database (see test/setup.ts).
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests call the Worker at http://localhost, so the auth server
            // must believe that is its address (issuer and /mcp audience).
            BETTER_AUTH_URL: "http://localhost",
            // A fixed, test-only secret. Never used outside the tests.
            BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
