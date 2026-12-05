import { defineConfig } from "vitest/config";

// The data matrix (test/matrix) runs in plain Node.js against the REAL dev
// branch on Neon: row-level security lives in Postgres, so only a real
// Postgres can prove it. It needs DATABASE_URL (owner) and
// CONNECTOR_DATABASE_URL (mcp_connector) in .dev.vars.
export default defineConfig({
  // Step 10: in the Worker, Wrangler imports src/skills/*/SKILL.md as text
  // (rules in wrangler.jsonc). Node.js can't, so these tests get the same:
  // a .md import becomes a module whose default export is the file's text.
  plugins: [
    {
      name: "markdown-as-text",
      transform(code: string, id: string) {
        if (id.endsWith(".md")) return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
  ],
  test: {
    include: ["test/matrix/**/*.test.ts", "test/**/*.node.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
