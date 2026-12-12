// Step 20: billing tests that run in the Workers runtime, with no database:
//   - the usage meter (a real local Durable Object): exact under concurrency,
//     per company, never goes back to an older plan, resets each month
//   - Stripe's signature check, on the raw body
//   - the webhook route refuses an unsigned or tampered event
//   - the billing gate: limit messages, upgrade links (admins only, none in a
//     ChatGPT directory listing), paid-only background jobs, cost questions
//   - upgrade_plan: a member is refused; a URL-mode elicitation opens Stripe
// The Neon side (which company a webhook may change, duplicate and late
// events, cancellation stopping queued work) is in
// test/tenancy/billing.node.test.ts, against real Postgres.
import { env, exports } from "cloudflare:workers";
import { CLIENT_CAPABILITIES_META_KEY, type ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { companyUsageFor, PLAN_TTL_MS } from "../src/usage-meter";
import { signForTest, verifyStripeSignature, StripeSignatureError } from "../src/stripe";
import { billingGate, planView, upgradePlan, type BillingGateDeps, type BillingToolDeps } from "../src/billing-tools";
import { PLANS, type PlanId, type PlanState } from "../src/plans";
import type { ConsumeResult } from "../src/usage-meter";

const SECRET = "whsec_test_only_0123456789abcdef";
const company = () => ({ orgId: `org-${crypto.randomUUID()}` });
const plan = (p: PlanId, limit = PLANS[p].monthlyUnits, version = 1): PlanState => ({ plan: p, status: "active", limit, version });

describe("usage meter (Durable Object org:<orgId>)", () => {
  it("twenty calls at once with ten units left: exactly ten pass", async () => {
    const meter = companyUsageFor(env.COMPANY_USAGE, company());
    const now = Date.UTC(2026, 11, 12);
    await meter.setPlan(plan("free", 10), now);
    const results = await Promise.all(Array.from({ length: 20 }, () => meter.consume(1, undefined, now)));
    expect(results.filter((r) => r.status === "allowed")).toHaveLength(10);
    expect(results.filter((r) => r.status === "over_limit")).toHaveLength(10);
    expect((await meter.usage(now)).used).toBe(10);
  });

  it("one company's usage never counts against another's", async () => {
    const a = companyUsageFor(env.COMPANY_USAGE, company());
    const b = companyUsageFor(env.COMPANY_USAGE, company());
    expect(a.id.toString()).not.toBe(b.id.toString());
    const now = Date.UTC(2026, 11, 12);
    await a.setPlan(plan("free", 3), now);
    await b.setPlan(plan("free", 3), now);
    for (let i = 0; i < 3; i++) await a.consume(1, undefined, now);
    expect((await a.consume(1, undefined, now)).status).toBe("over_limit");
    expect((await b.consume(1, undefined, now)).status).toBe("allowed");
  });

  it("asks for the plan when it has none, or its copy is older than a minute", async () => {
    const meter = companyUsageFor(env.COMPANY_USAGE, company());
    const now = Date.UTC(2026, 11, 12);
    expect((await meter.consume(1, undefined, now)).status).toBe("needs_plan");
    expect((await meter.consume(1, plan("pro"), now)).status).toBe("allowed");
    expect((await meter.consume(1, undefined, now + 1000)).status).toBe("allowed");
    expect((await meter.consume(1, undefined, now + PLAN_TTL_MS + 1)).status).toBe("needs_plan");
  });

  it("an older plan copy never replaces a newer one", async () => {
    const meter = companyUsageFor(env.COMPANY_USAGE, company());
    const now = Date.UTC(2026, 11, 12);
    expect(await meter.setPlan(plan("free", 300, 200), now)).toBe(true); // cancelled at t=200
    expect(await meter.setPlan(plan("pro", 10_000, 100), now)).toBe(false); // the late upgrade event
    expect((await meter.usage(now)).plan?.plan).toBe("free");
  });

  it("a new month starts at zero", async () => {
    const meter = companyUsageFor(env.COMPANY_USAGE, company());
    const dec = Date.UTC(2026, 11, 31, 23, 59);
    await meter.setPlan(plan("free", 2), dec);
    await meter.consume(2, undefined, dec);
    expect((await meter.consume(1, undefined, dec)).status).toBe("over_limit");
    const jan = Date.UTC(2027, 0, 1, 0, 0, 30);
    const r = await meter.consume(1, plan("free", 2), jan);
    expect(r.status).toBe("allowed");
    if (r.status === "allowed") expect(r.period).toBe("2027-01");
  });
});

describe("Stripe signature", () => {
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", created: 1, data: { object: { id: "cs_test_1" } } });

  it("accepts the exact bytes Stripe signed", async () => {
    const header = await signForTest(body, SECRET);
    expect(await verifyStripeSignature(body, header, SECRET)).toMatchObject({ id: "evt_1" });
  });

  it("refuses a changed body, a re-serialized body, a wrong secret and an old timestamp", async () => {
    const header = await signForTest(body, SECRET);
    await expect(verifyStripeSignature(body.replace("evt_1", "evt_2"), header, SECRET)).rejects.toBeInstanceOf(StripeSignatureError);
    // Parsing then stringifying with spaces gives different bytes: never verify that.
    await expect(verifyStripeSignature(JSON.stringify(JSON.parse(body), null, 1), header, SECRET)).rejects.toBeInstanceOf(StripeSignatureError);
    await expect(verifyStripeSignature(body, header, "whsec_other")).rejects.toBeInstanceOf(StripeSignatureError);
    const old = await signForTest(body, SECRET, Date.now() - 10 * 60_000);
    await expect(verifyStripeSignature(body, old, SECRET)).rejects.toBeInstanceOf(StripeSignatureError);
    await expect(verifyStripeSignature(body, null, SECRET)).rejects.toBeInstanceOf(StripeSignatureError);
  });

  it("the webhook route answers 400 to an unsigned or forged event, and changes nothing", async () => {
    const send = (headers: Record<string, string>) =>
      exports.default.fetch("http://localhost/stripe/webhook", { method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers }, body });
    expect((await send({})).status).toBe(400);
    const forged = await signForTest(body, "whsec_attackers_guess");
    expect((await send({ "stripe-signature": forged })).status).toBe(400);
  });
});

