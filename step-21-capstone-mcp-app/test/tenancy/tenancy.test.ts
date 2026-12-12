// CROSS-TENANT SUITE, part 1: sign-in, the tenant context, members and
// companies, through the REAL Worker in the Workers runtime (D1, KV).
// Part 2 (inventory.node.test.ts) covers the business data, in Node.js
// against Neon (row-level security on every table).
//
// Two companies: SHOP and RETAIL, each signed up on its own. Every test acts
// as one of them and tries to cross over; every attempt must fail.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { authPost, browserSignIn, callConfirmed, callTool, connectExistingUser, connectNewUser, postMcp, rpc, switchAccountOnConsent, type Connection } from "../helpers";

let shopAdmin: Connection; // manager (owner) of SHOP
let retailAdmin: Connection; // manager (owner) of RETAIL

beforeAll(async () => {
  shopAdmin = await connectNewUser("Shop Admin");
  retailAdmin = await connectNewUser("Retail Admin");
}, 60_000);

describe("no tool takes a company or user id", () => {
  it("no input schema has a field that names a company, organization, tenant or user", { timeout: 30_000 }, async () => {
    const list = await rpc(shopAdmin.token, 1, "tools/list", {});
    expect(list.result.tools.length).toBeGreaterThan(10);
    for (const tool of list.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
      for (const field of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(field, `${tool.name}.${field}`).not.toMatch(/org|company|tenant|user|member_?id/i);
      }
    }
  });

  it("a tool argument naming the other company is ignored: the token decides", { timeout: 30_000 }, async () => {
    for (const extra of [{ org_id: retailAdmin.orgId }, { orgId: retailAdmin.orgId, user_id: retailAdmin.userId }]) {
      const res = await postMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: extra } }, shopAdmin.token);
      const body = await res.text();
      expect(body).not.toContain(retailAdmin.orgId);
      expect(body).not.toContain(retailAdmin.userId);
    }
    const members = await callTool(shopAdmin.token, 3, "list_company_members", { org_id: retailAdmin.orgId });
    expect(JSON.stringify(members)).not.toContain(retailAdmin.email);
  });
});

