// Step 17: custom spans for Cloudflare Workers traces.
//
// A TRACE is the path of one request through everything it touched. Cloudflare
// already traces the request itself and every fetch, D1, KV and Durable Object
// call (cloudflare.config.ts: observability.traces). What it cannot see is OUR work
// inside a request, such as "the tenant transaction on Neon" or "send to the
// import queue". span() wraps such a piece of work in a named CUSTOM SPAN, so
// in the dashboard one tool call shows up as:
//
//   POST /mcp
//     └ tool create_order
//         └ db.transaction (company tier, ms)
//         └ queue.send events
//
// Why is the tracer handed in (setTracer) instead of imported here?
// `tracing` comes from the module "cloudflare:workers", which exists only in
// the Workers runtime. src/db.ts and the other modules that call span() are
// also loaded by the Node.js tests against Neon (test/**/*.node.test.ts), where
// that import would crash. So src/index.ts (Worker only) imports `tracing` and
// calls setTracer() once; anywhere else span() simply runs the work untraced.
//
// Attributes: ids, names, counts and durations only. Never a token, a secret,
// an email, a customer's name or SQL text.

/** The part of Cloudflare's Tracing API this file uses. */
export type SpanLike = {
  setAttribute(key: string, value: string | number | boolean): unknown;
  recordException?(exception: { name?: string; message: string; code: string | number }): unknown;
};
export type TracerLike = {
  enterSpan<T>(name: string, callback: (span: SpanLike) => T): T;
};

let tracer: TracerLike | undefined;

/** Called once from src/index.ts with `tracing` from "cloudflare:workers". */
export function setTracer(t: TracerLike | undefined): void {
  tracer = t;
}

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

/**
 * Runs `fn` inside a custom span called `name` (or untraced when there is no
 * tracer). The span ends when fn's promise settles, success or failure; a
 * failure is recorded on the span by its error TYPE only, then rethrown.
 */
export async function span<T>(name: string, attributes: SpanAttributes, fn: () => Promise<T>): Promise<T> {
  if (!tracer) return fn();
  return tracer.enterSpan(name, async (s) => {
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined) s.setAttribute(key, value);
    try {
      return await fn();
    } catch (error) {
      s.setAttribute("error.type", errorType(error));
      throw error;
    }
  });
}

/**
 * A short, safe label for an error, for logs and spans: the error's class or
 * code (e.g. "ECONNRESET", "TypeError", "23505"), never its message, which can
 * contain SQL, an email or a connection string.
 */
export function errorType(error: unknown): string {
  if (error && typeof error === "object") {
    const e = error as { code?: unknown; name?: unknown };
    if (typeof e.code === "string" && /^[\w.-]{1,40}$/.test(e.code)) return e.code;
    if (typeof e.name === "string" && /^\w{1,40}$/.test(e.name)) return e.name;
  }
  return "unknown";
}
