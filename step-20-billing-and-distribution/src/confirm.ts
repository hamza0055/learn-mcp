// Step 16: CONFIRMATIONS for destructive or irreversible tools.
//
// The rule: a tool that deletes or replaces something never runs on the
// model's word alone. A PERSON must approve it, by typing the exact thing
// the tool names (an email address, a document id, a word). Text in the data
// can talk the model into calling a tool, but it can't type into the user's
// confirmation form, so prompt injection stops here.
//
// Two ways to ask, depending on the client:
//
//  1. ELICITATION (clients that declare `elicitation` in their capabilities).
//     The tool returns `input_required` (spec 2026-07-28, multi round-trip):
//     a form-mode elicitation ("Type the email to confirm") plus a sealed
//     `requestState`. The client shows the form, then calls the SAME tool
//     again with the answer (`inputResponses`) and the `requestState`.
//
//  2. TWO-CALL FALLBACK (clients without elicitation, e.g. ChatGPT today).
//     The first call changes nothing and returns a summary plus a sealed
//     `confirmation_token`. The model shows the summary, asks the user to
//     type the word, and calls again with `confirmation_token` and
//     `confirm_text`. Weaker than a form (the model relays the typed word),
//     so the token still binds everything below and works only once.
//
// The server is stateless: it remembers nothing between the two calls. The
// state travels through the client, so it is SEALED with an HMAC key kept as
// a Wrangler secret (REQUEST_STATE_KEY), using the SDK's
// createRequestStateCodec (HMAC-SHA256, expiry, constant-time compare).
//
// WHAT WE BIND (the codec only checks what we give it). bindValue() below is
// the exact string:
//     "stockroom.confirm.v1" \0 <orgId> \0 <userId> \0 <tool name> \0 <sha256 of the arguments>
// orgId and userId come from the VERIFIED token. So a state is refused if:
//   - it is missing or not ours (bad MAC)            -> "missing" / "tampered"
//   - its 5-minute expiry has passed                 -> "expired"
//   - another user or another company sends it back  -> "bind"
//   - the tool or ANY argument changed               -> "bind"
// and a nonce inside it is spent in the user's Durable Object, so the same
// approval can't be used twice ("replayed").
import { acceptedContent, CLIENT_CAPABILITIES_META_KEY, createRequestStateCodec, inputRequired, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { logEvent } from "./tenant";
import type { ToolResult } from "./tool-results";

/** How long an approval stays valid. Short: it is meant for "right now". */
export const CONFIRM_TTL_SECONDS = 300;

/** The two optional fields a confirmed tool accepts for the two-call fallback. */
export const confirmationFields = {
  confirmation_token: z
    .string()
    .max(2000)
    .optional()
    .describe("Only for the second call of a confirmation: the confirmation_token the first call returned. Never invent one."),
  confirm_text: z
    .string()
    .max(254)
    .optional()
    .describe("Only for the second call: exactly what the USER typed to confirm (ask them; never fill it in yourself)."),
};

/** What travels inside the sealed state (readable by the client, but not changeable). */
type ConfirmPayload = { n: string };

/** Who can approve, and with what. One per tool call. */
export type ConfirmationRequest = {
  tool: string;
  /** The tool's arguments WITHOUT confirmation_token / confirm_text. */
  args: Record<string, unknown>;
  /** One clear sentence: exactly what will happen. */
  summary: string;
  /** What the user must type, e.g. the email address or the word CLEAR. */
  typeThis: string;
};

export type ConfirmDeps = {
  /** The HMAC key (Wrangler secret REQUEST_STATE_KEY), at least 32 bytes. */
  key: string;
  /** Spends a nonce once (the user's Durable Object). false = already used. */
  spendNonce: (nonce: string, expiresAt: number) => Promise<boolean>;
};

/** Arguments in one stable form (keys sorted), so the same call hashes the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** THE BINDING: everything an approval is tied to. Shown to the learner on purpose. */
export async function bindValue(ctx: Pick<TenantContext, "orgId" | "userId">, tool: string, args: Record<string, unknown>): Promise<string> {
  return ["stockroom.confirm.v1", ctx.orgId, ctx.userId, tool, await sha256(canonical(args))].join("\0");
}

/** A codec made for THIS call: its bind function returns the value above. */
async function codecFor(deps: ConfirmDeps, ctx: Pick<TenantContext, "orgId" | "userId">, tool: string, args: Record<string, unknown>) {
  const bound = await bindValue(ctx, tool, args);
  return createRequestStateCodec<ConfirmPayload>({ key: deps.key, ttlSeconds: CONFIRM_TTL_SECONDS, bind: () => bound });
}

/** Does the client say it can show a form-mode elicitation? (2026-07-28 per-request capabilities.) */
export function clientCanElicit(reqCtx: ServerContext | undefined): boolean {
  const envelope = reqCtx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { form?: unknown } & Record<string, unknown> } | undefined;
  // An empty `elicitation: {}` means form mode (the spec's default).
  return Boolean(caps?.elicitation);
}

