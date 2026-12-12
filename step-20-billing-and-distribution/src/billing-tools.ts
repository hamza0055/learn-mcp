// Step 20: the BILLING GATE in front of every tool call, and the two billing
// tools (get_my_plan, upgrade_plan).
//
// THE GATE (called by the guard in src/rate-limit.ts, after the scope and
// rate-limit checks, before the tool runs):
//   1. background tools (imports, reports) need a plan with background jobs;
//   2. a call that uses a LARGE SHARE of the monthly limit (5% or more, e.g. a
//      year-long report on Pro) asks the user first: a form-mode elicitation
//      that states the units, or the two-call fallback (src/confirm.ts);
//   3. the company's usage meter (a Durable Object named org:<orgId>,
//      src/usage-meter.ts) spends the call's units, or says the limit is
//      reached. Then the tool gets a clear, recoverable message: the limit,
//      when it resets, and how to upgrade OUTSIDE the chat.
//
// PAYMENT NEVER HAPPENS IN THE CHAT. upgrade_plan creates a Stripe Checkout
// page on the server, for the signed-in company, only for an owner or admin,
// and records it in Neon. It sends the user there with a URL-mode
// elicitation (the client opens Stripe's own page; no card detail passes
// through the chat, the model or this server), or, for clients without URL
// elicitation, a plain link. The plan changes ONLY when Stripe's webhook says
// it was paid (src/billing.ts).
//
// CHATGPT DIRECTORY LISTING. OpenAI's plugin guidelines (Commerce and
// monetization) don't allow a listed plugin to show plans, promote upgrades
// or link to checkout. With LISTING_MODE = "chatgpt_directory" the limits
// stay exactly the same, but upgrade_plan is not offered, no prices are
// shown, and a limit message says only that the company's admin can change
// the plan at Stockroom.
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BACKGROUND_TOOLS, CONFIRM_SHARE, costOf, PAID_PLANS, PLANS, type PaidPlanId, type PlanId, type PlanState } from "./plans";
import type { ConsumeResult, UsageView } from "./usage-meter";
import { confirmCostOrAsk, type ConfirmAsk, type ConfirmDeps } from "./confirm";
import type { TenantContext } from "./tenant";
import { logEvent } from "./tenant";
import { READ_ONLY, type ToolResult } from "./tool-results";
import { WIDGET } from "./widget-uris";

export type ListingMode = "direct" | "chatgpt_directory";

export function listingModeOf(value: unknown): ListingMode {
  return value === "chatgpt_directory" ? "chatgpt_directory" : "direct";
}

export type CheckoutStarter = (plan: PaidPlanId) => Promise<{ url: string; sessionId: string }>;

export type BillingGateDeps = {
  ctx: Pick<TenantContext, "orgId" | "userId" | "role" | "requestId">;
  /** Spend units in the company's meter (cost 0 just reads the plan and count). */
  consume: (cost: number) => Promise<Exclude<ConsumeResult, { status: "needs_plan" }>>;
  confirm: ConfirmDeps;
  listing: ListingMode;
  /** Creates a Checkout page for this company (admins only; the gate never calls it for members). */
  startCheckout?: CheckoutStarter;
};

const dateOf = (iso: string) => iso.slice(0, 10);

/** The cheapest paid plan that is bigger than the current one. */
export function nextPlan(plan: PlanId): PaidPlanId | null {
  if (plan === "free") return "pro";
  if (plan === "pro") return "team";
  return null;
}

