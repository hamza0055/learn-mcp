// Step 14: the sales report as an MCP TASK, against REAL Postgres on the dev
// branch, with the fake Workflow engine from report-engine.ts.
//
// What this file proves (the step's submission checklist):
//   - a Tasks client gets a task handle AT ONCE, and tasks/get follows the
//     run: working (with real progress), input_required (the size form),
//     completed (with the report), cancelled
//   - TENANT ISOLATION: another company's task id is refused by tasks/get,
//     tasks/update and tasks/cancel with the same "Task not found" as a
//     made-up id, and nothing happens to the run
//   - cancelling a task TERMINATES its Workflow run
//   - AUTHORITY AT RUN TIME: a user removed while the task waits in
//     input_required gets the task cancelled, not continued
//   - the FALLBACK for clients without Tasks still works
//
// The shapes we send are checked against the spec's own field names
// (ext-tasks spec 2026-07-28, schema.ts), written out below with zod.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { ProtocolError } from "@modelcontextprotocol/server";
import { forTenant } from "../../src/db";
import { checkStarter, readOrdersPage, type ReportParams } from "../../src/sales-report";
import { cancelTask, CONFIRM_KEY, generateSalesReport, getTask, updateTask, type CreateTaskResult, type DetailedTask } from "../../src/tasks";
import type { TenantContext } from "../../src/tenant";
import { ORDERS_IN_YEAR, OWNER_DEDICATED, OWNER_SHARED, RETAIL, SHOP, cleanup, data, deps, fakeWorkflows, join, memberKey, members, rowOf, run, seed, tenant, Terminated } from "./report-engine";

// ---------------------------------------------------------------------------
// The spec's wire shapes (SEP-2663, 2026-07-28)
// ---------------------------------------------------------------------------
const TaskBase = z.object({
  taskId: z.string(),
  status: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
  statusMessage: z.string().optional(),
  createdAt: z.iso.datetime(),
  lastUpdatedAt: z.iso.datetime(),
  ttlMs: z.number().int().nullable(),
  pollIntervalMs: z.number().int().optional(),
});
const CreateTaskResultSchema = TaskBase.extend({ resultType: z.literal("task") });
const Elicitation = z.object({
  method: z.literal("elicitation/create"),
  params: z.object({ mode: z.literal("form"), message: z.string(), requestedSchema: z.object({ type: z.literal("object") }).loose() }),
});
const DetailedTaskSchema = z.discriminatedUnion("status", [
  TaskBase.extend({ status: z.literal("working") }),
  TaskBase.extend({ status: z.literal("input_required"), inputRequests: z.record(z.string(), Elicitation) }),
  TaskBase.extend({ status: z.literal("completed"), result: z.object({ content: z.array(z.object({ type: z.string() }).loose()) }).loose() }),
  TaskBase.extend({ status: z.literal("failed"), error: z.object({ code: z.number().int(), message: z.string() }) }),
  TaskBase.extend({ status: z.literal("cancelled") }),
]);

// ---------------------------------------------------------------------------

type Engine = ReturnType<typeof fakeWorkflows>;
const ask = (ctx: TenantContext, engine: Engine, args: { year?: number; from_month?: number; months?: number; confirmed?: boolean }, asTask = true) =>
  generateSalesReport(ctx, data(ctx.orgId), engine.workflows, args, asTask);

async function startTask(ctx: TenantContext, engine: Engine, args: { year?: number; from_month?: number; months?: number }) {
  const r = (await ask(ctx, engine, args)) as CreateTaskResult;
  expect(CreateTaskResultSchema.parse(r)).toBeTruthy();
  return { taskId: r.taskId, fake: engine.runs.get(r.taskId)!, created: r };
}

const get = (ctx: TenantContext, engine: Engine, taskId: string) => getTask(ctx, data(ctx.orgId), engine.workflows, taskId);
const checked = (t: DetailedTask) => DetailedTaskSchema.parse(t) && t;

/** The ProtocolError a call threw (or fails the test). */
async function errorOf(p: Promise<unknown>): Promise<ProtocolError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ProtocolError);
    return e as ProtocolError;
  }
  throw new Error("expected the call to be refused");
}

beforeAll(async () => {
  await seed(OWNER_SHARED, SHOP, "Shop");
  await seed(OWNER_DEDICATED, RETAIL, "Retail");
});
afterAll(async () => {
  await cleanup(OWNER_SHARED);
  await cleanup(OWNER_DEDICATED);
});

