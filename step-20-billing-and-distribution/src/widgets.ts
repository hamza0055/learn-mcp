// The widgets as MCP Apps UI resources (step 09; step 14 adds TaskStatus).
//
// How a tool gets a screen (book lesson 20.3):
//   1. The RESOURCE: a ui:// address that serves one self-contained HTML
//      page, with the MCP Apps mime type (text/html;profile=mcp-app).
//   2. The TOOL points at it with _meta.ui.resourceUri (registerAppTool in
//      src/orders.ts). Its result stays normal text + structuredContent, so a
//      client WITHOUT MCP Apps still gets a useful text answer (lesson 20.9).
//   3. The host reads the resource, shows it in a sandboxed iframe, and hands
//      the tool's result to the page.
//
// The HTML files are built by `npm run build:widgets` (scripts/build-widgets.mjs)
// and bundled into the Worker as text by Vite ("?raw" imports, step 18).
// They hold NO company data: data only arrives in tool results, which the
// server builds for the signed-in company.
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../widgets/dist/sales-chart.html?raw";
import orderFormHtml from "../widgets/dist/order-form.html?raw";
import taskStatusHtml from "../widgets/dist/task-status.html?raw";
import dashboardHtml from "../widgets/dist/dashboard.html?raw";
import planUsageHtml from "../widgets/dist/plan-usage.html?raw";
import { WIDGET } from "./widget-uris";

export { WIDGET };

const PAGES: { name: string; uri: string; html: string; description: string }[] = [
  { name: "Orders table", uri: WIDGET.ordersTable, html: ordersTableHtml, description: "Interactive table of the company's orders (used by list_orders)." },
  { name: "Sales chart", uri: WIDGET.salesChart, html: salesChartHtml, description: "Bar chart of revenue by month, product or customer (used by get_sales_summary)." },
  { name: "Order form", uri: WIDGET.orderForm, html: orderFormHtml, description: "Form to enter and create a new order (used by open_order_form)." },
  { name: "Task status", uri: WIDGET.taskStatus, html: taskStatusHtml, description: "Progress of a sales report task, then the finished report (used by generate_sales_report and get_report_status)." },
  { name: "Sales dashboard", uri: WIDGET.dashboard, html: dashboardHtml, description: "A dashboard composed from approved panels (KPI cards, charts with optional forecast, tables, the latest report, the draft order), used by show_sales_dashboard." },
  { name: "Plan and usage", uri: WIDGET.planUsage, html: planUsageHtml, description: "The company's plan and this month's usage against its limit (used by get_my_plan). No checkout inside." },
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
