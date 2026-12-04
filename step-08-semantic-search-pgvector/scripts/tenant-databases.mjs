// The list of tenant databases (db/tenant-databases.json), and the owner's
// connection string for each one. All tenant databases live on the same Neon
// branch here, so each string is the branch's DATABASE_URL with only the
// database name swapped. (A real enterprise customer would have its own Neon
// project: then each entry would carry its own owner string instead.)
import { readFileSync } from "node:fs";

export const TENANT_DATABASES = JSON.parse(readFileSync(new URL("../db/tenant-databases.json", import.meta.url), "utf8")).databases;

/** DATABASE_URL, pointed at another database on the same branch. */
export function withDatabase(url, database) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.href;
}
