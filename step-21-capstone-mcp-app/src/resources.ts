// RESOURCES and PROMPTS (extra 3).
//
// Resources are reference data the user (or the app) attaches to a chat on
// purpose, read-only, without the model having to call a tool:
//   inventory://catalog                        the company's product catalog
//   inventory://suppliers/{supplier_id}/terms  one supplier's payment and return terms
//
// Prompts are starting points the user picks from the app's menu:
//   weekly-stock-check          the Monday routine: overview, low stock, reorder
//   review-pending-approvals    a manager's queue of orders to approve
//
// Both depend on WHO asks: every read goes through forTenant() with the
// caller's company (row-level security), a supplier id from another company
// reads as "not found", and every answer is marked cacheScope "private", so
// no shared cache can hand one company's catalog to another.
//
// Fallback: ChatGPT doesn't offer MCP prompts or let users attach resources
// today. Nothing is lost there: the same data comes from list_stock,
// list_suppliers and show_inventory_dashboard, and a user can type
// "do my weekly stock check" in plain words.
import { z } from "zod";
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { forTenant, type TenantCtx } from "./db";
import { listSuppliers } from "./inventory";
import { errorType } from "./observability";
import { UNTRUSTED_NOTE, untrusted } from "./tool-results";

const PRIVATE = { ttlMs: 0, cacheScope: "private" as const };

export function registerResources(server: McpServer, data: TenantCtx) {
  server.registerResource(
    "Product catalog",
    "inventory://catalog",
    { title: "Product catalog", description: "Every active product: SKU, name, unit, cost, reorder rule and preferred supplier.", mimeType: "text/markdown", cacheHint: PRIVATE },
    async (uri) => {
      const rows = await forTenant(data, (sql) => sql`
        SELECT p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty, s.name AS supplier
        FROM products p LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.id = p.preferred_supplier_id
        WHERE p.active ORDER BY p.sku LIMIT 500`);
      const cell = (v: unknown) => String(v ?? "").replace(/[|\r\n]+/g, " ");
      const table = ["| SKU | Name | Unit | Unit cost | Reorder at | Reorder qty | Supplier |", "| --- | --- | --- | ---: | ---: | ---: | --- |",
        ...rows.map((r) => `| ${cell(r.sku)} | ${cell(r.name)} | ${cell(r.unit)} | ${Number(r.unit_cost).toFixed(2)} | ${cell(r.reorder_point)} | ${cell(r.reorder_qty)} | ${cell(r.supplier)} |`)].join("\n");
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: `# Product catalog (${rows.length} products)\n\n${untrusted(table)}` }] };
    },
  );

  server.registerResource(
    "Supplier terms",
    new ResourceTemplate("inventory://suppliers/{supplier_id}/terms", {
      // The list shows THIS company's suppliers only (row-level security).
      // If the database can't be reached, list no supplier pages rather than
      // failing the whole resources/list (the widgets and the catalog must
      // still be listed: hosts read the widget pages from this list).
      list: async () => {
        try {
          return {
            resources: (await listSuppliers(data)).map((s) => ({
              uri: `inventory://suppliers/${s.id}/terms`,
              name: `${s.name}: terms`,
              mimeType: "text/markdown",
            })),
          };
        } catch (error) {
          console.log(JSON.stringify({ event: "supplier_terms_list_failed", org: data.orgId, errorType: errorType(error) }));
          return { resources: [] };
        }
      },
    }),
    { title: "Supplier terms", description: "One supplier's payment and return terms, lead time and contact, as the supplier wrote them.", mimeType: "text/markdown", cacheHint: PRIVATE },
    async (uri, variables) => {
      const id = z.coerce.number().int().positive().safeParse(variables.supplier_id);
      const rows = id.success
        ? await forTenant(data, (sql) => sql`SELECT name, email, phone, lead_time_days, terms FROM suppliers WHERE id = ${id.data}`)
        : [];
      // Another company's supplier id reads exactly like one that doesn't exist.
      if (!rows[0]) return { contents: [{ uri: uri.href, mimeType: "text/plain", text: "No such supplier in your company." }] };
      const s = rows[0];
      const body = `# ${String(s.name)}\n\nLead time: ${Number(s.lead_time_days)} days\nContact: ${s.email ?? ""} ${s.phone ?? ""}\n\n## Terms\n\n${String(s.terms ?? "")}`;
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: untrusted(body) }] };
    },
  );
}

export function registerPrompts(server: McpServer) {
  server.registerPrompt(
    "weekly-stock-check",
    {
      title: "Weekly stock check",
      description: "The Monday routine: an overview, what is low or out, and a reorder proposal you can approve.",
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              "Do my weekly stock check. First show the inventory dashboard for the last 7 days (show_inventory_dashboard). " +
              "Then show what is low or out of stock (list_stock with status low). Then open the reorder form (open_reorder_form) so I can review the suggested orders. " +
              "Explain in two or three sentences what needs attention first, and why. Don't create any purchase order until I press Create order or tell you to. " +
              UNTRUSTED_NOTE,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "review-pending-approvals",
    {
      title: "Review orders waiting for approval",
      description: "For managers: every purchase order waiting for your approval, one card at a time.",
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              "List the purchase orders waiting for approval (list_purchase_orders with status pending_approval). " +
              "Then show the oldest one as a card (get_purchase_order) and wait for me to decide. Never approve or reject an order unless I say so for that order number.",
          },
        },
      ],
    }),
  );
}
