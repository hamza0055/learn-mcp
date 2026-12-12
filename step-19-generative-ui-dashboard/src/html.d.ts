// Step 18: cf builds with Vite, and Vite imports any file as plain text when
// its path ends in "?raw" (Wrangler did the same through "rules" in
// the old wrangler.jsonc). Used for the built widgets (widgets/dist/*.html) and the
// skills (src/skills/*/SKILL.md).
declare module "*?raw" {
  const text: string;
  export default text;
}
