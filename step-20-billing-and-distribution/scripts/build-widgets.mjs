// Builds every widget in widgets/ into ONE self-contained HTML file:
//   widgets/orders-table/  ->  widgets/dist/orders-table.html
//   widgets/sales-chart/   ->  widgets/dist/sales-chart.html
//   widgets/order-form/    ->  widgets/dist/order-form.html
//   widgets/task-status/   ->  widgets/dist/task-status.html   (step 14)
//   widgets/dashboard/     ->  widgets/dist/dashboard.html     (step 19)
//   widgets/plan-usage/    ->  widgets/dist/plan-usage.html    (step 20)
//
// Why one file each: the host shows a widget in a sandboxed iframe whose
// Content-Security-Policy blocks scripts from other sites. So React, the
// ext-apps library and our code are all inlined into the HTML
// (vite-plugin-singlefile). The Worker imports these files as text
// (src/widgets.ts) and serves them as ui:// resources.
//
// Run by `npm run build:widgets`, and before dev, test, typecheck and deploy.
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";
import { copyFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

export const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status", "dashboard", "plan-usage"];

const root = path.resolve(import.meta.dirname, "..", "widgets");
const dist = path.join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

for (const name of WIDGETS) {
  const outDir = path.join(dist, `.${name}`);
  await build({
    configFile: false,
    logLevel: "warn",
    root: path.join(root, name),
    plugins: [react(), viteSingleFile()],
    build: { outDir, emptyOutDir: true },
  });
  const file = path.join(dist, `${name}.html`);
  copyFileSync(path.join(outDir, "index.html"), file);
  rmSync(outDir, { recursive: true, force: true });
  // Payload budget: the whole widget is sent to the host once per
  // conversation. Keep an eye on it.
  console.log(`built ${path.relative(process.cwd(), file)}  ${(statSync(file).size / 1024).toFixed(0)} KB`);
}
