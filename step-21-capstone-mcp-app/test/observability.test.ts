// Steps 17 and 21: observability and the eval set, checked in the Workers runtime.
//
//   1. span() and errorType() (src/observability.ts): spans carry only safe
//      attributes, a failure is labelled by its TYPE, and with no tracer the
//      work still runs (the Node.js tests depend on that).
//   2. The audit line of a tool call that CRASHES carries an errorType and no
//      error message (messages can hold SQL, emails or connection strings).
//   3. The eval set (evals/prompts.json) matches the server: every expected
//      tool exists in tools/list, every widget is that tool's real widget, and
//      the live part only uses read-only tools. A renamed tool or widget breaks
//      this test BEFORE it silently breaks the eval run.
import { describe, expect, it, vi } from "vitest";
import { errorType, setTracer, span, type SpanLike, type TracerLike } from "../src/observability";
import { limitWriteTools } from "../src/rate-limit";
import { connectNewUser, rpc } from "./helpers";
import evalSet from "../evals/prompts.json";

/** A fake tracer that records what span() did. */
function recordingTracer() {
  const spans: { name: string; attributes: Record<string, unknown> }[] = [];
  const tracer: TracerLike = {
    enterSpan<T>(name: string, callback: (s: SpanLike) => T): T {
      const attributes: Record<string, unknown> = {};
      spans.push({ name, attributes });
      return callback({ setAttribute: (k, v) => void (attributes[k] = v) });
    },
  };
  return { spans, tracer };
}

describe("custom spans", () => {
  it("wrap the work in a named span with its attributes", async () => {
    const { spans, tracer } = recordingTracer();
    setTracer(tracer);
    try {
      const result = await span("db.transaction", { org: "org_1", skipped: undefined }, async () => 42);
      expect(result).toBe(42);
      expect(spans).toEqual([{ name: "db.transaction", attributes: { org: "org_1" } }]);
    } finally {
      setTracer(undefined);
    }
  });

  it("record a failure by its type only, and rethrow it", async () => {
    const { spans, tracer } = recordingTracer();
    setTracer(tracer);
    try {
      const boom = Object.assign(new Error("password authentication failed for user neondb_owner"), { code: "28P01" });
      await expect(span("db.connect", {}, async () => Promise.reject(boom))).rejects.toBe(boom);
      expect(spans[0].attributes).toEqual({ "error.type": "28P01" });
      expect(JSON.stringify(spans)).not.toContain("password");
    } finally {
      setTracer(undefined);
    }
  });

  it("still run the work when there is no tracer (Node.js tests, scripts)", async () => {
    setTracer(undefined);
    expect(await span("anything", {}, async () => "ran")).toBe("ran");
  });
});

describe("errorType", () => {
  it("gives a code or class name, never the message", () => {
    expect(errorType(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe("ECONNRESET");
    expect(errorType(new TypeError("Cannot read secret@example.com"))).toBe("TypeError");
    expect(errorType("a thrown plain string, e.g. a connection string")).toBe("unknown");
    expect(errorType({ code: "has spaces and a password=hunter2" })).toBe("unknown");
  });
});

describe("the audit line of a crashed tool call", () => {
  it("has the error type and nothing from the error message", async () => {
    const lines: Record<string, string | number>[] = [];
    let handler: ((...args: unknown[]) => Promise<unknown>) | undefined;
    const server = {
      registerTool: (_name: string, _config: unknown, h: (...args: unknown[]) => Promise<unknown>) => void (handler = h),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a stand-in for McpServer, which the guard only wraps
    limitWriteTools(server as any, {
      ctx: { orgId: "org_1", userId: "user_1", requestId: "req_1" },
      scopes: ["stockroom:read", "stockroom:write", "stockroom:admin"],
      checkRead: async () => ({ allowed: true }) as never,
      checkWrite: async () => ({ allowed: true }) as never,
      audit: (line) => void lines.push(line),
    });
    server.registerTool("whoami", { annotations: { readOnlyHint: true } }, async () => {
      throw Object.assign(new Error("duplicate key value violates unique constraint for ali@example.com"), { code: "23505" });
    });
    await expect(handler!({}, {})).rejects.toThrow();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: "audit_tool_call", tool: "whoami", kind: "read", result: "exception", errorType: "23505", org: "org_1" });
    expect(JSON.stringify(lines)).not.toContain("ali@example.com");
  });
});

describe("the eval set matches the server", () => {
  it("names only real tools and their real widgets, and the live part is read-only", { timeout: 30_000 }, async () => {
    vi.restoreAllMocks();
    const user = await connectNewUser("Eval Check");
    const { tools } = (await rpc(user.token, 1, "tools/list", {})).result;
    const byName = new Map<string, { annotations?: { readOnlyHint?: boolean }; _meta?: { ui?: { resourceUri?: string } } }>(
      tools.map((t: { name: string }) => [t.name, t]),
    );
    expect(evalSet.prompts).toHaveLength(25);
    for (const p of evalSet.prompts) {
      for (const name of [p.expect_tool, ...(p.also_ok ?? [])].filter((n): n is string => n !== null)) {
        expect(byName.has(name), `${p.id}: no tool named ${name}`).toBe(true);
      }
      if (p.expect_tool) expect(byName.get(p.expect_tool)!._meta?.ui?.resourceUri ?? null, `${p.id}: widget`).toBe(p.widget);
      if (p.live) expect(byName.get(p.expect_tool!)!.annotations?.readOnlyHint, `${p.id}: live prompts use read-only tools`).toBe(true);
    }
  });
});
