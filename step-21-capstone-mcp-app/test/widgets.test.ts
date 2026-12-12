// Step 21: the four screens through the real Worker (Workers runtime, no database).
//   - four ui:// resources with the MCP Apps mime type, self-contained HTML
//   - each screen tool points at its widget and its description names the screen
//     (that is how the model picks the screen by intent)
//   - no tool takes a company id, and the widgets need a signed-in caller
import { describe, expect, it } from "vitest";
import { WIDGET } from "../src/widget-uris";
import { connectNewUser, postMcp, rpc } from "./helpers";

const UI = Object.values(WIDGET);

// Tool -> the screen it shows, and the words its description must use.
const SCREENS: [tool: string, uri: string, words: RegExp][] = [
  ["list_stock", WIDGET.stockTable, /STOCK TABLE/],
  ["open_reorder_form", WIDGET.reorderForm, /REORDER FORM/],
  ["create_purchase_order", WIDGET.poCard, /PURCHASE ORDER CARD/],
  ["get_purchase_order", WIDGET.poCard, /PURCHASE ORDER CARD/],
  ["approve_purchase_order", WIDGET.poCard, /PURCHASE ORDER CARD/],
  ["receive_delivery", WIDGET.poCard, /PURCHASE ORDER CARD/],
  ["show_inventory_dashboard", WIDGET.dashboard, /INVENTORY DASHBOARD/],
];

describe("MCP Apps widgets", () => {
  it("lists the four widget resources with the MCP Apps mime type", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = await rpc(ali.token, 2, "resources/list", {});
    const widgets = list.result.resources.filter((r: { uri: string }) => r.uri.startsWith("ui://"));
    expect(widgets.map((r: { uri: string }) => r.uri).sort()).toEqual([...UI].sort());
    for (const w of widgets) expect(w.mimeType).toBe("text/html;profile=mcp-app");
  });

  it("each widget is one self-contained page: scripts inlined, nothing loaded from another site", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    for (const [n, uri] of UI.entries()) {
      const read = await rpc(ali.token, 10 + n, "resources/read", { uri });
      const page = read.result.contents[0];
      expect(page.mimeType).toBe("text/html;profile=mcp-app");
      expect(page.text).toMatch(/^<!doctype html>/i);
      expect(page.text).toContain("<script type=\"module\"");
      expect(page.text).not.toMatch(/<script[^>]+src=/i); // no external script
      expect(page.text).not.toMatch(/<link[^>]+href="https?:/i); // no external stylesheet
      expect(page._meta.ui.csp).toEqual({ connectDomains: [], resourceDomains: [] });
      expect(page.text.length).toBeLessThan(600_000); // payload budget
    }
  });

  it("every screen tool points at its widget and names the screen; text-only tools have no widget", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = await rpc(ali.token, 2, "tools/list", {});
    const byName = Object.fromEntries(list.result.tools.map((t: { name: string }) => [t.name, t]));
    for (const [tool, uri, words] of SCREENS) {
      expect(byName[tool]?._meta?.ui?.resourceUri, tool).toBe(uri);
      expect(byName[tool]._meta["ui/resourceUri"], tool).toBe(uri); // the older key some hosts read
      expect(byName[tool].description, tool).toMatch(words);
    }
    for (const tool of ["get_product", "list_suppliers", "list_purchase_orders", "record_stock_movement"]) {
      expect(byName[tool]._meta?.ui?.resourceUri, tool).toBeUndefined();
    }
    expect(byName.open_reorder_form.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.show_inventory_dashboard.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("no tool takes a company or user id", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = await rpc(ali.token, 2, "tools/list", {});
    for (const t of list.result.tools as { name: string; inputSchema: unknown }[]) {
      expect(JSON.stringify(t.inputSchema), t.name).not.toMatch(/"(org_?id|company(_id)?|tenant(_id)?|user(_id)?)"\s*:/i);
    }
  });

  it("the dashboard refuses a period outside 1 to 90 days before any code runs", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const bad = await rpc(ali.token, 3, "tools/call", { name: "show_inventory_dashboard", arguments: { days: 5000 } });
    const failed = bad.error ?? (bad.result?.isError ? bad.result : null);
    expect(failed, JSON.stringify(bad)).toBeTruthy();
    expect(JSON.stringify(bad)).not.toContain("inventory database");
  });

  it("a widget can't be read without signing in", { timeout: 30_000 }, async () => {
    const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: UI[0] } });
    expect(res.status).toBe(401);
  });
});
