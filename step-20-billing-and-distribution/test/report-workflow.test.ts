// Step 13: the REAL Workflow class, run by the real Workflows engine inside
// the Workers test runtime (Miniflare), through the env.SALES_REPORT binding
// from cloudflare.config.ts.
//
// The Workers test runtime can't load the Postgres driver (see
// vitest.config.ts), so every step that touches Neon gets a MOCKED result
// here; the steps' own database work is tested against real Postgres in
// test/tenancy/reports.node.test.ts. What this file proves is the wiring and
// the engine's behaviour: the class is bound and exported, steps run in
// order, a failing step is RETRIED by the engine, the run waits for the
// approval event, and a missing approval ends the run as expired.
import { env, introspectWorkflowInstance } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { APPROVAL_EVENT, computeTotals, type PageTotals, type ReportParams } from "../src/sales-report";

const page: PageTotals = {
  page: 1,
  orders: 2,
  revenue: 45050,
  byMonth: { "2025-03": { orders: 2, revenue: 45050 } },
  byProduct: { Rice: { quantity: 2, revenue: 20000 }, Oil: { quantity: 1, revenue: 25050 } },
  byCustomer: { "Ali Traders": { orders: 2, revenue: 45050 } },
  nextCursor: null,
};

const paramsFor = (runId: string): ReportParams => ({ v: 1, envelope: { orgId: "org_a", userId: "user_a", requestId: "req_1" }, runId, year: 2025 });

describe("SalesReportWorkflow in the Workers runtime", () => {
  it("runs its steps, RETRIES a failing step, waits for approval and publishes", async () => {
    const id = "rep_workflowtest0001";
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      await m.mockStepResult({ name: "check the starter" }, { status: "ok" });
      // The page step fails twice (say Neon was waking up), then works:
      // the engine retries it, as STEP_RETRIES allows up to 3 retries.
      await m.mockStepError({ name: "read orders page 1" }, new Error("database not reachable"), 2);
      await m.mockStepResult({ name: "read orders page 1" }, page);
      await m.mockStepResult({ name: "save the report" }, { saved: true });
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: "admin_a", requestId: "req_2" } });
      await m.mockStepResult({ name: "publish" }, { status: "published" });
    });

    await env.SALES_REPORT.create({ id, params: paramsFor(id) });
    await instance.waitForStatus("complete");

    // "compute totals" was NOT mocked: it really ran, on the mocked page.
    expect(await instance.waitForStepResult({ name: "compute totals" })).toEqual(computeTotals(2025, [page], false));
    expect(await instance.getOutput()).toEqual({ status: "published" });
  });

  it("nobody approves in time -> the run ends as expired, not published", async () => {
    const id = "rep_workflowtest0002";
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.mockStepResult({ name: "check the starter" }, { status: "ok" });
      await m.mockStepResult({ name: "read orders page 1" }, page);
      await m.mockStepResult({ name: "save the report" }, { saved: true });
      await m.forceEventTimeout({ name: "wait for approval" });
      await m.mockStepResult({ name: "mark expired" }, { ended: "expired" });
    });

    await env.SALES_REPORT.create({ id, params: paramsFor(id) });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "expired" });
  });

  it("a step that fails on every try fails the run (after recording the failure)", async () => {
    const id = "rep_workflowtest0003";
    await using instance = await introspectWorkflowInstance(env.SALES_REPORT, id);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepResult({ name: "check the starter" }, { status: "ok" });
      await m.mockStepError({ name: "read orders page 1" }, new Error("database not reachable"));
      await m.mockStepResult({ name: "record the failure" }, { ended: "failed" });
    });

    await env.SALES_REPORT.create({ id, params: paramsFor(id) });
    await instance.waitForStatus("errored");
    expect(await instance.waitForStepResult({ name: "record the failure" })).toEqual({ ended: "failed" });
  });
});
