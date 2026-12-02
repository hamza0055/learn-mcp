import "./zod-init"; // must stay the first import (see the file)
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createAuth, mcpResource } from "./auth";
import { IDENTITY_KEY, identityFrom, resolveIdentity, type Identity } from "./identity";
import { consentPage, signInPage } from "./pages";
import { corsPreflight, isCorsPath, withCors } from "./cors";

// ---------------------------------------------------------------------------
// The data: one account note, written by a Stockroom sales rep.
// ---------------------------------------------------------------------------

// The kinds of note a rep can write. An enum means the model can only pick
// one of these words, so it can never invent a kind like "phone-ish".
const NOTE_KINDS = ["call", "meeting", "email", "follow_up", "other"] as const;
type NoteKind = (typeof NOTE_KINDS)[number];

type Note = {
  id: string; // e.g. "note_3f9a1c2b7d4e"
  account: string; // the customer business, e.g. "Karachi Foods"
  kind: NoteKind;
  text: string; // what happened, e.g. "Called Ali, wants a price list on Friday"
  createdAt: string; // ISO date-time, e.g. "2026-11-30T18:50:00.000Z"
};

// Small summary kept in KV *metadata*, so list_notes can show every note
// with ONE KV call instead of opening each note separately.
type NoteSummary = Omit<Note, "text"> & { preview: string };

// Every note id looks like "note_" + 12 lowercase hex characters.
const NOTE_ID = z
  .string()
  .regex(/^note_[a-f0-9]{12}$/, 'A note id looks like "note_3f9a1c2b7d4e". Get real ids from list_notes.')
  .describe('The note id, for example "note_3f9a1c2b7d4e". Get it from list_notes or create_note.');

const ACCOUNT = z
  .string()
  .trim()
  .min(1, "account is empty. Pass the customer business name, for example \"Karachi Foods\".")
  .max(100, "account is longer than 100 characters. Pass just the business name.")
  .describe('The customer account (business) name, for example "Karachi Foods".');

// Output schemas: the shape of each tool's structuredContent. The SDK checks
// every result against them, and clients can rely on the shape.
const NOTE_OUT = z.object({
  id: z.string(),
  account: z.string(),
  kind: z.enum(NOTE_KINDS),
  text: z.string(),
  createdAt: z.string().describe("When the note was saved, as an ISO date-time in UTC."),
});
const SUMMARY_OUT = NOTE_OUT.omit({ text: true }).extend({
  preview: z.string().describe("The first 80 characters of the note's text."),
});

// Annotations for the two read tools. readOnlyHint tells the host the tool
// changes nothing, so it may run it without asking. openWorldHint: false says
// it only touches this server's own notes, not the web or outside services.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// KV keys: every note key starts with the caller's company AND user id,
//   org:<orgId>:user:<userId>:note:<noteId>
// so listing that prefix returns ONLY this user's notes, and a get or delete
// with someone else's note id simply finds nothing. The ids come from the
// verified identity (`me`), never from tool input.
const notesPrefix = (me: Identity) => `org:${me.orgId}:user:${me.userId}:note:`;
const keyFor = (me: Identity, id: string) => `${notesPrefix(me)}${id}`;
const newNoteId = () => `note_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

// Resource addresses: every note is also a resource at note://<id>, for
// example note://note_3f9a1c2b7d4e. The app or user picks one to attach.
const uriFor = (id: string) => `note://${id}`;
const NOTE_ID_PATTERN = /^note_[a-f0-9]{12}$/;

// The text a note resource holds: a short header line, then the note itself.
const noteAsText = (n: Note) => `${n.account} | ${n.kind} | ${n.createdAt}\n\n${n.text}`;

// ---------------------------------------------------------------------------
// Errors. A tool never throws: it returns isError: true with a message that
// says what went wrong AND what the model should do next, so the model can
// recover on its own instead of hitting a dead end.
// (Bad input, such as an empty account or a kind that is not in the list, is
// caught by the input schemas before our code runs. The SDK returns those as
// isError results too, using the messages written in the schemas above.)
// ---------------------------------------------------------------------------
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const notFound = (id: string, extra = "") =>
  toolError(`No note with id ${id}${extra}. Call list_notes (optionally with account) to find the right id.`);

