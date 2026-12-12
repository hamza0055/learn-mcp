// The purchase-order WORKFLOW class (extra 1).
//
// It lives in the same Worker that serves /mcp (exported from src/index.ts,
// bound in cloudflare.config.ts as env.PO_APPROVAL), so the tools can start
// a run when an order is created and send it events ("approval",
// "delivery") later. The body is runPoFlow() in src/po-flow.ts; this file
// only connects it to Cloudflare's real `step` object and the bindings.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { backgroundDeps } from "./background";
import { runPoFlow, type FlowOutcome, type FlowStep, type PoFlowParams } from "./po-flow";

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoFlowParams> {
  async run(event: WorkflowEvent<PoFlowParams>, step: WorkflowStep): Promise<FlowOutcome> {
    // `step` is an RPC object: call its methods through small arrow
    // functions. Its generic types are stricter than ours (serializable
    // results, "<number> <unit>" durations); our values are plain JSON and
    // such strings, so the casts change only the TYPES.
    type Loose = (...args: unknown[]) => Promise<unknown>;
    const adapter: FlowStep = {
      do: ((name: string, fn: unknown) => (step.do as unknown as Loose)(name, fn)) as FlowStep["do"],
      waitForEvent: (name, options) => (step.waitForEvent as unknown as Loose)(name, options) as Promise<{ payload: unknown }>,
    };
    return runPoFlow(event.payload, adapter, backgroundDeps(this.env));
  }
}
