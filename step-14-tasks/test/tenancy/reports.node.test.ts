// Step 13: the year-end sales report Workflow, against REAL Postgres on the
// dev branch (row-level security lives in Postgres, so only Postgres can
// prove it).
//
// The Workflow ENGINE is faked: a small stand-in for Cloudflare's `step`
// that does what the engine does, on purpose and on cue:
//   - saves each step's result by name, and on a REPLAY hands the saved
//     result back without running the step again
//   - retries a failing step up to its limit
//   - waits in waitForEvent until the test delivers the approval, or times out
// So the tests can crash a run halfway and resume it, make a step fail and be
// retried, and demote the approver between approval and publish.
//
// Two companies, as in the other tenancy tests: SHOP (shared tier) and
// RETAIL (dedicated tier, its own database).
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { approveReport, computeTotals, getReportStatus, publishReport, saveReport, startSalesReport, type PageTotals } from "../../src/sales-report";
import {
  Crash,
  EXPECTED_REVENUE,
  OWNER_DEDICATED,
  OWNER_SHARED,
  ORDERS_IN_YEAR,
  RETAIL,
  SHOP,
  YEAR,
  cleanup,
  data,
  deps,
  fakeWorkflows,
  join,
  memberKey,
  members,
  rowOf,
  run,
  seed,
  start,
  startRun,
  status,
  tenant,
} from "./report-engine";


beforeAll(async () => {
  await seed(OWNER_SHARED, SHOP, "Shop");
  await seed(OWNER_DEDICATED, RETAIL, "Retail");
});
afterAll(async () => {
  await cleanup(OWNER_SHARED);
  await cleanup(OWNER_DEDICATED);
});

// ---------------------------------------------------------------------------

describe("computeTotals (pure)", () => {
  const page = (n: number, extra: Partial<PageTotals>): PageTotals => ({ page: n, orders: 0, revenue: 0, byMonth: {}, byProduct: {}, byCustomer: {}, nextCursor: null, ...extra });

  it("adds pages up, fills all 12 months and gives the same answer whatever the page order", () => {
    const a = page(1, { orders: 2, revenue: 30000, byMonth: { "2025-01": { orders: 2, revenue: 30000 } }, byProduct: { Rice: { quantity: 3, revenue: 30000 } }, byCustomer: { Ali: { orders: 2, revenue: 30000 } } });
    const b = page(2, { orders: 1, revenue: 5050, byMonth: { "2025-03": { orders: 1, revenue: 5050 } }, byProduct: { Oil: { quantity: 1, revenue: 5050 } }, byCustomer: { Ali: { orders: 1, revenue: 5050 } } });
    const r = computeTotals(2025, [a, b], false);
    expect(r).toMatchObject({ orders: 3, revenue: 350.5, average_order: 116.83, pages_read: 2, cut_short: false });
    expect(r.months).toHaveLength(12);
    expect(r.months[2]).toEqual({ month: "2025-03", orders: 1, revenue: 50.5 });
    expect(r.top_customers).toEqual([{ customer: "Ali", orders: 3, revenue: 350.5 }]);
    expect(computeTotals(2025, [b, a], false)).toEqual({ ...r, pages_read: 2 });
  });
});

