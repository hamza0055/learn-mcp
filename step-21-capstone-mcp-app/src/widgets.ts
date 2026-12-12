// The widgets as MCP Apps UI resources.
//
// How a tool gets a screen (book lesson 20.3):
//   1. The RESOURCE: a ui:// address that serves one self-contained HTML
//      page, with the MCP Apps mime type (text/html;profile=mcp-app).
//   2. The TOOL points at it with _meta.ui.resourceUri (registerAppTool in
//      src/tools.ts). Its result stays normal text + structuredContent, so a
//      client WITHOUT MCP Apps still gets a useful text answer.
//   3. The host reads the resource, shows it in a sandboxed iframe, and hands
//      the tool's result to the page.
//
// The HTML files are built by `npm run build:widgets` and bundled into the
// Worker as text ("?raw" imports). They hold NO company data: data only
// arrives in tool results, which the server builds for the signed-in company.
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import stockTableHtml from "../widgets/dist/stock-table.html?raw";
import reorderFormHtml from "../widgets/dist/reorder-form.html?raw";
import poCardHtml from "../widgets/dist/po-card.html?raw";
import dashboardHtml from "../widgets/dist/dashboard.html?raw";
import { WIDGET } from "./widget-uris";

export { WIDGET };

const PAGES: { name: string; uri: string; html: string; description: string }[] = [
  { name: "Stock table", uri: WIDGET.stockTable, html: stockTableHtml, description: "Table of products with stock on hand, reorder point and status (used by list_stock)." },
  { name: "Reorder form", uri: WIDGET.reorderForm, html: reorderFormHtml, description: "Suggested reorders grouped by supplier; the user edits and creates purchase orders (used by open_reorder_form)." },
  { name: "Purchase order card", uri: WIDGET.poCard, html: poCardHtml, description: "One purchase order: lines, total, status timeline and the next action (used by the purchase-order tools)." },
  { name: "Inventory dashboard", uri: WIDGET.dashboard, html: dashboardHtml, description: "KPI cards, goods in and out by day, the most urgent items and the latest orders (used by show_inventory_dashboard)." },
];

export function registerWidgets(server: McpServer) {
  for (const page of PAGES) {
    registerAppResource(server, page.name, page.uri, { description: page.description }, async () => ({
      contents: [
        {
          uri: page.uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: page.html,
          _meta: {
            ui: {
              // Everything is inlined, so the page needs no outside site:
              // an empty CSP list = the host blocks all network access.
              csp: { connectDomains: [], resourceDomains: [] },
              prefersBorder: true,
            },
          },
        },
      ],
    }));
  }
}
