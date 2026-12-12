// The GUARD in front of every tool: scope check, rate limit and audit log.
//
// Step 11 started this file with a per-user rate limit for WRITE tools (20
// calls a minute). Step 16 makes it the one place every tool call passes:
//
//   1. SCOPE (second guard): the token must carry the scopes the tool needs
//      (src/scopes.ts). /mcp already checked this at the door; checking again
//      here means a tool reached any other way is still refused.
//   2. RATE LIMIT: write tools 20 a minute, read tools 120 a minute, per user,
//      counted exactly in the user's UserState Durable Object.
//   3. PLAN AND USAGE (step 20): the company's plan and monthly usage,
//      checked by the billing gate (src/billing-tools.ts) with the company's
//      usage meter, a Durable Object named org:<orgId>. Every tool passes it;
//      only whoami, get_my_plan and upgrade_plan cost nothing.
//   4. AUDIT LOG: one structured line per call: company, user, request, tool,
//      result and duration. Never the arguments, never the result text, never
//      the token (those can hold personal data or secrets).
//
// Instead of remembering to add these at the top of every tool (and one day
// forgetting), we wrap server.registerTool ONCE, before any tool is
// registered. A tool added later is guarded automatically; tests check it.
import { errorType, span } from "./observability";
import type { McpServer } from "@modelcontextprotocol/server";
import type { LimitCheck } from "./user-state";
import type { ToolResult } from "./tool-results";
import type { TenantContext } from "./tenant";
import { missingScopes } from "./scopes";
import { confirmationFields } from "./confirm";
import { BACKGROUND_TOOLS } from "./plans";

/** The clear, recoverable error the model sees when the limit is reached. */
export function rateLimitError(check: Extract<LimitCheck, { allowed: false }>, kind: "changes (write-tool calls)" | "reads" = "changes (write-tool calls)"): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `Rate limit reached: you can make at most ${check.limit} ${kind} per ${check.windowSeconds} seconds. ` +
          `Nothing was done by this call. Try again in ${check.retryAfterSeconds} seconds; calling again sooner will fail the same way, ` +
          `so tell the user and wait instead of retrying right away.`,
      },
    ],
    structuredContent: { error: "rate_limited", retry_after_seconds: check.retryAfterSeconds, limit: check.limit, window_seconds: check.windowSeconds },
  };
}

export function scopeError(tool: string, missing: string[]): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `403 Forbidden: this connection was not given permission for ${tool} (missing scope ${missing.join(", ")}). ` +
          `Nothing was done. The user can reconnect the app and allow it.`,
      },
    ],
    structuredContent: { error: "insufficient_scope", missing_scopes: missing },
  };
}

/** One word for the audit log, from what the tool returned. Never its text. */
function outcomeOf(result: unknown): string {
  const r = result as { isError?: boolean; resultType?: string; structuredContent?: Record<string, unknown> } | undefined;
  if (r?.resultType === "input_required") return "input_required";
  const sc = r?.structuredContent;
  if (sc?.confirmation_required === true) return "confirmation_asked";
  if (r?.isError) {
    if (sc?.error === "confirmation_refused") return "confirmation_refused";
    if (sc?.error === "rate_limited") return "rate_limited";
    if (sc?.error === "insufficient_scope") return "forbidden_scope";
    if (sc?.error === "usage_limit_reached") return "usage_limit_reached";
    if (sc?.error === "plan_does_not_include") return "plan_does_not_include";
    return "error";
  }
  return "ok";
}

export type GuardDeps = {
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">;
  checkWrite: () => Promise<LimitCheck>;
  checkRead: () => Promise<LimitCheck>;
  /** The token's scopes, as the /mcp guard verified them. */
  scopes: readonly string[];
  /**
   * Step 20: the billing gate. Returns null to let the call run (its units
   * are spent), or the result to send instead. Left out only in old tests.
   */
  billing?: (tool: string, args: Record<string, unknown>, reqCtx: unknown) => Promise<unknown | null>;
  /** Where audit lines go (tests capture them). */
  audit?: (line: Record<string, string | number>) => void;
};

/**
 * Makes every tool registered on `server` from now on pass the guard first.
 * Kept under its old name so step 11's code and tests still read the same.
 */
export function limitWriteTools(server: McpServer, deps: GuardDeps): void {
  const audit = deps.audit ?? ((line) => console.log(JSON.stringify(line)));
  // registerTool is generic over each tool's own schemas. The wrapper doesn't
  // look at them, it passes everything through unchanged, so it types the
  // pieces loosely: `any` here is on purpose and stays inside this function.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  type Handler = (...args: any[]) => any;
  const register = server.registerTool.bind(server) as (name: string, config: any, handler: Handler) => unknown;
  const wrapped = (name: string, config: any, handler: Handler) => {
    const readOnly = config?.annotations?.readOnlyHint === true;
    // Step 20: a background tool may need a COST confirmation; clients
    // without elicitation answer it with the two-call fallback, so its input
    // gets the two optional confirmation fields (taken off again below,
    // before the tool's own code sees its arguments).
    const costConfirmable = BACKGROUND_TOOLS.has(name) && typeof config?.inputSchema?.extend === "function";
    if (costConfirmable) config = { ...config, inputSchema: config.inputSchema.extend(confirmationFields) };
    return register(name, config, async (...args: unknown[]) => {
      const started = Date.now();
      // Step 17: one structured line per tool call (searchable in Workers
      // Logs): company, user and request ids, tool, outcome word, duration,
      // read or write, and on a crash the error's TYPE. Never arguments,
      // results, tokens or personal data.
      const log = (result: string, errorType?: string) =>
        audit({
          event: "audit_tool_call",
          org: deps.ctx.orgId,
          user: deps.ctx.userId,
          requestId: deps.ctx.requestId,
          tool: name,
          kind: readOnly ? "read" : "write",
          result,
          ms: Date.now() - started,
          ...(errorType ? { errorType } : {}),
        });

      const missing = missingScopes(name, deps.scopes);
      if (missing.length) {
        log("forbidden_scope");
        return scopeError(name, missing);
      }
      const limit = readOnly ? await deps.checkRead() : await deps.checkWrite();
      if (!limit.allowed) {
        log("rate_limited");
        return rateLimitError(limit, readOnly ? "reads" : "changes (write-tool calls)");
      }
      if (deps.billing) {
        // The SDK calls handler(args, ctx) for a tool with an input schema.
        const toolArgs = (args.length > 1 ? args[0] : {}) as Record<string, unknown>;
        const reqCtx = args.length > 1 ? args[1] : args[0];
        const gate = await deps.billing(name, toolArgs ?? {}, reqCtx);
        if (gate) {
          log(outcomeOf(gate));
          return gate;
        }
        if (costConfirmable && args.length > 1 && toolArgs) {
          const { confirmation_token: _t, confirm_text: _c, ...rest } = toolArgs;
          args = [rest, ...args.slice(1)];
        }
      }
      // Step 17: the handler runs inside a custom span named after the tool,
      // so database, queue and workflow spans nest under it in the trace.
      return span(`tool ${name}`, { tool: name, org: deps.ctx.orgId, requestId: deps.ctx.requestId }, async () => {
        try {
          const result = await handler(...args);
          log(outcomeOf(result));
          return result;
        } catch (error) {
          log("exception", errorType(error));
          throw error;
        }
      });
    });
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */
  server.registerTool = wrapped as typeof server.registerTool;
}
