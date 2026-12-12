// Extra 2 (Durable Objects): the UserState object holds each user's rate
// limits and spent confirmation nonces. Runs in the Workers runtime with a
// real (local) Durable Object namespace.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { userStateFor, WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/user-state";
import { callTool, connectNewUser, rpc } from "./helpers";

// Every test gets its OWN made-up company, so no two tests share an object
// (a shared object would let one test's calls use up another's rate limit).
const someone = (userId = "user-1") => ({ orgId: `org-${crypto.randomUUID()}`, userId });

describe("naming: one object per company AND user", () => {
  it("the name is org:<orgId>:user:<userId>", () => {
    expect(tenantObjectName({ orgId: "A", userId: "u1" })).toBe("org:A:user:u1");
  });

  it("the same user id in two companies never shares an object, a limit or a nonce", async () => {
    const a = userStateFor(env.USER_STATE, { orgId: "company-A", userId: "same-user" });
    const b = userStateFor(env.USER_STATE, { orgId: "company-B", userId: "same-user" });
    expect(a.id.toString()).not.toBe(b.id.toString());

    // A's write calls don't use up B's limit.
    for (let i = 0; i < WRITE_LIMIT; i++) await a.checkWriteLimit();
    expect((await a.checkWriteLimit()).allowed).toBe(false);
    expect((await b.checkWriteLimit()).allowed).toBe(true);

    // A nonce spent in A is still fresh in B (each approval is per user and company).
    const n = crypto.randomUUID();
    expect(await a.spendNonce(n, Date.now() + 60_000)).toBe(true);
    expect(await b.spendNonce(n, Date.now() + 60_000)).toBe(true);
    expect(await a.spendNonce(n, Date.now() + 60_000)).toBe(false);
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
    expect(blocked).toMatchObject({ allowed: false, retryAfterSeconds: 30 });
    expect((await stub.checkWriteLimit(t0 + WRITE_WINDOW_MS + 1)).allowed).toBe(true);
  });

  it("a spent nonce can't be spent again, even by simultaneous calls", async () => {
    const stub = userStateFor(env.USER_STATE, someone());
    const n = crypto.randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => stub.spendNonce(n, Date.now() + 60_000)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe("rate limits through the Worker", () => {
  it("EVERY write tool checks the limit, before the database (a new write tool must be added here)", { timeout: 60_000 }, async () => {
    // Valid arguments for each write tool, so the call passes the schema.
    const validArgs: Record<string, Record<string, unknown>> = {
      update_company_settings: { currency: "PKR" },
      invite_member: { email: "new.person@example.com" },
      remove_member: { email: "nobody@example.com" },
      add_supplier: { name: "Any Supplier" },
      add_product: { sku: "NEW-1", name: "New thing", unit_cost: 10, reorder_point: 1, reorder_qty: 5 },
      record_stock_movement: { sku: "PNT-WHT-4L", quantity: 1, reason: "sold" },
      create_purchase_order: { supplier: "Indus Paints", lines: [{ sku: "PNT-WHT-4L", quantity: 10 }] },
      approve_purchase_order: { po_number: 1001, decision: "approve" },
      receive_delivery: { po_number: 1001 },
      cancel_purchase_order: { po_number: 1001 },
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
      expect(r.content[0].text, name).toMatch(/Rate limit reached.*Nothing was done.*Try again in \d+ seconds/s);
      expect(r.structuredContent, name).toMatchObject({ error: "rate_limited", limit: WRITE_LIMIT });
    }
    // Reads are on their own, larger budget: still fine.
    expect((await callTool(admin.token, 99, "whoami", {})).isError).toBeFalsy();
  });
});
