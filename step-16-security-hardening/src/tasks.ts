// Step 14: the sales report as an MCP TASK (the io.modelcontextprotocol/tasks
// extension, spec 2026-07-28, SEP-2663).
//
// The work itself is still step 13's Workflow. Tasks is only the STANDARD
// MCP FACE on it, so a client that supports Tasks can start the job, watch
// it and fetch the result without knowing our own status tools:
//
//   tools/call generate_sales_report
//        -> { resultType: "task", taskId, status: "working", ... } AT ONCE
//   tasks/get    { taskId } -> working (with progress) | input_required
//                              (a form to confirm a big report) | completed
//                              (with the report) | failed | cancelled
//   tasks/update { taskId, inputResponses } -> the user's answer to the form
//   tasks/cancel { taskId } -> stops the Workflow run for good
//
// Like a shoe repair shop: you hand in the shoes and get a TICKET at once
// (the task id). You can phone and ask "how far along?" (tasks/get), the shop
// may call back with a question ("the sole costs extra, go ahead?":
// input_required, answered with tasks/update), you can say "stop, I want
// them back" (tasks/cancel), and in the end you collect the shoes with the
// ticket (the completed result).
//
// ONE TASK = ONE WORKFLOW RUN = ONE ROW. The task id IS the run id IS the
// Workflow instance id. Every answer is worked out from the report row in
// Neon and the instance's status, never from memory, so any copy of this
// Worker can answer for any task (book lesson 17.4).
//
// OWNERSHIP: every tasks/* call looks the task up INSIDE the caller's company
// (WHERE org_id = ... plus row-level security). Another company's task id,
// even an exact one, gets the same "Task not found" as a made-up id. Within
// the company: anyone may READ a task, only the user who started it may
// ANSWER its question, and the starter or a company admin may CANCEL it.
//
// FALLBACK: a client without Tasks (ChatGPT today) still gets a normal tool
// result from generate_sales_report, and keeps start_sales_report and
// get_report_status from step 13.
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { forTenant, type TenantCtx } from "./db";
import type { TenantContext } from "./tenant";
import { toolError, type ToolResult } from "./tool-results";
import { WIDGET } from "./widget-uris";
import {
  beginReport,
  CONFIRM_EVENT,
  describeReport,
  loadReports,
  MAX_MONTHS,
  MAX_MONTHS_WITHOUT_CONFIRMATION,
  pagesFor,
  periodLabel,
  periodOf,
  RUN_ID,
  type ReportWorkflows,
  type StatusRow,
} from "./sales-report";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
/** The spec's error code for "the client didn't declare a capability this needs". */
export const MISSING_CLIENT_CAPABILITY = -32021;
/** How often a client should ask again while the task works (the job usually takes under a minute). */
export const POLL_INTERVAL_MS = 3000;
/** The one question a report task can ask. Keys must never be reused within a task, and this one is asked at most once. */
export const CONFIRM_KEY = "confirm-report-size";

// ---------------------------------------------------------------------------
// Wire shapes (from the spec; the tests check them against the official
// @modelcontextprotocol/ext-tasks schemas)
// ---------------------------------------------------------------------------

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

type TaskBase = {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  /** null = we keep the task (its report row) with no time limit. */
  ttlMs: number | null;
  pollIntervalMs?: number;
};

type ElicitationRequest = {
  method: "elicitation/create";
  params: { mode: "form"; message: string; requestedSchema: Record<string, unknown> };
};

/** What tasks/get returns: the task, plus the field its status needs. */
export type DetailedTask =
  | (TaskBase & { status: "working" | "cancelled" })
  | (TaskBase & { status: "input_required"; inputRequests: Record<string, ElicitationRequest> })
  | (TaskBase & { status: "completed"; result: ToolResult })
  | (TaskBase & { status: "failed"; error: { code: number; message: string } });

// ---------------------------------------------------------------------------
// Does THIS request come from a client that supports Tasks?
// ---------------------------------------------------------------------------

