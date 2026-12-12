// The generate_sales_report WORKFLOW class (step 13).
//
// It lives in the same Worker that serves /mcp (exported from src/index.ts
// and bound in cloudflare.config.ts as env.SALES_REPORT), so the MCP tools can
// start it and look it up. Each `create` makes one INSTANCE: one run, with
// its own id (the report's run id) and status, which any copy of this Worker
// can find later, because the state lives with Cloudflare, not in memory.
//
// The body is runSalesReport() in src/sales-report.ts. This file only
// connects it to Cloudflare's real `step` object and the Worker's bindings,
// which keeps the body testable in Node.js with a fake `step`.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { backgroundDeps } from "./background";
import { runSalesReport, type ReportParams, type ReportStep, type RunOutcome } from "./sales-report";

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<RunOutcome> {
    // `step` is an RPC object handed in by the Workflows engine: call its
    // methods directly (it has no .bind), through small arrow functions.
    // Its methods have stricter generic types (every result must be
    // serializable, every duration a "<number> <unit>" string). Our results
    // are plain JSON objects and our durations are such strings ("10 seconds",
    // "7 days"), so the casts only change the TYPES, nothing at run time.
    type Loose = (...args: unknown[]) => Promise<unknown>;
    const adapter: ReportStep = {
      do: ((name: string, config: unknown, fn: unknown) => (step.do as unknown as Loose)(name, config, fn)) as ReportStep["do"],
      sleep: (name, duration) => step.sleep(name, duration as Parameters<WorkflowStep["sleep"]>[1]),
      waitForEvent: (name, options) => (step.waitForEvent as unknown as Loose)(name, options) as Promise<{ payload: unknown }>,
    };
    return runSalesReport(event.payload, adapter, backgroundDeps(this.env));
  }
}
