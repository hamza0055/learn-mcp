**Live MCP URL:** https://learn-mcp-step-02.hamza0055.workers.dev/mcp

# Step 02 notes: Designing good tools

Stockroom's sales reps keep account notes ("called Ali at Karachi Foods, wants a price list on Friday"). This step replaces the step 1 demo tools with four notes tools, stored in Cloudflare Workers KV.

| Tool | Input | Returns | Annotations |
| --- | --- | --- | --- |
| `list_notes` | optional `account` (text to search for), optional `kind`, `limit` 1 to 50 (default 20) | newest notes first: id, account, kind, date, preview | read only |
| `get_note` | `id` (`note_` + 12 hex characters) | the full note | read only |
| `create_note` | `account` (1 to 100 chars), `kind` (`call`, `meeting`, `email`, `follow_up`, `other`), `text` (1 to 2000 chars) | the new note, including its id | writes, not destructive, not idempotent |
| `delete_note` | `id` | `{ deleted: true, id }` | destructive, idempotent |

Every tool returns a short text summary (`content`) **and** the same answer as JSON (`structuredContent`), with an `outputSchema` describing its shape. All four set `openWorldHint: false`, because they only touch this server's own notes.

## What I learned about tool design

- **The model never reads my code.** It picks a tool only from its name, title, description and input schema, so the description is a prompt. Each description says what the tool does, what it returns and when to use a different tool (for example, `get_note`: "If you do not know the id, call list_notes first").
- **Tight schemas are guardrails.** Required fields, length limits, an enum for `kind` and a fixed id format mean a bad call fails early with a clear message.
- **Annotations tell the host about side effects.** `readOnlyHint: true` lets Claude and ChatGPT run a tool without asking. `destructiveHint: true` makes them ask the user first. They are hints for the host's UX, not security.
- **Errors should say what to do next.** Tools never throw. They return `isError: true` with a message such as "No note with id …. Call list_notes … to find the right id." If KV fails, the advice depends on the tool: reads and `delete_note` can be retried safely (idempotent), but `create_note` says to check with `list_notes` first, because retrying it blindly could save the note twice.
- **Bad vs good design:** `src/bad-tool.ts` is a deliberately bad `save` tool (not registered on the server), compared with `create_note` in [`TOOL-DESIGN-COMPARISON.md`](TOOL-DESIGN-COMPARISON.md). The worst flaw: returning just `"ok"` with no id is a dead end, because the model can't get or delete what it made.

## Why KV and not memory

Cloudflare runs many copies of the Worker in different places and may stop an idle copy at any time. A note kept in one copy's memory would be missing when the next request reaches another copy, and lost when the copy stops. Workers KV is outside every copy, so all copies see the same notes. KV is eventually consistent (a change can take up to a minute to reach other regions), which is fine for notes.

- Namespace: `learn-mcp-step-02-notes`, bound as `NOTES` in `wrangler.jsonc` (the namespace id is not a secret).
- Created with `npx wrangler kv namespace create learn-mcp-step-02-notes`.
- Keys are `note:<id>`. The value is the full note as JSON, and a small summary is stored as KV metadata so `list_notes` needs only one KV call.
- `createMcpHandler` is still created once at module level and makes a fresh `McpServer` per request. The tools reach KV through `import { env } from "cloudflare:workers"`.

## Run and test locally

```powershell
cd step-02-tool-design
npm install
npm run dev
npm test
npm run typecheck
```

`wrangler dev` and the tests use a local copy of KV, so they never touch the real notes. `npm test` has 4 tests: a note created in one request can be read, listed and deleted in later requests (so it lives in KV, not memory); 20 concurrent `create_note` calls each save their own note; bad input returns `isError` with a helpful hint; an unknown id returns a recoverable not-found error.

## Deploy

```powershell
npm run deploy
```

## Tested in Claude and ChatGPT

**claude.ai** (custom connector `Stockroom Notes`, URL above). The model picked the right tool every time:

| Prompt | Tool(s) Claude called | Screenshot |
| --- | --- | --- |
| Save a note: I called Ali at Karachi Foods today, he wants a price list on Friday. | `create_note` (kind `call`) | `claude.png` |
| What notes do I have for Karachi Foods? | `list_notes` (account filter) | `claude-list-notes.png` |
| I had a meeting with Lahore Traders yesterday, they want to see the new catalog. Note that down. | `create_note` (kind `meeting`) | `claude-create-meeting.png` |
| Delete the Lahore Traders note. | `list_notes` to find the id, then asked me to confirm because deleting can't be undone, then `delete_note` | `claude-delete-confirm.png`, `claude-delete-done.png` |
| Show me the full text of the Karachi Foods call note. | `get_note` (the id was already known from earlier in the chat) | `claude-get-note.png` |

**ChatGPT** (free account; chatgpt.com/plugins, **+**, Add custom MCP server, name `Stockroom Notes`, URL above, No authentication, Create as a plugin, Install; then `@Stockroom Notes` in a chat). The prompt "Save a note: I called Ali at Karachi Foods today, he wants a price list on Friday." saved the note through `create_note` (I checked on the live server: `note_afbc3973a950`, account Karachi Foods, kind `call`). ChatGPT's reply also showed "Contact" and "Follow-up" lines, but those are its own formatting; the tool only stores account, kind and text. Screenshot: `chatgpt.png`.

## Secrets

This step has no secrets, so there is no `.dev.vars` file. `.gitignore` keeps `.dev.vars`, `.wrangler/` and `node_modules/` out of git.