/**
 * Under spec 2026-07-28 there is no session: every request carries the
 * client's capabilities in its own _meta. A client that supports Tasks puts
 * extensions["io.modelcontextprotocol/tasks"] there. A server must never
 * answer with a task to a client that didn't.
 */
export function clientSupportsTasks(ctx: ServerContext | undefined): boolean {
  // The SDK types the envelope as an empty object, so we read our one key by name.
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return Boolean(caps?.extensions && TASKS_EXTENSION_ID in caps.extensions);
}

function requireTasksCapability(ctx: ServerContext | undefined): void {
  if (!clientSupportsTasks(ctx)) {
    throw new ProtocolError(MISSING_CLIENT_CAPABILITY, "Missing required client capability: the Tasks extension (io.modelcontextprotocol/tasks).", {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } },
    });
  }
}

const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

// ---------------------------------------------------------------------------
// From a report row to a task
// ---------------------------------------------------------------------------

/** The form that asks the user to confirm a report over 12 months. It STATES the size. */
export function confirmationForm(row: StatusRow): ElicitationRequest {
  const orders = row.progress.orders_in_period ?? 0;
  const pages = pagesFor(orders);
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${row.period}, more than the usual ${MAX_MONTHS_WITHOUT_CONFIRMATION} months: ` +
        `${orders.toLocaleString("en")} orders, read in ${pages} page${pages === 1 ? "" : "s"} of up to 250. Build the full report?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Yes, build the full report",
            description: `Build the ${row.period} report (${orders.toLocaleString("en")} orders). Leave unticked to cancel it.`,
            default: false,
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/** The finished report as a normal tool result: what the client gets when the task completes. */
export function reportResult(row: StatusRow): ToolResult {
  return { content: [{ type: "text", text: describeReport(row) }], structuredContent: { reports: [row] } };
}

/**
 * Maps the report row (and the Workflow's status, already folded in by
 * loadReports) to the task's status:
 *
 *   running                    -> working (statusMessage = real progress)
 *   awaiting_confirmation      -> input_required (the confirmation form)
 *   awaiting_approval, published, or ended after the report was saved
 *                              -> completed, with the report
 *   failed (a step kept failing, or the run died) -> failed, with the reason
 *   cancelled, or refused before the report was built -> cancelled, with the reason
 *
 * A task's end state never changes once reached (completed stays completed),
 * which is why a report that was saved and later expired unapproved is
 * still "completed": its result says what happened to the approval.
 */
export function toTask(row: StatusRow): DetailedTask {
  const base = { taskId: row.run_id, createdAt: row.started_at, lastUpdatedAt: row.updated_at, ttlMs: null };
  if (row.summary) return { ...base, status: "completed", statusMessage: statusLine(row), result: reportResult(row) };
  switch (row.status) {
    case "running":
      return { ...base, status: "working", statusMessage: `${row.progress.percent}%: ${row.current_step}`, pollIntervalMs: POLL_INTERVAL_MS };
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: `Waiting for you to confirm the size of the ${row.period} report.`,
        inputRequests: { [CONFIRM_KEY]: confirmationForm(row) },
        pollIntervalMs: POLL_INTERVAL_MS,
      };
    case "failed":
      return {
        ...base,
        status: "failed",
        statusMessage: row.reason ?? "The report job failed.",
        error: { code: ProtocolErrorCode.InternalError, message: row.reason ?? "The report job failed. Nothing was published. Start a new report." },
      };
    default: // cancelled, or refused/expired before anything was saved
      return { ...base, status: "cancelled", statusMessage: row.reason ?? `The report was ${row.status}.` };
  }
}

function statusLine(row: StatusRow): string {
  if (row.status === "published") return "Report built and published.";
  if (row.status === "awaiting_approval") return "Report built. It waits for a company admin to approve it (approve_report) before it is published.";
  return `Report built, then ${row.status}: ${row.reason ?? ""}`.trim();
}

