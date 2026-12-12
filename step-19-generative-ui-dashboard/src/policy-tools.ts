// Tools for search by meaning (step 08):
//   search_sales_policy  (read only)   cited policy passages, or an abstain
//   find_products        (read only)   products by meaning, or by code
//   add_policy_document  (admins only) add or replace a policy document
//
// Like every data tool: no company id in any input. The company comes from
// the verified token (the tenant context), the tenant router picked its
// database, and forTenant() sets it for the transaction so row-level
// security shows only that company's passages.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type TenantCtx } from "./db";
import type { TenantContext } from "./tenant";
import { dbError, READ_ONLY, toolError, untrusted, type ToolResult } from "./tool-results";
import { confirmationFields, confirmOrAsk, type ConfirmDeps } from "./confirm";
import { testEmbedder, workersAiEmbedder, type AiRunner, type Embedder } from "./retrieval/embedder.ts";
import { DocumentTooLargeError, LIMITS, splitPolicy } from "./retrieval/split.ts";
import { findProducts, prepareDocument, searchPolicy, storeDocument, TOP_K } from "./retrieval/search.ts";

/** EMBEDDER=test selects the deterministic test embedder (tests, CI). */
export function embedderFor(env: { AI?: unknown; EMBEDDER?: string }): Embedder {
  if (env.EMBEDDER === "test") return testEmbedder();
  if (!env.AI) throw new Error("The AI binding is missing: add \"ai\": { \"binding\": \"AI\" } to cloudflare.config.ts.");
  return workersAiEmbedder(env.AI as AiRunner);
}

const ABSTAIN_MESSAGE =
  "The company's policies do not cover this question: no passage was close enough. Tell the user plainly that the policies don't cover it " +
  "and suggest they ask their manager. Do NOT answer from general knowledge and do NOT quote an unrelated rule.";

const passageSchema = z.object({
  document: z.string().describe("Document id, e.g. discounts. Cite it."),
  title: z.string(),
  line: z.number().int().describe("Line in the document. Cite it."),
  text: z.string(),
  similarity: z.number().describe("1 = same meaning; higher is closer."),
});

const productSchema = z.object({
  productId: z.number().int(),
  name: z.string(),
  sku: z.string().nullable(),
  description: z.string().nullable(),
  price: z.number(),
  similarity: z.number().nullable().describe("null when the product was found by its exact code."),
  matchedBy: z.enum(["code", "meaning"]),
});