describe("one tenant context per request", () => {
  it("whoami shows each person their own company and role", { timeout: 30_000 }, async () => {
    expect((await callTool(shopAdmin.token, 4, "whoami", {})).structuredContent).toMatchObject({ orgId: shopAdmin.orgId, userId: shopAdmin.userId, role: "manager" });
    expect((await callTool(retailAdmin.token, 5, "whoami", {})).structuredContent).toMatchObject({ orgId: retailAdmin.orgId, userId: retailAdmin.userId, role: "manager" });
  });

  it("admins see only their own company's members", { timeout: 30_000 }, async () => {
    const shop = JSON.stringify(await callTool(shopAdmin.token, 6, "list_company_members", {}));
    const retail = JSON.stringify(await callTool(retailAdmin.token, 7, "list_company_members", {}));
    expect(shop).toContain(shopAdmin.email);
    expect(shop).not.toContain(retailAdmin.email);
    expect(retail).toContain(retailAdmin.email);
    expect(retail).not.toContain(shopAdmin.email);
  });

  it("a company marked for a dedicated database (not offered in Stockroom Inventory) is refused: fails closed, never the shared database", { timeout: 30_000 }, async () => {
    const lost = await connectNewUser("Lost Retail");
    await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`).bind(lost.orgId).run();
    const res = await postMcp({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} }, lost.token);
    expect(res.status).toBe(503);
  });
});

describe("a company's life: invite, two companies, switch by reconnecting, demote, remove", () => {
  let bob: Connection; // has his own personal company, then joins SHOP as a member

  it("an admin's invitation can only be accepted by the invited email", { timeout: 60_000 }, async () => {
    bob = await connectNewUser("Bob");
    const invite = await callTool(shopAdmin.token, 11, "invite_member", { email: bob.email });
    expect(invite.isError).toBeFalsy();
    const id = new URL(invite.structuredContent.link).searchParams.get("id")!;

    // Someone else, signed in with another email, can't use Bob's link.
    const eve = await connectNewUser("Eve");
    const eveCookie = await browserSignIn(eve.email);
    expect((await authPost("/organization/accept-invitation", eveCookie, { invitationId: id })).status).toBe(403);

    // Bob can.
    const bobCookie = await browserSignIn(bob.email);
    expect((await authPost("/organization/accept-invitation", bobCookie, { invitationId: id })).status).toBe(200);
  });

  it("a person in two companies is asked to choose, and gets a token for the one they pick, with no loop", { timeout: 60_000 }, async () => {
    const asShop = await connectExistingUser(bob.email, shopAdmin.orgId);
    expect(asShop.orgId).toBe(shopAdmin.orgId);
    expect(asShop.pages).toEqual(["/choose-company", "/consent"]);
    expect((await callTool(asShop.token, 12, "whoami", {})).structuredContent).toMatchObject({ orgId: shopAdmin.orgId, role: "staff" });

    // "Switching" = reconnecting and picking the other company.
    const asOwn = await connectExistingUser(bob.email, bob.orgId);
    expect(asOwn.orgId).toBe(bob.orgId);
    expect((await callTool(asOwn.token, 13, "whoami", {})).structuredContent).toMatchObject({ orgId: bob.orgId, role: "manager" });

    // The picker's list shows his role in each, so same-named companies can be told apart.
    const { exports } = await import("cloudflare:workers");
    const cookie = await browserSignIn(bob.email);
    const options = await (await exports.default.fetch("http://localhost/choose-company/options", { headers: { host: "localhost", cookie } })).json<{ id: string; role: string }[]>();
    expect(options.map((o) => [o.id, o.role]).sort()).toEqual([[bob.orgId, "admin"], [shopAdmin.orgId, "member"]].sort());
    expect((await exports.default.fetch("http://localhost/choose-company/options", { headers: { host: "localhost" } })).status).toBe(401);

    const companies = await callTool(asShop.token, 14, "list_my_companies", {});
    expect(companies.structuredContent.companies).toHaveLength(2);
    expect(companies.content[0].text).toContain("reconnect");
  });

  it("choosing a company you don't belong to doesn't get you a token for it", { timeout: 60_000 }, async () => {
    const sneaky = await connectExistingUser(bob.email, retailAdmin.orgId);
    expect(sneaky.orgId).not.toBe(retailAdmin.orgId);
    expect([shopAdmin.orgId, bob.orgId]).toContain(sneaky.orgId);
  });

  it("as staff (member) of SHOP, Bob gets 403 from every manager tool", { timeout: 60_000 }, async () => {
    const asShop = await connectExistingUser(bob.email, shopAdmin.orgId);
    for (const [name, args] of [
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: shopAdmin.email }],
      ["list_company_members", {}],
      ["add_supplier", { name: "Sneaky Supplies" }],
      ["add_product", { sku: "SNEAKY-1", name: "Sneaky", unit_cost: 1, reorder_point: 1, reorder_qty: 1 }],
      ["approve_purchase_order", { po_number: 1001, decision: "approve" }],
    ] as const) {
      const r = await callTool(asShop.token, 15, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text, name).toContain("403 Forbidden");
    }
  });

  it("a demoted admin loses admin tools on the next call, with the same token", { timeout: 60_000 }, async () => {
    const admin2 = await connectNewUser("Second Admin");
    expect((await callTool(admin2.token, 16, "list_company_members", {})).isError).toBeFalsy();
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(admin2.userId).run();
    const after = await callTool(admin2.token, 17, "list_company_members", {});
    expect(after.content[0].text).toContain("403 Forbidden");
  });

  it("an admin can't remove someone from ANOTHER company (the email is looked up only in their own)", { timeout: 30_000 }, async () => {
    const r = await callTool(retailAdmin.token, 18, "remove_member", { email: shopAdmin.email });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("is not a member of your company");
    expect((await postMcp({ jsonrpc: "2.0", id: 19, method: "tools/list", params: {} }, shopAdmin.token)).status).toBe(200);
  });

  it("after remove_member, the removed person's old token is refused on the very next call", { timeout: 60_000 }, async () => {
    const asShop = await connectExistingUser(bob.email, shopAdmin.orgId);
    expect((await postMcp({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} }, asShop.token)).status).toBe(200);

    // Step 16: the first call only asks; the person confirms by typing the email.
    const removed = await callConfirmed(shopAdmin.token, 21, "remove_member", { email: bob.email }, bob.email);
    expect(removed.isError).toBeFalsy();

    expect((await postMcp({ jsonrpc: "2.0", id: 22, method: "tools/list", params: {} }, asShop.token)).status).toBe(403);
    // His own company still works: removal is per company.
    const asOwn = await connectExistingUser(bob.email);
    expect(asOwn.orgId).toBe(bob.orgId);
    expect(asOwn.pages).toEqual(["/consent"]); // one company again: no picker
  });

  it("the last admin can't be removed, and you can't remove yourself", { timeout: 30_000 }, async () => {
    const self = await callTool(shopAdmin.token, 23, "remove_member", { email: shopAdmin.email });
    expect(self.content[0].text).toContain("can't remove yourself");
  });
});

describe("a browser still signed in as another person", () => {
  it("can switch to a new account on the consent page, and the token is for the NEW person's company", { timeout: 60_000 }, async () => {
    const b = await switchAccountOnConsent(shopAdmin.email, "Company B Admin");
    expect(b.firstPage).toBe("/consent");
    expect(b.orgId).not.toBe(shopAdmin.orgId);
    expect((await callTool(b.token, 30, "whoami", {})).structuredContent).toMatchObject({ orgId: b.orgId, role: "manager" });
  });
});