const typedAnswer = z.object({
  typed: z.string().max(254),
});

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function refused(reason: string, text: string): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `Confirmation refused (${reason}). ${text} Nothing was changed.` }],
    structuredContent: { error: "confirmation_refused", reason },
  };
}

/** The opaque reason the codec throws, mapped to a word for the user and the logs. */
function reasonOf(error: unknown): string {
  const m = error instanceof Error ? error.message : "";
  if (m === "expired") return "expired";
  if (m === "bind") return "changed_or_other_user";
  return "tampered";
}

/** The `input_required` result a tool returns to ask through the client's form. */
export type ConfirmAsk = ReturnType<typeof inputRequired>;

export type ConfirmOutcome = { confirmed: true } | { confirmed: false; result: ToolResult | ConfirmAsk };

/**
 * Call at the top of a destructive tool, AFTER its own checks (role, does the
 * thing exist) so nobody is asked to approve something that would fail anyway.
 * Returns { confirmed: true } only when a person really approved THIS call.
 */
export async function confirmOrAsk(
  deps: ConfirmDeps,
  ctx: TenantContext,
  reqCtx: ServerContext | undefined,
  request: ConfirmationRequest,
  fallback: { confirmation_token?: string; confirm_text?: string },
): Promise<ConfirmOutcome> {
  const codec = await codecFor(deps, ctx, request.tool, request.args);
  // No ServerOptions.requestState hook is set, so this is the RAW string the
  // client echoed: attacker-controlled until codec.verify says otherwise.
  const echoed = reqCtx?.mcpReq?.requestState<string>();

  // ---- Round 2 of an elicitation: the client sends the answer and our state back.
  if (typeof echoed === "string" && echoed) {
    let payload: ConfirmPayload;
    try {
      if (!reqCtx) throw new Error("malformed");
      payload = await codec.verify(echoed, reqCtx);
    } catch (error) {
      const reason = reasonOf(error);
      logEvent(ctx, "confirmation_refused", { tool: request.tool, via: "elicitation", reason });
      return { confirmed: false, result: refused(reason, "This approval is not valid for this user, this action or these details, or it is too old. Ask again.") };
    }
    // The answer is client input too: validated, never trusted.
    const answer = acceptedContent(reqCtx?.mcpReq?.inputResponses, "confirm", typedAnswer);
    if (!answer) {
      logEvent(ctx, "confirmation_declined", { tool: request.tool });
      return { confirmed: false, result: { content: [{ type: "text", text: "The user did not confirm, so nothing was changed." }], structuredContent: { cancelled: true } } };
    }
    if (!same(answer.typed, request.typeThis)) {
      logEvent(ctx, "confirmation_refused", { tool: request.tool, via: "elicitation", reason: "wrong_text" });
      return { confirmed: false, result: refused("wrong_text", `The text typed did not match "${request.typeThis}".`) };
    }
    if (!(await deps.spendNonce(payload.n, Date.now() + CONFIRM_TTL_SECONDS * 1000))) {
      logEvent(ctx, "confirmation_refused", { tool: request.tool, via: "elicitation", reason: "replayed" });
      return { confirmed: false, result: refused("replayed", "This approval was already used once.") };
    }
    logEvent(ctx, "confirmation_accepted", { tool: request.tool, via: "elicitation" });
    return { confirmed: true };
  }

  // ---- Second call of the two-call fallback.
  if (fallback.confirmation_token) {
    let payload: ConfirmPayload;
    try {
      if (!reqCtx) throw new Error("malformed");
      payload = await codec.verify(fallback.confirmation_token, reqCtx);
    } catch (error) {
      const reason = reasonOf(error);
      logEvent(ctx, "confirmation_refused", { tool: request.tool, via: "token", reason });
      return { confirmed: false, result: refused(reason, "This confirmation_token is not valid for this user, this action or these exact details, or it is too old. Call the tool again WITHOUT a token to get a new one, and ask the user again.") };
    }
    if (!fallback.confirm_text || !same(fallback.confirm_text, request.typeThis)) {
      logEvent(ctx, "confirmation_refused", { tool: request.tool, via: "token", reason: "wrong_text" });
      return { confirmed: false, result: refused("wrong_text", `confirm_text must be exactly what the user typed, and it must be "${request.typeThis}".`) };
    }
    if (!(await deps.spendNonce(payload.n, Date.now() + CONFIRM_TTL_SECONDS * 1000))) {
      logEvent(ctx, "confirmation_refused", { tool: request.tool, via: "token", reason: "replayed" });
      return { confirmed: false, result: refused("replayed", "This confirmation_token was already used once.") };
    }
    logEvent(ctx, "confirmation_accepted", { tool: request.tool, via: "token" });
    return { confirmed: true };
  }

  // ---- First call: nothing happens yet. Ask.
  if (!reqCtx) throw new Error("A confirmation needs the request context.");
  const state = await codec.mint({ n: crypto.randomUUID() }, reqCtx);
  logEvent(ctx, "confirmation_asked", { tool: request.tool, via: clientCanElicit(reqCtx) ? "elicitation" : "token" });

  if (clientCanElicit(reqCtx)) {
    return {
      confirmed: false,
      result: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${request.summary} This can't be undone. To confirm, type exactly: ${request.typeThis}`,
            requestedSchema: {
              type: "object",
              properties: { typed: { type: "string", title: `Type ${request.typeThis} to confirm`, maxLength: 254 } },
              required: ["typed"],
            },
          }),
        },
        requestState: state,
      }),
    };
  }

  return {
    confirmed: false,
    result: {
      content: [
        {
          type: "text",
          text:
            `CONFIRMATION NEEDED, nothing has been changed yet. ${request.summary} This can't be undone.\n` +
            `Show this to the user and ask them to type exactly: ${request.typeThis}\n` +
            `Only if they do, call ${request.tool} again with the SAME arguments plus confirmation_token (below) and confirm_text (what they typed). ` +
            `The token works once, for this user and these exact details, for ${CONFIRM_TTL_SECONDS / 60} minutes.\n` +
            `confirmation_token: ${state}`,
        },
      ],
      structuredContent: {
        confirmation_required: true,
        summary: request.summary,
        type_this: request.typeThis,
        confirmation_token: state,
        expires_in_seconds: CONFIRM_TTL_SECONDS,
      },
    },
  };
}

