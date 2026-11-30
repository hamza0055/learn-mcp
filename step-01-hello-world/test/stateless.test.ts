import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Send one MCP tools/call request for `greet` to our Worker's /mcp endpoint
// and return the text the tool replied with.
async function callGreet(id: number, name: string): Promise<string> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // A direct call inside the test runtime has no network hop, so we set
      // the Host header ourselves; the MCP handler rejects requests without it.
      host: "localhost",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name } },
    }),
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
  return message.result.content[0].text;
}

describe("greet is stateless", () => {
  // 20 s timeout: the first run starts the Workers runtime, which can take
  // longer than Vitest's default 5 s on a slow laptop.
  it("gives each of 20 concurrent callers their own name", { timeout: 20_000 }, async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);

    // Promise.all starts all 20 requests at the same time, then waits for all.
    const replies = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    replies.forEach((reply, i) => {
      expect(reply).toBe(`Hello, ${names[i]}! 👋 Welcome to Stockroom.`);
    });
  });
});
