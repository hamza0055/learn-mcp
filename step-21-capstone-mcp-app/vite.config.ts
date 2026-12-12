// Step 18: cf builds the Worker with Vite and Cloudflare's Vite plugin. The
// plugin reads cloudflare.config.ts (the mode comes from --mode), so this
// file stays tiny. The widgets have their own Vite build
// (scripts/build-widgets.mjs, configFile: false), which this file doesn't touch.
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
});
