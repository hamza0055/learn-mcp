// Step 15: DELIVERY, the queue consumer for the events queue.
//
// Two kinds of message, both carrying the tenant envelope:
//
//   publish  { envelope, eventIds }      "these committed events are new"
//      -> read them from the company's outbox, find the company's
//         subscriptions that want them (and whose filter they pass), and put
//         ONE deliver message per (event, subscription) on the queue. Then
//         mark the events published. One message each, so a slow or broken
//         subscriber is retried on its own and never holds up the others.
//
//   deliver  { envelope (the SUBSCRIBER), eventId, subscriptionId, webhookId }
//      -> re-check that the subscriber is still a member of the company
//         (authority at run time: removed since? their subscriptions go and
//         nothing is sent), skip it if it was already delivered (a repeated
//         queue message), check the URL again, sign and POST it.
//         2xx -> recorded as delivered. Other failures -> thrown, so the
//         queue retries with a growing delay; after the last retry the
//         message goes to the dead-letter queue.
//
// TENANT ISOLATION, three times over: the subscriptions come from the
// company's OWN object (named from the envelope's company), the event is read
// under the company's row-level security, and the deliver step re-checks that
// the subscriber belongs to that company before sending.
import { span } from "./observability";
import { z } from "zod";
import { forTenant, type TenantCtx } from "./db";
import { EVENTS, occurrence, toStoredEvent, type EventQueue, type EventQueueMessage, type StoredEvent } from "./events";
import type { SubscriptionStore } from "./subscription-book";
import type { TenantContext, TenantEnvelope } from "./tenant";
import { checkCallbackUrl, postSigned, type Fetcher, type Resolver } from "./webhooks";

export type DeliveryDeps = {
  /** The user, looked up again right now: a fresh context, or null if no longer a member. */
  recheck(envelope: TenantEnvelope): Promise<TenantContext | null>;
  /** The company's database with no user rights, for reading its outbox and marking rows published. */
  companyData(orgId: string): Promise<TenantCtx>;
  /** The company's subscriptions (its CompanyEvents Durable Object). */
  subscriptions(orgId: string): SubscriptionStore;
  queue: EventQueue;
  fetcher: Fetcher;
  resolve: Resolver;
};

/** Thrown for a failure worth retrying (the queue handler calls message.retry()). */
export class RetryDelivery extends Error {}

const envelopeShape = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) });
const messageShape = z.discriminatedUnion("kind", [
  z.object({ v: z.literal(1), kind: z.literal("publish"), envelope: envelopeShape, eventIds: z.array(z.string().regex(/^evt_[a-z0-9]{20,40}$/)).min(1).max(100) }),
  z.object({
    v: z.literal(1),
    kind: z.literal("deliver"),
    envelope: envelopeShape,
    eventId: z.string().regex(/^evt_[a-z0-9]{20,40}$/),
    subscriptionId: z.string().regex(/^sub_[a-f0-9]{32}$/),
    webhookId: z.string().regex(/^msg_[A-Za-z0-9_-]{8,64}$/),
  }),
]);

export type DeliveryOutcome =
  | { outcome: "fanned_out"; events: number; deliveries: number }
  | { outcome: "delivered"; status: number }
  | { outcome: "skipped"; why: string }
  | { outcome: "dropped"; why: string };

async function readEvents(data: TenantCtx, orgId: string, ids: string[]): Promise<StoredEvent[]> {
  return forTenant(data, async (sql) =>
    (
      await sql`
        SELECT event_id, seq, name, data, occurred_at FROM event_outbox
        WHERE org_id = ${orgId} AND event_id = ANY(${ids}::text[]) ORDER BY seq`
    ).map(toStoredEvent),
  );
}

export async function handleEventMessage(deps: DeliveryDeps, raw: unknown): Promise<DeliveryOutcome> {
  const parsed = messageShape.safeParse(raw);
  if (!parsed.success) return { outcome: "dropped", why: "malformed message" };
  const msg = parsed.data as EventQueueMessage;
  return msg.kind === "publish" ? fanOut(deps, msg) : deliver(deps, msg);
}