/** One sentence on how to get more, depending on who asks and where the server is listed. */
async function upgradeHint(deps: BillingGateDeps, plan: PlanId): Promise<{ text: string; url: string | null }> {
  if (deps.listing === "chatgpt_directory") {
    return { text: "Your company's admin can change the plan in the Stockroom account settings, outside this chat.", url: null };
  }
  const next = nextPlan(plan);
  if (!next) return { text: "You are on the largest plan; contact Stockroom support to raise the limit.", url: null };
  if (deps.ctx.role !== "admin") {
    return { text: `Ask a company owner or admin to upgrade to ${PLANS[next].name} (they can ask me to upgrade, or open the link I give them).`, url: null };
  }
  if (deps.startCheckout) {
    try {
      const { url } = await deps.startCheckout(next);
      return { text: `Upgrade to ${PLANS[next].name} ($${PLANS[next].priceUsd}/month, ${PLANS[next].monthlyUnits.toLocaleString("en-US")} units) on Stripe's own page, outside this chat: ${url}`, url };
    } catch {
      /* Stripe unreachable: fall through to the tool hint */
    }
  }
  return { text: `Ask me to upgrade to ${PLANS[next].name} (upgrade_plan), and I'll give you Stripe's checkout link.`, url: null };
}

export async function limitReachedResult(deps: BillingGateDeps, r: Extract<ConsumeResult, { status: "over_limit" }>, tool: string): Promise<ToolResult> {
  const hint = await upgradeHint(deps, r.plan.plan);
  const planName = PLANS[r.plan.plan].name;
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `Monthly usage limit reached: your company has used ${r.used} of ${r.plan.limit} units this month on the ${planName} plan, and ${tool} needs ${r.cost}. ` +
          `Nothing was done by this call. The count resets on ${dateOf(r.resetsAt)} (UTC). Calling again before then will fail the same way, so don't retry. ${hint.text}`,
      },
    ],
    structuredContent: {
      error: "usage_limit_reached",
      plan: r.plan.plan,
      used: r.used,
      limit: r.plan.limit,
      cost: r.cost,
      resets_at: r.resetsAt,
      upgrade_url: hint.url,
    },
  };
}

async function needsPaidPlan(deps: BillingGateDeps, plan: PlanState, tool: string): Promise<ToolResult> {
  const hint = await upgradeHint(deps, plan.plan);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `${tool} runs a background job, which the ${PLANS[plan.plan].name} plan doesn't include. Nothing was done. ${hint.text}`,
      },
    ],
    structuredContent: { error: "plan_does_not_include", plan: plan.plan, feature: "background_jobs", upgrade_url: hint.url },
  };
}

/**
 * The gate. Returns null when the call may go ahead (its units are spent),
 * or the result to send back instead (refusal, limit, or a cost question).
 */
export async function billingGate(
  deps: BillingGateDeps,
  tool: string,
  args: Record<string, unknown>,
  reqCtx: ServerContext | undefined,
): Promise<ToolResult | ConfirmAsk | null> {
  const cost = costOf(tool);
  if (cost === 0) return null;

  // Peek: the plan and this month's count, without spending.
  const peek = await deps.consume(0);
  if (BACKGROUND_TOOLS.has(tool) && !PLANS[peek.plan.plan].backgroundJobs) return needsPaidPlan(deps, peek.plan, tool);

  const share = peek.plan.limit > 0 ? cost / peek.plan.limit : 1;
  // Only ask about cost when the call could go ahead at all.
  if (BACKGROUND_TOOLS.has(tool) && share >= CONFIRM_SHARE && peek.used + cost <= peek.plan.limit) {
    const pct = Math.round(share * 100);
    const outcome = await confirmCostOrAsk(
      deps.confirm,
      deps.ctx,
      reqCtx,
      {
        tool,
        args,
        summary:
          `${tool} will use ${cost} of your company's ${peek.plan.limit} monthly units (${pct}% of the ${PLANS[peek.plan.plan].name} plan); ` +
          `${peek.used} are used so far this month, so ${peek.plan.limit - peek.used - cost} would be left.`,
      },
      { confirmation_token: str(args.confirmation_token), confirm_text: str(args.confirm_text) },
    );
    if (!outcome.confirmed) return outcome.result;
  }

  const spent = await deps.consume(cost);
  if (spent.status === "over_limit") {
    logEvent(deps.ctx, "usage_limit_reached", { tool, used: spent.used, limit: spent.plan.limit, cost });
    return limitReachedResult(deps, spent, tool);
  }
  return null;
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

/** Does the client say it can open a URL-mode elicitation? */
export function clientCanElicitUrl(reqCtx: ServerContext | undefined): boolean {
  const envelope = reqCtx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { url?: unknown } } | undefined;
  return Boolean(caps?.elicitation?.url);
}

