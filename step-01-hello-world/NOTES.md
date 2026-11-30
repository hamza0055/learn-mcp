**Live MCP URL:** https://learn-mcp-step-01.hamza0055.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A minimal remote MCP server on Cloudflare Workers, with no auth. It has two tools:

| Tool | Input | What it returns |
| --- | --- | --- |
| `greet` | `name` (required string, at least 1 character) | `Hello, <name>! 👋 Welcome to Stockroom.` |
| `get_time` | `timezone` (optional IANA name, such as `Asia/Karachi`) | The current date and time there. Defaults to UTC. An unknown timezone returns a tool error (`isError: true`) instead of crashing. |

## How it works

- `src/index.ts` has a factory, `createServer()`, that builds a **new** `McpServer` and registers both tools.
- `createMcpHandler(createServer, { route: "/mcp" })` is created **once**, at module level. For every request it calls the factory, so each request gets its own server and nothing about a request is kept in memory between requests (stateless).
- The Worker's `fetch` passes every request to that handler. Only `POST /mcp` is MCP. A browser `GET /mcp` returns "Method not allowed", and any other path returns 404.

Packages: `agents` 0.34.1 (for `createMcpHandler`), `@modelcontextprotocol/server` 2.4.0 (MCP SDK v2, must match `agents`), `zod` 4 for input schemas. TypeScript 7 is used only to type-check (`noEmit`); Wrangler bundles the code.

## Run locally

```powershell
cd step-01-hello-world
npm install
npm run dev
```

The server starts at `http://127.0.0.1:8787/mcp` (Wrangler picks 8788 if 8787 is busy; check the `Ready on` line).

To inspect it, in a second terminal:

```powershell
npx -y @modelcontextprotocol/inspector@2.17.0
```

In the Inspector: **Add Servers**, transport **Streamable HTTP**, URL `http://localhost:8787/mcp` (or 8788), then turn the server on and open the **Tools** tab.

## Test

```powershell
npm test
npm run typecheck
```

`npm test` runs `test/stateless.test.ts` inside the Workers runtime (`@cloudflare/vitest-plugin`, the new name of the deprecated `@cloudflare/vitest-pool-workers`). It sends 20 concurrent `tools/call` requests to `greet` with names `User1` to `User20` and checks that each reply has its own name.

What would break if one `McpServer` were created at module level and shared: I tried it, and the concurrent requests failed with HTTP 500, because one server can only serve one request connection at a time. Even without a crash, data from one request (a name now, a logged-in user later) could leak into another, and Cloudflare runs many copies of a Worker, so anything kept in memory is unreliable. Lasting data belongs in a store (KV, D1, Neon or a Durable Object).

`npm run typecheck` runs `wrangler types` (regenerates `worker-configuration.d.ts`) and then `tsc` for the server and the tests.

## Deploy

```powershell
npx wrangler login
npm run deploy
```

The first deploy on a new account asks for a `workers.dev` subdomain (mine is `hamza0055`). On a brand-new subdomain the HTTPS certificate took about five minutes before the URL answered.

## Connect clients

- **claude.ai:** Settings, Connectors, Add custom connector, name `Stockroom Hello`, URL above. Prompt: `Please greet Hamza using the greet tool.` Screenshot: `claude.png`.
- **ChatGPT** (worked on a free account): chatgpt.com/plugins, **+**, Add custom MCP server, Server URL above, No authentication, Create as a plugin, Install. In a chat, type `@`, choose Stockroom Hello, and ask it to use the `greet` tool. Screenshot: `chatgpt.png`.

## Secrets

This step has no secrets, so there is no `.dev.vars` file. `.gitignore` keeps `.dev.vars`, `.wrangler/` and `node_modules/` out of git.