async function findTask(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, taskId: string): Promise<StatusRow> {
  // A task id that can't be a run id is "not found" without touching the database.
  if (!RUN_ID.test(taskId)) throw notFound();
  let rows: StatusRow[];
  try {
    rows = await loadReports(ctx, data, workflows, taskId);
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database could not be reached to look up the task. Try again in a few seconds.");
  }
  // Another company's task looks exactly like a task that doesn't exist.
  if (rows.length === 0) throw notFound();
  return rows[0];
}

// ---------------------------------------------------------------------------
// The three task methods
// ---------------------------------------------------------------------------

/** tasks/get: any member of the task's company may read it. */
export async function getTask(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, taskId: string): Promise<DetailedTask> {
  return toTask(await findTask(ctx, data, workflows, taskId));
}

/**
 * tasks/update: the answer to the confirmation form. Only the user who
 * started the report may answer (and their membership was re-checked on this
 * very request; the Workflow re-checks it AGAIN when the answer arrives).
 * Answers to keys we didn't ask, or to a task no longer waiting, are ignored,
 * as the spec says.
 */
export async function updateTask(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, taskId: string, inputResponses: Record<string, unknown>): Promise<Record<string, never>> {
  const row = await findTask(ctx, data, workflows, taskId);
  if (row.started_by !== ctx.userId) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the user who started this report can answer its question.");
  }
  const answer = inputResponses[CONFIRM_KEY] as { action?: string; content?: { confirm?: unknown } } | undefined;
  if (row.status !== "awaiting_confirmation" || !answer) return {};
  const confirmed = answer.action === "accept" && answer.content?.confirm === true;
  try {
    // The answer carries the VERIFIED caller, never a name from the input.
    await (await workflows.get(taskId)).sendEvent({ type: CONFIRM_EVENT, payload: { userId: ctx.userId, requestId: ctx.requestId, confirmed } });
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InternalError, "Your answer could not be delivered to the report job. Try again in a minute.");
  }
  console.log(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "report_task_answered", runId: taskId, confirmed }));
  return {};
}

/**
 * tasks/cancel: marks the run cancelled (only while it is still working or
 * waiting for an answer), THEN terminates its Workflow instance, so no more
 * steps run. The row is changed first, so even if terminating fails for a
 * moment, every later step finds it cancelled (all writes are guarded by
 * status) and changes nothing. A finished task is left as it is.
 */
export async function cancelTask(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, taskId: string): Promise<Record<string, never>> {
  const row = await findTask(ctx, data, workflows, taskId);
  if (row.started_by !== ctx.userId && ctx.role !== "admin") {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the user who started this report, or a company admin, can cancel it.");
  }
  if (row.status !== "running" && row.status !== "awaiting_confirmation") return {};
  const reason = row.started_by === ctx.userId ? "Cancelled at your request. Nothing was built or published." : "Cancelled by a company admin. Nothing was built or published.";
  let changed = 0;
  try {
    const rows = await forTenant(data, (sql) => sql`
      UPDATE sales_reports SET status = 'cancelled', reason = ${reason}, current_step = 'cancelled', finished_at = now(), updated_at = now()
      WHERE org_id = ${ctx.orgId} AND run_id = ${taskId} AND status IN ('running', 'awaiting_confirmation')
      RETURNING run_id`);
    changed = rows.length;
  } catch {
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be cancelled right now. Try again in a few seconds.");
  }
  if (changed) {
    try {
      await (await workflows.get(taskId)).terminate();
    } catch {
      // Already finished, or the engine is busy for a moment: the row says
      // cancelled, so the run's remaining steps do nothing.
      console.error(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "report_terminate_failed", runId: taskId }));
    }
    console.log(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "report_task_cancelled", runId: taskId }));
  }
  return {};
}

// ---------------------------------------------------------------------------
// The tool: generate_sales_report
// ---------------------------------------------------------------------------

