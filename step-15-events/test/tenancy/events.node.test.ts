// Step 15: EVENTS against REAL Postgres on the dev branch (the outbox and its
// row-level security live in Postgres, so only Postgres can prove them).
//
// What is faked: the queue (an array the test hands to the consumer, so it
// can deliver a message TWICE), the subscriptions object (a SubscriptionBook
// on a Map: the same logic the Durable Object runs), DNS and the subscribers'
// webhook endpoints (a fake fetch that records what each URL received and
// de-duplicates by eventId, as a real receiver must).
//
// Two companies, as in the other tenancy tests: SHOP (shared tier) and
// RETAIL (dedicated tier, its own database).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantCtx } from "../../src/db";
import { databaseFor } from "../../src/tenant-router";
import type { Role, TenantContext, TenantEnvelope } from "../../src/tenant";
import { createOrder } from "../../src/orders";
import { decodeCursor, encodeCursor, type EventQueueMessage } from "../../src/events";
import { listRecentEvents, pollEvents, subscribe, EVENT_ERRORS } from "../../src/event-protocol";
import { handleEventMessage, RetryDelivery, sweepUnpublished, type DeliveryDeps } from "../../src/event-delivery";
import { SubscriptionBook, type BookStorage } from "../../src/subscription-book";
import { checkCallbackUrl, isPublicIp, verifyWebhook, type Fetcher } from "../../src/webhooks";
import { setting } from "../../scripts/env.mjs";

const run = randomBytes(4).toString("hex");
const SHOP = `events_shop_${run}`;
const RETAIL = `events_retail_${run}`;

const withDb = (url: string, db: string) => Object.assign(new URL(url), { pathname: `/${db}` }).href;
const OWNER_SHARED = setting("DATABASE_URL");
const OWNER_DEDICATED = withDb(OWNER_SHARED, "stockroom_enterprise");
const CONNECTOR_SHARED = setting("CONNECTOR_DATABASE_URL");
const env = {
  HYPERDRIVE: { connectionString: CONNECTOR_SHARED },
  HYPERDRIVE_ENTERPRISE: { connectionString: withDb(CONNECTOR_SHARED, "stockroom_enterprise") },
} as unknown as Env;

const tierOf = (orgId: string) =>
  orgId === RETAIL ? ({ tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" } as const) : ({ tier: "shared", dbBinding: null } as const);
const tenant = (orgId: string, userId = `user_${orgId}`, role: Role = "admin"): TenantContext => ({ orgId, userId, role, ...tierOf(orgId), requestId: `req-${run}` });
const data = (orgId: string, userId?: string): TenantCtx => databaseFor(env, tenant(orgId, userId));

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Durable Object storage on a Map (the methods SubscriptionBook uses). */
function mapStorage(): BookStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => m.get(k) as T | undefined,
    put: async <T>(k: string, v: T) => void m.set(k, structuredClone(v)),
    delete: async (k: string) => m.delete(k),
    list: async <T>({ prefix }: { prefix: string }) => new Map([...m].filter(([k]) => k.startsWith(prefix)) as [string, T][]),
  };
}
const books = new Map<string, SubscriptionBook>();
const bookOf = (orgId: string) => books.get(orgId) ?? books.set(orgId, new SubscriptionBook(mapStorage())).get(orgId)!;

/** Members (D1 in the Worker). Tests remove people mid-way. */
const members = new Map<string, Role>();
const join = (orgId: string, userId: string) => members.set(`${orgId}|${userId}`, "member");

/**
 * Subscribers' webhook endpoints. Each URL answers the verification
 * challenge, records every POST, and (like a real receiver) processes each
 * eventId only once per subscription.
 */