describe.each([SHOP, RETAIL])("%s: a report task from start to finish", (org) => {
  const admin = tenant(org);
  const member = tenant(org, `member_${org}`, "member");
  beforeAll(() => {
    join(admin);
    join(member);
  });

  it("answers AT ONCE with a task handle (the run id), then tasks/get returns the finished report", async () => {
    const engine = fakeWorkflows();
    const { taskId, fake, created } = await startTask(member, engine, { year: 2025 });
    expect(taskId).toMatch(/^rep_[0-9a-f]{32}$/); // 128 random bits
    expect(created).toMatchObject({ resultType: "task", ttlMs: null, pollIntervalMs: 3000 });
    // The task already exists when the handle is returned (the spec's MUST).
    expect(await rowOf(org, taskId)).toBeTruthy();
    // The run carries the tenant envelope from the VERIFIED context.
    expect(fake.params.envelope).toEqual({ orgId: org, userId: member.userId, requestId: member.requestId });

    await fake.reachedWait; // built and saved, waiting for an admin's approval
    const t = checked(await get(member, engine, taskId));
    expect(t.status).toBe("completed");
    if (t.status !== "completed") return;
    expect(t.result.content[0].text).toContain(`${ORDERS_IN_YEAR} orders`);
    const report = (t.result.structuredContent as { reports: { summary: { months: unknown[] }; progress: { percent: number } }[] }).reports[0];
    expect(report.summary.months).toHaveLength(12);
    expect(report.progress.percent).toBe(100);
    expect(t.statusMessage).toContain("approve");
    // Asking again for the same period returns the same task, not a new run.
    const again = (await ask(member, engine, { year: 2025 })) as CreateTaskResult;
    expect(again.taskId).toBe(taskId);
    expect(engine.runs.size).toBe(1);
    fake.timeOut();
    await fake.done;
  });

  it("while it works, tasks/get shows REAL progress from the steps (counting, page 1 of 2)", async () => {
    // Run the first two steps by hand on a fresh row, so the run is caught mid-way.
    const runId = `rep_${randomBytes(16).toString("hex")}`;
    await forTenant(data(org), (sql) => sql`INSERT INTO sales_reports (org_id, run_id, started_by, report_year) VALUES (${org}, ${runId}, ${admin.userId}, 2025)`);
    const p: ReportParams = { v: 1, envelope: { orgId: org, userId: admin.userId, requestId: "r" }, runId, year: 2025 };
    const engine = fakeWorkflows(); // has no instance for it: tasks/get relies on the row
    expect(await checkStarter(deps, p)).toEqual({ status: "ok", orders: ORDERS_IN_YEAR });
    let t = checked(await get(admin, engine, runId));
    expect(t).toMatchObject({ status: "working", statusMessage: "5%: counting orders", pollIntervalMs: 3000 });
    await readOrdersPage(deps, p, 1, null);
    t = checked(await get(admin, engine, runId));
    expect(t).toMatchObject({ status: "working", statusMessage: "10%: reading orders, page 1 of 2" });
  });
});

describe("tenant isolation: a task belongs to one company", () => {
  const shopAdmin = tenant(SHOP);
  const retailAdmin = tenant(RETAIL);
  const third = tenant(`tasks_third_${run}`);

  it("another company's task id is refused by tasks/get, tasks/update and tasks/cancel exactly like a made-up id", async () => {
    join(shopAdmin);
    join(retailAdmin);
    join(third);
    const engine = fakeWorkflows();
    // A long report, so the run is still going (waiting for its confirmation).
    const { taskId, fake } = await startTask(shopAdmin, engine, { year: 2024, from_month: 1, months: 24 });
    await fake.reachedConfirm();

    const madeUp = await errorOf(get(retailAdmin, engine, `rep_${randomBytes(16).toString("hex")}`));
    expect(madeUp.code).toBe(-32602);
    for (const other of [retailAdmin, third]) {
      for (const call of [
        () => get(other, engine, taskId),
        () => updateTask(other, data(other.orgId), engine.workflows, taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } }),
        () => cancelTask(other, data(other.orgId), engine.workflows, taskId),
      ]) {
        const e = await errorOf(call());
        // Same code and message as the made-up id: the task's existence doesn't leak.
        expect({ code: e.code, message: e.message }).toEqual({ code: madeUp.code, message: madeUp.message });
      }
    }
    // Nothing happened to the run.
    expect(engine.terminated).toEqual([]);
    expect(fake.pendingConfirmation).toBeUndefined();
    expect((await rowOf(SHOP, taskId))?.status).toBe("awaiting_confirmation");
    await cancelTask(shopAdmin, data(SHOP), engine.workflows, taskId);
    await fake.done;
  });
});

