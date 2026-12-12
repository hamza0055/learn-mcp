// Step 15: WHO wants which events: the webhook subscriptions.
//
// WHERE THEY LIVE: one Durable Object PER COMPANY, named "org:<orgId>:events"
// (tenantKey), not one per user. The trade-off (also in NOTES.md):
//
//   per user (step 11's UserState)    simple, each user's own list; but a
//                                     company-wide event (the monthly
//                                     threshold) must then FIND every
//                                     subscribed user's object: a second
//                                     index, kept in step with all of them.
//   per company (this one)            one place to fan out from: one call
//                                     returns every subscriber of the
//                                     company. It holds every member's
//                                     subscriptions, so each one records its
//                                     owner (userId), and delivery re-checks
//                                     that owner is still a member.
//
// Either way the object is named from the VERIFIED company, never from tool
// input, so company A's events can never be fanned out from company B's list.
// What the subscriptions say about events (which ones exist, their order) is
// in Neon; this object only keeps addresses, secrets and what was delivered.
//
// The logic is in SubscriptionBook (src/subscription-book.ts), over a tiny
// storage interface, so Node tests run it with a Map; the Durable Object
// below gives it real storage.
import { DurableObject } from "cloudflare:workers";
import type { EventName } from "./events";
import { tenantKey } from "./tenant";
import { SubscriptionBook, type BookStorage, type Subscription, type SubscriptionStore } from "./subscription-book";

/** The per-company Durable Object: a SubscriptionBook on durable storage, plus a daily clean-up alarm. */
export class CompanyEvents extends DurableObject<Env> {
  private book = new SubscriptionBook(this.ctx.storage as unknown as BookStorage);

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000);
  }

  async upsert(input: Omit<Subscription, "id" | "createdAt" | "refreshBefore">, ttlMs: number): Promise<Subscription | null> {
    await this.ensureAlarm();
    return this.book.upsert(input, ttlMs);
  }
  remove(userId: string, url: string, name: string, args: Record<string, unknown>) {
    return this.book.remove(userId, url, name, args);
  }
  get(id: string) {
    return this.book.get(id);
  }
  forEvent(name: EventName) {
    return this.book.forEvent(name);
  }
  removeUser(userId: string) {
    return this.book.removeUser(userId);
  }
  isVerified(userId: string, url: string) {
    return this.book.isVerified(userId, url);
  }
  markVerified(userId: string, url: string) {
    return this.book.markVerified(userId, url);
  }
  wasDelivered(subId: string, eventId: string) {
    return this.book.wasDelivered(subId, eventId);
  }
  markDelivered(subId: string, eventId: string) {
    return this.book.markDelivered(subId, eventId);
  }
  async alarm(): Promise<void> {
    await this.book.prune();
    if ((await this.book.active()).length > 0) await this.ctx.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000);
  }
}

/** The ONLY way to reach a company's subscriptions: named from the verified company id. */
// (Step 18: the binding may be typed DurableObjectNamespace<undefined> by cf's
// generated Env; see userStateFor in src/user-state.ts.)
export function companyEventsFor(ns: DurableObjectNamespace<CompanyEvents> | DurableObjectNamespace<undefined>, orgId: string): SubscriptionStore {
  return ns.get(ns.idFromName(tenantKey({ orgId }, "events"))) as unknown as SubscriptionStore;
}
