// CORS: lets web apps on other sites (claude.ai, chatgpt.com) call our
// discovery, registration, token and /mcp addresses from the browser.
//
// We allow ANY origin ("*") only on addresses that never use cookies:
// discovery documents and keys are public, and registration, token and /mcp
// work with tokens in the request, not with the browser's sign-in cookie.
// The sign-in and consent endpoints (which DO use the cookie) are not listed,
// so another site cannot drive them from a user's browser.

const CORS_PATHS = [
  /^\/\.well-known\//,
  /^\/api\/auth\/jwks$/,
  /^\/api\/auth\/oauth2\/(register|token|revoke|introspect|userinfo)$/,
  /^\/mcp$/,
];

export const isCorsPath = (pathname: string) => CORS_PATHS.some((re) => re.test(pathname));

const BASE_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version",
  "access-control-max-age": "86400",
};

/** Answer the browser's "may I?" question (the OPTIONS preflight). */
export function corsPreflight(request: Request): Response {
  const asked = request.headers.get("access-control-request-headers");
  return new Response(null, {
    status: 204,
    headers: {
      ...BASE_HEADERS,
      "access-control-allow-headers":
        asked ?? "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id, dpop",
    },
  });
}

/** Add the CORS headers to a real response. */
export function withCors(response: Response): Response {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(BASE_HEADERS)) out.headers.set(k, v);
  return out;
}