export function registerPolicyTools(server: McpServer, ctx: TenantContext, data: TenantCtx, embedder: Embedder, confirm?: ConfirmDeps): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies",
      description:
        "Search the signed-in company's own sales policies (discounts, returns, credit terms) BY MEANING, for questions such as " +
        "'can I give 15% off to a new customer?' or 'what is our rule for opened items?'. Pass the user's question in their own words. " +
        `Returns up to ${TOP_K} passages, each with its document and line: answer ONLY from those passages and cite each one you use as ` +
        "(document, line N). If the result says abstained: true, the policies do not cover the question: say so plainly and do not guess.",
      inputSchema: z.object({
        question: z.string().trim().min(3).max(500).describe("The user's policy question, in their own words."),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        passages: z.array(passageSchema),
        message: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    async ({ question }): Promise<ToolResult> => {
      try {
        const result = await forTenant(data, (sql) => searchPolicy(sql, embedder, question));
        if (result.abstained) {
          return { content: [{ type: "text", text: ABSTAIN_MESSAGE }], structuredContent: { abstained: true, passages: [], message: ABSTAIN_MESSAGE } };
        }
        const text = result.passages.map((p) => `[${p.document}, line ${p.line}] (similarity ${p.similarity}) ${p.text}`).join("\n");
        return {
          content: [{ type: "text", text: `Policy passages (cite document and line for each one you use):\n${untrusted(text)}` }],
          structuredContent: { abstained: false, passages: result.passages },
        };
      } catch (error) {
        return dbError("searching the policies", error, ctx);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Find products in the signed-in company's catalogue by what they are FOR, in plain words ('something for keeping vaccines cold', " +
        "'lentils that cook fast'), or by a product code such as SR-TEA-950. Returns up to 5 products with code, description and price. " +
        "An empty list means nothing in the catalogue is close enough: say so instead of suggesting an unrelated product. " +
        "When you recommend a product, name it and its code from the result.",
      inputSchema: z.object({
        query: z.string().trim().min(2).max(300).describe("What the user is looking for, or a product code."),
        limit: z.number().int().min(1).max(5).default(3),
      }),
      outputSchema: z.object({ products: z.array(productSchema) }),
      annotations: READ_ONLY,
    },
    async ({ query, limit }): Promise<ToolResult> => {
      try {
        const products = await forTenant(data, (sql) => findProducts(sql, embedder, query, { limit }));
        const text = products.length
          ? untrusted(products.map((p) => `${p.name} (${p.sku ?? "no code"}), ${p.price}: ${p.description ?? ""} [${p.matchedBy === "code" ? "exact code" : `similarity ${p.similarity}`}]`).join("\n"))
          :"No product in this company's catalogue is close enough to that. Tell the user nothing matches.";
        return { content: [{ type: "text", text }], structuredContent: { products } };
      } catch (error) {
        return dbError("searching the products", error, ctx);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "ADMINS ONLY. Add a sales policy document for the signed-in company, or REPLACE the existing document with the same id " +
        "(its old rules are removed). Write one rule per line, for example '1. Unopened items can be returned within 14 days.', " +
        "with an optional first line '# Title'. Each line becomes one searchable passage that search_sales_policy can cite. " +
        `Limits: ${LIMITS.maxChars} characters, ${LIMITS.maxPassages} rules, ${LIMITS.maxPassageChars} characters per rule. ` +
        "Replacing a document that already exists asks the user to confirm by typing its id (a form, or a confirmation_token this tool " +
        "returns first). Never fill in confirm_text yourself.",
      inputSchema: z.object({
        document_id: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use lower-case letters, digits and dashes, e.g. delivery-charges.")
          .describe("Short id such as discounts, returns or delivery-charges. The same id replaces that document."),
        title: z.string().trim().min(1).max(120).optional().describe("Title; defaults to the document's '# ...' line, else the id."),
        text: z.string().min(1).max(LIMITS.maxChars + 1).describe("The whole document, one rule per line."),
        ...confirmationFields,
      }),
      // No outputSchema: a replacement first returns a confirmation request.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, reqCtx) => {
      const { document_id, title, text } = args;
      if (ctx.role !== "admin") {
        return toolError("403 Forbidden: only company admins can add or replace policy documents, and you are a member of this company. Ask one of your company's admins.");
      }
      // Size and shape first (cheap, no database): a bad document is refused
      // before anyone is asked to confirm anything.
      try {
        splitPolicy(text, title ?? document_id);
      } catch (error) {
        if (error instanceof DocumentTooLargeError) return toolError(error.message);
        throw error;
      }
      // Step 16: REPLACING a document deletes its old rules, so a person
      // confirms by typing the id. The approval is bound to the exact new
      // text and to the version being replaced: if someone else changes the
      // document in between, the approval no longer fits.
      if (!confirm) throw new Error("add_policy_document needs the confirmation service.");
      let existing: { version: number; passages: number } | undefined;
      try {
        existing = await forTenant(data, async (sql) => {
          const [row] = await sql`
            SELECT d.version, (SELECT count(*) FROM policy_passages p WHERE p.org_id = d.org_id AND p.document_id = d.document_id) AS passages
            FROM policy_documents d WHERE d.org_id = ${ctx.orgId} AND d.document_id = ${document_id}`;
          return row ? { version: Number(row.version), passages: Number(row.passages) } : undefined;
        });
      } catch (error) {
        return dbError("checking the policy document", error, ctx);
      }
      if (existing) {
        const ok = await confirmOrAsk(
          confirm,
          ctx,
          reqCtx,
          {
            tool: "add_policy_document",
            args: { document_id, title, text, replacing_version: existing.version },
            summary: `Replace policy document "${document_id}" (version ${existing.version}, ${existing.passages} rules): its old rules are deleted and the new text is saved.`,
            typeThis: document_id,
          },
          args,
        );
        if (!ok.confirmed) return ok.result;
      }
      let prepared;
      try {
        // Embed FIRST, outside the transaction: a model call can take a
        // second or two, and an open transaction holds a database connection.
        prepared = await prepareDocument(embedder, document_id, text, title ?? document_id);
        if (title) prepared.doc.title = title;
      } catch (error) {
        if (error instanceof DocumentTooLargeError) return toolError(error.message);
        console.error(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "embedding_failed" }));
        return toolError("The embeddings model could not process this document right now. Nothing was changed. Try again in a minute.");
      }
      try {
        const saved = await forTenant(data, (sql) => storeDocument(sql, ctx.orgId, prepared.doc, prepared.embedded, ctx.userId));
        const out = { document: document_id, title: prepared.doc.title, version: saved.version, passages: saved.passages };
        return {
          content: [{ type: "text", text: `Saved "${out.title}" (${document_id}) as version ${out.version} with ${out.passages} searchable rules.` }],
          structuredContent: out,
        };
      } catch (error) {
        return dbError("saving the policy document", error, ctx);
      }
    },
  );
}
