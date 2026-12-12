// The purchase-order WORKFLOW body (extra 1: Workflows).
//
// Why a Workflow: a big order waits for a manager, maybe for days, then for
// the supplier's delivery, maybe for a week, with reminders in between. A
// tool call can't wait that long, and nothing may be kept in a Worker's
// memory. A Workflow run is durable: each step's result is saved by
// Cloudflare, `waitForEvent` sleeps for free until the approval or delivery
// event arrives (or a timeout fires), and a crash resumes at the last step.
//
//   1. wait for "approval"   (only if the order needs one)  -> timeout: reminder, up to 3, then expired
//   2. send to the supplier  (re-checks the approver STILL is a manager)
//   3. wait for "delivery"                                  -> timeout: reminder, up to 3, then overdue
//
// Neon holds the status; the tools change it (approve, receive, cancel) and
// then send an event to wake this run. The run re-reads the status after
// every wake, so a cancel or a duplicate event is handled correctly.
//
// AUTHORITY AT RUN TIME (AGENTS.md): sending happens long after the approval.
// Right before it, the approver is looked up AGAIN in D1. If they were
// removed or are no longer a manager, the order goes back to
// pending_approval and nothing is sent.
//
// This file has no Cloudflare imports, so the tests run it in Node.js with a
// fake `step` (test/tenancy/po-flow.node.test.ts). src/po-workflow.ts
// connects it to the real Workflows engine.
import { forTenant, type TenantCtx } from "./db";
import type { TenantContext, TenantEnvelope } from "./tenant";
import { logEvent } from "./tenant";

export type PoFlowParams = { envelope: TenantEnvelope; poNumber: number };

export type FlowStep = {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  waitForEvent(name: string, options: { type: string; timeout: string }): Promise<{ payload: unknown }>;
};

export type FlowDeps = {
  /** The user, looked up again in D1 right now: current role, or null if no longer a member. */
  recheck(envelope: TenantEnvelope): Promise<TenantContext | null>;
  /** That user's company database (the tenant router). */
  dataFor(ctx: TenantContext): TenantCtx;
  /** The company's database with NO user rights: bookkeeping only (reminders, expiry). */
  companyData(orgId: string): Promise<TenantCtx>;
};

export type FlowTiming = { approvalWait: string; deliveryWait: (leadTimeDays: number) => string; reminderWait: string; maxReminders: number };

export const TIMING: FlowTiming = {
  approvalWait: "1 day",
  deliveryWait: (lead) => `${Math.max(lead, 0) + 1} days`,
  reminderWait: "1 day",
  maxReminders: 3,
};

export type FlowOutcome = { outcome: "received" | "rejected" | "cancelled" | "expired" | "overdue" | "gone"; poNumber: number; reminders: number };

type Snapshot = { status: string; needs_approval: boolean; decided_by: string | null; created_by: string; lead_time_days: number } | null;

async function snapshot(data: TenantCtx, poNumber: number): Promise<Snapshot> {
  const rows = await forTenant(data, (sql) => sql`
    SELECT po.status, po.needs_approval, po.decided_by, po.created_by, s.lead_time_days
    FROM purchase_orders po JOIN suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
    WHERE po.po_number = ${poNumber}`);
  const r = rows[0];
  if (!r) return null;
  return {
    status: String(r.status),
    needs_approval: Boolean(r.needs_approval),
    decided_by: r.decided_by === null ? null : String(r.decided_by),
    created_by: String(r.created_by),
    lead_time_days: Number(r.lead_time_days),
  };
}

const isTimeout = (error: unknown) => error instanceof Error; // the engine rejects waitForEvent when its timeout passes