export const planOutput = z.object({
  plan: z.enum(["free", "pro", "team"]),
  plan_name: z.string(),
  status: z.enum(["active", "past_due", "canceled"]),
  period: z.string().describe("The calendar month (UTC) usage is counted in, e.g. 2026-12."),
  used: z.number(),
  limit: z.number(),
  remaining: z.number(),
  resets_at: z.string(),
  background_jobs: z.boolean().describe("Whether bulk imports and sales reports are included."),
  plans: z
    .array(z.object({ id: z.string(), name: z.string(), price_usd_per_month: z.number(), monthly_units: z.number(), background_jobs: z.boolean() }))
    .describe("All plans (empty where the listing does not allow showing them)."),
  can_upgrade: z.boolean().describe("True when the user is an owner or admin and a bigger plan exists."),
});

export type BillingToolDeps = {
  ctx: TenantContext;
  listing: ListingMode;
  usage: () => Promise<UsageView & { plan: PlanState }>;
  startCheckout: CheckoutStarter;
};

export function planView(deps: { ctx: Pick<TenantContext, "role">; listing: ListingMode }, u: UsageView & { plan: PlanState }): z.infer<typeof planOutput> {
  const p = u.plan;
  return {
    plan: p.plan,
    plan_name: PLANS[p.plan].name,
    status: p.status,
    period: u.period,
    used: u.used,
    limit: p.limit,
    remaining: Math.max(0, p.limit - u.used),
    resets_at: u.resetsAt,
    background_jobs: PLANS[p.plan].backgroundJobs,
    plans:
      deps.listing === "direct"
        ? Object.values(PLANS).map((x) => ({ id: x.id, name: x.name, price_usd_per_month: x.priceUsd, monthly_units: x.monthlyUnits, background_jobs: x.backgroundJobs }))
        : [],
    can_upgrade: deps.listing === "direct" && deps.ctx.role === "admin" && nextPlan(p.plan) !== null,
  };
}

const upgradeInput = z.object({
  plan: z.enum(PAID_PLANS).describe("The plan to move to: pro or team."),
});

const rank: Record<PlanId, number> = { free: 0, pro: 1, team: 2 };

export function registerBillingTools(server: McpServer, deps: BillingToolDeps): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "My plan and usage",
      description:
        "Show the signed-in user's company plan (free, pro or team), this month's usage against its limit, when the count resets, and whether imports and reports are included. " +
        "Use when the user asks about their plan, usage, limit, or why a call was refused for the limit. Never blocked by the limit.",
      inputSchema: z.object({}),
      outputSchema: planOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGET.planUsage } },
    },
    async () => {
      const v = planView(deps, await deps.usage());
      return {
        content: [
          {
            type: "text",
            text:
              `Plan: ${v.plan_name}${v.status !== "active" ? ` (${v.status})` : ""}. Used ${v.used} of ${v.limit} units in ${v.period}; ${v.remaining} left, resets ${dateOf(v.resets_at)} (UTC). ` +
              `Imports and reports: ${v.background_jobs ? "included" : "not included"}.` +
              (v.can_upgrade ? " An owner or admin can upgrade with upgrade_plan (payment happens on Stripe's page, outside the chat)." : ""),
          },
        ],
        structuredContent: v,
      };
    },
  );

  // Not offered at all in a ChatGPT directory listing (no upgrades promoted).
  if (deps.listing !== "direct") return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company plan",
      description:
        "Start an upgrade of the signed-in user's company to the pro or team plan. Company owners and admins only. " +
        "It does NOT take payment or card details: it opens Stripe's own checkout page outside the chat (or gives its link). " +
        "The plan changes only after Stripe confirms the payment; then get_my_plan shows it. Use only when the user asks to upgrade.",
      inputSchema: upgradeInput,
      annotations: {
        readOnlyHint: false, // it creates a Checkout page and records it
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true, // it talks to Stripe
      },
    },
    async (args, reqCtx) => upgradePlan(deps, args, reqCtx),
  );
}

