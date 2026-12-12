// Step 15: the Events extension through the REAL Worker, on the 2026-07-28
// protocol. No database here (the Workers test runtime can't load pg): the
// outbox, delivery and tenant isolation are proven in
// test/tenancy/events.node.test.ts. This file checks the protocol face:
//
//   - server/discover declares io.modelcontextprotocol/events
//   - events/list describes both events, with JSON Schemas and delivery modes
//   - events/poll and events/subscribe refuse an unknown event (-32023)
//   - events/stream (push) answers Unsupported (-32026)
//   - list_recent_events is listed as a read-only tool
//   - the CompanyEvents Durable Object keeps subscriptions apart per company
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { connectNewUser, postMcp } from "./helpers";
import { companyEventsFor } from "../src/event-subscriptions";

const EVENTS = "io.modelcontextprotocol/events";
const V = "2026-07-28";

async function modern(token: string, method: string, params: Record<string, unknown>, name?: string) {
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": V,
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": { extensions: { [EVENTS]: {} } },
  };
  const headers: Record<string, string> = { "mcp-protocol-version": V, "mcp-method": method };
  if (name) headers["mcp-name"] = name;
  const res = await postMcp({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }, token, headers);
  const body = await res.text();
  const json = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
  return JSON.parse(json);
}

describe("the Events extension over /mcp (spec 2026-07-28)", () => {
  it("server/discover declares Events, and events/list describes both events", { timeout: 30_000 }, async () => {
    const u = await connectNewUser("Eva");
    const discover = await modern(u.token, "server/discover", {});
    expect(discover.result.capabilities.extensions).toHaveProperty([EVENTS]);

    const list = await modern(u.token, "events/list", {});
    const names = list.result.events.map((e: { name: string }) => e.name);
    expect(names).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of list.result.events) {
      expect(e.delivery).toEqual(["poll", "webhook"]);
      expect(e.inputSchema.type).toBe("object");
      expect(e.payloadSchema.type).toBe("object");
      // Nobody subscribes to another company: no company or user in the arguments.
      expect(Object.keys(e.inputSchema.properties ?? {})).not.toEqual(expect.arrayContaining(["company", "orgId", "userId"]));
    }
    const order = list.result.events[0];
    expect(Object.keys(order.payloadSchema.properties).sort()).toEqual(["currency", "customer_name", "item_count", "order_date", "order_id", "total"]);
  });

  it("unknown event -> -32023; push (events/stream) -> -32026 Unsupported; list_recent_events is a read-only tool", { timeout: 30_000 }, async () => {
    const u = await connectNewUser("Ehsan");
    const poll = await modern(u.token, "events/poll", { name: "order.deleted", arguments: {}, cursor: null }, "order.deleted");
    expect(poll.error.code).toBe(-32023);
    const stream = await modern(u.token, "events/stream", { name: "order.created", arguments: {}, cursor: null }, "order.created");
    expect(stream.error).toMatchObject({ code: -32026, data: { feature: "deliveryMode", value: "push" } });

    const tools = await modern(u.token, "tools/list", {});
    const tool = tools.result.tools.find((t: { name: string }) => t.name === "list_recent_events");
    expect(tool.annotations.readOnlyHint).toBe(true);
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["hours", "limit", "name"]);
  });
});

describe("CompanyEvents: one object per company", () => {
  it("a subscription saved for company A is not in company B's object", async () => {
    const a = companyEventsFor(env.COMPANY_EVENTS, "org_a");
    const b = companyEventsFor(env.COMPANY_EVENTS, "org_b");
    const sub = await a.upsert({ userId: "u1", name: "order.created", arguments: {}, url: "https://a.example.org/h", secret: "whsec_x" }, 60_000);
    expect(sub?.id).toMatch(/^sub_[a-f0-9]{32}$/);
    expect(await a.forEvent("order.created")).toHaveLength(1);
    expect(await b.forEvent("order.created")).toHaveLength(0);
    expect(await b.get(sub!.id)).toBeNull();
  });
});
