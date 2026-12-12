// Step 20: CompanyUsage, ONE Durable Object per company, named "org:<orgId>"
// (tenantObjectName(ctx, { companyWide: true })), that counts the company's
// usage units this month and knows its plan's limit.
//
// Why a Durable Object (and not KV or a count in Neon): every tool call of a
// company reaches this ONE instance. The read of the count, the check
// against the limit and the write of the new count use the object's
// SYNCHRONOUS storage (ctx.storage.kv, SQLite-backed), with no `await` in
// between, so nothing else can run in the middle: twenty calls arriving at
// once with ten units left let exactly ten through. (A first version awaited
// the async storage.get twice per call; a test then saw 16 of 20 pass.) KV could be a
// minute stale; a SELECT count(*) in Neon could race without a lock.
//
// The PLAN itself lives in Neon (company_plans, the source of truth, changed
// only by the Stripe webhook). This object keeps a COPY for the per-call
// check, for at most PLAN_TTL_MS; then it asks the Worker for a fresh one
// ("needs_plan"). The webhook also pushes each change here right after it
// commits, so an upgrade or a cancellation counts on the very next call.
// Copies carry a version (Stripe's event time), so an older copy can never
// replace a newer one.
//
// Named from the VERIFIED company id only, never from tool input, so one
// company's usage can never count against another's.
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import { periodOf, resetsAt, type PlanState } from "./plans";

/** How long the copy of the plan is trusted before it is read from Neon again. */
export const PLAN_TTL_MS = 60_000;

export type Usage = { period: string; used: number };

export type ConsumeResult =
  | { status: "needs_plan" }
  | { status: "allowed"; plan: PlanState; used: number; remaining: number; period: string; resetsAt: string }
  | { status: "over_limit"; plan: PlanState; used: number; cost: number; period: string; resetsAt: string };

export type UsageView = { period: string; used: number; resetsAt: string; plan: PlanState | null };

type StoredPlan = { state: PlanState; fetchedAt: number };

const PLAN = "plan";
const USAGE = "usage";

export class CompanyUsage extends DurableObject<Env> {
  /**
   * The object's own synchronous storage. (Not Workers KV, whatever its name:
   * ARCHITECTURE.md R3 is about the KV namespace binding, which stays in
   * src/company.ts. This is the Durable Object's private SQLite storage.)
   */
  private get store(): SyncKvStorage {
    return this.ctx.storage.kv;
  }

  /**
   * Spends `cost` units if the plan allows it. Pass `fresh` (read from Neon)
   * after a "needs_plan" answer. `now` is a parameter only so tests can move
   * the clock (a new month resets the count).
   */
  async consume(cost: number, fresh?: PlanState, now: number = Date.now()): Promise<ConsumeResult> {
    if (fresh) this.storePlan(fresh, now);
    const stored = this.store.get<StoredPlan>(PLAN);
    if (!stored || now - stored.fetchedAt > PLAN_TTL_MS) return { status: "needs_plan" };

    const usage = this.currentUsage(now);
    const plan = stored.state;
    const meta = { plan, period: usage.period, resetsAt: resetsAt(now) };
    if (usage.used + cost > plan.limit) return { status: "over_limit", used: usage.used, cost, ...meta };
    usage.used += cost;
    this.store.put(USAGE, usage);
    return { status: "allowed", used: usage.used, remaining: plan.limit - usage.used, ...meta };
  }

  /** The webhook pushes a plan change here after Neon has it. Older versions are ignored. */
  async setPlan(state: PlanState, now: number = Date.now()): Promise<boolean> {
    return this.storePlan(state, now);
  }

  /** For get_my_plan: this month's count and the cached plan (null if never cached). */
  async usage(now: number = Date.now()): Promise<UsageView> {
    const usage = this.currentUsage(now);
    const stored = this.store.get<StoredPlan>(PLAN);
    return { period: usage.period, used: usage.used, resetsAt: resetsAt(now), plan: stored?.state ?? null };
  }

  /** Gives units back (a call that was refused AFTER metering, e.g. not confirmed). */
  async refund(cost: number, now: number = Date.now()): Promise<number> {
    const usage = this.currentUsage(now);
    usage.used = Math.max(0, usage.used - cost);
    this.store.put(USAGE, usage);
    return usage.used;
  }

  private currentUsage(now: number): Usage {
    const period = periodOf(now);
    const usage = this.store.get<Usage>(USAGE);
    return usage && usage.period === period ? usage : { period, used: 0 };
  }

  private storePlan(state: PlanState, now: number): boolean {
    const stored = this.store.get<StoredPlan>(PLAN);
    if (stored && state.version < stored.state.version) {
      // An older copy (a slow read, a late event): keep the newer plan, but
      // count this as a fresh read so we don't ask Neon again at once.
      this.store.put(PLAN, { state: stored.state, fetchedAt: now });
      return false;
    }
    this.store.put(PLAN, { state, fetchedAt: now });
    return true;
  }
}

/** The ONLY way to reach a company's meter: named from the verified company id. */
export function companyUsageFor(
  ns: DurableObjectNamespace<CompanyUsage> | DurableObjectNamespace<undefined>,
  ctx: Pick<TenantContext, "orgId">,
): DurableObjectStub<CompanyUsage> {
  const typed = ns as DurableObjectNamespace<CompanyUsage>;
  // userId is not part of a company-wide name; a placeholder satisfies the helper's type.
  return typed.get(typed.idFromName(tenantObjectName({ orgId: ctx.orgId, userId: "-" }, { companyWide: true })));
}