describe("cancellation", () => {
  const org = SHOP;
  const starter = tenant(org, `canceller_${run}`, "member");
  const colleague = tenant(org, `colleague_${run}`, "member");
  const admin = tenant(org);
  beforeAll(() => [starter, colleague, admin].forEach(join));

  it("tasks/cancel marks the task cancelled AND terminates its Workflow run, so no more steps run", async () => {
    const engine = fakeWorkflows();
    const { taskId, fake } = await startTask(starter, engine, { year: 2024, from_month: 2, months: 20 });
    await fake.reachedConfirm();

    // A colleague (a member, not the starter) may read it but not cancel it.
    expect((await get(colleague, engine, taskId)).status).toBe("input_required");
    expect((await errorOf(cancelTask(colleague, data(org), engine.workflows, taskId))).message).toContain("Only the user who started");

    expect(await cancelTask(starter, data(org), engine.workflows, taskId)).toEqual({});
    expect(engine.terminated).toEqual([taskId]);
    expect(await fake.done).toBeInstanceOf(Terminated);
    expect(fake.status).toBe("terminated");
    expect(fake.ran["read orders page 1"]).toBeUndefined(); // no orders were read
    const t = checked(await get(starter, engine, taskId));
    expect(t).toMatchObject({ status: "cancelled", statusMessage: "Cancelled at your request. Nothing was built or published." });
    // Cancelling again, or a finished task, changes nothing.
    expect(await cancelTask(starter, data(org), engine.workflows, taskId)).toEqual({});
    expect(engine.terminated).toEqual([taskId]);
  });

  it("a company admin can cancel someone else's task", async () => {
    const engine = fakeWorkflows();
    const { taskId, fake } = await startTask(starter, engine, { year: 2024, from_month: 3, months: 20 });
    await fake.reachedConfirm();
    await cancelTask(admin, data(org), engine.workflows, taskId);
    expect(engine.terminated).toEqual([taskId]);
    await fake.done;
    expect((await get(starter, engine, taskId)).statusMessage).toBe("Cancelled by a company admin. Nothing was built or published.");
  });
});

describe("input_required: confirming a report over 12 months", () => {
  const org = RETAIL;
  const starter = tenant(org, `asker_${run}`, "member");
  const colleague = tenant(org, `other_${run}`, "member");
  beforeAll(() => [starter, colleague].forEach(join));

  it("the task asks with a form that STATES the size; the starter's yes (tasks/update) lets the run continue", async () => {
    const engine = fakeWorkflows();
    const { taskId, fake } = await startTask(starter, engine, { year: 2024, from_month: 7, months: 18 });
    expect(await fake.reachedConfirm()).toBe(1);

    const t = checked(await get(starter, engine, taskId));
    expect(t.status).toBe("input_required");
    if (t.status !== "input_required") return;
    const form = t.inputRequests[CONFIRM_KEY];
    expect(form.params.message).toContain("2024-07 to 2025-12 (18 months)");
    expect(form.params.message).toContain(`${ORDERS_IN_YEAR + 1} orders`); // 2025's orders plus the one on 2024-12-31
    expect(fake.ran["read orders page 1"]).toBeUndefined(); // nothing read before the answer

    // Only the user who started it may answer.
    const wrong = await errorOf(updateTask(colleague, data(org), engine.workflows, taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } }));
    expect(wrong.message).toContain("Only the user who started");
    expect(fake.pendingConfirmation).toBeUndefined();

    expect(await updateTask(starter, data(org), engine.workflows, taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } })).toEqual({});
    expect(fake.pendingConfirmation).toEqual({ userId: starter.userId, requestId: starter.requestId, confirmed: true });
    fake.answer();
    await fake.reachedWait; // built, waiting for approval
    const done = checked(await get(starter, engine, taskId));
    expect(done.status).toBe("completed");
    expect((await rowOf(org, taskId))?.report.months).toHaveLength(18);
    fake.timeOut();
    await fake.done;
  });

  it("the user says no -> cancelled with a clear reason, nothing built", async () => {
    const engine = fakeWorkflows();
    const { taskId, fake } = await startTask(starter, engine, { year: 2024, from_month: 8, months: 18 });
    await fake.reachedConfirm();
    await updateTask(starter, data(org), engine.workflows, taskId, { [CONFIRM_KEY]: { action: "decline" } });
    fake.answer();
    expect(await fake.done).toMatchObject({ status: "cancelled" });
    expect(fake.ran["read orders page 1"]).toBeUndefined();
    const t = checked(await get(starter, engine, taskId));
    expect(t).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("chose not to build") });
  });
});