async function fanOut(deps: DeliveryDeps, msg: Extract<EventQueueMessage, { kind: "publish" }>): Promise<DeliveryOutcome> {
  const orgId = msg.envelope.orgId;
  const data = await deps.companyData(orgId);
  // Only THIS company's rows can come back (WHERE org_id plus row-level
  // security): a forged id of another company's event finds nothing.
  const events = await readEvents(data, orgId, msg.eventIds);
  const book = deps.subscriptions(orgId);
  let deliveries = 0;
  for (const event of events) {
    for (const sub of await book.forEvent(event.name)) {
      if (!EVENTS[event.name].matches(sub.arguments, event.data)) continue; // the subscriber's filter, on the server
      await deps.queue.send({
        v: 1,
        kind: "deliver",
        // The SUBSCRIBER's envelope: delivery acts for them, and re-checks them.
        envelope: { orgId, userId: sub.userId, requestId: msg.envelope.requestId },
        eventId: event.eventId,
        subscriptionId: sub.id,
        // One webhook-id per (event, subscription), kept across retries, so a
        // receiver can also spot a retried copy of the same message.
        webhookId: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
      });
      deliveries++;
    }
  }
  await forTenant(data, (sql) => sql`
    UPDATE event_outbox SET published_at = now()
    WHERE org_id = ${orgId} AND event_id = ANY(${events.map((e) => e.eventId)}::text[]) AND published_at IS NULL`);
  return { outcome: "fanned_out", events: events.length, deliveries };
}

async function deliver(deps: DeliveryDeps, msg: Extract<EventQueueMessage, { kind: "deliver" }>): Promise<DeliveryOutcome> {
  const orgId = msg.envelope.orgId;
  const book = deps.subscriptions(orgId);

  // AUTHORITY AT RUN TIME: is the subscriber still in this company?
  const subscriber = await deps.recheck(msg.envelope);
  if (!subscriber) {
    await book.removeUser(msg.envelope.userId);
    return { outcome: "dropped", why: "subscriber is no longer a member of the company; their subscriptions were removed" };
  }
  const sub = await book.get(msg.subscriptionId);
  if (!sub || sub.userId !== subscriber.userId) return { outcome: "dropped", why: "subscription ended or expired" };
  if (await book.wasDelivered(sub.id, msg.eventId)) return { outcome: "skipped", why: "already delivered (duplicate queue message)" };

  const [event] = await readEvents(await deps.companyData(orgId), orgId, [msg.eventId]);
  if (!event || event.name !== sub.name) return { outcome: "dropped", why: "event not found in this company" };

  // The URL was checked at subscribe time; DNS may have changed since.
  const check = await checkCallbackUrl(sub.url, deps.resolve);
  if (!check.ok) return { outcome: "dropped", why: `callback URL refused: ${check.reason}` };

  const body = JSON.stringify(occurrence(orgId, event, null));
  const sent = await postSigned(deps.fetcher, { url: sub.url, secret: sub.secret, webhookId: msg.webhookId, subscriptionId: sub.id, body });
  if (sent.ok) {
    await book.markDelivered(sub.id, event.eventId);
    return { outcome: "delivered", status: sent.status };
  }
  if (sent.retry) throw new RetryDelivery(sent.reason);
  return { outcome: "dropped", why: `not retried: ${sent.reason}` };
}

// ---------------------------------------------------------------------------
// The SWEEPER (cron): events committed but never put on the queue (the
// queue was down right after the commit, or the event came from an import
// batch). It runs with NO person behind it, so it acts under its own service
// identity, "system:event-sweeper", and only publishes: it reads ids and
// sends them to the queue, which re-checks every subscriber as usual.
// ---------------------------------------------------------------------------

export const SWEEPER_ID = "system:event-sweeper";

export async function sweepUnpublished(deps: Pick<DeliveryDeps, "companyData" | "queue">, orgIds: string[], now = Date.now()): Promise<number> {
  let published = 0;
  for (const orgId of orgIds) {
    const data = await deps.companyData(orgId);
    const rows = await forTenant(data, (sql) => sql`
      SELECT event_id FROM event_outbox
      WHERE org_id = ${orgId} AND published_at IS NULL AND occurred_at < now() - interval '1 minute'
      ORDER BY seq LIMIT 100`);
    if (!rows.length) continue;
    const envelope = { orgId, userId: SWEEPER_ID, requestId: `sweep-${now}` };
    await span("queue.send", { queue: "events", org: orgId, count: rows.length }, () => deps.queue.send({ v: 1, kind: "publish", envelope, eventIds: rows.map((r) => String(r.event_id)) }));
    console.log(JSON.stringify({ org: orgId, requestId: envelope.requestId, event: "events_swept", actor: SWEEPER_ID, count: rows.length }));
    published += rows.length;
  }
  return published;
}