type Received = { url: string; body: Record<string, unknown>; headers: Headers; raw: string };
const received: Received[] = [];
const processed = new Map<string, Set<string>>(); // subscriptionId -> eventIds handled
let failNext = 0; // make the next N event POSTs fail with 503
const fakeFetch: Fetcher = async (url, init) => {
  const raw = String(init.body);
  const body = JSON.parse(raw) as Record<string, unknown>;
  if (body.type === "verification") return Response.json({ challenge: body.challenge });
  if (failNext > 0) {
    failNext--;
    return new Response("busy", { status: 503 });
  }
  const headers = new Headers(init.headers as Record<string, string>);
  received.push({ url, body, headers, raw });
  const sub = headers.get("x-mcp-subscription-id")!;
  const seen = processed.get(sub) ?? processed.set(sub, new Set()).get(sub)!;
  seen.add(String(body.eventId)); // a Set: a second copy changes nothing
  return new Response(null, { status: 204 });
};
/** Fake DNS: every *.example.org name is a public address, evil.example.org points inside. */
const fakeResolve = async (host: string) => (host === "evil.example.org" ? ["10.1.2.3"] : ["93.184.215.14"]);

const sent: EventQueueMessage[] = [];
const queue = { send: async (m: EventQueueMessage) => void sent.push(structuredClone(m)) };
const deps: DeliveryDeps = {
  recheck: async (e: TenantEnvelope) => {
    const role = members.get(`${e.orgId}|${e.userId}`);
    return role ? tenant(e.orgId, e.userId, role) : null;
  },
  companyData: async (orgId) => data(orgId),
  subscriptions: (orgId) => bookOf(orgId),
  queue,
  fetcher: fakeFetch,
  resolve: fakeResolve,
};

/** Plays the queue: hands every message sent so far to the consumer (deliveries it creates too). */
async function drain(): Promise<void> {
  while (sent.length) await handleEventMessage(deps, sent.shift());
}

const SECRET = `whsec_${Buffer.from(randomBytes(32)).toString("base64")}`;
async function subscribeAs(orgId: string, userId: string, url: string, name = "order.created", args: Record<string, unknown> = {}) {
  join(orgId, userId);
  const ctx = tenant(orgId, userId, "member");
  return subscribe(ctx, data(orgId, userId), { subscriptions: bookOf(orgId), fetcher: fakeFetch, resolve: fakeResolve }, {
    name,
    arguments: args,
    delivery: { mode: "webhook", url, secret: SECRET },
    cursor: null,
  });
}

async function order(orgId: string, prefix: string, quantity = 1, order_date?: string) {
  const r = await createOrder(data(orgId), { customer: `${prefix} Customer`, items: [{ product: `${prefix} Product`, quantity }], order_date }, undefined, queue);
  expect(r.isError, r.content[0].text).toBeFalsy();
  return (r.structuredContent as { order: { order_id: string } }).order.order_id;
}

async function outbox(orgId: string) {
  return forTenant(data(orgId), (sql) => sql`SELECT event_id, name, data, triggered_by, request_id, published_at FROM event_outbox WHERE org_id = ${orgId} ORDER BY seq`);
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

async function seed(ownerUrl: string, org: string, prefix: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query("INSERT INTO categories VALUES ($1, 1, $2)", [org, `${prefix} Category`]);
    await c.query("INSERT INTO products VALUES ($1, 1, $2, 1, 1000.00)", [org, `${prefix} Product`]);
    await c.query("INSERT INTO customers VALUES ($1, 1, $2, $3, 'Karachi')", [org, `${prefix} Customer`, `${prefix.toLowerCase()}@example.com`]);
    // A low monthly threshold (5,000) so a few orders cross it.
    await c.query("INSERT INTO company_settings (org_id, monthly_sales_threshold, updated_by) VALUES ($1, 5000, 'test')", [org]);
    await c.query("COMMIT");
  } finally {
    await c.end();
  }
}

async function cleanup(ownerUrl: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    for (const t of ["sales_threshold_notices", "event_outbox", "order_items", "orders", "company_settings", "customers", "products", "categories"]) {
      await c.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [[SHOP, RETAIL]]);
    }
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  await seed(OWNER_SHARED, SHOP, "Shop");
  await seed(OWNER_DEDICATED, RETAIL, "Retail");
});
afterAll(async () => {
  await cleanup(OWNER_SHARED);
  await cleanup(OWNER_DEDICATED);
});

// ---------------------------------------------------------------------------
// The outbox
// ---------------------------------------------------------------------------

