# Bad tool vs good tool: `save` vs `create_note`

Both tools do the same job: save a note about a customer account in Workers KV.
The bad one is in [`src/bad-tool.ts`](src/bad-tool.ts) (not registered on the live server).
The good one is `create_note` in [`src/index.ts`](src/index.ts).

The model never reads the code. It only sees each tool's **name, description, input schema and annotations**, and then it reads what the tool returns. So that is where we compare them.

## What the model sees

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| Name | `save`: save what? | `create_note`: says the action and the thing |
| Description | none | what it does, when to use it, what it returns, and what it is *not* for ("not to change an existing one") |
| `account` / `who` | optional string, any length, no hint | required, 1 to 100 characters, with an example ("Karachi Foods") |
| `kind` / `type` | any string: "phone", "CALL", "asdf" all pass | enum: only `call`, `meeting`, `email`, `follow_up`, `other` |
| `text` / `data` | optional, no limit | required, 1 to 2000 characters, with an example |
| Annotations | none, so the host assumes the worst | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` |

## What the model gets back

| Situation | Bad: `save` | Good: `create_note` |
|---|---|---|
| Success | `"ok"`: no id, so the model can never get, list or delete that note | `"Created note note_3f9a1c2b7d4e for Karachi Foods."` plus `structuredContent` with the full note |
| Empty text | throws `Error("bad input")`: the call fails with no hint | `isError` with "text is empty. Pass what happened, for example …" |
| Wrong kind | silently saved as `"phone"`, so filtering by kind later misses it | `isError` with "kind must be one of: … Use "other" if none fits." |
| Store is down | throws: the model doesn't know if it saved | "It may or may not have been saved. Call list_notes … to check before trying again." |

## Why the good version gets called correctly more often

1. **The model can find it.** When a rep says "note that I called Ali at Karachi Foods", the model matches those words against names and descriptions. `create_note` plus "save a new note about a customer account … a call, meeting or follow-up" is an obvious match. `save` with no description competes with every other tool that might "save" something.
2. **It knows when *not* to use it.** "Not to change an existing one" stops the model using it as an edit tool.
3. **The schema fills in the blanks for it.** Required fields and examples tell the model exactly what to send. An enum turns "what kind is this?" into a choice from five words, so the data stays clean.
4. **Mistakes are caught early and explained.** A bad call fails at the schema with a message that says how to fix it, so the model fixes it on the next try instead of giving up or guessing.
5. **It can continue the conversation.** Returning the new id means the model can call `get_note` or `delete_note` next. "ok" is a dead end.
6. **The host can treat it safely.** Annotations tell Claude and ChatGPT that it writes but never deletes, so they can ask for the right level of confirmation.

**In one line:** the description is a prompt and the schema is a guardrail. The bad tool leaves the model guessing; the good one tells it what to do at every step.
