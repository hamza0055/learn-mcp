import { defineConfig } from "vitest/config";

// The data matrix (test/matrix) runs in plain Node.js against the REAL dev
// branch on Neon: row-level security lives in Postgres, so only a real
// Postgres can prove it. It needs DATABASE_URL (owner) and
// CONNECTOR_DATABASE_URL (mcp_connector) in .dev.vars.
export default defineConfig({
  test: {
    include: ["test/matrix/**/*.test.ts", "test/**/*.node.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