describe("authority at run time: the user is removed while the task waits in input_required", () => {
  const org = SHOP;

  it("removed, then their earlier answer arrives -> cancelled, not continued", async () => {
    const leaver = tenant(org, `leaver_${run}`, "member");
    join(leaver);
    const engine = fakeWorkflows();
    const { taskId, fake } = await startTask(leaver, engine, { year: 2024, from_month: 4, months: 18 });
    await fake.reachedConfirm();
    await updateTask(leaver, data(org), engine.workflows, taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } });
    members.delete(memberKey(org, leaver.userId)); // removed before the run reads the answer
    fake.answer();
    expect(await fake.done).toMatchObject({ status: "cancelled", reason: expect.stringContaining("removed from the company while it waited") });
    expect(fake.ran["read orders page 1"]).toBeUndefined();
    const t = checked(await get(tenant(org), engine, taskId)); // an admin looks at it
    expect(t).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("removed from the company") });
  });

  it("removed with no answer at all -> cancelled at the end of the next waiting round", async () => {
    const leaver = tenant(org, `leaver2_${run}`, "member");
    join(leaver);
    const engine = fakeWorkflows();
    const { taskId, fake } = await startTask(leaver, engine, { year: 2024, from_month: 5, months: 18 });
    await fake.reachedConfirm();
    // Round 1 passes with the user still a member: the run keeps waiting.
    const round2 = fake.reachedConfirm();
    fake.roundTimesOut();
    expect(await round2).toBe(2);
    expect((await rowOf(org, taskId))?.status).toBe("awaiting_confirmation");
    // Removed during round 2: when it ends, the run is cancelled.
    members.delete(memberKey(org, leaver.userId));
    fake.roundTimesOut();
    expect(await fake.done).toMatchObject({ status: "cancelled", reason: expect.stringContaining("removed from the company") });
    expect(fake.log).toContain("still waiting? (round 2)");
    expect((await get(tenant(org), engine, taskId)).status).toBe("cancelled");
  });
});

describe("fallback: a client without Tasks support", () => {
  const org = RETAIL;
  const admin = tenant(org);
  beforeAll(() => join(admin));

  it("gets a normal tool result with the run id, and get_report_status follows it", async () => {
    const engine = fakeWorkflows();
    const r = await ask(admin, engine, { year: 2025, from_month: 2, months: 6 }, false);
    expect("resultType" in r).toBe(false);
    if ("resultType" in r) return;
    expect(r.content[0].text).toContain("get_report_status");
    const row = (r.structuredContent as { reports: { run_id: string; period: string }[] }).reports[0];
    expect(row.period).toBe("2025-02 to 2025-07 (6 months)");
    const fake = engine.runs.get(row.run_id)!;
    await fake.reachedWait;
    fake.timeOut();
    await fake.done;
  });

  it("a report over 12 months is confirmed in TWO calls: first the size, then confirmed: true", async () => {
    const engine = fakeWorkflows();
    const first = await ask(admin, engine, { year: 2024, from_month: 9, months: 15 }, false);
    expect(engine.runs.size).toBe(0); // nothing started
    if ("resultType" in first) throw new Error("not a tool result");
    expect(first.structuredContent).toMatchObject({ needs_confirmation: true, orders_in_period: ORDERS_IN_YEAR + 1 });
    expect(first.content[0].text).toContain("confirmed: true");

    const second = await ask(admin, engine, { year: 2024, from_month: 9, months: 15, confirmed: true }, false);
    if ("resultType" in second) throw new Error("not a tool result");
    const runId = (second.structuredContent as { reports: { run_id: string }[] }).reports[0].run_id;
    const fake = engine.runs.get(runId)!;
    expect(fake.params).toMatchObject({ fromMonth: 9, months: 15, confirmed: true });
    await fake.reachedWait; // went straight through: no confirmation round
    expect(fake.log).not.toContain("wait for confirmation (round 1)");
    fake.timeOut();
    await fake.done;
  });

  it("with Tasks, the model can't skip the user's confirmation by passing confirmed: true", async () => {
    const engine = fakeWorkflows();
    const { fake } = await startTask(admin, engine, { year: 2024, from_month: 10, months: 15, confirmed: true } as never);
    expect(fake.params.confirmed).toBeUndefined();
    await fake.reachedConfirm();
    await cancelTask(admin, data(org), engine.workflows, fake.params.runId);
    await fake.done;
  });
});