export const generateReportInput = z.object({
  year: z.number().int().min(2000).max(2100).optional().describe("The year the report starts in, e.g. 2025. Leave out for the current year."),
  from_month: z.number().int().min(1).max(12).optional().describe("The month it starts in, 1 = January. Leave out to start in January."),
  months: z
    .number()
    .int()
    .min(1)
    .max(MAX_MONTHS)
    .optional()
    .describe(`How many months it covers, 1 to ${MAX_MONTHS}. Leave out for 12 (one full year). Over ${MAX_MONTHS_WITHOUT_CONFIRMATION} months, the user is asked to confirm the size first.`),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      `Only for a report over ${MAX_MONTHS_WITHOUT_CONFIRMATION} months in an app that has no task support: set true ONLY after this tool told you the size ` +
        "and the user clearly said yes. Never set it on your own.",
    ),
});

/** The size of a period, for the two-call confirmation of clients without Tasks. */
async function countOrders(ctx: TenantContext, data: TenantCtx, p: { year: number; fromMonth: number; months: number }): Promise<number> {
  const rows = await forTenant(data, (sql) => sql`
    SELECT count(*)::int AS n FROM orders o
    WHERE o.org_id = ${ctx.orgId}
      AND o.order_date >= make_date(${p.year}::int, ${p.fromMonth}::int, 1)
      AND o.order_date < (make_date(${p.year}::int, ${p.fromMonth}::int, 1) + make_interval(months => ${p.months}::int))::date`);
  return Number(rows[0]?.n ?? 0);
}

/** The task-creation result: the task as it stands right now, at once. */
export type CreateTaskResult = TaskBase & { resultType: "task" };

