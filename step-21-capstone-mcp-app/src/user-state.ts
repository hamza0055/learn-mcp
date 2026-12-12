// UserState: ONE Durable Object per signed-in user in one company
// (extra 2: Durable Objects).
//
// The Worker that serves /mcp is stateless: every request may run on a
// different copy, and nothing stays in memory between requests. Two small
// pieces of per-user state still have to be EXACT:
//
//   * RATE LIMITS: at most 20 write calls and 120 read calls a minute, and
//   * single-use CONFIRMATIONS: an approval to cancel an order or remove a
//     member works once (src/confirm.ts spends its nonce here).
//
// Cloudflare runs exactly ONE instance of a Durable Object per name and it
// handles calls one at a time, so 25 simultaneous calls give exactly 20
// passes, and a replayed approval is always caught. Workers KV can be up to
// a minute stale (both checks would leak), and keeping counters in Neon
// would add a database round trip and row locks to every single tool call.
//
// The name is "org:<orgId>:user:<userId>", built by tenantObjectName() in
// src/tenant.ts from the VERIFIED token, never from tool input.
//
// What this object is NOT: a business database. Stock and orders live in Neon.
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** At most this many write-tool calls ... */
export const WRITE_LIMIT = 20;
/** ... in any window of this length (a sliding window, not "per clock minute"). */
export const WRITE_WINDOW_MS = 60_000;
/** read tools get a limit too (higher), so nobody can hammer the database. */
export const READ_LIMIT = 120;

// ---------------------------------------------------------------------------
// Shapes (plain JSON, so they pass through RPC and storage unchanged)
// ---------------------------------------------------------------------------

export type LimitCheck =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSeconds: number; limit: number; windowSeconds: number };

// Storage keys inside this one object. No company or user in them: the
// object itself already belongs to exactly one company and user.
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

  /** the same sliding window for READ tools, with a higher limit. */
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
  // single-use CONFIRMATIONS. Each approval (src/confirm.ts) carries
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
