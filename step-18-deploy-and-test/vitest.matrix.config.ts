import { defineConfig } from "vitest/config";

// The data matrix (test/matrix) runs in plain Node.js against the REAL dev
// branch on Neon: row-level security lives in Postgres, so only a real
// Postgres can prove it. It needs DATABASE_URL (owner) and
// CONNECTOR_DATABASE_URL (mcp_connector) in .dev.vars.
export default defineConfig({
  // Step 18: SKILL.md files are imported with "?raw" (src/skills/index.ts),
  // which Vite, and so Vitest in Node.js, turns into the file's text by
  // itself. (Step 10 to 17 needed a small "markdown-as-text" plugin here,
  // because Wrangler's "rules" did that job in the Worker.)
  test: {
    include: ["test/matrix/**/*.test.ts", "test/**/*.node.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
