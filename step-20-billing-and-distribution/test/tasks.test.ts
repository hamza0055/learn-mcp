// Step 14: the Tasks extension through the REAL Worker, on the 2026-07-28
// protocol (the one Tasks clients use), plus the REAL Workflows engine's
// terminate. No database here (the Workers test runtime can't load pg): the
// database side of tasks is proven in test/tenancy/tasks.node.test.ts.
//
//   - server/discover declares io.modelcontextprotocol/tasks
//   - generate_sales_report is listed, with the TaskStatus widget
//   - tasks/get, tasks/update, tasks/cancel: an unknown task id is -32602
//     "Task not found", and a client that didn't declare Tasks gets -32021
//   - cancelling terminates a real Workflow instance
import { env, introspectWorkflowInstance } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { connectNewUser, postMcp } from "./helpers";
import { WIDGET } from "../src/widget-uris";

const TASKS = "io.modelcontextprotocol/tasks";
const V = "2026-07-28";

/** One JSON-RPC request framed the 2026-07-28 way: headers plus the per-request _meta. */
async function modern(token: string, method: string, params: Record<string, unknown>, opts: { tasks?: boolean; name?: string } = {}) {
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": V,
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": opts.tasks === false ? {} : { extensions: { [TASKS]: {} } },
  };
  const headers: Record<string, string> = { "mcp-protocol-version": V, "mcp-method": method };
  if (opts.name) headers["mcp-name"] = opts.name;
  const res = await postMcp({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }, token, headers);
  const body = await res.text();
  const json = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
  return JSON.parse(json);
}

describe("the Tasks extension over /mcp (spec 2026-07-28)", () => {
  it("server/discover declares Tasks, and generate_sales_report is listed with the TaskStatus widget", { timeout: 30_000 }, async () => {
    const u = await connectNewUser("Tasha");
    const discover = await modern(u.token, "server/discover", {});
    expect(discover.result.capabilities.extensions).toHaveProperty([TASKS]);

    const tools = await modern(u.token, "tools/list", {});
    const gen = tools.result.tools.find((t: { name: string }) => t.name === "generate_sales_report");
    expect(gen).toBeTruthy();
    expect(gen._meta.ui.resourceUri).toBe(WIDGET.taskStatus);
    // No company or user id in the input: those come from the token.
    expect(Object.keys(gen.inputSchema.properties).sort()).toEqual(["confirm_text", "confirmation_token", "confirmed", "from_month", "months", "year"]); // step 20: the cost-confirmation fallback fields
    // The step 13 fallback tools are still there.
    const names = tools.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(["start_sales_report", "get_report_status", "approve_report"]));
  });

  it("tasks/get, tasks/update and tasks/cancel: unknown task -> -32602; client without Tasks -> -32021", { timeout: 30_000 }, async () => {
    const u = await connectNewUser("Tariq");
    const id = "not-a-task";
    for (const method of ["tasks/get", "tasks/cancel"]) {
      const r = await modern(u.token, method, { taskId: id }, { name: id });
      expect(r.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });
    }
    // tasks/update with a real answer in it: the SDK must hand the answers to
    // our handler (a live bug once: it moved them out of the params), so the
    // only error left is the unknown task.
    const up = await modern(u.token, "tasks/update", { taskId: id, inputResponses: { "confirm-report-size": { action: "accept", content: { confirm: true } } } }, { name: id });
    expect(up.error).toMatchObject({ code: -32602, message: "Failed to retrieve task: Task not found" });

    const noCap = await modern(u.token, "tasks/get", { taskId: id }, { name: id, tasks: false });
    expect(noCap.error.code).toBe(-32021);
    expect(noCap.error.data.requiredCapabilities.extensions).toHaveProperty([TASKS]);
  });

  it("tasks need a signed-in caller (401 without a token)", async () => {
    const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: "rep_x" } });
    expect(res.status).toBe(401);
  });
});

describe("cancelling terminates the real Workflow run", () => {
  it("terminate() stops an instance that is waiting for the size confirmation", { timeout: 30_000 }, async () => {
    const id = "rep_taskcanceltest0001";
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: "check the starter" }, { status: "ok", orders: 900 });
      await m.mockStepResult({ name: "ask to confirm the size" }, { asked: true });
    });
    await env.SALES_REPORT.create({
      id,
      params: { v: 1, envelope: { orgId: "org_a", userId: "user_a", requestId: "r" }, runId: id, year: 2024, fromMonth: 7, months: 18 },
    });
    // The run has asked, so it now waits for the answer (round 1).
    expect(await instance.waitForStepResult({ name: "ask to confirm the size" })).toEqual({ asked: true });
    await (await env.SALES_REPORT.get(id)).terminate();
    await instance.waitForStatus("terminated");
    expect((await (await env.SALES_REPORT.get(id)).status()).status).toBe("terminated");
  });
});
