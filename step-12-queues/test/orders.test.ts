// The order tools through the real Worker: sign in like Claude, then ask
// for the tool list and send bad input. These checks never reach Neon: the
// Workers test runtime can't load the pg driver from this folder (a known
// vitest-plugin issue with CommonJS packages), so the database side is
// covered by the data matrix (test/matrix, real Neon) and by
// scripts/smoke.mjs against `wrangler dev` and the deployed Worker.
import { describe, expect, it } from "vitest";
import { callTool, connectNewUser, rpc } from "./helpers";

describe("order tools through the Worker", () => {
  it("lists the four new tools with the right annotations", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = await rpc(ali.token, 2, "tools/list", {});
    const byName = Object.fromEntries(list.result.tools.map((t: { name: string }) => [t.name, t]));
    for (const name of ["list_orders", "get_order", "get_sales_summary"]) expect(byName[name].annotations.readOnlyHint, name).toBe(true);
    expect(byName.create_order.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });

  it("bad input gets a clear, fixable error", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const r = await callTool(ali.token, 5, "list_orders", { cursor: "not-a-real-cursor" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("cursor is not valid");
  });
});
