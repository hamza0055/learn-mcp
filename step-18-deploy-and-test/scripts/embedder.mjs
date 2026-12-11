// The embedder the Node.js scripts use (npm run embed, npm run eval:retrieval).
//
//   --embedder test     the deterministic test embedder (no network). CI uses it.
//   (default)           bge-m3 on Workers AI, called from this machine:
//     * with an API token, if WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are
//       set (in the environment or in the git-ignored file .workers-ai.local).
//       The name is NOT CLOUDFLARE_API_TOKEN on purpose: Wrangler would pick
//       that one up and use it for deploys too.
//     * otherwise through Wrangler with your `wrangler login`
//       (scripts/ai-only.wrangler.jsonc), so no token file is needed at all.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { testEmbedder, workersAiEmbedder, BGE_M3 } from "../src/retrieval/embedder.ts";

const tokenFile = new URL("../.workers-ai.local", import.meta.url);

function local(name) {
  if (process.env[name]) return process.env[name];
  if (!existsSync(tokenFile)) return undefined;
  const line = readFileSync(tokenFile, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
  return line?.slice(name.length + 1).trim();
}

/** Returns { embedder, close } */
export async function scriptEmbedder(argv = process.argv) {
  const i = argv.indexOf("--embedder");
  const kind = i >= 0 ? argv[i + 1] : "workers-ai";
  if (kind === "test") return { embedder: testEmbedder(), close: async () => {} };
  if (kind !== "workers-ai") throw new Error(`Unknown embedder "${kind}". Use test or workers-ai.`);

  const token = local("WORKERS_AI_API_TOKEN");
  const account = local("CLOUDFLARE_ACCOUNT_ID");
  if (token && account) {
    const runner = {
      async run(model, input) {
        const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        const body = await res.json();
        if (!res.ok || !body.success) throw new Error(`Workers AI answered ${res.status}: ${JSON.stringify(body.errors ?? body).slice(0, 300)}`);
        return body.result;
      },
    };
    console.log(`Embedder: ${BGE_M3} (Workers AI, API token)`);
    return { embedder: workersAiEmbedder(runner), close: async () => {} };
  }

  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy({ configPath: fileURLToPath(new URL("./ai-only.wrangler.jsonc", import.meta.url)), remoteBindings: true });
  console.log(`Embedder: ${BGE_M3} (Workers AI, through your wrangler login)`);
  return { embedder: workersAiEmbedder(proxy.env.AI), close: () => proxy.dispose() };
}