// A fake meter for the gate: a plan and a running count.
function fakeConsume(state: PlanState, used = 0) {
  const calls: number[] = [];
  const consume = async (cost: number): Promise<Exclude<ConsumeResult, { status: "needs_plan" }>> => {
    calls.push(cost);
    const meta = { plan: state, period: "2026-12", resetsAt: "2027-01-01T00:00:00.000Z" };
    if (used + cost > state.limit) return { status: "over_limit", used, cost, ...meta };
    used += cost;
    return { status: "allowed", used, remaining: state.limit - used, ...meta };
  };
  return { consume, calls, used: () => used };
}

const confirmDeps = () => {
  const spent = new Set<string>();
  return { key: "test-only-request-state-key-0123456789abcdef", spendNonce: async (n: string) => (spent.has(n) ? false : (spent.add(n), true)) };
};

function gateDeps(over: Partial<BillingGateDeps> & Pick<BillingGateDeps, "consume">): BillingGateDeps {
  return {
    ctx: { orgId: "org-gate", userId: "user-1", role: "admin", requestId: "req-1" },
    confirm: confirmDeps(),
    listing: "direct",
    startCheckout: async () => ({ url: "https://checkout.stripe.com/c/pay/cs_test_fake", sessionId: "cs_test_fake" }),
    ...over,
  };
}

/** A request context as the SDK hands it to a tool, with the client's declared capabilities. */
function reqCtx(caps: Record<string, unknown> = {}, state?: string, responses?: Record<string, unknown>): ServerContext {
  return {
    mcpReq: {
      envelope: { [CLIENT_CAPABILITIES_META_KEY]: caps },
      requestState: () => state,
      inputResponses: responses,
    },
  } as unknown as ServerContext;
}