describe("the transactional outbox", () => {
  it("create_order writes order.created in the same transaction, with the tenant envelope and a small payload, then queues it", async () => {
    const before = (await outbox(SHOP)).length;
    const id = await order(SHOP, "Shop", 2);
    const rows = await outbox(SHOP);
    expect(rows.length).toBe(before + 1);
    const ev = rows[rows.length - 1];
    expect(ev).toMatchObject({ name: "order.created", triggered_by: `user_${SHOP}`, request_id: `req-${run}` });
    expect(ev.data).toEqual({ order_id: id, order_date: expect.any(String), customer_name: "Shop Customer", total: "2000.00", currency: "PKR", item_count: 1 });
    // No contact details in the payload.
    expect(JSON.stringify(ev.data)).not.toContain("@example.com");
    // Queued after COMMIT, with the envelope.
    expect(sent.at(-1)).toMatchObject({ kind: "publish", envelope: { orgId: SHOP, userId: `user_${SHOP}` }, eventIds: [ev.event_id] });
    sent.length = 0;
  });

  it("a rolled-back order (unknown product) writes and queues no event", async () => {
    const before = (await outbox(SHOP)).length;
    const r = await createOrder(data(SHOP), { customer: "Shop Customer", items: [{ product: "Shop Product", quantity: 1 }, { product: "No Such Product", quantity: 1 }] }, undefined, queue);
    expect(r.isError).toBe(true);
    expect((await outbox(SHOP)).length).toBe(before);
    expect(sent).toEqual([]);
  });

  it("if the queue is down after COMMIT, the order is still saved and the sweeper publishes the event later", async () => {
    const broken = { send: async () => Promise.reject(new Error("queue unavailable")) };
    const r = await createOrder(data(SHOP), { customer: "Shop Customer", items: [{ product: "Shop Product", quantity: 1 }], order_date: "2026-01-15" }, undefined, broken);
    expect(r.isError, r.content[0].text).toBeFalsy();
    const pending = (await outbox(SHOP)).filter((e) => e.published_at === null);
    expect(pending.length).toBeGreaterThan(0);
    // The sweeper only takes rows older than a minute: age them (as the owner).
    const c = new pg.Client({ connectionString: OWNER_SHARED });
    await c.connect();
    await c.query("UPDATE event_outbox SET occurred_at = occurred_at - interval '2 minutes' WHERE org_id = $1 AND published_at IS NULL", [SHOP]);
    await c.end();
    const count = await sweepUnpublished(deps, [SHOP, RETAIL]);
    expect(count).toBe(pending.length);
    expect(sent.at(-1)).toMatchObject({ kind: "publish", envelope: { orgId: SHOP, userId: "system:event-sweeper" } });
    await drain();
    expect((await outbox(SHOP)).every((e) => e.published_at !== null)).toBe(true);
  });
});

