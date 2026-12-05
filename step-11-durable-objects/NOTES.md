# Step 11 notes: Per-user state with Durable Objects

**Live MCP server:** https://learn-mcp-step-11.learn-mcp-step-11.workers.dev/mcp

> This step runs on a **second free Cloudflare account**. The first account reached the free plan's limit of 10 Hyperdrive configs (steps 06 to 10 use them all), and every earlier step must stay live until it is graded, so nothing there was deleted. `account_id` in `wrangler.jsonc` pins this folder to the second account. The Neon project is the same (branch `step-11`, made from `step-10`).

## What I built

A `UserState` Durable Object: **one object per signed-in user in one company**, named `org:<orgId>:user:<userId>`. It holds two things that must be exact and survive between tool calls, but don't belong in the business database:

| State | Where | Rule |
| --- | --- | --- |
| A draft order | `draft` key in the object's storage | Built over several messages; cleared 24 hours after its last change by an alarm |
| Recent write-tool calls | `writes` key (a list of times) | At most 20 write calls in any 60 seconds (a sliding window) |

New tools:

| Tool | Annotations | What it does |
| --- | --- | --- |
| `add_to_draft` | write, not destructive, not idempotent | Adds products (quantities of the same product add up) and/or sets the customer |
| `view_draft` | read only | Shows the draft |
| `clear_draft` | write, destructive, idempotent | Throws the draft away |
| `submit_draft` | write, not destructive, **idempotent** | Turns the draft into a real order in Neon with the existing `create_order` logic, then clears the draft |

### Durable Objects in plain words (prompt 2)

- **Naming:** `idFromName("org:A:user:u1")` always gives the same object, anywhere in the world. Different name, different object.
- **Storage:** each object has its own private storage (SQLite-backed, the kind the free plan allows). It survives restarts and deploys.
- **Consistency:** only one copy of each object runs, and it handles its calls one at a time while it reads and writes storage. So two parallel calls can never both read the same old count. Workers KV can be up to a minute out of date, so it can't do this.
- **Alarms:** an object can set a timer for itself (`setAlarm`). Cloudflare wakes it at that time even if no request comes, runs `alarm()`, and retries if it fails.
- **When nobody calls:** the object is unloaded from memory after a short idle time. Nothing is lost, because the state is in storage, not in memory. The next call (or the alarm) loads it again. An idle object costs nothing to run.

### Stateless handler, stateful object

The `/mcp` handler is still Cloudflare's stateless `createMcpHandler`: a fresh `McpServer` per request, nothing kept in memory, no MCP session. The old `McpAgent` pattern made one Durable Object **per MCP session**, so the protocol connection itself lived in the object. Here the object is per **user** and holds only **application state** (draft, counter), behind the verified user id. Any copy of the Worker can serve any request, and they all reach the same object for the same user.

### Why the name comes from the token, never from tool input

`userStateFor(env.USER_STATE, ctx)` in `src/user-state.ts` is the only way a tool reaches an object, and `ctx` is the tenant context built from the verified token (step 7). If a tool took a `userId` argument, the model (or a prompt injection) could pass someone else's id and read or submit their draft. The company is part of the name too, so the same user id in two companies gets two objects. Each part is URL-encoded, so a `:` inside an id can't fake another name.

### Rate limit for every write tool

`src/rate-limit.ts` wraps `server.registerTool` **once, before any tool is registered**: every tool whose annotations don't say `readOnlyHint: true` checks the limit first. A write tool added later is limited automatically, and a test fails if the list of write tools changes without the test being updated. Over the limit, the tool returns:

> Rate limit reached: you can make at most 20 changes (write-tool calls) per 60 seconds. Nothing was done by this call. Try again in N seconds; calling again sooner will fail the same way, so tell the user and wait instead of retrying right away.

plus `structuredContent: { error: "rate_limited", retry_after_seconds, limit, window_seconds }`. Read-only tools are never limited.

### Submit is safe to retry

`submit_draft` saves the order **first** and clears the draft only **after** the order is saved. If the network fails in between, the draft is still there and the user retries. To stop that retry making a second order, migration `011_order_from_draft.sql` adds `orders.source_draft_id` with a unique index on `(org_id, source_draft_id)`. `createOrder(..., { draftId })` takes the company's order lock, looks for an order already made from that draft and returns it ("already submitted, no second order was made"). If the user started a new draft in the meantime, `finishSubmit(draftId)` leaves the new one alone.

### Right store for the job

| Data | Store | Why |
| --- | --- | --- |
| Draft order, rate-limit counter | Durable Object | Small, per user, must be exact, short-lived |
| Orders, customers, products | Neon | Business records, queried across users under row-level security |
| Company settings cache | Workers KV | Read often, fine if a minute old |
| Sign-in data | D1 | Auth only |

## Tenant isolation

