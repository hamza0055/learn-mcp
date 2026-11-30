# Step 00: Readiness check notes

## Tool versions

Checked on 30 November 2026, Windows 10, PowerShell:

| Tool | Version |
| --- | --- |
| Node.js | v24.12.0 |
| npm | 11.17.0 |
| git | 2.52.0.windows.1 |
| Wrangler (`npx wrangler --version`) | 4.169.1 |

## Results of the seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | In progress: forked and cloned in GitHub Desktop; commit, tag `step-00-done` and push are this step's last action | Guided step by step by Claude |
| 2. The terminal | Yes, after an explanation: I hadn't fully explained why a new PowerShell window loses `$env:STOCKROOM_ENV` (it only lives in that one window's session) | Explanation from Claude. Still to read: 13.2, field guide F0 |
| 3. Reading TypeScript | Yes, on the second try, after six short lessons with Claude (variables and types, objects, functions, `if` and early return, Zod `safeParse`, `fetch` / `await` / status codes) | Lessons with Claude. Still to read: 13.3, 13.6, 14.2, 14.4, 14.5, 14.8 |
| 4. HTTP, JSON and APIs | Yes, after an explanation (reading the status line and `Content-Type` header, 404, and the `Authorization: Bearer` header) | Lesson with Claude. Still to read: 14.7 |
| 5. SQL basics | Yes, after lessons on tables and keys, `SELECT` / `WHERE`, `JOIN` / `GROUP BY`, working the query step by step | Lessons with Claude. Still to read: 19.2, 19.3 |
| 6. Keeping secrets safe | Yes | Lesson with Claude on `.dev.vars`, `.gitignore`, `wrangler secret put` and rotating a leaked key. Still to read: 17.8, field guide F1, F6 |
| 7. Working with Claude in a Claude project | Yes: project has my folder, my fork and a "never commit or push" instruction; `build-mcp-server` skill answered "remote HTTP server"; Claude's permissions answer matched my settings | Nothing extra needed |

## What I learned

I started with no programming knowledge. Breaking hard things into small steps (like running a SQL query one clause at a time) is what worked for me.
