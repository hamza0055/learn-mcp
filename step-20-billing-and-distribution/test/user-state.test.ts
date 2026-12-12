// Step 11: the UserState Durable Object and the draft and rate-limit tools.
// Runs in the Workers runtime with a real (local) Durable Object namespace.
// The Neon side of submit_draft (idempotent retry) is in
// test/tenancy/draft.node.test.ts, against a real Postgres.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, userStateFor, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft, type UserState } from "../src/user-state";
import { callConfirmed, callTool, connectNewUser, rpc } from "./helpers";

// Every test gets its OWN made-up company, so no two tests share an object
// (a shared object would let one test's calls use up another's rate limit).
const someone = (userId = "user-1") => ({ orgId: `org-${crypto.randomUUID()}`, userId });

describe("naming: one object per company AND user", () => {
  it("the name is org:<orgId>:user:<userId>", () => {
    expect(tenantObjectName({ orgId: "A", userId: "u1" })).toBe("org:A:user:u1");
  });

  it("the same user id in two companies never shares an object", async () => {
    const inA = { orgId: "company-A", userId: "same-user" };
    const inB = { orgId: "company-B", userId: "same-user" };
    const a = userStateFor(env.USER_STATE, inA);
    const b = userStateFor(env.USER_STATE, inB);
    expect(a.id.toString()).not.toBe(b.id.toString());

    await a.addToDraft({ customer: "Ali Traders", items: [{ product: "Cooking Oil 5L", quantity: 3 }] });
    expect((await a.viewDraft())?.items).toEqual([{ product: "Cooking Oil 5L", quantity: 3 }]);
    expect(await b.viewDraft()).toBeNull(); // B sees nothing of A's draft

    // ...and A's write calls don't use up B's limit.
    for (let i = 0; i < WRITE_LIMIT; i++) await a.checkWriteLimit();
    expect((await a.checkWriteLimit()).allowed).toBe(false);
    expect((await b.checkWriteLimit()).allowed).toBe(true);
    await a.clearDraft();
  });

  it("a ':' inside an id can't fake another object's name", () => {
    // Without encoding, org "A:user:x" + user "y" and org "A" + user "x:user:y"
    // could collide. Each part is URL-encoded, so they can't.
    expect(tenantObjectName({ orgId: "A:user:x", userId: "y" })).not.toBe(tenantObjectName({ orgId: "A", userId: "x:user:y" }));
  });
});

describe("the rate limit is exact", () => {
  it(`${WRITE_LIMIT + 5} truly simultaneous calls: exactly ${WRITE_LIMIT} pass`, async () => {
    const stub = userStateFor(env.USER_STATE, someone());
    const now = Date.now();
    // All sent at once, without waiting for each other.
    const results = await Promise.all(Array.from({ length: WRITE_LIMIT + 5 }, () => stub.checkWriteLimit(now)));
    expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_LIMIT);
    const refused = results.filter((r) => !r.allowed);
    expect(refused).toHaveLength(5);
    for (const r of refused) if (!r.allowed) expect(r.retryAfterSeconds).toBe(60);
  });

  it("a sliding window: calls become possible again as old ones age out", async () => {
    const stub = userStateFor(env.USER_STATE, someone());
    const t0 = 1_000_000;
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.checkWriteLimit(t0 + i * 1000); // one per second
    const blocked = await stub.checkWriteLimit(t0 + 30_000);
    expect(blocked).toMatchObject({ allowed: false, retryAfterSeconds: 30 }); // the first call leaves the window at t0 + 60s
    expect((await stub.checkWriteLimit(t0 + WRITE_WINDOW_MS + 1)).allowed).toBe(true);
  });
});

describe("the draft", () => {
  it("adds up quantities of the same product and keeps the customer", async () => {
    const stub = userStateFor(env.USER_STATE, someone());
    await stub.addToDraft({ items: [{ product: "Basmati Rice 5kg", quantity: 2 }] });
    await stub.addToDraft({ customer: "Ali Traders", items: [{ product: "basmati rice 5kg", quantity: 3 }, { product: "Sugar 1kg", quantity: 1 }] });
    const draft = await stub.viewDraft();
    expect(draft?.customer).toBe("Ali Traders");
    expect(draft?.items).toEqual([
      { product: "Basmati Rice 5kg", quantity: 5 },
      { product: "Sugar 1kg", quantity: 1 },
    ]);
  });

  it("refuses a change that breaks create_order's limits, and keeps the old draft", async () => {
    const stub = userStateFor(env.USER_STATE, someone());
    await stub.addToDraft({ items: [{ product: "Oil", quantity: 900 }] });
    const r = await stub.addToDraft({ items: [{ product: "Oil", quantity: 200 }] });
    expect(r.ok).toBe(false);
    expect((await stub.viewDraft())?.items).toEqual([{ product: "Oil", quantity: 900 }]);
  });

  it("finishSubmit clears only the draft that was submitted", async () => {
    const stub = userStateFor(env.USER_STATE, someone());
    const first = await stub.addToDraft({ items: [{ product: "Oil", quantity: 1 }] });
    if (!first.ok) throw new Error("add failed");
    expect(await stub.finishSubmit("some-other-draft")).toBe(false);
    expect(await stub.viewDraft()).not.toBeNull();
    expect(await stub.finishSubmit(first.draft.draftId)).toBe(true);
    expect(await stub.viewDraft()).toBeNull();
  });
});