- Object name = `org:<orgId>:user:<userId>` from the verified token (`tenantObjectName`). No tool takes a company, user or draft id.
- Tests: the same user id in two companies gets two different objects; A's draft is invisible to B; A using up their limit doesn't touch B's; a `:` in an id can't collide with another name.
- `submit_draft` writes through `forTenant()` like every other write, so row-level security still applies, and the draft id is matched only inside the caller's company.
- The cross-tenant suites from steps 7 to 10 still run and pass.

## Testing

### Automated

`npm test` runs both suites.

- Workers runtime (`vitest run`): 59 tests, including `test/user-state.test.ts`:
  - **25 truly simultaneous calls** (`Promise.all`) to the limiter: exactly 20 pass, 5 are refused with a retry time.
  - Sliding window: calls become possible again as old ones leave the window.
  - The alarm keeps a fresh draft and clears one untouched for 25 hours (`runDurableObjectAlarm`).
  - Through the real Worker: draft built over several requests; call 21 refused with the clear error; `view_draft` still works; every write tool (9 of them) is refused once the limit is used up.
- Node.js against Neon (`test/tenancy/data.node.test.ts`): the same draft submitted 3 times (two at the same moment) makes ONE order, in the shared and in the dedicated database; another company using the same draft id gets its own order. All 152 Node.js tests pass on the `step-11-dev` branch (5 Dec 2026), and the 59 Workers tests pass.

### Live

- Smoke test (`node scripts/smoke.mjs <url> --seed --draft`): draft built in 2 calls, `submit_draft` made SO-1297, `view_draft` empty after, write call 21 in that minute refused ("Try again in 46 seconds").
- **Claude (claude.ai, passed):** in four separate messages, "add 10 Cooking Oil 1L", "also 5 Basmati Rice 5kg", "it's for Hamid Kiryana", "show my draft, then submit" built the draft and `submit_draft` created **SO-1296** (Rs 19,150); the draft was empty after. Saying "submit" again made no second order. Rate limit: asked for 40 quick `add_to_draft` calls; calls 1 to 20 passed, call 21 got "Rate limit reached ... Try again in 28 seconds", and the refused calls changed nothing (Sugar stayed at 20). Screenshots: `claude.png`, `claude-draft-1.png` to `claude-draft-3.png`, `claude-submit-again.png`, `claude-rate-limit.png`.
  - First try failed: Claude looked the products up with `find_products` (search by meaning) before adding them, and the new company had no product embeddings yet. Fixed by running `npm run embed -- <orgId> --policies standard` for it; the draft tools themselves were fine.
- **ChatGPT (passed):** the same four messages built the draft and `submit_draft` created **SO-1296** in its own company (Rs 19,150). Rate limit: ChatGPT stops itself after about 20 tool calls in one reply (its own limit, not ours), so one message never reached call 21. So I asked for 20 calls, then right away "one more call": the 21st call within the minute got "Rate limit reached ... Try again in 22 seconds", and the quantity stayed at 40. Screenshots: `chatgpt.png`, `chatgpt-draft-1.png` to `chatgpt-draft-3.png`, `chatgpt-view-draft.png`, `chatgpt-20-calls-cap.png`, `chatgpt-20-calls.png`, `chatgpt-rate-limit.png`.
  - First try failed with a connection error: the ChatGPT app had been made in another workspace and no request reached the server (checked with `wrangler tail`). Deleting the app and adding it again fixed it.

Some clients run "parallel" calls one after another, slowly enough that the window refills. So the live prompt asks for 40 calls, and the unit test with `Promise.all` is what proves the limit holds for truly simultaneous calls.

### Where to see the Durable Object

Cloudflare dashboard (second account): **Storage & Databases**, **Durable Objects**, then `learn-mcp-step-11_UserState`. It lists the namespace and its objects' storage use. The Worker's **Bindings** tab shows `USER_STATE`.

## When a Durable Object is the wrong choice

- Business records, reports across users, anything that needs row-level security: Neon.
- Data read everywhere and fine if a little stale (settings, caches): KV.
- Slow outside calls inside an object: they hold up that user's other calls, because one object handles its calls in turn.

## Resources for this step

| Resource | Name / id |
| --- | --- |
| Cloudflare account | second free account (`account_id` in `wrangler.jsonc`) |
| Worker | `learn-mcp-step-11` |
| D1 (sign-in) | `learn-mcp-step-11-auth` |
| KV (settings cache) | `learn-mcp-step-11-cache` |
| Hyperdrive | `learn-mcp-step-11` (shared) and `learn-mcp-step-11-enterprise` (dedicated), caching off |
| Durable Object | `UserState` (binding `USER_STATE`, SQLite-backed, migration tag `v1`) |
| Neon branch | `step-11` (from `step-10`), migration 011 applied to both databases |

## Practice questions

_To do._

## Reflection

_To do: what I learned, what was hard and how I got past it, what I will learn next on my own._
