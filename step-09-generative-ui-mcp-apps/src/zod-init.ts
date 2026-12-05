// Bundling workaround, imported FIRST by src/index.ts.
//
// Better Auth loads part of its code with a dynamic import(), so the bundler
// (esbuild, inside Wrangler) wraps zod in a "run me later" function. The MCP
// SDK imports zod through "zod/v4" and its top-level schemas then run before
// zod has started, failing with "ZodLazy is not a constructor". Touching zod
// here, before anything else loads, starts it early enough for everyone.
import { z } from "zod";

export const zodReady = typeof z.lazy === "function";
