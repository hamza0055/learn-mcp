// Types for scripts/sample-data.mjs, so the Node.js tests can import it.
export const PROFILES: Record<string, unknown>;
export function loadProfile(
  query: (text: string, values: unknown[]) => Promise<Record<string, unknown>[]>,
  orgId: string,
  profileName: "hardware" | "grocery",
  userId?: string,
): Promise<{ skipped?: boolean }>;