// KV is a network service, so a call can fail now and then. We log the real
// error for ourselves, but tell the model only what it needs to act on.
function storageError(action: string, error: unknown, advice: string) {
  console.error(`notes store failed while ${action}:`, error);
  return toolError(`The notes store could not be reached while ${action}. ${advice}`);
}

// ---------------------------------------------------------------------------
// The MCP server. createMcpHandler calls this factory once for EVERY request,
// so each request gets a fresh McpServer. Nothing is kept in memory between
// requests: the notes live in KV (env.NOTES), which every copy can read.
// `env` (imported from "cloudflare:workers" above) holds the Worker's
// bindings, including NOTES.
// ---------------------------------------------------------------------------
function createServer(me: Identity): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "0.4.0" });

  // Tool 0: whoami (read only). Shows who the server thinks is calling.
  // Handy for checking sign-in; the values come from the verified token and
  // the membership table, never from the model.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show the signed-in user's id, their company (organization) id and their role in that company (admin or member). " +
        "Use this when the user asks who they are signed in as, or which company or role they have.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string().describe("The company (organization) the user chose when they connected."),
        role: z.enum(["admin", "member"]).describe("The user's current role in that company."),
      }),
      annotations: READ_ONLY,
    },
    async () => ({
      content: [{ type: "text", text: `Signed in as user ${me.userId}, company ${me.orgId}, role ${me.role}.` }],
      structuredContent: { ...me },
    }),
  );

  // Tool 1: list_notes (read only)
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved account notes, newest first. Each item has the note id, account, kind, date and a short preview of the text. " +
        "Use this to see which notes exist or to find a note's id. Optionally filter by account name or kind. " +
        "To read one note's full text, call get_note with its id.",
      inputSchema: z.object({
        account: ACCOUNT.optional().describe(
          'Only return notes whose account name contains this text (not case-sensitive), for example "karachi". Leave out to list all accounts.',
        ),
        kind: z.enum(NOTE_KINDS).optional().describe("Only return notes of this kind. Leave out for all kinds."),
        limit: z.number().int().min(1, "limit must be at least 1.").max(50, "limit can be at most 50. To see more, filter by account or kind.").default(20).describe("Maximum number of notes to return, 1 to 50. Defaults to 20."),
      }),
      outputSchema: z.object({
        notes: z.array(SUMMARY_OUT),
        shown: z.number().int().describe("How many notes are in `notes`."),
        total: z.number().int().describe("How many notes matched before `limit` cut the list."),
      }),
      annotations: READ_ONLY,
    },
    async ({ account, kind, limit }) => {
      let listed: KVNamespaceListResult<NoteSummary>;
      try {
        listed = await env.NOTES.list<NoteSummary>({ prefix: notesPrefix(me) });
      } catch (error) {
        return storageError("listing notes", error, "Nothing was changed. Try the same call again in a few seconds.");
      }
      const needle = account?.toLowerCase();
      const notes = listed.keys
        .map((key) => key.metadata)
        .filter((m): m is NoteSummary => m !== undefined && m !== null)
        .filter((m) => (needle ? m.account.toLowerCase().includes(needle) : true))
        .filter((m) => (kind ? m.kind === kind : true))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const shown = notes.slice(0, limit);

      // structuredContent: the same answer as clean JSON, for code and UIs.
      const structuredContent = { notes: shown, shown: shown.length, total: notes.length };

      if (shown.length === 0) {
        return { content: [{ type: "text", text: "No notes match. Use create_note to add one." }], structuredContent };
      }
      // content: a short text summary, for the model and for hosts that
      // ignore structuredContent.
      const lines = shown.map((n) => `- ${n.id} | ${n.account} | ${n.kind} | ${n.createdAt.slice(0, 10)} | ${n.preview}`);
      const more = notes.length > shown.length ? `\nShowing ${shown.length} of ${notes.length}. Raise limit or filter to see others.` : "";
      return {
        content: [{ type: "text", text: `${shown.length} note(s):\n${lines.join("\n")}${more}` }],
        structuredContent,
      };
    },
  );

  // Tool 2: get_note (read only)
  server.registerTool(
    "get_note",
    {
      title: "Get one account note",
      description:
        "Get the full text of one account note by its id. If you do not know the id, call list_notes first.",
      inputSchema: z.object({ id: NOTE_ID }),
      outputSchema: NOTE_OUT,
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await env.NOTES.get<Note>(keyFor(me, id), "json");
      } catch (error) {
        return storageError("reading the note", error, "Nothing was changed. Try the same call again in a few seconds.");
      }
      if (!note) return notFound(id);
      return {
        content: [{ type: "text", text: `${note.id} | ${note.account} | ${note.kind} | ${note.createdAt}\n${note.text}` }],
        structuredContent: note,
      };
    },
  );

  // Tool 3: create_note (writes data)
  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Save a new note about a customer account, for example a call, meeting or follow-up a sales rep wants to remember. " +
        "Returns the new note's id. Use this only to add a new note, not to change an existing one.",
      inputSchema: z.object({
        account: ACCOUNT,
        kind: z.enum(NOTE_KINDS, { error: `kind must be one of: ${NOTE_KINDS.join(", ")}. Use "other" if none fits.` }).describe("What the note is about: call, meeting, email, follow_up or other."),
        text: z
          .string()
          .trim()
          .min(1, "text is empty. Pass what happened, for example \"Called Ali, wants a price list on Friday\".")
          .max(2000, "text is longer than 2000 characters. Shorten it or split it into two notes.")
          .describe('The note itself, up to 2000 characters, for example "Called Ali, wants a price list on Friday".'),
      }),
      outputSchema: NOTE_OUT,
      // Adds data but never removes or overwrites any, so not destructive.
      // Not idempotent: calling it twice saves two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ account, kind, text }) => {
      const note: Note = { id: newNoteId(), account, kind, text, createdAt: new Date().toISOString() };
      const summary: NoteSummary = {
        id: note.id,
        account,
        kind,
        createdAt: note.createdAt,
        preview: text.length > 80 ? `${text.slice(0, 77)}...` : text,
      };
      // The value holds the full note; the metadata holds the small summary.
      try {
        await env.NOTES.put(keyFor(me, note.id), JSON.stringify(note), { metadata: summary });
      } catch (error) {
        // create_note is not idempotent: a blind retry could save the note twice.
        return storageError(
          "saving the note",
          error,
          `It may or may not have been saved. Call list_notes with account "${account}" to check before trying again.`,
        );
      }
      // The resource list just changed (a new note://<id> exists), so tell
      // any client that is listening. See notifyNotesChanged below.
      notifyNotesChanged();
      return { content: [{ type: "text", text: `Created note ${note.id} for ${account}.` }], structuredContent: note };
    },
  );

  // Tool 4: delete_note (destroys data)
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one account note by its id. This cannot be undone. " +
        "If you do not know the id, call list_notes first.",
      inputSchema: z.object({ id: NOTE_ID }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string().describe("The id of the note that was deleted."),
      }),
      // Removes data, so hosts should ask the user first. Idempotent: deleting
      // the same id again leaves the store the same (the note stays gone).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      try {
        const existing = await env.NOTES.get(keyFor(me, id));
        if (existing === null) return notFound(id, ", so nothing was deleted");
        await env.NOTES.delete(keyFor(me, id));
      } catch (error) {
        // delete_note is idempotent, so retrying is safe.
        return storageError("deleting the note", error, "Try the same call again in a few seconds; repeating a delete is safe.");
      }
      notifyNotesChanged(); // note://<id> is gone from the resource list
      return { content: [{ type: "text", text: `Deleted note ${id}.` }], structuredContent: { deleted: true, id } };
    },
  );

  // Tool 5: list_company_members (read only, ADMINS ONLY)
  // Shows a role check at work. The role comes from the member table on
  // this very request (see src/identity.ts), so a demoted admin loses
  // access on their next call.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company with their role (admin or member). " +
        "Only company admins may use this; for members it returns a 403 Forbidden error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string().describe("admin or member"),
            joinedAt: z.string().describe("When they joined the company, ISO date-time."),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      if (me.role !== "admin") {
        return toolError(
          "403 Forbidden: only company admins can list company members, and you are a member. " +
            "Ask an admin of your company if you need this list.",
        );
      }
      let rows: { name: string; email: string; role: string; createdAt: string | number }[];
      try {
        // Only rows for the caller's OWN company (me.orgId from the token).
        const result = await env.AUTH_DB.prepare(
          'SELECT u."name", u."email", m."role", m."createdAt" FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
            'WHERE m."organizationId" = ? ORDER BY m."createdAt"',
        )
          .bind(me.orgId)
          .all<{ name: string; email: string; role: string; createdAt: string | number }>();
        rows = result.results;
      } catch (error) {
        console.error("listing company members failed:", error);
        return toolError("The member list could not be read right now. Nothing was changed. Try again in a few seconds.");
      }
      const members = rows.map((r) => ({
        name: r.name,
        email: r.email,
        role: r.role.includes("admin") || r.role.includes("owner") ? "admin" : "member",
        joinedAt: new Date(r.createdAt).toISOString(),
      }));
      const lines = members.map((m) => `- ${m.name} <${m.email}> | ${m.role}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s) in your company:\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );

  // -------------------------------------------------------------------------
  // Resource: every note at note://{id}.
  // A tool is CALLED when the model decides to. A resource is READ when the
  // app or the user decides to attach it. Same data, different person in
  // control. One resource template covers every note, so we register it once.
  // -------------------------------------------------------------------------
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: one entry per note, built from the KV metadata
      // (one KV call, no need to open each note).
      list: async () => {
        const listed = await env.NOTES.list<NoteSummary>({ prefix: notesPrefix(me) });
        const resources = listed.keys
          .map((key) => key.metadata)
          .filter((m): m is NoteSummary => m !== undefined && m !== null)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map((m) => ({
            uri: uriFor(m.id),
            name: m.id,
            title: `${m.account} · ${m.kind} · ${m.createdAt.slice(0, 10)}`,
            description: m.preview,
            mimeType: "text/plain",
          }));
        return { resources };
      },
    }),
    {
      title: "Account note",
      description:
        "One saved account note as plain text: account, kind and date on the first line, then the note. " +
        "Attach it to give the conversation that note's full text.",
      mimeType: "text/plain",
    },
    // resources/read: return the note's text. The SDK has already matched the
    // URI against note://{id} and handed us the id.
    async (uri, { id }) => {
      const noteId = Array.isArray(id) ? id[0] : id;
      // Check the id's shape first, so a junk URI never reaches KV.
      if (!noteId || !NOTE_ID_PATTERN.test(noteId)) {
        throw new ResourceNotFoundError(uri.href, `${uri.href} is not a note address. Note URIs look like note://note_3f9a1c2b7d4e.`);
      }
      const note = await env.NOTES.get<Note>(keyFor(me, noteId), "json");
      if (!note) {
        throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}. It may have been deleted; list the resources again.`);
      }
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: noteAsText(note) }] };
    },
  );

  // -------------------------------------------------------------------------
  // Prompt: summarize_notes.
  // The USER picks a prompt (often from a "/" menu). It does no work itself:
  // it only builds a ready-made message that tells the model which tools and
  // resources to use. Prompt arguments are always strings.
  // -------------------------------------------------------------------------
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "A weekly summary of your account notes, grouped by account, with open follow-ups. " +
        "Optionally pass a tag: an account name (for example \"Karachi Foods\") or a note kind (call, meeting, email, follow_up, other).",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .max(100, "tag is longer than 100 characters. Pass one account name or one kind.")
          .optional()
          .describe('Optional filter: an account name such as "Karachi Foods", or a kind such as "meeting". Leave empty for all notes.'),
      }),
    },
    ({ tag }) => {
      // Our notes have no separate tag field, so a tag means a kind if it is
      // one of the kind words, otherwise part of an account name.
      const filter = !tag
        ? "Look at all notes."
        : (NOTE_KINDS as readonly string[]).includes(tag.toLowerCase())
          ? `Only look at notes of kind "${tag.toLowerCase()}" (call list_notes with kind: "${tag.toLowerCase()}").`
          : `Only look at notes whose account matches "${tag}" (call list_notes with account: "${tag}").`;
      return {
        description: tag ? `Summary of notes for "${tag}"` : "Summary of all notes",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "Please summarize my account notes from the last 7 days.",
                filter,
                "Steps:",
                "1. Call list_notes (limit 50) to see which notes exist. Keep only notes whose date is within the last 7 days.",
                "2. For each of those notes, read the full text: call get_note with its id, or read the resource note://<id> if it is already attached.",
                "3. Write the summary grouped by account. For each account give one or two lines on what happened, then a bullet list of open follow-ups (who, what, by when).",
                "4. End with the total number of notes you used. If there are no notes in the last 7 days, say so and stop.",
                "Only use what the notes say. Do not invent details, and do not create or delete any notes.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}

// The handler is created ONCE, when the Worker starts. It holds no notes and
// no data about any request; it only knows how to call the factory.
//
// The factory receives the request's authInfo, which our /mcp guard (below)
// fills in ONLY after the token is verified. No identity -> no server.
const handler = createMcpHandler(
  ({ authInfo }) => {
    const me = identityFrom(authInfo?.extra);
    if (!me) throw new Error("MCP request reached the server without a verified identity.");
    return createServer(me);
  },
  { route: "/mcp" },
);

// Tell clients that the list of note resources changed.
// handler.notify sends notifications/resources/list_changed to every client
// that has an open subscriptions/listen stream ON THIS SAME HANDLER, which
// means in this same Worker copy (isolate). Cloudflare runs many copies, and
// a create_note call may land on a different copy from a client's listen
// stream, so that client may miss it. That is fine here: the notification is
// only a hint ("list again when you like"), and the real data is always in
// KV, so the next resources/list is correct no matter which copy answers.
function notifyNotesChanged() {
  handler.notify.resourcesChanged();
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    // Web apps such as claude.ai and chatgpt.com call some of these addresses
    // straight from the browser, so they need CORS headers (see cors.ts).
    if (isCorsPath(pathname)) {
      if (request.method === "OPTIONS") return corsPreflight(request);
      return withCors(await route(request, env, pathname));
    }
    return route(request, env, pathname);
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, pathname: string): Promise<Response> {
  // Sign-in server (Better Auth): its API under /api/auth, plus the
  // discovery documents clients read first:
  //   /.well-known/oauth-protected-resource[/mcp]   -> "who protects /mcp?"
  //   /.well-known/oauth-authorization-server[...]  -> "where do I sign in?"
  //   /.well-known/openid-configuration[...]        -> same, OpenID flavour
  if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
    // Our issuer is <base>/api/auth, so the spec's address for its metadata
    // is /.well-known/oauth-authorization-server/api/auth. Some clients only
    // try the bare /.well-known/oauth-authorization-server, so we answer
    // that too with the same document.
    if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration") {
      const url = new URL(request.url);
      url.pathname = `${pathname}/api/auth`;
      request = new Request(url, request);
    }
    return createAuth(env).handler(request);
  }

  // The two pages a person sees while connecting (see src/pages.ts).
  if (request.method === "GET" && pathname === "/sign-in") return signInPage();
  if (request.method === "GET" && pathname === "/consent") return consentPage();

  // The MCP server, behind the guard.
  if (pathname === "/mcp") return protectedMcp(request, env);

  return new Response("Not Found", { status: 404 });
}

// ---------------------------------------------------------------------------
// The guard on /mcp.
// requireMcpAuth (from Better Auth) checks the "Authorization: Bearer <token>"
// header: signature (against our JWKS), issuer, audience (must be OUR /mcp)
// and expiry. With no token or a bad one it answers 401 with a
// WWW-Authenticate header that points at
// /.well-known/oauth-protected-resource/mcp, which is how Claude and ChatGPT
// discover where to sign in. Only a valid token reaches our callback.
// ---------------------------------------------------------------------------
async function protectedMcp(request: Request, env: Env): Promise<Response> {
  const auth = createAuth(env);
  const guarded = requireMcpAuth(
    auth,
    async (req, claims) => {
      const me = await resolveIdentity(env.AUTH_DB, claims);
      if (!me) {
        // Valid token, but the company claim is missing or the user is no
        // longer a member of that company (removed after connecting).
        return Response.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32001, message: "Forbidden: you are not a member of this company any more. Reconnect to choose a company you belong to." },
          },
          { status: 403 },
        );
      }
      const token = req.headers.get("authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return handler.fetch(req, {
        authInfo: {
          token,
          clientId: String(claims.azp ?? claims.client_id ?? ""),
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(mcpResource(env.BETTER_AUTH_URL)),
          extra: { [IDENTITY_KEY]: me },
        },
      });
    },
    { resource: mcpResource(env.BETTER_AUTH_URL), issuer: `${env.BETTER_AUTH_URL}/api/auth` },
  );
  return guarded(request);
}
