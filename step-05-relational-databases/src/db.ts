// Neon Postgres: the business database (customers, products, orders).
//
// We use Neon's serverless driver over HTTP: each query is one HTTPS request,
// which works everywhere a Worker runs and needs no long-lived connection.
// (Step 06 moves to Cloudflare Hyperdrive for pooled, faster connections.)
//
// SAFETY: queries are always written with the sql`...` tag. Values put inside
// ${...} are sent separately from the SQL text as parameters ($1, $2 ...), so
// they can never change what the query does (no SQL injection). We never run
// SQL text that came from the model.
import { neon } from "@neondatabase/serverless";

export function db(env: Env) {
  return neon(env.DATABASE_URL);
}