describe("the alarm clears stale drafts", () => {
  it("a draft untouched for 24 hours is cleared; a fresh one is kept", async () => {
    const stub = userStateFor(env.USER_STATE, someone());
    await stub.addToDraft({ items: [{ product: "Oil", quantity: 1 }] });

    // Fresh draft: the alarm runs (early) and keeps it, setting a new alarm.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft()).not.toBeNull();

    // Pretend the draft was last changed 25 hours ago, then run the alarm.
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      const draft = (await state.storage.get<Draft>("draft"))!;
      await state.storage.put("draft", { ...draft, updatedAt: new Date(Date.now() - DRAFT_TTL_MS - 3_600_000).toISOString() });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft()).toBeNull();
  });
});

describe("draft and rate-limit tools through the Worker", () => {
  it("lists the draft tools with the right annotations", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = await rpc(ali.token, 1, "tools/list", {});
    const byName = Object.fromEntries(list.result.tools.map((t: { name: string }) => [t.name, t]));
    expect(byName.view_draft.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.add_to_draft.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.clear_draft.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.submit_draft.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });

  it("builds a draft over several calls, kept between requests", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    await callTool(ali.token, 1, "add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 10 }] });
    await callTool(ali.token, 2, "add_to_draft", { customer: "Ali Traders", items: [{ product: "Basmati Rice 5kg", quantity: 5 }] });
    const view = await callTool(ali.token, 3, "view_draft", {});
    expect(view.structuredContent).toMatchObject({
      draft: { customer: "Ali Traders", items: [{ product: "Cooking Oil 5L", quantity: 10 }, { product: "Basmati Rice 5kg", quantity: 5 }] },
    });
    // Another user (another company) sees an empty draft.
    const sara = await connectNewUser("Sara");
    expect((await callTool(sara.token, 4, "view_draft", {})).structuredContent).toEqual({ draft: null });
    // submit_draft with no customer is refused before touching Neon.
    await callConfirmed(ali.token, 5, "clear_draft", {}, "CLEAR");
    await callTool(ali.token, 6, "add_to_draft", { items: [{ product: "Oil", quantity: 1 }] });
    const noCustomer = await callTool(ali.token, 7, "submit_draft", {});
    expect(noCustomer.isError).toBe(true);
    expect(noCustomer.content[0].text).toContain("no customer");
  });

  it(`call ${WRITE_LIMIT + 1} is refused with a clear, recoverable error; reads still work`, { timeout: 60_000 }, async () => {
    const ali = await connectNewUser("Ali");
    for (let i = 0; i < WRITE_LIMIT; i++) {
      const ok = await callTool(ali.token, 10 + i, "add_to_draft", { items: [{ product: "Oil", quantity: 1 }] });
      expect(ok.isError, `call ${i + 1}`).toBeFalsy();
    }
    const refused = await callTool(ali.token, 99, "add_to_draft", { items: [{ product: "Oil", quantity: 1 }] });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/Rate limit reached.*Nothing was done.*Try again in \d+ seconds/s);
    expect(refused.structuredContent).toMatchObject({ error: "rate_limited", limit: WRITE_LIMIT });
    // The refused call changed nothing, and read-only tools are not limited.
    const view = await callTool(ali.token, 100, "view_draft", {});
    expect(view.isError).toBeFalsy();
    expect(view.structuredContent).toMatchObject({ draft: { items: [{ product: "Oil", quantity: WRITE_LIMIT }] } });
  });

  it("EVERY write tool checks the limit (a new write tool must be added here)", { timeout: 60_000 }, async () => {
    // Valid arguments for each write tool, so the call reaches the handler.
    const validArgs: Record<string, Record<string, unknown>> = {
      create_order: { customer: "Ali Traders", items: [{ product: "Oil", quantity: 1 }] },
      update_company_settings: { currency: "PKR" },
      invite_member: { email: "new.person@example.com" },
      remove_member: { email: "nobody@example.com" },
      add_policy_document: { document_id: "returns", text: "1. Returns within 14 days." },
      update_company_playbook: { monthly_sales_target: 100000 },
      add_to_draft: { items: [{ product: "Oil", quantity: 1 }] },
      clear_draft: {},
      submit_draft: {},
      bulk_import_orders: { csv: "order_date,customer,product,quantity\n2026-11-01,Ali Traders,Oil,1" },
      start_sales_report: { year: 2026 },
      approve_report: { run_id: "rep_ratelimit00001" },
      generate_sales_report: { year: 2026 }, // step 14
      upgrade_plan: { plan: "pro" }, // step 20
    };
    const admin = await connectNewUser("Admin");
    const list = await rpc(admin.token, 1, "tools/list", {});
    const writeTools = (list.result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[])
      .filter((t) => t.annotations?.readOnlyHint !== true)
      .map((t) => t.name)
      .sort();
    expect(writeTools).toEqual(Object.keys(validArgs).sort());

    // Use up the limit directly on this user's object, then try each tool.
    const stub = userStateFor(env.USER_STATE, { orgId: admin.orgId, userId: admin.userId });
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.checkWriteLimit();
    let id = 2;
    for (const name of writeTools) {
      const r = await callTool(admin.token, id++, name, validArgs[name]);
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text, name).toContain("Rate limit reached");
    }
  });
});
