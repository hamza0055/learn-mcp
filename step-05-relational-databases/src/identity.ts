// Who is calling? Turns a VERIFIED access token into the identity our tools
// trust: user, company (organization) and role.
//
//   userId -> the token's "sub" claim (signed by our auth server)
//   orgId  -> our custom company claim, put into the token when the user
//             connected (see customAccessTokenClaims in src/auth.ts)
//   role   -> NOT from the token. Looked up in D1's member table on EVERY
//             request, so removing someone or changing their role takes
//             effect on their very next call, even with an old token.
//
// No tool, resource or prompt ever takes a user or company id as input.
import { ORG_CLAIM } from "./auth";

export type Role = "admin" | "member";

export type Identity = {
  userId: string;
  orgId: string;
  role: Role;
};

/** Better Auth's built-in "owner" role counts as admin; anything else is a member. */
function toRole(dbRole: string): Role {
  const roles = dbRole.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/**
 * Returns the caller's identity, or null when the token names no company or
 * the user is no longer a member of it.
 */
export async function resolveIdentity(db: D1Database, claims: Record<string, unknown>): Promise<Identity | null> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || !userId || typeof orgId !== "string" || !orgId) return null;

  // A prepared statement with ? placeholders: the values are never pasted
  // into the SQL text, so they cannot change the query (no SQL injection).
  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1')
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;

  return { userId, orgId, role: toRole(row.role) };
}

/** The key we use to carry the identity inside the MCP SDK's authInfo.extra. */
export const IDENTITY_KEY = "identity";

/** Read the identity back out of authInfo.extra inside the server factory. */
export function identityFrom(extra: Record<string, unknown> | undefined): Identity | undefined {
  const value = extra?.[IDENTITY_KEY];
  if (!value || typeof value !== "object") return undefined;
  const { userId, orgId, role } = value as Partial<Identity>;
  if (typeof userId !== "string" || typeof orgId !== "string" || (role !== "admin" && role !== "member")) return undefined;
  return { userId, orgId, role };
}
