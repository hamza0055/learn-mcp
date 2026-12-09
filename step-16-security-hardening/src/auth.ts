// Better Auth: the sign-in server (OAuth authorization server) for this Worker.
//
// It keeps users, sessions, companies and registered clients in Cloudflare D1.
// The same options are used in two places:
//   1. createAuth(env)  -> inside the Worker, with the real D1 database
//   2. auth.config.ts   -> by the Better Auth CLI, only to generate the SQL schema
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

/**
 * The scopes (permissions) a client like Claude may ask for.
 * - openid, profile, email: standard "who is this person" scopes
 * - offline_access: lets the client get a refresh token, so the user does not
 *   have to sign in again every hour
 * - stockroom:read / stockroom:write / stockroom:admin (step 16): what this
 *   CONNECTION may do with the person's account. Listed in the protected
 *   resource metadata (scopes_supported), so clients ask for them. Which tool
 *   needs which: src/scopes.ts. The person's ROLE is still checked separately.
 */
export const SCOPES = ["openid", "profile", "email", "offline_access", "stockroom:read", "stockroom:write", "stockroom:admin"];

/**
 * Name of the token claim that carries the company (organization) id.
 * Custom claims are namespaced with a URL so they never clash with standard
 * claims like "sub" or "aud". It is only a name: nothing is fetched from it.
 */
export const ORG_CLAIM = "https://learn-mcp.dev/org_id";

/** The address of this Worker's protected MCP endpoint (the token "audience"). */
export const mcpResource = (baseURL: string) => `${baseURL}/mcp`;

type OrgApi = {
  api: {
    createOrganization: (input: { body: { name: string; slug: string; userId: string } }) => Promise<unknown>;
  };
  $context: Promise<{
    adapter: {
      findOne: <T>(query: { model: string; where: { field: string; value: string }[] }) => Promise<T | null>;
      findMany: <T>(query: { model: string; where: { field: string; value: string }[] }) => Promise<T[]>;
    };
  }>;
};

