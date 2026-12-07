// Shared helpers for what a tool sends back.
import type { Row } from "./db";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

// readOnlyHint: the tool changes nothing, so the host may run it without
// asking. openWorldHint: false: it only touches this server's own data.
export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * A mistake the model can fix (a bad cursor, an unknown product). Thrown
 * inside forTenant, it rolls the transaction back; the tool then returns its
 * message as a normal, recoverable error.
 */
export class FixableInputError extends Error {}

export function toolError(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/**
 * A database failure. We log only the Postgres error CODE (like 23505 or
 * 42501), never the message or detail: those can quote row values, and rows
 * must stay out of logs and out of what the model sees.
 */
export function dbError(action: string, error: unknown, ctx?: { orgId: string; requestId: string }): ToolResult {
  if (error instanceof FixableInputError) return toolError(error.message);
  const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : "unknown";
  // Log fields start with the company and the request (AGENTS.md: names
  // carry the company), so one company's errors can be found, and nothing
  // else about the rows is written.
  console.error(JSON.stringify({ org: ctx?.orgId ?? "unknown", requestId: ctx?.requestId ?? "unknown", event: "database_error", action, code }));
  return toolError(`The sales database could not complete this while ${action}. Nothing was changed. Try again in a few seconds.`);
}

/** A small text table for the model, plus the same rows as structured content. */
export function asTable(rows: Row[]): string {
  if (rows.length === 0) return "(no rows)";
  const cols = Object.keys(rows[0]);
  return [cols.join(" | "), ...rows.map((r) => cols.map((c) => String(r[c] ?? "")).join(" | "))].join("\n");
}