export async function runPoFlow(params: PoFlowParams, step: FlowStep, deps: FlowDeps, timing: FlowTiming = TIMING): Promise<FlowOutcome> {
  const { envelope, poNumber } = params;
  const log = { orgId: envelope.orgId, requestId: envelope.requestId };
  // Not inside a step: a plain read, safe to repeat when the run resumes.
  const company = await deps.companyData(envelope.orgId);
  const read = (name: string) => step.do(name, () => snapshot(company, poNumber));
  let reminders = 0;
  let round = 0;

  let po = await read("read the order");
  // Each pass: wait for an approval if one is needed, then try to send.
  // A send refused for lost authority puts it back to pending_approval.
  for (;;) {
    round++;
    if (!po) return { outcome: "gone", poNumber, reminders };

    // 1. WAIT FOR A MANAGER.
    let waits = 0;
    while (po && po.status === "pending_approval") {
      waits++;
      try {
        await step.waitForEvent(`wait for approval ${round}.${waits}`, { type: "approval", timeout: waits === 1 ? timing.approvalWait : timing.reminderWait });
      } catch (error) {
        if (!isTimeout(error)) throw error;
        if (reminders >= timing.maxReminders) {
          await step.do(`expire ${round}`, () =>
            forTenant(company, (sql) => sql`UPDATE purchase_orders SET status = 'expired', decision_note = 'No decision after reminders' WHERE po_number = ${poNumber} AND status = 'pending_approval'`),
          );
          logEvent(log, "po_expired", { poNumber });
          return { outcome: "expired", poNumber, reminders };
        }
        reminders++;
        await step.do(`approval reminder ${reminders}`, async () => {
          await forTenant(company, (sql) => sql`UPDATE purchase_orders SET reminders_sent = reminders_sent + 1, last_reminder_at = now() WHERE po_number = ${poNumber} AND status = 'pending_approval'`);
          // The notice itself: a structured log line (an email or chat
          // message would go here; see NOTES.md "Known limits").
          logEvent(log, "po_approval_reminder", { poNumber, reminder: reminders });
          return true;
        });
      }
      po = await read(`re-read after approval wait ${round}.${waits}`);
    }
    if (!po) return { outcome: "gone", poNumber, reminders };
    if (po.status === "rejected" || po.status === "cancelled" || po.status === "expired") return { outcome: po.status, poNumber, reminders };

    // 2. SEND TO THE SUPPLIER, after checking authority again.
    if (po.status === "approved") {
      const snap = po;
      const sent = await step.do(`send to supplier ${round}`, async () => {
        const who = snap.needs_approval ? snap.decided_by : snap.created_by;
        const fresh = who ? await deps.recheck({ orgId: envelope.orgId, userId: who, requestId: envelope.requestId }) : null;
        const allowed = fresh !== null && (!snap.needs_approval || fresh.role === "admin");
        if (!allowed) {
          await forTenant(company, (sql) => sql`
            UPDATE purchase_orders SET status = 'pending_approval', decided_by = NULL, decided_at = NULL,
                   decision_note = 'The approver is no longer a manager here; a manager must approve again.'
            WHERE po_number = ${poNumber} AND status = 'approved'`);
          logEvent(log, "po_send_refused_authority_lost", { poNumber });
          return false;
        }
        // Acting for the approver (or the creator, for a small order),
        // with THEIR current rights, through the tenant router.
        await forTenant(deps.dataFor(fresh), (sql) => sql`
          UPDATE purchase_orders SET status = 'sent', sent_at = now(), expected_by = current_date + ${snap.lead_time_days}::int
          WHERE po_number = ${poNumber} AND status = 'approved'`);
        logEvent(log, "po_sent_to_supplier", { poNumber });
        return true;
      });
      po = await read(`re-read after sending ${round}`);
      if (!sent) {
        if (round >= 5) return { outcome: "expired", poNumber, reminders };
        continue; // back to waiting for a manager
      }
    }
    break;
  }

  // 3. WAIT FOR THE DELIVERY.
  let waits = 0;
  while (po && po.status === "sent") {
    waits++;
    try {
      await step.waitForEvent(`wait for delivery ${waits}`, { type: "delivery", timeout: waits === 1 ? timing.deliveryWait(po.lead_time_days) : timing.reminderWait });
    } catch (error) {
      if (!isTimeout(error)) throw error;
      if (waits > timing.maxReminders) {
        logEvent(log, "po_overdue_stop_reminding", { poNumber });
        return { outcome: "overdue", poNumber, reminders };
      }
      reminders++;
      await step.do(`delivery reminder ${waits}`, async () => {
        await forTenant(company, (sql) => sql`UPDATE purchase_orders SET reminders_sent = reminders_sent + 1, last_reminder_at = now() WHERE po_number = ${poNumber} AND status = 'sent'`);
        logEvent(log, "po_delivery_reminder", { poNumber, reminder: waits });
        return true;
      });
    }
    po = await read(`re-read after delivery wait ${waits}`);
  }
  if (!po) return { outcome: "gone", poNumber, reminders };
  const end = po.status === "received" || po.status === "cancelled" ? po.status : "cancelled";
  logEvent(log, "po_flow_finished", { poNumber, outcome: end });
  return { outcome: end, poNumber, reminders };
}

/** The Workflow instance id for one order: letters, digits and dashes only. */
export function workflowIdFor(orgId: string, poNumber: number): string {
  return `po-${orgId.replace(/[^A-Za-z0-9]/g, "").slice(0, 60)}-${poNumber}`;
}
