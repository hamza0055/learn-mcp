// ⚠️ A DELIBERATELY BAD tool, kept only for the comparison in
// TOOL-DESIGN-COMPARISON.md. It is NOT registered on the live server
// (src/index.ts never imports this file), so no model ever sees it.
//
// It does the same job as create_note, but breaks every rule from step 2.

import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    // ❌ Vague name: "save" what? A note, an order, a file?
    "save",
    {
      // ❌ No title, no description: the model must guess from the name alone.
      // ❌ Loose schema: every field optional, no limits, no enum, no .describe().
      //    "type" accepts anything ("phone", "CALL", "asdf"), and "data" may be
      //    empty or 1 MB long.
      inputSchema: z.object({
        who: z.string().optional(),
        type: z.string().optional(),
        data: z.string().optional(),
      }),
      // ❌ No annotations: the host must assume the worst about side effects.
    },
    async ({ who, type, data }) => {
      // ❌ Throws instead of returning a recoverable isError result.
      if (!data) throw new Error("bad input");
      const id = crypto.randomUUID();
      await env.NOTES.put(`note:${id}`, JSON.stringify({ who, type, data }));
      // ❌ Bare "ok": no id, so the model cannot get, list or delete what it made.
      // ❌ No structuredContent.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
