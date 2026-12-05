// The step 08 tools through the real Worker (Workers runtime, no network):
// listed with the right annotations, no company in any input, and the checks
// that happen BEFORE the database (so they run here, where pg can't load).
// Search results and tenant isolation are proven against real Postgres in
// test/retrieval/retrieval.node.test.ts.
import { describe, expect, it } from "vitest";
import { callTool, connectNewUser, rpc } from "../helpers";

describe("search-by-meaning tools through the Worker", () => {
  it("lists the three tools with the right annotations", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const list = await rpc(ali.token, 2, "tools/list", {});
    const byName = Object.fromEntries(list.result.tools.map((t: { name: string }) => [t.name, t]));
    expect(byName.search_sales_policy.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(byName.find_products.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(byName.add_policy_document.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    // The descriptions tell the model to cite and to abstain.
    expect(byName.search_sales_policy.description).toMatch(/cite/i);
    expect(byName.search_sales_policy.description).toMatch(/abstained/);
  });

  it("a document that is too large, or has no rules, gets a clear error and nothing is stored", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const big = Array.from({ length: 61 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`).join("\n");
    const tooMany = await callTool(ali.token, 3, "add_policy_document", { document_id: "big", text: big });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0].text).toContain("the limit is 60");
    const empty = await callTool(ali.token, 4, "add_policy_document", { document_id: "empty", text: "# Only a title" });
    expect(empty.isError).toBe(true);
    expect(empty.content[0].text).toContain("no rules");
  });

  it("a bad document id is refused by the input schema", { timeout: 30_000 }, async () => {
    const ali = await connectNewUser("Ali");
    const r = await callTool(ali.token, 5, "add_policy_document", { document_id: "../Other Company", text: "1. x" });
    expect(r.isError).toBe(true);
  });
});