/** The arguments a confirmation binds: everything except the two confirmation fields. */
export function boundArgs<T extends Record<string, unknown>>(args: T): Record<string, unknown> {
  const { confirmation_token: _t, confirm_text: _c, ...rest } = args as T & { confirmation_token?: string; confirm_text?: string };
  return rest;
}

// ---------------------------------------------------------------------------
// Step 20: COST confirmations. Same sealed requestState and the same
// single-use nonce as above, but the question is "this will use N of your
// monthly units, go ahead?", answered with a yes/no form (nothing is
// destroyed, so no word needs typing). The fallback's confirm_text is "yes".
// The binding has its own prefix ("cost:" + tool), so an approval for a
// deletion can never be replayed as a cost approval or the other way round.
// ---------------------------------------------------------------------------
export const COST_CONFIRM_WORD = "yes";

const approveAnswer = z.object({ approve: z.boolean() });

export async function confirmCostOrAsk(
  deps: ConfirmDeps,
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  reqCtx: ServerContext | undefined,
  request: { tool: string; args: Record<string, unknown>; summary: string },
  fallback: { confirmation_token?: string; confirm_text?: string },
): Promise<ConfirmOutcome> {
  const args = boundArgs(request.args);
  const codec = await codecFor(deps, ctx, `cost:${request.tool}`, args);
  const echoed = reqCtx?.mcpReq?.requestState<string>();
  const token = typeof echoed === "string" && echoed ? echoed : fallback.confirmation_token;
  const via = typeof echoed === "string" && echoed ? "elicitation" : "token";

  if (token) {
    let payload: ConfirmPayload;
    try {
      if (!reqCtx) throw new Error("malformed");
      payload = await codec.verify(token, reqCtx);
    } catch (error) {
      const reason = reasonOf(error);
      logEvent(ctx, "cost_confirmation_refused", { tool: request.tool, via, reason });
      return { confirmed: false, result: refused(reason, "This approval is not valid for this user, this call or these details, or it is too old. Call again without it to be asked again.") };
    }
    const yes =
      via === "elicitation"
        ? acceptedContent(reqCtx?.mcpReq?.inputResponses, "cost", approveAnswer)?.approve === true
        : same(fallback.confirm_text ?? "", COST_CONFIRM_WORD);
    if (!yes) {
      logEvent(ctx, "cost_confirmation_declined", { tool: request.tool, via });
      return { confirmed: false, result: { content: [{ type: "text", text: "The user did not approve the cost, so nothing was done and no units were used." }], structuredContent: { cancelled: true } } };
    }
    if (!(await deps.spendNonce(payload.n, Date.now() + CONFIRM_TTL_SECONDS * 1000))) {
      return { confirmed: false, result: refused("replayed", "This approval was already used once.") };
    }
    logEvent(ctx, "cost_confirmation_accepted", { tool: request.tool, via });
    return { confirmed: true };
  }

  if (!reqCtx) throw new Error("A confirmation needs the request context.");
  const state = await codec.mint({ n: crypto.randomUUID() }, reqCtx);
  logEvent(ctx, "cost_confirmation_asked", { tool: request.tool, via: clientCanElicit(reqCtx) ? "elicitation" : "token" });
  if (clientCanElicit(reqCtx)) {
    return {
      confirmed: false,
      result: inputRequired({
        inputRequests: {
          cost: inputRequired.elicit({
            message: `${request.summary} Go ahead?`,
            requestedSchema: {
              type: "object",
              properties: { approve: { type: "boolean", title: "Use these units and run it" } },
              required: ["approve"],
            },
          }),
        },
        requestState: state,
      }),
    };
  }
  return {
    confirmed: false,
    result: {
      content: [
        {
          type: "text",
          text:
            `COST CONFIRMATION NEEDED, nothing has run yet. ${request.summary}\n` +
            `Ask the user if they want to go ahead. Only if they say yes, call ${request.tool} again with the SAME arguments plus ` +
            `confirmation_token (below) and confirm_text "${COST_CONFIRM_WORD}". The token works once, for ${CONFIRM_TTL_SECONDS / 60} minutes.\n` +
            `confirmation_token: ${state}`,
        },
      ],
      structuredContent: { confirmation_required: true, kind: "cost", summary: request.summary, confirmation_token: state, expires_in_seconds: CONFIRM_TTL_SECONDS },
    },
  };
}
