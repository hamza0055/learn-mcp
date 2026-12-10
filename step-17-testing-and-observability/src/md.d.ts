// Wrangler imports .md files as text (see "rules" in wrangler.jsonc), so a
// skill's SKILL.md can live as a real Markdown file next to the code.
declare module "*.md" {
  const text: string;
  export default text;
}
