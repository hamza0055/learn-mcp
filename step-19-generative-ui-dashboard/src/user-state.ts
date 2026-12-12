// UserState: ONE Durable Object per signed-in user in one company (step 11).
//
// The Worker that serves /mcp is stateless: every request may run on a
// different copy, and nothing stays in memory between requests. Some state
// still has to be exact and survive between tool calls:
//
//   * a DRAFT ORDER that a sales rep builds over several messages, and
//   * a RATE LIMIT counter for write tools (at most 20 calls a minute).
//
// That state lives here. Cloudflare runs exactly ONE instance of a Durable
// Object for each name, anywhere in the world, and every request for that
// name reaches that one instance. It handles them one at a time (its "input
// gate" holds the next call while this one reads and writes storage), so two
// parallel calls can never both read the same old count. Workers KV can't
// promise that: it can be up to a minute out of date.
//
// The name is "org:<orgId>:user:<userId>", built by tenantObjectName() in
// src/tenant.ts from the VERIFIED token, never from tool input (see
// userStateFor below). So the same user id in two companies gets two
// different objects, and no tool argument can point at someone else's draft.
//
// What this object is NOT: a business database. Orders, customers and
// products stay in Neon (under row-level security). The draft is short-lived
// scratch space; submit_draft turns it into a real order in Neon.
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** At most this many write-tool calls ... */
export const WRITE_LIMIT = 20;
/** ... in any window of this length (a sliding window, not "per clock minute"). */
export const WRITE_WINDOW_MS = 60_000;
/** Step 16: read tools get a limit too (higher), so nobody can hammer the database. */
export const READ_LIMIT = 120;
/** A draft nobody touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Same limits as create_order: up to 20 products, 1 to 1000 units each. */
export const DRAFT_MAX_ITEMS = 20;
export const DRAFT_MAX_QUANTITY = 1000;

// ---------------------------------------------------------------------------
// Shapes (plain JSON, so they pass through RPC and storage unchanged)
// ---------------------------------------------------------------------------

export type DraftItem = { product: string; quantity: number };

export type Draft = {
  /** A random id. Saved with the order in Neon, so a retried submit never makes a second order. */
  draftId: string;
  customer: string | null;
  items: DraftItem[];
  createdAt: string;
  updatedAt: string;
};

export type LimitCheck =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSeconds: number; limit: number; windowSeconds: number };

export type AddResult = { ok: true; draft: Draft } | { ok: false; error: string; draft: Draft | null };

// Storage keys inside this one object. No company or user in them: the
// object itself already belongs to exactly one company and user.
const DRAFT = "draft";
const WRITES = "writes";
const READS = "reads";
const NONCES = "confirmation-nonces";

export class UserState extends DurableObject<Env> {
  // -------------------------------------------------------------------------
  // Rate limit: a sliding window of the times of recent write calls.
  // -------------------------------------------------------------------------

  /**
   * Counts this write call if it is within the limit. The read, the check and
   * the write happen in one method with no outside I/O in between, so calls
   * for this user take turns here: 25 simultaneous calls -> exactly 20 pass.
   * `now` is a parameter only so tests can move the clock.
   */
  async checkWriteLimit(now: number = Date.now()): Promise<LimitCheck> {
    return this.checkLimit(WRITES, WRITE_LIMIT, now);
  }

  /** Step 16: the same sliding window for READ tools, with a higher limit. */
  async checkReadLimit(now: number = Date.now()): Promise<LimitCheck> {
    return this.checkLimit(READS, READ_LIMIT, now);
  }