describe.each([SHOP, RETAIL])("%s: a report from start to publish", (org) => {
  const admin = tenant(org);
  const member = tenant(org, `member_${org}`, "member");

  beforeAll(() => {
    join(admin);
    join(member);
  });

  it("starts at once with a run id, carries the tenant envelope, reads 2 pages, waits for approval, then publishes", async () => {
    const engine = fakeWorkflows();
    const { runId, fake, result } = await start(member, engine); // any member may START a report
    expect(runId).toMatch(/^rep_/);
    expect(result.content[0].text).toContain("get_report_status");
    // The params carry the envelope from the VERIFIED context, never tool input.
    expect(fake.params).toEqual({ v: 1, envelope: { orgId: org, userId: member.userId, requestId: member.requestId }, runId, year: YEAR });

    await fake.reachedWait;
    expect(fake.log).toEqual([
      "check the starter",
      "read orders page 1",
      "pause before page 2",
      "read orders page 2",
      "compute totals",
      "save the report",
      "wait for approval",
    ]);
    const { s, r } = await status(member, engine.workflows, runId);
    expect(s).toMatchObject({ status: "awaiting_approval", year: YEAR, current_step: "waiting for an admin to approve" });
    // Only 2025's orders: the 2024 order (99 x Rice) is not counted.
    expect(s.summary).toMatchObject({ orders: ORDERS_IN_YEAR, revenue: EXPECTED_REVENUE });
    expect(s.summary.top_products[0]).toMatchObject({ product: `${org === SHOP ? "Shop" : "Retail"} Rice`, quantity: ORDERS_IN_YEAR * 2 });
    expect(s.summary.months).toHaveLength(12);
    expect(r.content[0].text).toContain("waiting for a company admin");

    // A member can't approve: refused before any event is sent.
    const refused = await approveReport(member, data(org), engine.workflows, { run_id: runId });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("403 Forbidden");
    expect(fake.pendingEvent).toBeUndefined();

    const ok = await approveReport(admin, data(org), engine.workflows, { run_id: runId });
    expect(ok.isError, ok.content[0].text).toBeFalsy();
    expect(fake.pendingEvent).toEqual({ approverId: admin.userId, requestId: admin.requestId });
    fake.deliver();
    expect(await fake.done).toEqual({ status: "published" });

    const row = await rowOf(org, runId);
    expect(row).toMatchObject({ status: "published", approved_by: admin.userId, started_by: member.userId });
    expect((await status(admin, engine.workflows, runId)).s.status).toBe("published");
  });

  it("a second start for the same year returns the run already going (no duplicate job)", async () => {
    const engine = fakeWorkflows();
    const first = await start(admin, engine, 2024);
    await first.fake.reachedWait;
    const again = await startSalesReport(admin, data(org), engine.workflows, { year: 2024 });
    expect(again.structuredContent).toMatchObject({ run_id: first.runId, already_running: true });
    expect(engine.runs.size).toBe(1);
    first.fake.timeOut();
    expect(await first.fake.done).toMatchObject({ status: "expired" });
    expect((await rowOf(org, first.runId))?.status).toBe("expired");
  });
});

describe("tenant isolation: a run belongs to one company", () => {
  const shopAdmin = tenant(SHOP);
  const retailAdmin = tenant(RETAIL);

  it("another company can't see or approve the run, even with its exact run id", async () => {
    join(shopAdmin);
    join(retailAdmin);
    const engine = fakeWorkflows();
    const { runId, fake } = await start(shopAdmin, engine, 2023);
    await fake.reachedWait;

    // RETAIL (dedicated) and a THIRD shared company both get "not found".
    const third = tenant(`reports_third_${run}`);
    for (const other of [retailAdmin, third]) {
      const seen = await getReportStatus(other, data(other.orgId), engine.workflows, { run_id: runId });
      expect(seen.isError).toBe(true);
      expect(seen.content[0].text).toContain("No report");
      const approved = await approveReport(other, data(other.orgId), engine.workflows, { run_id: runId });
      expect(approved.isError).toBe(true);
      expect(approved.content[0].text).toContain("No report");
    }
    expect(fake.pendingEvent).toBeUndefined();

    // Row-level security, not only the WHERE: the connector, set to the
    // third company, sees NO sales_reports row at all, even without a filter.
    const rows = await forTenant(data(third.orgId), (sql) => sql`SELECT count(*)::int AS n FROM sales_reports`);
    expect(rows[0].n).toBe(0);
    // And can't write one for SHOP while set to itself.
    await expect(
      forTenant(data(third.orgId), (sql) => sql`INSERT INTO sales_reports (org_id, run_id, started_by, report_year) VALUES (${SHOP}, 'rep_forged0001', 'x', 2025)`),
    ).rejects.toThrow();
    fake.timeOut();
    await fake.done;
  });

  it("a forged envelope (a user who did not start the run) is refused before any data is read", async () => {
    const engine = fakeWorkflows();
    const { runId, fake } = await start(shopAdmin, engine, 2022);
    await fake.reachedWait;
    const forged = startRun({ ...fake.params, envelope: { ...fake.params.envelope, userId: "someone_else" } });
    expect(await forged.done).toMatchObject({ status: "refused", reason: "No such report in this company." });
    expect(forged.ran["read orders page 1"]).toBeUndefined();
    fake.timeOut();
    await fake.done;
    expect((await rowOf(SHOP, runId))?.status).toBe("expired");
  });
});