export async function generateSalesReport(
  ctx: TenantContext,
  data: TenantCtx,
  workflows: ReportWorkflows,
  args: z.infer<typeof generateReportInput>,
  asTask: boolean,
): Promise<ToolResult | CreateTaskResult> {
  const period = periodOf({ year: args.year ?? new Date().getUTCFullYear(), fromMonth: args.from_month, months: args.months });
  const label = periodLabel(period);
  const big = period.months > MAX_MONTHS_WITHOUT_CONFIRMATION;

  // FALLBACK, part 1: no Tasks means no form, so a big report is confirmed
  // in two calls: first we state the size, then the model calls again with
  // confirmed: true once the user said yes.
  if (big && !asTask && !args.confirmed) {
    let orders: number;
    try {
      orders = await countOrders(ctx, data, period);
    } catch {
      return toolError("The sales database could not be reached to measure the report. Nothing was started. Try again in a few seconds.");
    }
    return {
      content: [
        {
          type: "text",
          text:
            `Nothing started yet. The ${label} report is larger than usual: ${orders.toLocaleString("en")} orders over ${period.months} months. ` +
            `Ask the user whether to build it. Only if they clearly say yes, call generate_sales_report again with the same period and confirmed: true.`,
        },
      ],
      structuredContent: { needs_confirmation: true, period: label, orders_in_period: orders },
    };
  }

  // With Tasks, a big report ALWAYS asks the user through the task's form,
  // whatever the model passed as `confirmed`.
  const begun = await beginReport(ctx, data, workflows, { ...period, confirmed: asTask ? false : args.confirmed });
  if (!begun.ok) return begun.error;

  let row: StatusRow | undefined;
  try {
    [row] = await loadReports(ctx, data, workflows, begun.runId);
  } catch {
    // The run is recorded and started; only this read failed.
  }

  if (asTask) {
    // The spec: the task must already exist when we answer (it does: the row
    // was written before the Workflow started). Answer with its state now.
    const now = new Date().toISOString();
    const task = row ? toTask(row) : null;
    const status: TaskStatus = task?.status ?? "working";
    return {
      resultType: "task",
      taskId: begun.runId,
      status,
      statusMessage: begun.existing ? `A report for ${label} was already going; this is that task.` : (task?.statusMessage ?? `Started the ${label} report.`),
      createdAt: row?.started_at ?? now,
      lastUpdatedAt: row?.updated_at ?? now,
      ttlMs: null,
      ...(status === "working" || status === "input_required" ? { pollIntervalMs: POLL_INTERVAL_MS } : {}),
    };
  }

  // FALLBACK, part 2: a normal result. The TaskStatus widget follows the run
  // by calling get_report_status, and the model can do the same.
  const text =
    `${begun.existing ? "A report for this period was already going" : "Sales report started"}: ${label}, run id ${begun.runId}. ` +
    `It is built in the background (counting orders, reading them page by page, adding them up, saving the report), usually in under a minute, ` +
    `then it waits for a company admin to approve it. Call get_report_status with run_id "${begun.runId}" to follow it. Do not start it again.`;
  return { content: [{ type: "text", text }], structuredContent: { reports: row ? [row] : [] } };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const taskIdParams = z.object({ taskId: z.string().min(1).max(200) });
// The SDK lifts `inputResponses` out of the params on spec 2026-07-28 and
// hands them over as ctx.mcpReq.inputResponses (the same place multi-round-
// trip answers arrive), so they are optional here.
const updateParams = z.object({ taskId: z.string().min(1).max(200), inputResponses: z.record(z.string(), z.unknown()).optional() });

export function registerTasks(server: McpServer, ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows): void {
  // Tell clients (in server/discover) that this server speaks the Tasks extension.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

  server.server.setRequestHandler("tasks/get", { params: taskIdParams }, async (params, reqCtx) => {
    requireTasksCapability(reqCtx);
    return getTask(ctx, data, workflows, params.taskId);
  });
  server.server.setRequestHandler("tasks/update", { params: updateParams }, async (params, reqCtx) => {
    requireTasksCapability(reqCtx);
    // Untrusted input: updateTask reads only the one key it asked, and checks its shape.
    const answers = reqCtx.mcpReq.inputResponses ?? params.inputResponses ?? {};
    return updateTask(ctx, data, workflows, params.taskId, answers);
  });
  server.server.setRequestHandler("tasks/cancel", { params: taskIdParams }, async (params, reqCtx) => {
    requireTasksCapability(reqCtx);
    return cancelTask(ctx, data, workflows, params.taskId);
  });

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Build a sales report for a period (default: one calendar year): totals by month, top products and top customers. " +
        "It runs in the background as a task: in apps that support tasks, the app follows it and shows the finished report; " +
        `otherwise it answers at once with a run id, and get_report_status follows it. Over ${MAX_MONTHS_WITHOUT_CONFIRMATION} months, ` +
        "the user is asked to confirm the size first. A company admin then approves the report (approve_report) before it is published. " +
        "For a quick answer about sales, use get_sales_summary instead.",
      inputSchema: generateReportInput,
      annotations: {
        readOnlyHint: false, // it records a report and starts a background job
        destructiveHint: false, // it never changes or deletes orders
        idempotentHint: true, // the same period again returns the run already going
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: WIDGET.taskStatus } },
    },
    async (args, reqCtx) => {
      const asTask = clientSupportsTasks(reqCtx);
      // Which extensions the client declared on this call (names only), so the
      // logs show why a client got a task or the plain fallback.
      const envelope = reqCtx?.mcpReq?.envelope as Record<string, unknown> | undefined;
      const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
      const clientExtensions = Object.keys(declared?.extensions ?? {});
      console.log(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "generate_sales_report", asTask, clientExtensions, months: args.months ?? 12 }));
      // A task result is not a CallToolResult, so the SDK's tool type doesn't
      // know it; the SDK passes `resultType: "task"` through unchanged on spec
      // 2026-07-28 (tools/call may return task, input_required or complete).
      return (await generateSalesReport(ctx, data, workflows, args, asTask)) as unknown as ToolResult;
    },
  );
}
