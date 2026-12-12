// Extra 1 (Workflows): the purchase-order flow, runPoFlow, against the REAL
// dev branch, with a FAKE engine: step.do just runs the function, and
// waitForEvent follows a script (an event arrives, or the timeout passes).
// The real Workflow class (src/po-workflow.ts) is only an adapter around this.
//
//   - small order: sent at once, delivery arrives -> received
//   - big order, nobody decides: 3 reminders, then expired
//   - the approver is demoted before the send: back to pending_approval,
//     never sent on a stale right; a current manager approves -> sent
//   - delivery never comes: reminders, then overdue
//   - cancelled while waiting -> the flow stops
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/db";
import { runPoFlow, type FlowDeps, type FlowStep, type FlowTiming } from "../../src/po-flow";
import { cancelPo, createPo, decidePo, getPo, receivePo } from "../../src/purchasing";
import type { Role, TenantContext, TenantEnvelope } from "../../src/tenant";
import { setting } from "../../scripts/env.mjs";
import { loadProfile } from "../../scripts/sample-data.mjs";

const run = randomBytes(4).toString("hex");
const ORG = `flow_${run}`;
const OWNER = setting("DATABASE_URL");
const CONNECTOR = setting("CONNECTOR_DATABASE_URL");
const data = (orgId: string): TenantCtx => ({ orgId, connectionString: CONNECTOR });
const TIMING: FlowTiming = { approvalWait: "1 second", deliveryWait: () => "1 second", reminderWait: "1 second", maxReminders: 3 };

// Who is in the company right now, and as what. Tests change it mid-run.
const members = new Map<string, Role>([["manager_1", "admin"], ["manager_2", "admin"], ["staff_1", "member"]]);
const ctxOf = (userId: string, role: Role): TenantContext => ({ orgId: ORG, userId, role, tier: "shared", dbBinding: null, requestId: `req-${run}` });

const deps: FlowDeps = {
  recheck: async (e: TenantEnvelope) => {
    const role = e.orgId === ORG ? members.get(e.userId) : undefined;
    return role ? ctxOf(e.userId, role) : null;
  },
  dataFor: (ctx) => data(ctx.orgId),
  companyData: async (orgId) => data(orgId),
};

/** A fake engine. `script` answers each waitForEvent in order: run something and deliver, or time out. */
function engine(script: (("timeout" | (() => Promise<unknown>)))[]) {
  const waits: string[] = [];
  const steps: string[] = [];
  const step: FlowStep = {
    async do(name, fn) {
      steps.push(name);
      return fn();
    },
    async waitForEvent(name, options) {
      waits.push(`${options.type}:${name}`);
      const next = script.shift();
      if (next === undefined) throw new Error(`the script has no answer for wait "${name}"`);
      if (next === "timeout") throw new Error("timeout");
      await next();
      return { payload: {} };
    },
  };
  return { step, waits, steps };
}

const envelope = (userId: string) => ({ orgId: ORG, userId, requestId: `req-${run}` });
const smallOrder = () => createPo(data(ORG), "staff_1", { supplier: "Ravi Tools", lines: [{ sku: "TAPE-5M", quantity: 2 }] });
const bigOrder = () => createPo(data(ORG), "staff_1", { supplier: "Indus Paints", lines: [{ sku: "PNT-WHT-4L", quantity: 40 }] });

beforeAll(async () => {
  const c = new pg.Client({ connectionString: OWNER });
  await c.connect();
  await c.query("BEGIN");
  await loadProfile(async (q: string, v: unknown[]) => (await c.query(q, v)).rows, ORG, "hardware", "manager_1");
  await c.query("COMMIT");
  await c.end();
});

afterAll(async () => {
  const c = new pg.Client({ connectionString: OWNER });
  await c.connect();
  for (const t of ["stock_movements", "purchase_order_lines", "purchase_orders", "products", "suppliers", "company_settings"]) {
    await c.query(`DELETE FROM ${t} WHERE org_id = $1`, [ORG]);
  }
  await c.end();
});