describe("authority at run time", () => {
  const org = SHOP;

  it("the approver is DEMOTED between approval and publish -> refused, not published", async () => {
    const approver = tenant(org, `approver_${run}`);
    join(approver);
    const engine = fakeWorkflows();
    const { runId, fake } = await start(tenant(org), engine, 2021);
    await fake.reachedWait;

    const ok = await approveReport(approver, data(org), engine.workflows, { run_id: runId });
    expect(ok.isError).toBeFalsy(); // an admin when they approved...
    members.set(memberKey(org, approver.userId), "member"); // ...demoted before the publish step runs
    fake.deliver();

    expect(await fake.done).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer a company admin") });
    const row = await rowOf(org, runId);
    expect(row).toMatchObject({ status: "refused", approved_by: null });
    expect(row?.reason).toContain("no longer a company admin");
    const { r } = await status(tenant(org), engine.workflows, runId);
    expect(r.content[0].text).toContain("refused");
  });

  it("the approver is REMOVED, or the starter is removed -> refused", async () => {
    const engine = fakeWorkflows();
    const starter = tenant(org, `starter_${run}`, "member");
    const approver = tenant(org, `approver2_${run}`);
    join(starter);
    join(approver);

    const a = await start(tenant(org), engine, 2020);
    await a.fake.reachedWait;
    await approveReport(approver, data(org), engine.workflows, { run_id: a.runId });
    members.delete(memberKey(org, approver.userId));
    a.fake.deliver();
    expect(await a.fake.done).toMatchObject({ status: "refused", reason: expect.stringContaining("approved it is no longer a member") });

    join(approver);
    const b = await start(starter, engine, 2019);
    await b.fake.reachedWait;
    await approveReport(approver, data(org), engine.workflows, { run_id: b.runId });
    members.delete(memberKey(org, starter.userId));
    b.fake.deliver();
    expect(await b.fake.done).toMatchObject({ status: "refused", reason: expect.stringContaining("started this report is no longer a member") });
    expect((await rowOf(org, b.runId))?.status).toBe("refused");
  });

  it("a starter removed BEFORE the run begins -> refused at the first step, no orders read", async () => {
    const engine = fakeWorkflows();
    const gone = tenant(org, `gone_${run}`, "member");
    join(gone);
    const params = await (async () => {
      const { fake } = await start(gone, engine, 2018);
      await fake.reachedWait;
      fake.timeOut();
      await fake.done;
      return fake.params;
    })();
    // A fresh run for a new row, started by `gone`, who then leaves at once.
    const runId = `rep_${randomBytes(8).toString("hex")}`;
    await forTenant(data(org), (sql) => sql`INSERT INTO sales_reports (org_id, run_id, started_by, report_year) VALUES (${org}, ${runId}, ${gone.userId}, 2017)`);
    members.delete(memberKey(org, gone.userId));
    const r = startRun({ ...params, runId, year: 2017 });
    expect(await r.done).toMatchObject({ status: "refused" });
    expect(r.ran["read orders page 1"]).toBeUndefined();
    expect((await rowOf(org, runId))?.reason).toContain("no longer a member");
  });
});