describe("sales.threshold_reached is sent once per month", () => {
  it("fires when a month crosses 5,000, and not again for later orders that month", async () => {
    const month = "2026-03";
    await order(SHOP, "Shop", 3, `${month}-02`); // 3,000
    await order(SHOP, "Shop", 3, `${month}-03`); // 6,000 -> crosses
    await order(SHOP, "Shop", 1, `${month}-04`); // 7,000 -> already sent
    const thresholds = (await outbox(SHOP)).filter((e) => e.name === "sales.threshold_reached" && (e.data as { month: string }).month === month);
    expect(thresholds).toHaveLength(1);
    expect(thresholds[0].data).toMatchObject({ month, total: "6000.00", threshold: "5000.00", currency: "PKR" });
    sent.length = 0;
  });

  it("two orders crossing at the same moment still send only one (the notice row's key and the orders lock)", async () => {
    const month = "2026-04";
    await order(RETAIL, "Retail", 4, `${month}-01`);
    await Promise.all([order(RETAIL, "Retail", 2, `${month}-02`), order(RETAIL, "Retail", 2, `${month}-03`)]);
    const thresholds = (await outbox(RETAIL)).filter((e) => e.name === "sales.threshold_reached" && (e.data as { month: string }).month === month);
    expect(thresholds).toHaveLength(1);
    sent.length = 0;
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation
// ---------------------------------------------------------------------------

describe("tenant isolation: one company never receives another company's events", () => {
  it("webhook: SHOP's order reaches SHOP's subscriber only, never RETAIL's", async () => {
    await subscribeAs(SHOP, "shop_watcher", "https://shop.example.org/hooks/a");
    await subscribeAs(RETAIL, "retail_watcher", "https://retail.example.org/hooks/b");
    received.length = 0;
    const id = await order(SHOP, "Shop", 1);
    await drain();
    expect(received.map((r) => r.url)).toEqual(["https://shop.example.org/hooks/a"]);
    expect(received[0].body).toMatchObject({ name: "order.created", data: { order_id: id }, _meta: { "stockroom/company": SHOP } });
    // Signed: the receiver can verify it with its secret.
    expect(await verifyWebhook(SECRET, received[0].headers, received[0].raw)).toBe(true);
  });

  it("a forged publish message naming SHOP's event id under RETAIL fans out nothing", async () => {
    const [shopEvent] = (await outbox(SHOP)).slice(-1);
    received.length = 0;
    const r = await handleEventMessage(deps, { v: 1, kind: "publish", envelope: { orgId: RETAIL, userId: "x", requestId: "forged" }, eventIds: [shopEvent.event_id] });
    expect(r).toMatchObject({ outcome: "fanned_out", events: 0, deliveries: 0 });
    await drain();
    expect(received).toEqual([]);
  });

  it("poll and list_recent_events: RETAIL sees none of SHOP's events, even with SHOP's cursor", async () => {
    const shopStart = await pollEvents(tenant(SHOP), data(SHOP), { name: "order.created", cursor: null });
    const shopCursor = decodeCursor(shopStart.cursor)!;
    await order(SHOP, "Shop", 1);
    const shopPoll = await pollEvents(tenant(SHOP), data(SHOP), { name: "order.created", cursor: encodeCursor(shopCursor) });
    expect(shopPoll.events).toHaveLength(1);
    // RETAIL replays from position 0, and from SHOP's cursor: only its own events.
    for (const cursor of [encodeCursor(0), encodeCursor(shopCursor)]) {
      const r = await pollEvents(tenant(RETAIL), data(RETAIL), { name: "order.created", cursor, maxEvents: 100 });
      expect(r.events.every((e) => e._meta["stockroom/company"] === RETAIL)).toBe(true);
      expect(JSON.stringify(r.events)).not.toContain("Shop Customer");
    }
    const list = await listRecentEvents(tenant(RETAIL), data(RETAIL), { hours: 720, limit: 50 });
    expect(JSON.stringify(list)).not.toContain("Shop Customer");
    expect((list.structuredContent as { events: unknown[] }).events.length).toBeGreaterThan(0); // RETAIL's own are there
    sent.length = 0;
  });

  it("a subscriber removed from the company gets nothing more, and their subscriptions are deleted", async () => {
    await subscribeAs(SHOP, "leaver", "https://leaver.example.org/hooks");
    members.delete(`${SHOP}|leaver`);
    received.length = 0;
    await order(SHOP, "Shop", 1);
    await drain();
    expect(received.map((r) => r.url)).not.toContain("https://leaver.example.org/hooks");
    expect((await bookOf(SHOP).forEvent("order.created")).map((s) => s.userId)).not.toContain("leaver");
  });
});

// ---------------------------------------------------------------------------
// Duplicates and retries
// ---------------------------------------------------------------------------

describe("every event has an id, so a duplicate delivery is ignored", () => {
  it("the same deliver message twice (at-least-once queue): sent once, the copy is skipped", async () => {
    received.length = 0;
    await order(SHOP, "Shop", 1);
    const publish = sent.shift()!;
    await handleEventMessage(deps, publish);
    const deliveries = [...sent];
    sent.length = 0;
    for (const m of deliveries) await handleEventMessage(deps, m);
    const firstRound = received.length;
    // The queue delivers every message again.
    const again = await Promise.all(deliveries.map((m) => handleEventMessage(deps, m)));
    expect(again.every((r) => r.outcome === "skipped")).toBe(true);
    expect(received.length).toBe(firstRound);
  });

  it("a copy that does reach the receiver anyway has the same eventId, so the receiver processes it once", async () => {
    const shopSub = (await bookOf(SHOP).forEvent("order.created")).find((s) => s.userId === "shop_watcher")!;
    const last = received.filter((r) => r.headers.get("x-mcp-subscription-id") === shopSub.id).at(-1)!;
    const before = processed.get(shopSub.id)!.size;
    // Replay the exact same POST (e.g. our record was lost after the receiver's 2xx).
    await fakeFetch(last.url, { method: "POST", headers: Object.fromEntries(last.headers), body: last.raw });
    expect(processed.get(shopSub.id)!.size).toBe(before);
  });

  it("a failing endpoint is retried (the queue retries the message) and then delivered once", async () => {
    received.length = 0;
    await order(SHOP, "Shop", 1);
    await handleEventMessage(deps, sent.shift());
    const deliveries = [...sent];
    sent.length = 0;
    failNext = 1;
    await expect(handleEventMessage(deps, deliveries[0])).rejects.toBeInstanceOf(RetryDelivery);
    expect((await handleEventMessage(deps, deliveries[0])).outcome).toBe("delivered");
  });

  it("filters run on the server: min_total 5,000 doesn't get a 1,000 order", async () => {
    await subscribeAs(SHOP, "big_only", "https://big.example.org/hooks", "order.created", { min_total: 5000 });
    received.length = 0;
    await order(SHOP, "Shop", 1);
    await drain();
    expect(received.map((r) => r.url)).not.toContain("https://big.example.org/hooks");
  });
});

// ---------------------------------------------------------------------------
// Webhook URL safety and subscribe errors
// ---------------------------------------------------------------------------

describe("webhook URLs are checked by the server", () => {
  it("refuses http, private and special-purpose addresses, local names, odd ports and private DNS answers", async () => {
    const bad = [
      "http://shop.example.org/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "https://[fd00::1]/hook",
      "https://[::ffff:192.168.1.1]/hook",
      "https://localhost/hook",
      "https://printer.local/hook",
      "https://shop.example.org:8443/hook",
      "https://user:pass@shop.example.org/hook",
      "https://evil.example.org/hook", // public name, private IP
    ];
    for (const url of bad) expect((await checkCallbackUrl(url, fakeResolve)).ok, url).toBe(false);
    expect((await checkCallbackUrl("https://shop.example.org/hook", fakeResolve)).ok).toBe(true);
    expect(isPublicIp("8.8.8.8") && isPublicIp("2606:4700:4700::1111")).toBe(true);
  });

  it("subscribe refuses an unknown event, bad arguments, a weak secret and an endpoint that fails the challenge", async () => {
    const ctx = tenant(SHOP, "tester", "member");
    const d = { subscriptions: bookOf(SHOP), fetcher: fakeFetch, resolve: fakeResolve };
    const base = { arguments: {}, delivery: { mode: "webhook", url: "https://t.example.org/h", secret: SECRET } };
    await expect(subscribe(ctx, data(SHOP), d, { ...base, name: "order.deleted" })).rejects.toMatchObject({ code: EVENT_ERRORS.NotFound });
    await expect(subscribe(ctx, data(SHOP), d, { ...base, name: "order.created", arguments: { company: RETAIL } })).rejects.toMatchObject({ code: -32602 });
    await expect(subscribe(ctx, data(SHOP), d, { ...base, name: "order.created", delivery: { ...base.delivery, secret: "whsec_c2hvcnQ=" } })).rejects.toMatchObject({ code: -32602 });
    const noEcho: Fetcher = async () => Response.json({ challenge: "wrong" });
    await expect(subscribe(ctx, data(SHOP), { ...d, fetcher: noEcho }, { ...base, name: "order.created", delivery: { ...base.delivery, url: "https://n.example.org/h" } })).rejects.toMatchObject({
      code: EVENT_ERRORS.CallbackEndpointError,
      data: { reason: "challenge_failed" },
    });
  });

  it("subscribing twice with the same details is one subscription (an idempotent refresh)", async () => {
    const a = await subscribeAs(SHOP, "twice", "https://twice.example.org/h");
    const b = await subscribeAs(SHOP, "twice", "https://twice.example.org/h");
    expect(a.id).toBe(b.id);
    expect((await bookOf(SHOP).forEvent("order.created")).filter((s) => s.userId === "twice")).toHaveLength(1);
  });
});
