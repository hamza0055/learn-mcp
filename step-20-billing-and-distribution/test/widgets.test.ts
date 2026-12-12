// Step 09: the widgets through the real Worker (Workers runtime, no database).
//   - four ui:// resources (step 14 added task-status) with the MCP Apps mime type, self-contained HTML
//   - list_orders, get_sales_summary and open_order_form point at them
//   - no tool takes a company id, and the widgets need a signed-in caller
import { describe, expect, it } from "vitest";
import { connectNewUser, postMcp, rpc } from "./helpers";

// Step 14 adds the fourth: task-status (generate_sales_report, get_report_status).
// Step 19 adds the fifth: dashboard (show_sales_dashboard).
// Step 20 adds the sixth: plan-usage (get_my_plan).
const UI = ["ui://stockroom/orders-table.html", "ui://stockroom/sales-chart.html", "ui://stockroom/order-form.html", "ui://stockroom/task-status.html", "ui://stockroom/dashboard.html", "ui://stockroom/plan-usage.html"];

describe("MCP Apps widgets", () => {
  it("lists the six widget resources with the MCP Apps mime type", { timeout: 30_000 }, async () => {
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

  it("the three tools point at their widget, and none takes a company id", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = await rpc(ali.token, 2, "tools/list", {});
    const byName = Object.fromEntries(list.result.tools.map((t: { name: string }) => [t.name, t]));
    expect(byName.list_orders._meta.ui.resourceUri).toBe(UI[0]);
    expect(byName.get_sales_summary._meta.ui.resourceUri).toBe(UI[1]);
    expect(byName.open_order_form._meta.ui.resourceUri).toBe(UI[2]);
    // The older key some hosts still read, set by registerAppTool.
    expect(byName.list_orders._meta["ui/resourceUri"]).toBe(UI[0]);
    // The descriptions name the screen, so the model can pick it.
    expect(byName.list_orders.description).toMatch(/ORDERS TABLE/);
    expect(byName.get_sales_summary.description).toMatch(/SALES CHART/);
    expect(byName.open_order_form.description).toMatch(/ORDER FORM/);
    expect(byName.open_order_form.annotations).toMatchObject({ readOnlyHint: true });
    for (const name of ["list_orders", "get_sales_summary", "open_order_form"]) {
      const props = Object.keys(byName[name].inputSchema.properties ?? {});
      expect(props.some((p) => /org|company|tenant|user/i.test(p)), `${name}: ${props}`).toBe(false);
    }
  });

  it("step 19: show_sales_dashboard points at the dashboard, reads only, and refuses a layout outside the approved parts", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = await rpc(ali.token, 2, "tools/list", {});
    const tool = list.result.tools.find((t: { name: string }) => t.name === "show_sales_dashboard");
    expect(tool._meta.ui.resourceUri).toBe(UI[4]);
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool.description).toMatch(/SALES DASHBOARD/);
    const props = JSON.stringify(tool.inputSchema);
    expect(props).not.toMatch(/"(org_?id|company(_id)?|tenant(_id)?|user(_id)?)"\s*:/i);
    // A made-up widget type (raw HTML) is refused by the schema before any code runs.
    const bad = await rpc(ali.token, 3, "tools/call", { name: "show_sales_dashboard", arguments: { panels: [{ widget: "html", html: "<script>alert(1)</script>" }] } });
    const failed = bad.error ?? (bad.result?.isError ? bad.result : null);
    expect(failed, JSON.stringify(bad)).toBeTruthy();
  });

  it("a widget can't be read without signing in", { timeout: 30_000 }, async () => {
    const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: UI[0] } });
    expect(res.status).toBe(401);
  });
});
