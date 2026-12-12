// Draft order tools (step 11): build an order over several messages.
//
//   add_to_draft   WRITES the draft: add products (and set the customer)
//   view_draft     read only
//   clear_draft    WRITES: throws the draft away
//   submit_draft   WRITES: turns the draft into a real order in Neon
//
// The draft lives in the signed-in user's UserState Durable Object
// (src/user-state.ts), reached ONLY through userStateFor(ctx): the object's
// name comes from the verified company and user, never from tool input. No
// tool here takes a company, user or draft id.
//
// Write tools are rate limited by the wrapper in src/rate-limit.ts.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantCtx } from "./db";
import { createOrder } from "./orders";
import type { EventQueue } from "./events";
import type { TenantContext } from "./tenant";
import { asTable, READ_ONLY, toolError, type ToolResult } from "./tool-results";
import { confirmationFields, confirmOrAsk, type ConfirmDeps } from "./confirm";
import { DRAFT_MAX_ITEMS, DRAFT_MAX_QUANTITY, type Draft, type UserState } from "./user-state";

export const addToDraftInput = z.object({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("The customer's exact name or email. Give it once (any call); a later value replaces it."),
  items: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(120).describe("The product's exact name."),
        quantity: z.number().int().min(1).max(DRAFT_MAX_QUANTITY).describe(`Units to ADD, 1 to ${DRAFT_MAX_QUANTITY}.`),
      }),
    )
    .max(DRAFT_MAX_ITEMS)
    .default([])
    .describe("Products to add. A product already in the draft gets this quantity added to it."),
});

/** What every draft tool shows: the draft as a small table, plus structured content. */
function showDraft(draft: Draft | null, intro: string): ToolResult {
  if (!draft) return { content: [{ type: "text", text: `${intro}\nThe draft is empty.` }], structuredContent: { draft: null } };
  const rows = draft.items.map((i, n) => ({ line: n + 1, product: i.product, quantity: i.quantity }));
  const text =
    `${intro}\nCustomer: ${draft.customer ?? "(not set yet)"}. Last changed ${draft.updatedAt}. ` +
    `Unsubmitted drafts are cleared after 24 hours without changes.\n${asTable(rows)}`;
  return { content: [{ type: "text", text }], structuredContent: { draft: { customer: draft.customer, items: draft.items, updatedAt: draft.updatedAt } } };
}

export function registerDraftTools(
  server: McpServer,
  ctx: TenantContext,
  data: TenantCtx,
  state: DurableObjectStub<UserState>,
  events?: EventQueue,
  confirm?: ConfirmDeps,
): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to draft order",
      description:
        "Add products to the user's draft order, and/or set its customer. Use this when the user builds an order over several messages " +
        "(\"add 10 Cooking Oil\", \"also 5 Basmati\", \"it's for Ali Traders\"). The draft is kept between messages and conversations " +
        "for 24 hours after its last change. Nothing is ordered until submit_draft. Prices are not part of the draft.",
      inputSchema: addToDraftInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      if (!args.customer && args.items.length === 0) return toolError("Give a customer, one or more items, or both. Nothing was changed.");
      const result = await state.addToDraft({ customer: args.customer, items: args.items });
      if (!result.ok) return toolError(result.error);
      return showDraft(result.draft, "Draft updated (not ordered yet; call submit_draft when the user confirms).");
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View draft order",
      description: "Show the user's current draft order: customer and products with quantities. Use before submitting, or when the user asks what is in their draft.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => showDraft(await state.viewDraft(), "Your draft order:"),
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order",
      description:
        "Throw away the user's draft order. Only when the user asks to start over or cancel the draft. Submitted orders are not affected. " +
        "The server asks the user to confirm by typing CLEAR (a form, or a confirmation_token this tool returns first). Never fill in confirm_text yourself.",
      inputSchema: z.object(confirmationFields),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, reqCtx) => {
      const draft = await state.viewDraft();
      if (!draft) return { content: [{ type: "text", text: "There was no draft to clear." }], structuredContent: { cleared: false } };
      // Step 16: a person confirms by typing CLEAR. The approval is bound to
      // THIS draft's id, so it can't be reused on a later draft.
      if (!confirm) throw new Error("clear_draft needs the confirmation service.");
      const lines = draft.items.map((i) => `${i.quantity} x ${i.product}`).join(", ");
      const ok = await confirmOrAsk(
        confirm,
        ctx,
        reqCtx,
        { tool: "clear_draft", args: { draft: draft.draftId }, summary: `Throw away the draft order for ${draft.customer ?? "no customer yet"} (${lines || "no products"}).`, typeThis: "CLEAR" },
        args,
      );
      if (!ok.confirmed) return ok.result;
      const old = await state.clearDraft();
      return { content: [{ type: "text", text: old ? "The draft was cleared." : "There was no draft to clear." }], structuredContent: { cleared: Boolean(old) } };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit draft order",
      description:
        "Turn the user's draft order into a real sales order (same rules as create_order: today's prices are copied in). " +
        "Show the draft (view_draft) and get the user's OK before calling. The draft is cleared only after the order is saved. " +
        "Safe to retry: submitting the same draft again returns the order already made instead of a second one.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const draft = await state.viewDraft();
      if (!draft || draft.items.length === 0) return toolError("The draft is empty. Add products with add_to_draft first. Nothing was ordered.");
      if (!draft.customer) return toolError("The draft has no customer yet. Ask the user who the order is for, then call add_to_draft with customer. Nothing was ordered.");

      // 1. Save the order in Neon (one transaction; the draft id makes a retry safe).
      const result = await createOrder(data, { customer: draft.customer, items: draft.items }, { draftId: draft.draftId }, events);
      // A wrong customer or product name: the draft stays, so the user can fix it.
      if (result.isError) return { ...result, content: [{ type: "text", text: `${result.content[0].text} The draft was kept; fix it with clear_draft and add_to_draft.` }] };

      // 2. Only now, clear the draft. If this fails, the next submit finds
      //    the saved order (step 1) instead of making a second one.
      await state.finishSubmit(draft.draftId);
      console.log(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "draft_submitted" }));
      return result;
    },
  );
}
