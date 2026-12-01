# Step 03 notes: resources and prompts

**Live MCP URL:** https://learn-mcp-step-03.hamza0055.workers.dev/mcp

## What this step adds

The step 02 notes server (four tools on Workers KV) now offers the same notes in all three MCP ways:

| Primitive | What I added | Who picks it |
| --- | --- | --- |
| Tools | `list_notes`, `get_note`, `create_note`, `delete_note` (unchanged from step 02) | The **model** |
| Resource | Every note at `note://{id}` (one resource template), listed by `resources/list`, read by `resources/read` | The **app or user** (attach a note) |
| Prompt | `summarize_notes`, with an optional `tag` argument | The **user** (from a menu) |

When `create_note` or `delete_note` runs, the server sends `notifications/resources/list_changed` through `handler.notify.resourcesChanged()`. It only reaches clients that have an open `subscriptions/listen` stream on the same Worker copy, and that is fine, because it is only a hint: the notes live in KV, so the next `resources/list` is always correct.

## The summarize_notes prompt

- `tag` is optional. Our notes have no tag field, so the prompt treats a tag as a note **kind** if it is one of `call`, `meeting`, `email`, `follow_up` or `other`, and as part of an **account name** otherwise.
- The prompt does no work itself. It only builds one user message that tells the model to call `list_notes`, read each note with `get_note` (or the attached `note://<id>` resource), keep the last 7 days, and write a summary grouped by account with open follow-ups. It also tells the model not to invent details and not to create or delete notes.

## Why MCP prompts are rarely used today

- **The user has to find and pick them.** A prompt only runs when a person opens a menu (often `/`) and chooses it. Most people never open that menu, so the prompt sits unused.
- **Clients show them differently, or not at all.** Some clients show prompts as slash commands, some hide them in a menu, and some do not show MCP prompts at all (I will record what Claude and ChatGPT show when I test in prompt 6). A feature that only works in some clients is hard to rely on.
- **A prompt is only a message.** It cannot carry extra files or step-by-step know-how beyond the text it returns, and the model cannot decide on its own to use it.
- Prompts are still in the MCP spec and not deprecated, but the MCP maintainers say they have mostly fallen out of use. Servers now ship reusable procedures as **skills**.

## How a skill served over MCP (step 10) is different

| | MCP prompt (this step) | Skill over MCP (step 10) |
| --- | --- | --- |
| **Who picks it** | The **user**, from a menu | The **model**, when the task needs it (the client may ask the user to approve the skill first) |
| **When it loads** | Only when the user chooses it; its whole message goes into the chat right away | The model first sees only a short name and description; the full instructions (and any extra files, read with `resources/read` from `skill://` resources) load only when needed. This is called *progressive disclosure*, so it saves context |
| **What it holds** | One message template with string arguments | Instructions plus optional files (examples, checklists, templates) |
| **Across clients** | Depends on each client having a prompts menu | Works wherever the client supports the skills extension, without the user having to remember a command; and it is built on resources, which more clients already support |

**In one line:** a prompt is a button the user must remember to press; a skill is know-how the model picks up by itself when the job calls for it.

## Testing in the clients

**claude.ai (connector "Stockroom Notes 03"), 1 Dec 2026: works.**

- **Resource** (`claude.png`): in a new chat, the **+** menu → Stockroom Notes 03 lists each note by its title. Picking one attached `note_afbc3973a950` to the message like a file. Claude showed "Read" on it and answered from the note's text (Ali wants a price list by Friday).
- **Prompt** (`claude-prompt.png`): the same **+** menu also lists **Summarize my notes**. With tag `Karachi Foods`, claude.ai attached the prompt's message (shown as `summarize_notes_text`), then Claude used the Stockroom Notes 03 tools and wrote a 7-day summary grouped by account, with the follow-up and "Notes used: 2". It even noticed that the two notes look like the same call logged twice, and it did not change any note, as the prompt asked.

**ChatGPT (custom MCP app "Stockroom Notes 03"), 1 Dec 2026: tools work, resources and prompts are not shown.**

- `chatgpt-menu.png`: ChatGPT's **+** menu lists only the app itself (Stockroom Notes 03). There is no picker for its resources (notes) or its prompt (Summarize my notes), so today a ChatGPT user cannot attach a `note://` resource or run `summarize_notes` by hand.
- `chatgpt.png`: after picking the app and asking "Summarize my Karachi Foods notes from the last 7 days, with open follow-ups", ChatGPT called the notes **tools** and wrote a correct summary (2 notes found, follow-up: price list to Ali by Friday 4 Dec). It added a few steps of its own (such as "prepare updated carton price list") that are not in the notes.
- This is why the server keeps `list_notes` and `get_note` as tools as well as the `note://` resource: the same data still reaches the user in clients that only use tools.

**MCP Inspector (for any client that does not show resources or prompts):** run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, paste the live `/mcp` URL and connect. The **Resources** tab lists the `note://{id}` template and every note (click one to see `resources/read`), and the **Prompts** tab lists `summarize_notes` (fill in `tag` and click **Get prompt** to see the message it builds). I also checked the live server directly: `resources/list` returned both Karachi Foods notes and `prompts/list` returned `summarize_notes` with its optional `tag` argument.

## Review: tool, resource or prompt?

The test I used for every feature: **who should decide when it is used, and does it change anything?**

| Feature | Is a | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model needs it to find note ids, and it takes parameters the model chooses (`account`, `kind`, `limit`). `resources/list` also lists notes, but it has no filters and the model cannot call it on its own. |
| `get_note` | Tool | The model must be able to read a note by itself in the middle of a task (for example inside `summarize_notes`). Read-only, so it is marked `readOnlyHint: true`. |
| `create_note` | Tool | It changes data (side effect). Only tools may do that; resources and prompts are read-only by design. |
| `delete_note` | Tool | It destroys data, so it is a tool with `destructiveHint: true`, which makes the host ask the user first. |
| `note://{id}` | Resource (template) | A note is reference data with a fixed address that the **user** attaches on purpose ("use this note"). Reading it changes nothing, and one template covers every note. |
| `summarize_notes` | Prompt | A task managers repeat every week, started by a **person** from a menu. It holds no data and does no work; it only tells the model which tools and resources to use. |

**Why the same data is both a tool (`get_note`) and a resource (`note://{id}`):** they are for different people. The resource gives the user control (attach a note), and the tool gives the model control (read a note when the task needs it). Keeping both also works in clients that show only tools.

## Suggestions: what could move

1. **`summarize_notes` → a skill in step 10.** It is a reusable procedure, and a skill is now the better way to ship one: the model loads it when needed, in any client that supports skills, instead of waiting for a user to find it in a menu. Keep the prompt for this step, since the step is about learning prompts.
2. **Link the resource from the tools (small extra, not done yet).** `create_note` and `get_note` could also return a `resource_link` to `note://<id>`, so a client can offer "attach this note" straight from a tool result.
3. **Nothing should move away from tools.** `create_note` and `delete_note` change data, so they must stay tools. `list_notes` and `get_note` must stay tools too, because a resource is never called by the model on its own, and some clients do not show resources at all.
4. **A possible new resource:** a small fixed resource such as `notes://kinds` (the list of note kinds and what each means) would be good reference data for the user to attach. It is not needed now, because the kinds already appear in the tool schemas.
