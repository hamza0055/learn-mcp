// The one place every widget talks to the host, using ONLY the standard
// MCP Apps API (@modelcontextprotocol/ext-apps). Nothing Claude-only or
// ChatGPT-only (no window.openai), so the same widget works in both.
//
//   host -> widget : ontoolresult  (the result of the tool the model called)
//   widget -> host : callServerTool (the host calls OUR server's tool, with
//                    the user's own sign-in, so the server re-checks the
//                    company exactly like any other call)
//   widget -> host : updateModelContext (tell the model what happened)
import { useState } from "react";
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";

export type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;

/** The text of a result (used for error messages). */
export function textOf(result: ToolResult): string {
  return result.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("\n")
    .trim();
}

/**
 * Connects to the host and keeps the latest tool result's structuredContent.
 * T is the shape the tool's outputSchema promises.
 */
export function useWidget<T>(name: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name, version: "0.11.0" },
    capabilities: {},
    autoResize: true, // the iframe grows and shrinks with the content
    // Handlers are set here, BEFORE connecting, so the first result is not missed.
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        if (result.isError) {
          setError(textOf(result) || "The tool returned an error.");
        } else {
          setError(null);
          setData((result.structuredContent ?? null) as T | null);
        }
      };
    },
  });

  // Use the host's colours, fonts and light/dark theme (CSS variables such as
  // --color-text-primary). Our CSS has fallbacks for hosts that send none.
  useHostStyles(app, app?.getHostContext());

  /** Call one of our server's tools from the widget. Errors become text, never a crash. */
  async function callTool(toolName: string, args: Record<string, unknown>): Promise<{ ok: true; result: ToolResult } | { ok: false; message: string }> {
    if (!app) return { ok: false, message: "Not connected to the chat yet. Try again in a moment." };
    try {
      const result = await app.callServerTool({ name: toolName, arguments: args });
      if (result.isError) return { ok: false, message: textOf(result) || "The tool returned an error." };
      return { ok: true, result };
    } catch (e) {
      return { ok: false, message: `This chat app could not run ${toolName} from the widget (${e instanceof Error ? e.message : String(e)}). Ask in the chat instead.` };
    }
  }

  /** Quietly tell the model what the user did in the widget (best effort: not every host supports it). */
  async function tellModel(text: string) {
    try {
      await app?.updateModelContext({ content: [{ type: "text", text }] });
    } catch {
      /* the widget still shows the result; the model just won't know until asked */
    }
  }

  return { app, isConnected, connectError, data, setData, error, setError, callTool, tellModel };
}

/** Rs 12,345.00 */
export function rupees(value: string | number): string {
  const n = Number(value);
  return Number.isFinite(n) ? `Rs ${n.toLocaleString("en-PK", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}` : String(value);
}
