import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  // The machine-readable copy of the answer. `any` because each tool has its
  // own shape (set by its outputSchema) and the checks below look at fields.
  structuredContent?: any;
};

// Send one MCP tools/call request to our Worker's /mcp endpoint. Every call
// is a separate HTTP request, so it gets a brand-new McpServer: anything that
// survives from one call to the next must have come from KV, not memory.
async function callTool(id: number, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const message = await rpc(id, "tools/call", { name, arguments: args });
  return message.result as ToolResult;
}

// Send any MCP request (tools/call, resources/list, resources/read,
// prompts/get ...) and return the whole JSON-RPC reply, so a test can look
// at either `result` or `error`.
// `any` because every method has a different reply shape.
async function rpc(id: number, method: string, params: Record<string, unknown>): Promise<any> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // A direct call inside the test runtime has no network hop, so we set
      // the Host header ourselves; the MCP handler rejects requests without it.
      host: "localhost",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  expect(response.status).toBe(200);

  // The reply may come back as plain JSON or as a Server-Sent Event
  // ("data: {...}"), so read the JSON out of either shape.
  const body = await response.text();
  const json = body.startsWith("{")
    ? body
    : body
        .split("\n")
        .find((line) => line.startsWith("data: "))!
        .slice("data: ".length);
  const message = JSON.parse(json);
  expect(message.id).toBe(id);
  return message;
}

// Pull the "note_xxxxxxxxxxxx" id out of create_note's reply text.
function idFrom(result: ToolResult): string {
  const match = result.content[0].text.match(/note_[a-f0-9]{12}/);
  expect(match).not.toBeNull();
  return match![0];
}

describe("notes live in KV, not in memory", () => {
  // 20 s timeout: the first run starts the Workers runtime, which can take
  // longer than Vitest's default 5 s on a slow laptop.
  it("a note created in one request can be read and deleted in later requests", { timeout: 20_000 }, async () => {
    const created = await callTool(1, "create_note", {
      account: "Karachi Foods",
      kind: "call",
      text: "Called Ali, wants a price list on Friday",
    });
    const id = idFrom(created);

    const got = await callTool(2, "get_note", { id });
    expect(got.isError).toBeFalsy();
    expect(got.content[0].text).toContain("wants a price list on Friday");
    expect(got.structuredContent).toMatchObject({ id, account: "Karachi Foods", kind: "call" });

    const listed = await callTool(3, "list_notes", { account: "karachi" });
    expect(listed.content[0].text).toContain(id);
    expect(listed.structuredContent.notes.map((n: { id: string }) => n.id)).toContain(id);

    const deleted = await callTool(4, "delete_note", { id });
    expect(deleted.isError).toBeFalsy();
    expect(deleted.structuredContent).toEqual({ deleted: true, id });

    const gone = await callTool(5, "get_note", { id });
    expect(gone.isError).toBe(true);
  });

  it("20 concurrent create_note calls each save their own note", { timeout: 20_000 }, async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => `Account ${i + 1}`);
    const results = await Promise.all(
      accounts.map((account, i) => callTool(100 + i, "create_note", { account, kind: "other", text: `Note for ${account}` })),
    );
    const ids = results.map(idFrom);
    expect(new Set(ids).size).toBe(20); // every id is unique

    // Read each one back in its own request and check it holds its own text.
    const notes = await Promise.all(ids.map((id, i) => callTool(200 + i, "get_note", { id })));
    notes.forEach((note, i) => expect(note.content[0].text).toContain(`Note for ${accounts[i]}`));
  });
});

describe("every note is also a resource at note://{id}", () => {
  it("resources/list shows a new note and resources/read returns its text", { timeout: 20_000 }, async () => {
    const created = await callTool(400, "create_note", {
      account: "Lahore Traders",
      kind: "meeting",
      text: "Met Sana, wants 50 cartons before Eid",
    });
    const id = idFrom(created);

    // The template itself is advertised by resources/templates/list.
    const templates = await rpc(401, "resources/templates/list", {});
    expect(templates.result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toContain("note://{id}");

    const listed = await rpc(402, "resources/list", {});
    const entry = listed.result.resources.find((r: { uri: string }) => r.uri === `note://${id}`);
    expect(entry).toMatchObject({ name: id, mimeType: "text/plain" });
    expect(entry.title).toContain("Lahore Traders");

    const read = await rpc(403, "resources/read", { uri: `note://${id}` });
    expect(read.result.contents[0].uri).toBe(`note://${id}`);
    expect(read.result.contents[0].text).toContain("wants 50 cartons before Eid");

    await callTool(404, "delete_note", { id });
    const afterDelete = await rpc(405, "resources/list", {});
    expect(afterDelete.result.resources.map((r: { uri: string }) => r.uri)).not.toContain(`note://${id}`);
  });

  it("reading a missing note is a not-found error, not a crash", { timeout: 20_000 }, async () => {
    const missing = await rpc(406, "resources/read", { uri: "note://note_000000000000" });
    expect(missing.error).toBeDefined();
    expect(missing.error.message).toContain("note://note_000000000000");
  });
});

describe("the summarize_notes prompt", () => {
  it("is listed, and builds a message that points the model at the notes tools", { timeout: 20_000 }, async () => {
    const listed = await rpc(500, "prompts/list", {});
    const prompt = listed.result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt.arguments.map((a: { name: string; required?: boolean }) => [a.name, a.required ?? false])).toEqual([["tag", false]]);

    const all = await rpc(501, "prompts/get", { name: "summarize_notes", arguments: {} });
    const allText = all.result.messages[0].content.text;
    expect(allText).toContain("list_notes");
    expect(allText).toContain("note://");
    expect(allText).toContain("all notes");

    // A kind word becomes a kind filter; anything else is an account filter.
    const byKind = await rpc(502, "prompts/get", { name: "summarize_notes", arguments: { tag: "Meeting" } });
    expect(byKind.result.messages[0].content.text).toContain('kind: "meeting"');
    const byAccount = await rpc(503, "prompts/get", { name: "summarize_notes", arguments: { tag: "Karachi Foods" } });
    expect(byAccount.result.messages[0].content.text).toContain('account: "Karachi Foods"');
  });
});

describe("errors tell the model what to do next", () => {
  it("bad input comes back as isError with a hint, not a crash", { timeout: 20_000 }, async () => {
    const badId = await callTool(300, "get_note", { id: "abc" });
    expect(badId.isError).toBe(true);
    expect(badId.content[0].text).toContain("list_notes");

    const badCreate = await callTool(301, "create_note", { account: "", kind: "phone", text: "x" });
    expect(badCreate.isError).toBe(true);
    expect(badCreate.content[0].text).toContain("Karachi Foods"); // the example in the account hint
    expect(badCreate.content[0].text).toContain('Use "other" if none fits');

    const bigLimit = await callTool(302, "list_notes", { limit: 500 });
    expect(bigLimit.isError).toBe(true);
    expect(bigLimit.content[0].text).toContain("at most 50");
  });

  it("an unknown id is a recoverable not-found error", { timeout: 20_000 }, async () => {
    const missing = await callTool(303, "delete_note", { id: "note_000000000000" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("nothing was deleted");
    expect(missing.content[0].text).toContain("list_notes");
  });
});
