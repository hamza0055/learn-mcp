// Per-user rate limit for WRITE tools (step 11): at most 20 calls a minute.
//
// Instead of remembering to add a check at the top of every write tool (and
// one day forgetting), we wrap server.registerTool ONCE, before any tool is
// registered. Every tool whose annotations do NOT say readOnlyHint: true gets
// the check in front of its handler. A new write tool added later is limited
// automatically; test/user-state.test.ts checks that every write tool is.
//
// The count itself lives in the user's UserState Durable Object (exact, not
// approximate), so two parallel calls can't both slip past the limit.
import type { McpServer } from "@modelcontextprotocol/server";
import type { LimitCheck } from "./user-state";
import type { ToolResult } from "./tool-results";

/** The clear, recoverable error the model sees when the limit is reached. */
export function rateLimitError(check: Extract<LimitCheck, { allowed: false }>): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `Rate limit reached: you can make at most ${check.limit} changes (write-tool calls) per ${check.windowSeconds} seconds. ` +
          `Nothing was done by this call. Try again in ${check.retryAfterSeconds} seconds; calling again sooner will fail the same way, ` +
          `so tell the user and wait instead of retrying right away.`,
      },
    ],
    structuredContent: { error: "rate_limited", retry_after_seconds: check.retryAfterSeconds, limit: check.limit, window_seconds: check.windowSeconds },
  };
}

/**
 * Makes every write tool registered on `server` from now on call `check`
 * first. `check` counts the call if it is allowed.
 */
export function limitWriteTools(server: McpServer, check: () => Promise<LimitCheck>): void {
  // registerTool is generic over each tool's own schemas. The wrapper doesn't
  // look at them, it passes everything through unchanged, so it types the
  // pieces loosely: `any` here is on purpose and stays inside this function.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  type Handler = (...args: any[]) => any;
  const register = server.registerTool.bind(server) as (name: string, config: any, handler: Handler) => unknown;
  const wrapped = (name: string, config: any, handler: Handler) => {
    if (config?.annotations?.readOnlyHint === true) return register(name, config, handler);
    return register(name, config, async (...args: unknown[]) => {
      const result = await check();
      if (!result.allowed) return rateLimitError(result);
      return handler(...args);
    });
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */
  server.registerTool = wrapped as typeof server.registerTool;
}
