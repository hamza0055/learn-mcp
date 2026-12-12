// Step 16: SCOPES per tool (least privilege for the CONNECTION).
//
// A scope is a permission written into the access token at consent time:
// "this app may read Stockroom data", "may change it", "may do admin work".
// It limits what a CLIENT (Claude, ChatGPT, a script) may do with a person's
// account. It is not the person's role: a member whose token carries
// stockroom:admin still can't remove anyone, because every admin tool also
// checks the role in the database on every call (src/tenant.ts). Two guards:
//
//   scope  (token)    -> may THIS CONNECTION ask for this kind of action?
//   role   (database) -> may THIS PERSON, in this company, do it right now?
//
// Checked in two places (defense in depth):
//   1. at the door of /mcp, before the MCP server is even built
//      (src/index.ts, with the SDK's requireScopes): a token without the
//      scope gets HTTP 403 with an RFC 6750 `insufficient_scope` challenge,
//      so the client can ask the user for more (step-up);
//   2. again inside the server, in front of every tool (src/rate-limit.ts),
//      in case a tool is ever reached another way.
import { requireScopes, type JSONRPCRequest, type AuthInfo } from "@modelcontextprotocol/server";

export const SCOPE = {
  read: "stockroom:read",
  write: "stockroom:write",
  admin: "stockroom:admin",
} as const;

/** Tools that change company-wide things only an admin may change. */
export const ADMIN_TOOLS = new Set([
  "update_company_settings",
  "invite_member",
  "remove_member",
  "add_policy_document",
  "update_company_playbook",
  "approve_report",
  // Step 20: changes what the whole company pays for (owners and admins only).
  "upgrade_plan",
]);

/**
 * Tools that write (orders, drafts, imports, reports). A test checks that
 * every tool whose annotations are not readOnlyHint: true is in this set or
 * in ADMIN_TOOLS, so a new write tool can't slip through as "read".
 */
export const WRITE_TOOLS = new Set([
  "create_order",
  "add_to_draft",
  "clear_draft",
  "submit_draft",
  "bulk_import_orders",
  "start_sales_report",
  "generate_sales_report",
]);

/** The scopes a tool call needs. Unknown tools need read (the server then says "unknown tool"). */
export function scopesForTool(name: string): [string, ...string[]] {
  if (ADMIN_TOOLS.has(name)) return [SCOPE.read, SCOPE.write, SCOPE.admin];
  if (WRITE_TOOLS.has(name)) return [SCOPE.read, SCOPE.write];
  return [SCOPE.read];
}

/** Scopes a whole JSON-RPC request needs: tools/call by tool, everything else read. */
export function scopesForRequest(request: { method?: unknown; params?: unknown }): [string, ...string[]] {
  if (request.method === "tools/call") {
    const name = (request.params as { name?: unknown } | undefined)?.name;
    if (typeof name === "string") return scopesForTool(name);
  }
  return [SCOPE.read];
}

/**
 * The SDK's requireScopes() does the comparison: every listed scope must be
 * in authInfo.scopes, exactly. It returns a challenge (the scopes to ask for)
 * or undefined when the token has them all. What it does NOT do: know which
 * tool needs which scope (that is scopesForRequest, ours), look at the
 * person's role (src/tenant.ts, ours), or build the HTTP response (index.ts).
 */
export async function scopeChallenge(request: JSONRPCRequest, authInfo: AuthInfo) {
  return requireScopes(...scopesForRequest(request))({ request, authInfo });
}

/** Same check for the in-server guard: which required scopes are missing. */
export function missingScopes(name: string, granted: readonly string[] | undefined): string[] {
  const have = new Set(granted ?? []);
  return scopesForTool(name).filter((s) => !have.has(s));
}