  private async checkLimit(key: string, limit: number, now: number): Promise<LimitCheck> {
    const recent = ((await this.ctx.storage.get<number[]>(key)) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= limit) {
      // The oldest call in the window is the next one to drop out of it.
      const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + WRITE_WINDOW_MS - now) / 1000));
      await this.ctx.storage.put(key, recent); // forget calls older than the window
      return { allowed: false, retryAfterSeconds, limit, windowSeconds: WRITE_WINDOW_MS / 1000 };
    }
    recent.push(now);
    await this.ctx.storage.put(key, recent);
    return { allowed: true, remaining: limit - recent.length };
  }

  // -------------------------------------------------------------------------
  // Step 16: single-use CONFIRMATIONS. Each approval (src/confirm.ts) carries
  // a random nonce. Spending it here, once, stops the same approval being
  // replayed. Kept only until the approval would have expired anyway.
  // -------------------------------------------------------------------------
  async spendNonce(nonce: string, expiresAt: number, now: number = Date.now()): Promise<boolean> {
    const spent = ((await this.ctx.storage.get<Record<string, number>>(NONCES)) ?? {}) as Record<string, number>;
    for (const [n, until] of Object.entries(spent)) if (until <= now) delete spent[n];
    if (nonce in spent) return false;
    spent[nonce] = expiresAt;
    await this.ctx.storage.put(NONCES, spent);
    return true;
  }

  // -------------------------------------------------------------------------
  // The draft order
  // -------------------------------------------------------------------------

  async viewDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT)) ?? null;
  }

  /**
   * Adds products to the draft (a product already there gets the quantities
   * added together) and sets the customer if one is given. Starts a new draft
   * if there is none. Checks the same limits as create_order, so a draft that
   * is built here can always be submitted (apart from names that don't exist,
   * which only Neon knows).
   */
  async addToDraft(change: { customer?: string; items: DraftItem[] }, now: number = Date.now()): Promise<AddResult> {
    const stamp = new Date(now).toISOString();
    const current = await this.viewDraft();
    const draft: Draft = current
      ? { ...current, items: current.items.map((i) => ({ ...i })) }
      : { draftId: crypto.randomUUID(), customer: null, items: [], createdAt: stamp, updatedAt: stamp };

    if (change.customer) draft.customer = change.customer;
    for (const item of change.items) {
      const same = draft.items.find((i) => i.product.toLowerCase() === item.product.toLowerCase());
      if (same) same.quantity += item.quantity;
      else draft.items.push({ product: item.product, quantity: item.quantity });
    }

    const tooMany = draft.items.find((i) => i.quantity > DRAFT_MAX_QUANTITY);
    if (tooMany) {
      return { ok: false, draft: current, error: `${tooMany.product} would have ${tooMany.quantity} units; an order line can have at most ${DRAFT_MAX_QUANTITY}. Nothing was changed.` };
    }
    if (draft.items.length > DRAFT_MAX_ITEMS) {
      return { ok: false, draft: current, error: `A draft can have at most ${DRAFT_MAX_ITEMS} different products. Nothing was changed.` };
    }

    draft.updatedAt = stamp;
    await this.ctx.storage.put(DRAFT, draft);
    // Every change pushes the clean-up time back to 24 hours from now.
    // An object has one alarm; setting it again replaces the old one.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Throws the draft away. Returns the draft that was there, if any. */
  async clearDraft(): Promise<Draft | null> {
    const draft = await this.viewDraft();
    await this.ctx.storage.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return draft;
  }

  /**
   * Called by submit_draft AFTER the order is safely saved in Neon. Clears the
   * draft only if it is still the one that was submitted: if the user started
   * a new draft in the meantime, that one is kept.
   */
  async finishSubmit(draftId: string): Promise<boolean> {
    const draft = await this.viewDraft();
    if (!draft || draft.draftId !== draftId) return false;
    await this.clearDraft();
    return true;
  }

  // -------------------------------------------------------------------------
  // Alarm: Cloudflare calls this at the time set with setAlarm(), even if no
  // request has come for days. (If it throws, Cloudflare retries it.)
  // -------------------------------------------------------------------------
  async alarm(): Promise<void> {
    const draft = await this.viewDraft();
    if (!draft) return;
    const idleFor = Date.now() - Date.parse(draft.updatedAt);
    if (idleFor >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete(DRAFT);
      console.log(JSON.stringify({ event: "draft_expired", draftId: draft.draftId }));
    } else {
      // Touched since the alarm was set: wake up again 24 hours after that.
      await this.ctx.storage.setAlarm(Date.parse(draft.updatedAt) + DRAFT_TTL_MS);
    }
  }
}

/**
 * The ONLY way tools reach a UserState object: the name comes from the
 * verified tenant context (company + user from the token), never from tool
 * input. idFromName always turns the same name into the same object.
 */
// Step 18: cf's generated Env types a Durable Object binding declared by
// name (bindings.durableObject in cloudflare.config.ts) as
// DurableObjectNamespace<undefined>, so the class is applied here, once.
export function userStateFor(
  ns: DurableObjectNamespace<UserState> | DurableObjectNamespace<undefined>,
  ctx: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const typed = ns as DurableObjectNamespace<UserState>;
  return typed.get(typed.idFromName(tenantObjectName(ctx)));
}