/** upgrade_plan's work, as a function so the tests can call it directly. */
export async function upgradePlan(deps: BillingToolDeps, args: { plan: PaidPlanId }, reqCtx: ServerContext | undefined): Promise<ToolResult> {
  const { ctx } = deps;
  if (ctx.role !== "admin") {
    logEvent(ctx, "upgrade_refused", { reason: "not_admin" });
    return {
      isError: true,
      content: [{ type: "text", text: "Only a company owner or admin can change the plan. Nothing was done. Ask one of them to upgrade." }],
      structuredContent: { error: "forbidden", reason: "not_owner_or_admin" },
    };
  }
  const current = await deps.usage();
  const target = args.plan as PaidPlanId;

  // Round 2 of the URL elicitation: the user came back from Stripe (or closed it).
  const echoed = reqCtx?.mcpReq?.requestState<string>();
  if (typeof echoed === "string" && echoed) {
    const done = rank[current.plan.plan] >= rank[target];
    return {
      content: [
        {
          type: "text",
          text: done
            ? `The company is now on the ${PLANS[current.plan.plan].name} plan (Stripe confirmed the payment).`
            : "Checkout was opened. The plan changes only when Stripe confirms the payment, usually within a few seconds of paying. Call get_my_plan to check.",
        },
      ],
      structuredContent: { plan: current.plan.plan, upgraded: done },
    };
  }

  if (rank[current.plan.plan] >= rank[target]) {
    return { content: [{ type: "text", text: `The company is already on the ${PLANS[current.plan.plan].name} plan. Nothing to do.` }], structuredContent: { plan: current.plan.plan, upgraded: false } };
  }

  let checkout: { url: string; sessionId: string };
  try {
    checkout = await deps.startCheckout(target);
  } catch {
    return { isError: true, content: [{ type: "text", text: "Stripe could not create a checkout page right now. Nothing was charged. Try again in a minute." }] };
  }
  logEvent(ctx, "checkout_created", { plan: target, via: clientCanElicitUrl(reqCtx) ? "url_elicitation" : "link" });
  const what = `${PLANS[target].name}: $${PLANS[target].priceUsd}/month, ${PLANS[target].monthlyUnits.toLocaleString("en-US")} units a month, imports and reports included.`;

  if (clientCanElicitUrl(reqCtx)) {
    // URL MODE: the client opens Stripe's page itself. The state only marks
    // "this is the return trip" (it grants nothing), so it needs no seal.
    return inputRequired({
      inputRequests: {
        checkout: inputRequired.elicitUrl({ message: `Upgrade to ${what} Pay on Stripe's secure page (test mode).`, url: checkout.url }),
      },
      requestState: `checkout:${checkout.sessionId}`,
    }) as unknown as ToolResult;
  }
  // FALLBACK: a plain link the user opens outside the chat.
  return {
    content: [
      {
        type: "text",
        text:
          `Upgrade to ${what}\nOpen this Stripe checkout link (outside the chat, test mode) to pay: ${checkout.url}\n` +
          "Show the link to the user. Never ask for card details in the chat. The plan changes when Stripe confirms the payment; then call get_my_plan.",
      },
    ],
    structuredContent: { checkout_url: checkout.url, plan: target, upgraded: false },
  };
}