describe("billing gate on every tool call", () => {
  it("lets a call through and spends its units", async () => {
    const m = fakeConsume(plan("free", 300));
    expect(await billingGate(gateDeps({ consume: m.consume }), "list_orders", {}, reqCtx())).toBeNull();
    expect(m.used()).toBe(1);
  });

  it("at the limit: a clear, recoverable message with the reset date and an upgrade link outside the chat (admin)", async () => {
    const m = fakeConsume(plan("free", 300), 300);
    const r = (await billingGate(gateDeps({ consume: m.consume }), "list_orders", {}, reqCtx())) as { isError: boolean; content: { text: string }[]; structuredContent: Record<string, unknown> };
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ error: "usage_limit_reached", used: 300, limit: 300, resets_at: "2027-01-01T00:00:00.000Z", upgrade_url: "https://checkout.stripe.com/c/pay/cs_test_fake" });
    expect(r.content[0].text).toContain("Nothing was done");
    expect(r.content[0].text).toContain("2027-01-01");
  });

  it("a member gets no checkout link (only owners and admins can pay)", async () => {
    let asked = false;
    const m = fakeConsume(plan("free", 300), 300);
    const deps = gateDeps({ consume: m.consume, ctx: { orgId: "o", userId: "u", role: "member", requestId: "r" }, startCheckout: async () => ((asked = true), { url: "x", sessionId: "cs_x" }) });
    const r = (await billingGate(deps, "list_orders", {}, reqCtx())) as { structuredContent: Record<string, unknown>; content: { text: string }[] };
    expect(asked).toBe(false);
    expect(r.structuredContent.upgrade_url).toBeNull();
    expect(r.content[0].text).toContain("Ask a company owner or admin");
  });

  it("ChatGPT directory listing: same limit, but no plans, prices or checkout link", async () => {
    const m = fakeConsume(plan("free", 300), 300);
    const r = (await billingGate(gateDeps({ consume: m.consume, listing: "chatgpt_directory" }), "list_orders", {}, reqCtx())) as { structuredContent: Record<string, unknown>; content: { text: string }[] };
    expect(r.structuredContent).toMatchObject({ error: "usage_limit_reached", upgrade_url: null });
    expect(r.content[0].text).not.toMatch(/\$|stripe|checkout/i);
    const view = planView({ ctx: { role: "admin" }, listing: "chatgpt_directory" }, { period: "2026-12", used: 1, resetsAt: "2027-01-01T00:00:00.000Z", plan: plan("free") });
    expect(view.plans).toEqual([]);
    expect(view.can_upgrade).toBe(false);
  });

  it("imports and reports need a paid plan", async () => {
    const m = fakeConsume(plan("free"));
    const r = (await billingGate(gateDeps({ consume: m.consume }), "bulk_import_orders", {}, reqCtx())) as { structuredContent: Record<string, unknown> };
    expect(r.structuredContent).toMatchObject({ error: "plan_does_not_include", feature: "background_jobs" });
    expect(m.used()).toBe(0);
  });

  it("a year-long report on Pro (5% of the month) asks first, by form, and spends nothing until approved", async () => {
    const m = fakeConsume(plan("pro"));
    const deps = gateDeps({ consume: m.consume });
    const args = { year: 2025 };
    const ask = (await billingGate(deps, "generate_sales_report", args, reqCtx({ elicitation: { form: {} } }))) as { resultType?: string; inputRequests?: Record<string, { params: { message: string } }>; requestState?: string };
    expect(ask.resultType).toBe("input_required");
    expect(ask.inputRequests?.cost.params.message).toContain("500 of your company's 10000 monthly units (5%");
    expect(m.used()).toBe(0);

    // The user says yes: the same call again, with the sealed state and the answer.
    const yes = reqCtx({ elicitation: { form: {} } }, ask.requestState, { cost: { action: "accept", content: { approve: true } } });
    expect(await billingGate(deps, "generate_sales_report", args, yes)).toBeNull();
    expect(m.used()).toBe(500);

    // The same approval can't be spent twice.
    const again = (await billingGate(deps, "generate_sales_report", args, yes)) as { structuredContent: Record<string, unknown> };
    expect(again.structuredContent).toMatchObject({ error: "confirmation_refused", reason: "replayed" });
  });

  it("without elicitation: the two-call fallback, bound to the same company, user and arguments", async () => {
    const m = fakeConsume(plan("pro"));
    const deps = gateDeps({ consume: m.consume });
    const first = (await billingGate(deps, "start_sales_report", { year: 2025 }, reqCtx())) as unknown as { structuredContent: { confirmation_token: string } };
    const token = first.structuredContent.confirmation_token;
    // Another year with the same token: refused.
    const other = (await billingGate(deps, "start_sales_report", { year: 2024, confirmation_token: token, confirm_text: "yes" }, reqCtx())) as { structuredContent: Record<string, unknown> };
    expect(other.structuredContent).toMatchObject({ error: "confirmation_refused" });
    // Another user with the same token: refused.
    const stranger = gateDeps({ consume: m.consume, ctx: { orgId: "org-gate", userId: "user-2", role: "admin", requestId: "r" } });
    const theirs = (await billingGate(stranger, "start_sales_report", { year: 2025, confirmation_token: token, confirm_text: "yes" }, reqCtx())) as { structuredContent: Record<string, unknown> };
    expect(theirs.structuredContent).toMatchObject({ error: "confirmation_refused" });
    expect(m.used()).toBe(0);
    // The right user, same arguments, "yes": allowed.
    expect(await billingGate(deps, "start_sales_report", { year: 2025, confirmation_token: token, confirm_text: "yes" }, reqCtx())).toBeNull();
    expect(m.used()).toBe(500);
  });

  it("whoami, get_my_plan and upgrade_plan are never blocked, even over the limit", async () => {
    const m = fakeConsume(plan("free", 300), 300);
    for (const tool of ["whoami", "get_my_plan", "upgrade_plan"]) expect(await billingGate(gateDeps({ consume: m.consume }), tool, {}, reqCtx())).toBeNull();
    expect(m.calls).toEqual([]);
  });
});

