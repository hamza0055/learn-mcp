import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The factory. createMcpHandler calls it once for EVERY request, so each
// request gets its own fresh McpServer (a new "cashier"). Tools are
// registered here, inside the factory, never at module level.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  // Tool 1: greet
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say a friendly hello to a person by name. Use this when the user asks you to greet or welcome someone.",
      inputSchema: z.object({
        name: z.string().min(1).describe("The name of the person to greet, for example \"Hamza\""),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! 👋 Welcome to Stockroom.` }],
    }),
  );

  // Tool 2: get_time
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time. Pass an IANA timezone such as \"Asia/Karachi\" or \"Europe/London\" to see the time there. If no timezone is given, the time is in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .optional()
          .describe("Optional IANA timezone name, for example \"Asia/Karachi\". Defaults to UTC."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      try {
        const time = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
        return { content: [{ type: "text", text: `The time in ${zone} is ${time}.` }] };
      } catch {
        // Intl throws a RangeError for an unknown timezone such as "Mars/Moon".
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA timezone. Try one like "Asia/Karachi" or "America/New_York".`,
            },
          ],
        };
      }
    },
  );

  return server;
}

// The handler is created ONCE, when the Worker starts (the "bank building").
// It holds no data about any request; it only knows how to call the factory.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
