// Skills over MCP (step 10): the skills this server offers, served with the
// SDK's Skills extension (@modelcontextprotocol/server/ext/skills).
//
// WHAT THE SDK DOES FOR US
//   * answers skills/list and skills/get, and resources/read for skill://
//     files (it registers one resource template for skill://{+path});
//   * declares the extension in the server's capabilities, so a client that
//     supports skills knows to ask;
//   * checks every entry we hand it (name = folder, description length,
//     every file inside the skill's folder, SKILL.md listed) and adds the
//     cache fields (ttlMs, cacheScope) to every answer.
//   skillEntry() hashes each file (SHA-256 digest + size): the extension has
//   no version field, so the DIGEST is how a client notices new content and
//   asks the user to approve the skill again.
//
// WHAT WE STILL DECIDE
//   * WHICH skills this caller may see: the shared monthly-sales-review for
//     everyone, plus a company-playbook built for the caller's company only.
//     The source below is created per request for ONE tenant context, so it
//     can't even name another company's playbook.
//   * THE CACHE SCOPE: the list and the playbook depend on who is asking,
//     so everything is cacheScope "private", ttlMs 0 (no shared cache may
//     keep it, and a client re-asks each time). We set it explicitly, so the
//     resources/read answers carry it too.
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantCtx } from "../db";
import { PLAYBOOK_SKILL_NAME, readPlaybook, renderPlaybookSkill } from "./company-playbook";
// The shared skill is a plain Markdown file in a versioned folder next to the
// tools it uses; Wrangler imports .md files as text (rules in wrangler.jsonc).
import monthlySalesReview from "./monthly-sales-review/SKILL.md";

export const SKILL_BASE = "skill://";
export const SKILL_PREFIX = "stockroom";
export const SHARED_SKILL = "monthly-sales-review";

export const skillUri = (name: string, file = "SKILL.md") => `${SKILL_BASE}${SKILL_PREFIX}/${name}/${file}`;

/** The files of one skill, keyed by path inside its folder. */
type SkillFilesMap = Record<string, string>;

/** Builds the skill source for ONE caller's company. */
export function skillSourceFor(data: TenantCtx): SkillSource {
  // Built at most once per request (the source lives for one request).
  let playbook: Promise<SkillFilesMap> | undefined;
  const files = async (name: string): Promise<SkillFilesMap | undefined> => {
    if (name === SHARED_SKILL) return { "SKILL.md": monthlySalesReview };
    if (name === PLAYBOOK_SKILL_NAME) {
      playbook ??= readPlaybook(data).then((p) => ({ "SKILL.md": renderPlaybookSkill(p) }));
      return playbook;
    }
    return undefined;
  };
  const entry = async (name: string): Promise<Skill | undefined> => {
    const f = await files(name);
    return f && skillEntry(`${SKILL_PREFIX}/${name}`, f, { baseUri: SKILL_BASE });
  };
  // skill://stockroom/<name>/<path> -> [name, path]; anything else -> undefined.
  const parse = (uri: string): [string, string] | undefined => {
    const m = /^skill:\/\/stockroom\/([a-z0-9-]+)\/(.+)$/.exec(uri);
    return m ? [m[1], m[2]] : undefined;
  };

  return {
    async list() {
      const skills = await Promise.all([entry(SHARED_SKILL), entry(PLAYBOOK_SKILL_NAME)]);
      return { skills: skills.filter((s): s is Skill => s !== undefined) };
    },
    async get(uri) {
      const p = parse(uri);
      return p && p[1] === "SKILL.md" ? entry(p[0]) : undefined;
    },
    async read(uri) {
      const p = parse(uri);
      const text = p && (await files(p[0]))?.[p[1]];
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
  };
}

/** Serve the skills on this request's server (before it connects). */
export function registerSkills(server: McpServer, data: TenantCtx) {
  new SkillsExtension({
    source: skillSourceFor(data),
    baseUri: SKILL_BASE,
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  }).attach(server);
}