describe("upgrade_plan", () => {
  const toolDeps = (role: "admin" | "member", onCheckout: () => void = () => {}): BillingToolDeps => ({
    ctx: { orgId: "org-up", userId: "u", role, tier: "shared", dbBinding: null, requestId: "r" },
    listing: "direct",
    usage: async () => ({ period: "2026-12", used: 0, resetsAt: "2027-01-01T00:00:00.000Z", plan: plan("free") }),
    startCheckout: async () => (onCheckout(), { url: "https://checkout.stripe.com/c/pay/cs_test_up", sessionId: "cs_test_up" }),
  });

  it("a member who is not an owner or admin is refused, and no checkout is created", async () => {
    let created = false;
    const r = await upgradePlan(toolDeps("member", () => (created = true)), { plan: "pro" }, reqCtx());
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ error: "forbidden" });
    expect(created).toBe(false);
  });

  it("a client with URL elicitation gets input_required that opens Stripe Checkout (no card fields anywhere)", async () => {
    const r = (await upgradePlan(toolDeps("admin"), { plan: "pro" }, reqCtx({ elicitation: { url: {} } }))) as unknown as {
      resultType: string;
      inputRequests: Record<string, { method: string; params: { mode: string; url: string; requestedSchema?: unknown } }>;
    };
    expect(r.resultType).toBe("input_required");
    expect(r.inputRequests.checkout.params).toMatchObject({ mode: "url", url: "https://checkout.stripe.com/c/pay/cs_test_up" });
    expect(r.inputRequests.checkout.params.requestedSchema).toBeUndefined();
  });

  it("without URL elicitation: the plain link, and the plan is not changed by the tool", async () => {
    const r = await upgradePlan(toolDeps("admin"), { plan: "team" }, reqCtx());
    expect(r.structuredContent).toMatchObject({ checkout_url: "https://checkout.stripe.com/c/pay/cs_test_up", upgraded: false });
  });
});

describe("directory review: every tool is annotated (DISTRIBUTION.md C3, O6)", () => {
  it("every tool has a title and explicit readOnly, destructive, idempotent and openWorld hints", { timeout: 30_000 }, async () => {
    const { connectNewUser, rpc } = await import("./helpers");
    const admin = await connectNewUser("Reviewer");
    const list = await rpc(admin.token, 1, "tools/list", {});
    const tools = list.result.tools as { name: string; title?: string; annotations?: Record<string, unknown> }[];
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["get_my_plan", "upgrade_plan"]));
    for (const t of tools) {
      expect(t.name.length, t.name).toBeLessThanOrEqual(64);
      expect(t.title ?? t.annotations?.title, `${t.name} title`).toBeTruthy();
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        expect(typeof t.annotations?.[hint], `${t.name} ${hint}`).toBe("boolean");
      }
    }
  });
});
