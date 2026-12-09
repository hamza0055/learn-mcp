// Step 15: the subscription book's LOGIC, with no Cloudflare imports, so Node
// tests can run it on a Map. The CompanyEvents Durable Object
// (src/event-subscriptions.ts) runs this same code on its durable storage.
import type { EventName } from "./events";

export type Subscription = {
  /** Derived from (owner, url, name, arguments): the same subscribe call always gives the same id. */
  id: string;
  userId: string;
  name: EventName;
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  createdAt: string;
  /** The subscription stops after this unless the client subscribes again (refresh). */
  refreshBefore: string;
};

/** The subset of Durable Object storage the book uses. */
export type BookStorage = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
};

/** Subscriptions last 24 hours by default; the client refreshes before then. */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_TTL_MS = 60 * 1000;
/** A company can't register more than this many (a plain abuse limit). */
export const MAX_SUBSCRIPTIONS = 50;
/** Delivered-event records are kept this long, longer than any queue retry. */
export const DELIVERED_TTL_MS = 3 * 24 * 60 * 60 * 1000;

/** Canonical JSON: keys sorted, so {a,b} and {b,a} give the same subscription. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function subscriptionId(userId: string, url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical([userId, url, name, args])));
  return `sub_${[...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export class SubscriptionBook {
  constructor(private readonly storage: BookStorage) {}

  /** Create or refresh (the same key = the same subscription). Returns null when the company is at its limit. */
  async upsert(input: Omit<Subscription, "id" | "createdAt" | "refreshBefore">, ttlMs: number, now = Date.now()): Promise<Subscription | null> {
    const id = await subscriptionId(input.userId, input.url, input.name, input.arguments);
    const existing = await this.storage.get<Subscription>(`sub:${id}`);
    if (!existing && (await this.active(now)).length >= MAX_SUBSCRIPTIONS) return null;
    const sub: Subscription = {
      ...input,
      id,
      createdAt: existing?.createdAt ?? new Date(now).toISOString(),
      refreshBefore: new Date(now + ttlMs).toISOString(),
    };
    await this.storage.put(`sub:${id}`, sub);
    return sub;
  }

  async remove(userId: string, url: string, name: string, args: Record<string, unknown>): Promise<boolean> {
    return this.storage.delete(`sub:${await subscriptionId(userId, url, name, args)}`);
  }

  async get(id: string, now = Date.now()): Promise<Subscription | null> {
    const sub = await this.storage.get<Subscription>(`sub:${id}`);
    return sub && Date.parse(sub.refreshBefore) > now ? sub : null;
  }

  /** Every live subscription (expired ones are skipped, and removed by prune). */
  async active(now = Date.now()): Promise<Subscription[]> {
    return [...(await this.storage.list<Subscription>({ prefix: "sub:" })).values()].filter((s) => Date.parse(s.refreshBefore) > now);
  }

  async forEvent(name: EventName, now = Date.now()): Promise<Subscription[]> {
    return (await this.active(now)).filter((s) => s.name === name);
  }

  /** A subscriber removed from the company: all their subscriptions go. */
  async removeUser(userId: string): Promise<number> {
    let removed = 0;
    for (const [key, sub] of await this.storage.list<Subscription>({ prefix: "sub:" })) {
      if (sub.userId === userId && (await this.storage.delete(key))) removed++;
    }
    return removed;
  }

  /** A callback URL that passed the challenge, remembered per owner and URL. */
  async isVerified(userId: string, url: string): Promise<boolean> {
    return (await this.storage.get<number>(`verified:${userId}:${url}`)) !== undefined;
  }
  async markVerified(userId: string, url: string, now = Date.now()): Promise<void> {
    await this.storage.put(`verified:${userId}:${url}`, now);
  }

  /**
   * SERVER-SIDE DEDUPLICATION. A queue delivers a message AT LEAST once, so
   * the same delivery can run twice. After a 2xx we record (subscription,
   * event); a later copy of the same delivery finds it and sends nothing.
   * (Receivers still de-duplicate by eventId: a crash between their 2xx and
   * this record can still repeat one.)
   */
  async wasDelivered(subId: string, eventId: string): Promise<boolean> {
    return (await this.storage.get<number>(`done:${subId}:${eventId}`)) !== undefined;
  }
  async markDelivered(subId: string, eventId: string, now = Date.now()): Promise<void> {
    await this.storage.put(`done:${subId}:${eventId}`, now);
  }

  /** Removes expired subscriptions and old delivery records. */
  async prune(now = Date.now()): Promise<void> {
    for (const [key, sub] of await this.storage.list<Subscription>({ prefix: "sub:" })) {
      if (Date.parse(sub.refreshBefore) <= now) await this.storage.delete(key);
    }
    for (const [key, at] of await this.storage.list<number>({ prefix: "done:" })) {
      if (at < now - DELIVERED_TTL_MS) await this.storage.delete(key);
    }
  }
}

/** The methods delivery and the protocol handlers use (a CompanyEvents stub, or a SubscriptionBook in tests). */
export type SubscriptionStore = Pick<
  SubscriptionBook,
  "upsert" | "remove" | "get" | "forEvent" | "removeUser" | "isVerified" | "markVerified" | "wasDelivered" | "markDelivered"
>;