describe("durability: retries, crashes and idempotent steps", () => {
  const org = RETAIL;
  const admin = tenant(org);

  beforeAll(() => join(admin));

  it("a step that fails twice is RETRIED and the run still finishes", async () => {
    const engine = fakeWorkflows({ failures: { "read orders page 1": 2 } });
    const { runId, fake } = await start(admin, engine, 2016);
    await fake.reachedWait;
    expect(fake.ran["read orders page 1"]).toBe(3); // 2 failures + the try that worked
    expect((await rowOf(org, runId))?.status).toBe("awaiting_approval");
    fake.timeOut();
    await fake.done;
  });

  it("a step that keeps failing ends the run as failed, with the step and what to do next", async () => {
    const engine = fakeWorkflows({ failures: { "save the report": 99 } });
    const { runId, fake } = await start(admin, engine, 2015);
    const out = await fake.done;
    expect(out).toBeInstanceOf(Error);
    expect(fake.status).toBe("errored");
    expect(fake.ran["save the report"]).toBe(4); // 1 try + 3 retries
    const { s, r } = await status(admin, engine.workflows, runId);
    expect(s.status).toBe("failed");
    expect(s.reason).toContain('"save the report" kept failing after 4 tries');
    expect(s.reason).toContain("Start a new report");
    expect(r.content[0].text).not.toContain("terminating connection"); // no raw error text
  });

  it("a CRASH halfway: the replay reuses saved steps and does not read the orders again", async () => {
    const engine = fakeWorkflows();
    const { runId, fake } = await start(admin, engine, 2025);
    await fake.reachedWait;
    fake.timeOut();
    await fake.done; // (this run expired; reuse its params for a fresh row below)

    const runId2 = `rep_${randomBytes(8).toString("hex")}`;
    await forTenant(data(org), (sql) => sql`INSERT INTO sales_reports (org_id, run_id, started_by, report_year) VALUES (${org}, ${runId2}, ${admin.userId}, ${YEAR})`);
    const params = { ...fake.params, runId: runId2 };

    // First attempt: the Worker dies at "save the report".
    const first = startRun(params, { crashAt: "save the report" });
    expect(await first.done).toBeInstanceOf(Crash);
    expect((await rowOf(org, runId2))?.status).toBe("running"); // nothing saved yet
    expect(first.saved.has("read orders page 2")).toBe(true);

    // The REPLAY, with the saved results: the finished steps don't run again.
    const replay = startRun(params, { saved: first.saved });
    await replay.reachedWait;
    expect(replay.ran["check the starter"]).toBeUndefined();
    expect(replay.ran["read orders page 1"]).toBeUndefined();
    expect(replay.ran["read orders page 2"]).toBeUndefined();
    expect(replay.ran["save the report"]).toBe(1);
    const row = await rowOf(org, runId2);
    expect(row).toMatchObject({ status: "awaiting_approval" });
    expect(row?.report.orders).toBe(ORDERS_IN_YEAR);
    replay.timeOut();
    await replay.done;
    expect(runId).not.toBe(runId2);
  });

  it("save and publish are IDEMPOTENT: running either twice changes nothing the second time", async () => {
    const engine = fakeWorkflows();
    const { runId, fake } = await start(admin, engine, 2014);
    await fake.reachedWait;
    const report = fake.saved.get("compute totals") as Parameters<typeof saveReport>[2];
    expect(await saveReport(deps, fake.params, report)).toEqual({ saved: false }); // already saved once
    const count = await forTenant(data(org), (sql) => sql`SELECT count(*)::int AS n FROM sales_reports WHERE org_id = ${org} AND run_id = ${runId}`);
    expect(count[0].n).toBe(1);

    const approval = { approverId: admin.userId, requestId: "r1" };
    expect(await publishReport(deps, fake.params, approval)).toEqual({ status: "published" });
    const before = await rowOf(org, runId);
    expect(await publishReport(deps, fake.params, approval)).toEqual({ status: "published" }); // a retried publish step
    expect((await rowOf(org, runId))?.finished_at).toEqual(before?.finished_at);
    fake.pendingEvent = approval;
    fake.deliver();
    expect(await fake.done).toEqual({ status: "published" });
  });

  it("if the Workflow can't be started, the run is recorded as failed and the tool says so", async () => {
    const engine = fakeWorkflows({ failCreate: true });
    const r = await startSalesReport(admin, data(org), engine.workflows, { year: 2013 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("could not be started");
    const rows = await forTenant(data(org), (sql) => sql`SELECT status FROM sales_reports WHERE org_id = ${org} AND report_year = 2013`);
    expect(rows.map((x) => x.status)).toEqual(["failed"]);
  });
});