export function buildAuthOptions(opts: {
  database: BetterAuthOptions["database"];
  baseURL: string;
  secret: string;
}) {
  const { database, baseURL, secret } = opts;

  // `auth` is filled in below. The database hooks use it to call Better Auth's
  // own server API (for example to create a company) after the instance exists.
  // Typed as just the one call we need, because the full type depends on
  // these very options (a chicken-and-egg problem for TypeScript).
  let auth: OrgApi | undefined;

  const options = {
    // Public address of this Worker, e.g. https://learn-mcp-step-04.<you>.workers.dev.
    // Better Auth builds every URL it hands out (issuer, endpoints) from it.
    baseURL,
    // Signs session cookies and the signed sign-in links. Comes from a
    // Wrangler secret, never from code.
    secret,
    // The D1 binding (env.AUTH_DB). Better Auth talks SQL to it directly.
    database,

    // Users sign in with an email and a password (no Google app needed).
    // Passwords are stored hashed in the "account" table, never as plain text.
    emailAndPassword: { enabled: true, minPasswordLength: 8 },

    // The JWT plugin publishes a /token route for browser sessions, which an
    // MCP server does not need. Turning it off leaves one way to get tokens:
    // the OAuth flow at /oauth2/token.
    disabledPaths: ["/token"],

    // ---- Slow down password guessing and junk sign-ups
    // Count requests per visitor IP in D1 (not in memory: Cloudflare runs
    // many copies of the Worker, and each copy's memory is separate).
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60, // seconds
      max: 100, // requests per IP per window, for most endpoints
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60, max: 5 },
        "/oauth2/register": { window: 60, max: 10 },
      },
    },
    advanced: {
      // On Cloudflare the visitor's real IP is in CF-Connecting-IP. Without
      // this, Better Auth finds no IP and cannot rate-limit at all.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    plugins: [
      // Signs our access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so the /mcp endpoint can check a token's signature.
      // disableSettingJwtHeader: don't add a JWT to every session response.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. Better Auth's built-in roles
      // are owner, admin and member; we only use admin and member.
      // creatorRole: whoever creates a company becomes its admin (not owner).
      organization({ creatorRole: "admin" }),

      // Turns Better Auth into the OAuth server MCP clients sign in through.
      mcp({
        // The protected resource: our /mcp URL. Every token is issued FOR this
        // address (its "aud"), and /mcp rejects tokens meant for anything else.
        resource: mcpResource(baseURL),
        // Our own pages (Better Auth has no UI): see src/pages.ts.
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: SCOPES,
        // Only the grants a person signing in needs. The default also allows
        // "client_credentials" (a machine token with no user behind it),
        // which our per-user tools must never accept.
        grantTypes: ["authorization_code", "refresh_token"],

        // ---- Client registration (how Claude / ChatGPT introduce themselves)
        // Dynamic Client Registration (DCR): the client POSTs its details to
        // /api/auth/oauth2/register and gets a client_id back. MCP's spec
        // keeps it as the fallback for clients that don't use Client ID
        // Metadata Documents. "Unauthenticated" means no account is needed to
        // register: Claude has no account with us before the user signs in.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Some desktop clients register a localhost callback without saying
        // they are "native" apps. "infer" works that out from the callback URL
        // instead of rejecting them, without loosening rules for web clients.
        clientRegistrationDefaultApplicationType: "infer",

        // ---- Which company the token is for
        // After sign-in, before the consent page, Better Auth asks which
        // "reference" (here: company) this connection belongs to. We use the
        // session's active company, which src/auth.ts sets on every sign-in.
        postLogin: {
          // People in two or more companies pick one on this page while
          // connecting (src/pages.ts). The pick becomes the token's company.
          page: "/choose-company",
          // isContinuation is true when the page has sent the person back
          // (POST /oauth2/continue). We MUST say "no" then, or Better Auth
          // sends them to the page again: an endless loop.
          shouldRedirect: async ({ user, isContinuation }) => {
            if (isContinuation || !auth) return false;
            const ctx = await auth.$context;
            const memberships = await ctx.adapter.findMany<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: user.id }],
            });
            return memberships.length > 1;
          },
          consentReferenceId: async ({ session, user }) => {
            // Usually set by the session hook below. On the very first
            // sign-up the session is created before the personal company, so
            // fall back to looking the membership up.
            let orgId = session.activeOrganizationId;
            // Belt and braces: the active company must still be one of the
            // user's companies (set-active checks this too).
            if (typeof orgId === "string" && orgId && auth) {
              const ctx = await auth.$context;
              const stillMember = await ctx.adapter.findOne<{ id: string }>({
                model: "member",
                where: [
                  { field: "userId", value: user.id },
                  { field: "organizationId", value: orgId },
                ],
              });
              if (!stillMember) orgId = undefined;
            }
            if ((typeof orgId !== "string" || !orgId) && auth) {
              const ctx = await auth.$context;
              const membership = await ctx.adapter.findOne<{ organizationId: string }>({
                model: "member",
                where: [{ field: "userId", value: user.id }],
              });
              orgId = membership?.organizationId;
            }
            if (typeof orgId !== "string" || !orgId) {
              // Never issue a token without a company.
              throw new Error("No company found for this user.");
            }
            return orgId;
          },
        },

        // Put the company id into every access token as a custom claim, so
        // /mcp can read it from the VERIFIED token (never from a tool argument).
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),
      }),
    ],

    // ---- Every user belongs to a company
    databaseHooks: {
      user: {
        create: {
          // First sign-up: create the user's personal company, with the user
          // as its admin. Runs once per user, right after the user row exists.
          after: async (user) => {
            if (!auth) return;
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id, // server-side call: create it for this user
              },
            });
          },
        },
      },
      session: {
        create: {
          // Every sign-in: make the user's company the session's active
          // company, so postLogin.consentReferenceId above can read it.
          before: async (session, ctx) => {
            if (!ctx) return;
            const membership = await ctx.context.adapter.findOne<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
            });
            if (!membership) return;
            return { data: { ...session, activeOrganizationId: membership.organizationId } };
          },
        },
      },
    },
  } satisfies BetterAuthOptions;

  return {
    options,
    setAuth(instance: OrgApi) {
      auth = instance;
    },
  };
}

/** Build Better Auth for one request. Cheap: no network calls happen here. */
export function createAuth(env: Env) {
  const { options, setAuth } = buildAuthOptions({
    database: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
  });
  const auth = betterAuth(options);
  setAuth(auth);
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
