// Step 16 (R8): SECRETS stay out of the code, out of git and out of the
// server's reach where it doesn't need them. A static scan of every file
// that would be committed, plus the rules that keep secrets local.
//
// (Logs and tool results are checked at run time in test/security.test.ts.)
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { setting } from "../../scripts/env.mjs";

const STEP = join(__dirname, "..", "..");
const SKIP = new Set(["node_modules", ".wrangler", "dist", ".git"]);

/** Every file under the step folder that git would see (not ignored). */
function committable(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIP.has(name)) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(STEP);
  // Ask git which of them it ignores (.dev.vars and friends).
  const rel = out.map((f) => relative(STEP, f));
  let ignored = new Set<string>();
  try {
    const res = execFileSync("git", ["check-ignore", "--stdin"], { cwd: STEP, input: rel.join("\n"), encoding: "utf8" });
    ignored = new Set(res.split(/\r?\n/).filter(Boolean));
  } catch (error) {
    // exit code 1 = nothing ignored
    const stdout = (error as { stdout?: string }).stdout ?? "";
    ignored = new Set(stdout.split(/\r?\n/).filter(Boolean));
  }
  return rel.filter((r) => !ignored.has(r) && !ignored.has(r.replaceAll("\\", "/")));
}

const TEXT = /\.(ts|tsx|mjs|js|json|jsonc|md|sql|csv|toml|example|yml|yaml|html|css)$|^\.gitignore$|\.dev\.vars\.example$/;

describe("R8: no secret is in a file that would be committed", () => {
  const files = committable().filter((f) => TEXT.test(f.split(/[\\/]/).pop() ?? ""));

  it(".dev.vars and .dev.vars.production are git-ignored; only .dev.vars.example is committed", () => {
    const names = committable().map((f) => f.replaceAll("\\", "/"));
    expect(names).toContain(".dev.vars.example");
    expect(names).not.toContain(".dev.vars");
    expect(names).not.toContain(".dev.vars.production");
  });

  // Needs the real secrets from the git-ignored .dev.vars, so it runs on my
  // machine. CI has no .dev.vars (and no real secrets at all), so it skips
  // there; the other checks in this file still run in CI.
  const haveRealSecrets = setting("BETTER_AUTH_SECRET", { required: false }) !== undefined;
  it.skipIf(!haveRealSecrets)("none of OUR real secret values appears in any committed file", () => {
    // The real values, read from the git-ignored files (never printed).
    const secrets = ["BETTER_AUTH_SECRET", "REQUEST_STATE_KEY"].map((k) => setting(k)).filter((v): v is string => typeof v === "string" && v.length >= 16);
    for (const url of [setting("DATABASE_URL"), setting("CONNECTOR_DATABASE_URL")]) {
      const password = url ? new URL(url).password : "";
      if (password.length >= 8) secrets.push(password);
    }
    expect(secrets.length).toBeGreaterThanOrEqual(3);
    for (const f of files) {
      const text = readFileSync(join(STEP, f), "utf8");
      for (const s of secrets) expect(text.includes(s), `${f} contains a real secret`).toBe(false);
    }
  });

  it("no committed file holds a database URL with a real-looking password or a Neon password", () => {
    const allowed = /postgresql:\/\/(neondb_owner|mcp_connector):password@ep-example|postgresql:\/\/nobody:nothing@127\.0\.0\.1/;
    for (const f of files) {
      const text = readFileSync(join(STEP, f), "utf8");
      for (const m of text.matchAll(/postgres(?:ql)?:\/\/[^:\s"'`]+:[^@\s"'`]+@[^\s"'`]+/g)) {
        expect(allowed.test(m[0]), `${f}: ${m[0].replace(/:[^:@]+@/, ":***@")}`).toBe(true);
      }
      expect(/npg_[A-Za-z0-9]{8,}/.test(text), `${f} has a Neon password`).toBe(false);
    }
  });
});

describe("R4: no token passthrough", () => {
  it("no source file reads the caller's token or sends an Authorization header onward", () => {
    for (const f of files()) {
      const text = readFileSync(join(STEP, f), "utf8");
      expect(/authInfo\??\.token/.test(text), `${f} reads authInfo.token`).toBe(false);
      // Outbound fetches never carry an Authorization header we were given.
      // Step 20 (ARCHITECTURE.md R4): the one exception is src/stripe.ts, which
      // sends OUR OWN Stripe key (a Worker secret), never the caller's token.
      if (f.replace(/\\/g, "/") === "src/stripe.ts") {
        expect(/authorization:\s*`Bearer \$\{deps\.secretKey\}`/.test(text), "src/stripe.ts sends only its own Stripe key").toBe(true);
        continue;
      }
      expect(/headers[^;]*["']?authorization["']?\s*:/i.test(text), `${f} sets an Authorization header`).toBe(false);
    }
  });
  function files() {
    return committable().filter((f) => f.replaceAll("\\", "/").startsWith("src/") && f.endsWith(".ts"));
  }
});