describe("the purchase-order flow", () => {
  it("a small order is sent at once and closes when the delivery is received", async () => {
    const po = await smallOrder();
    expect(po.status).toBe("approved");
    const { step, waits } = engine([() => receivePo(data(ORG), "staff_1", po.po_number)]);
    const out = await runPoFlow({ envelope: envelope("staff_1"), poNumber: po.po_number }, step, deps, TIMING);
    expect(out).toMatchObject({ outcome: "received", reminders: 0 });
    expect(waits).toEqual([`delivery:wait for delivery 1`]);
    const after = await getPo(data(ORG), po.po_number);
    expect(after.status).toBe("received");
    expect(after.sent_at).not.toBeNull();
  });

  it("a big order nobody decides: three reminders, then it expires", async () => {
    const po = await bigOrder();
    expect(po.status).toBe("pending_approval");
    const { step } = engine(["timeout", "timeout", "timeout", "timeout"]);
    const out = await runPoFlow({ envelope: envelope("staff_1"), poNumber: po.po_number }, step, deps, TIMING);
    expect(out).toMatchObject({ outcome: "expired", reminders: 3 });
    const after = await getPo(data(ORG), po.po_number);
    expect(after.status).toBe("expired");
    expect(after.reminders_sent).toBe(3);
  });

  it("the approver is demoted before the send: back to waiting, never sent on a stale right; a current manager approves -> sent", async () => {
    const po = await bigOrder();
    const { step } = engine([
      // manager_2 approves, then is demoted before the Workflow sends it.
      async () => {
        await decidePo(data(ORG), "manager_2", po.po_number, "approve");
        members.set("manager_2", "member");
      },
      // manager_1 (still a manager) approves again.
      () => decidePo(data(ORG), "manager_1", po.po_number, "approve"),
      // The delivery arrives.
      () => receivePo(data(ORG), "staff_1", po.po_number),
    ]);
    const out = await runPoFlow({ envelope: envelope("staff_1"), poNumber: po.po_number }, step, deps, TIMING);
    members.set("manager_2", "admin");
    expect(out.outcome).toBe("received");
    const after = await getPo(data(ORG), po.po_number);
    expect(after.decided_by).toBe("manager_1");
  });

  it("an approver who LEFT the company: the order goes back to waiting (checked right before the send)", async () => {
    const po = await bigOrder();
    const { step } = engine([
      async () => {
        await decidePo(data(ORG), "manager_2", po.po_number, "approve");
        members.delete("manager_2");
      },
      "timeout",
      "timeout",
      "timeout",
      "timeout",
    ]);
    const out = await runPoFlow({ envelope: envelope("staff_1"), poNumber: po.po_number }, step, deps, TIMING);
    members.set("manager_2", "admin");
    expect(out.outcome).toBe("expired");
    const after = await getPo(data(ORG), po.po_number);
    expect(after.sent_at).toBeNull();
    expect(after.status).toBe("expired");
  });

  it("a delivery that never comes: reminders, then overdue (the order stays 'sent' for a person to chase)", async () => {
    const po = await smallOrder();
    const { step } = engine(["timeout", "timeout", "timeout", "timeout"]);
    const out = await runPoFlow({ envelope: envelope("staff_1"), poNumber: po.po_number }, step, deps, TIMING);
    expect(out).toMatchObject({ outcome: "overdue", reminders: 3 });
    expect((await getPo(data(ORG), po.po_number)).status).toBe("sent");
  });

  it("cancelled while waiting for approval: the flow stops and sends nothing", async () => {
    const po = await bigOrder();
    const { step } = engine([() => cancelPo(data(ORG), "manager_1", po.po_number)]);
    const out = await runPoFlow({ envelope: envelope("staff_1"), poNumber: po.po_number }, step, deps, TIMING);
    expect(out.outcome).toBe("cancelled");
    expect((await getPo(data(ORG), po.po_number)).sent_at).toBeNull();
  });

  it("an order of another company is 'gone' to this company's flow", async () => {
    const { step } = engine([]);
    const out = await runPoFlow({ envelope: { orgId: `other_${run}`, userId: "staff_1", requestId: "r" }, poNumber: 1001 }, step, deps, TIMING);
    expect(out.outcome).toBe("gone");
  });
});
