// Reads a setting from the environment, or else from .dev.vars.
// The scripts run on YOUR machine with the OWNER role (DATABASE_URL);
// the Worker never sees these values.
import { readFileSync, existsSync } from "node:fs";

const devVarsPath = new URL("../.dev.vars", import.meta.url);

export function setting(name, { required = true } = {}) {
  if (process.env[name]) return process.env[name];
  if (existsSync(devVarsPath)) {
    const line = readFileSync(devVarsPath, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
    if (line) return line.slice(name.length + 1).trim().replace(/^["']|["']$/g, "");
  }
  if (required) throw new Error(`${name} is not set. Add it to .dev.vars (see .dev.vars.example).`);
  return undefined;
}

/** Host only, for messages: never print a connection string (it holds a password). */
export const hostOf = (url) => new URL(url).host;
