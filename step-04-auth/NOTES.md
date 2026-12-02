# Step 04 notes: sign-in with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.hamza0055.workers.dev/mcp

**Project defence video:** _link to be added after recording_

## What this step adds

The notes server from steps 2 and 3, now behind sign-in. Every user belongs to a company (a tenant) with a role, and each user sees only their own notes.

| Piece | Where | What it does |
| --- | --- | --- |
| Better Auth (OAuth server) | `src/auth.ts` | Email + password sign-in, the OAuth flow Claude and ChatGPT use, signed access tokens (JWT plugin), companies and roles (organization plugin) |
| D1 database `learn-mcp-step-04-auth` | `migrations/` | Sign-in data only: users, sessions, companies, members, OAuth clients and tokens, rate-limit counters |
| Sign-in and consent pages | `src/pages.ts` | `/sign-in` (sign in or create an account) and `/consent` (Allow or Deny). Better Auth has no screens of its own |
| Guard on `/mcp` | `src/index.ts` (`protectedMcp`) | No token or a bad token gets `401` with a link to the discovery document. A valid token reaches the tools |
| Identity | `src/identity.ts` | User id from the token's `sub`, company id from our signed company claim, role looked up in the `member` table on every request |
| CORS | `src/cors.ts` | Lets claude.ai and chatgpt.com call discovery, registration, token and `/mcp` from the browser. Not the cookie-based sign-in endpoints |
| Tools | `src/index.ts` | `whoami` (new), `list_notes`, `get_note`, `create_note`, `delete_note` (now per user), `list_company_members` (new, admin only) |

Notes stay in Workers KV. Every key is `org:<orgId>:user:<userId>:note:<noteId>`.

## How signing in works

1. Claude or ChatGPT calls `/mcp` without a token and gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. That document names our auth server (`<base>/api/auth`). Its metadata is at `/.well-known/oauth-authorization-server/api/auth` (also answered at the bare `/.well-known/oauth-authorization-server`).
3. The client registers itself at `/api/auth/oauth2/register` and sends the user to `/api/auth/oauth2/authorize` (with PKCE).
4. The user signs in or creates an account on `/sign-in`, then presses **Allow** on `/consent`.
5. The client swaps the code for an access token. The token is issued only for our `/mcp` (its audience) and carries the user id and the company id.
6. Every `/mcp` call sends the token. The guard checks its signature, issuer, audience and expiry, then looks up the user's role.

## Companies and roles

- On a user's first sign-up, a hook creates a personal company and makes them its `admin` (`creatorRole: "admin"`).
- When they connect, that company goes into the token (`postLogin.consentReferenceId` + `customAccessTokenClaims`).
- The **company** comes only from the verified token. No tool takes a user or company id as input.
- The **role** is NOT in the token. It is read from D1 on every request, so a demotion or removal takes effect on the very next call, even with an old token. A removed user gets `403`.

## Client registration: CIMD or DCR

- **Client ID Metadata Documents (CIMD)** are what the 2026-07-28 spec prefers, and Better Auth supports them through `@better-auth/cimd`. On Cloudflare Workers, though, the plugin needs a network transport that resolves DNS once, rejects private addresses, pins the address and refuses redirects. Workers' `fetch` can't give those guarantees, and Better Auth only ships such a transport for Node.js. So CIMD is **off** for now, and the server does not advertise `client_id_metadata_document_supported`.
- **Dynamic Client Registration (DCR)** is **on** as the fallback the spec still allows (`allowDynamicClientRegistration` + `allowUnauthenticatedClientRegistration`, `clientRegistrationDefaultApplicationType: "infer"`).
- **Claude** supports both. It picks CIMD only when the server advertises it, so with this server it uses **DCR**. **ChatGPT** also registers with **DCR**. Both signed in successfully (screenshots below).

## Security review (prompt 8)

Checked on the live server:

- **Tokens:** signature, issuer, audience and expiry are checked by `requireMcpAuth`. Tests prove that the ID token, the refresh token and a token with one changed character are all refused with `401`.
- **Redirect URIs:** registration rejects `http://` on non-local hosts and `javascript:` URIs. An authorize request with an unregistered redirect URI goes to our error page, never to that URI. PKCE is required.
- **Grants:** only `authorization_code` and `refresh_token`. The machine-only `client_credentials` grant is turned off, because every token must belong to a person.
- **Origin check:** a sign-in posted from another site gets `403 Invalid origin`.
- **CORS:** `Access-Control-Allow-Origin: *` only on addresses that never use the sign-in cookie. Sign-in and consent have no CORS.
- **Secrets:** `BETTER_AUTH_SECRET` is a Wrangler secret (random, 32 bytes). `.dev.vars` is git-ignored and only `.dev.vars.example` is committed. The secret in `vitest.config.ts` and the placeholder in `auth.config.ts` are test/CLI-only values, never used by the live Worker.
- **Pages:** `X-Frame-Options: DENY` and `frame-ancestors 'none'`, so another site can't frame the sign-in or consent page. The client's name is shown as plain text.

Fixed during the review:

1. **Rate limiting.** Better Auth's default limiter kept counts in memory (each Worker copy has its own) and could not find the visitor's IP on Cloudflare. Now counts are stored in D1 (`migrations/0002_rate_limit.sql`), the IP comes from `CF-Connecting-IP`, and sign-in and sign-up allow 5 attempts per minute per IP. The 6th gets `429` (tested, and checked live).
2. **Look-alike apps.** Any app can register with any name, even "Claude". The consent page now also shows the site you will be sent back to (from the signed `redirect_uri`), which an app cannot fake.

Known and accepted for now:

- No email verification yet (it needs an email service).
- Registration is open to anyone, as MCP's DCR expects. CIMD (above) is the better long-term answer.

## Tests

`npm test` runs 17 tests in the Workers runtime. `test/helpers.ts` signs a user in through the real OAuth flow, exactly like Claude does.

- `/mcp` without a token or with a made-up token → `401` with the discovery link
- ID token, refresh token and an edited token are refused
- `whoami` returns the token's user and company and the role from the database
- Another user can't list, read or delete my note, even with its exact id
- The KV key starts with `org:<orgId>:user:<userId>`
- An admin sees their own company's members. A demoted member gets `403 Forbidden` from `list_company_members`
- A user removed from the company gets `403` on their next call
- The 6th sign-in attempt in a minute gets `429`
- The step 2 and 3 tests (notes in KV, resources, the prompt, errors), now run as a signed-in user

## Testing in Claude and ChatGPT

| Client | Result | Screenshots |
| --- | --- | --- |
| claude.ai | Connected through our sign-in and consent pages. `whoami` showed my user, company and role `admin`. `create_note` saved a Karachi Foods call note. `list_company_members` listed only me | `claude.png`, `claude-consent.png`, `claude-connected.png`, `claude-note.png`, `claude-members.png` (email hidden) |
| ChatGPT | Connected with OAuth, signed in with the same account. `whoami` showed the same user and company ids, and `list_notes` showed only my one step 04 note | `chatgpt.png`, `chatgpt-consent.png` |

Two problems I hit while testing:

- **"Failed to fetch" in claude.ai.** The browser blocked calls from claude.ai to our discovery and registration addresses because the server sent no CORS headers. Fixed with `src/cors.ts`.
- **ChatGPT first listed 3 notes.** Two of them were from the step 2/3 server (old keys `note:<id>`), because my old Step 03 app was still turned on in that chat. With only the Step 04 app selected, it showed just my 1 note. Step 04 itself can never return those old notes, because it only lists my own `org:...:user:...` prefix.

## Build problem worth remembering

After adding Better Auth, the Worker crashed at start with `ZodLazy is not a constructor`. Better Auth loads some of its code with a dynamic `import()`, so the bundler (esbuild in Wrangler) wraps zod in a "start later" function, but the MCP SDK uses zod at the top level before that happens. `src/zod-init.ts`, imported first in `src/index.ts`, starts zod early. It must stay the first import.

## Enterprise sign-in (not built in this step)

- **SSO** (`@better-auth/sso`): a company's staff sign in with their company's identity provider (Okta, Entra ID) on our sign-in page. It proves who they are; our server still decides what they may do. Optional prompt 9, not done yet.
- **Enterprise-Managed Authorization**: the company's identity provider gives the AI app a pass (an ID-JAG) and our auth server would trade it for our own token, so no one clicks a consent screen. To accept one, the server must check it against the identity provider's published keys, issuer, audience and expiry, map its subject (and email, for existing accounts) to a user and company, and then issue our own token.
