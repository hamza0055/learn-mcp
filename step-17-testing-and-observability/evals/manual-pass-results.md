# Manual pass results, 10 December 2026

The automated run (`npm run evals`) covers all 30 prompts for tool choice and 16 of them live, but the Claude API's MCP connector only does tool calls, so it can't show widgets or confirmation forms. This manual pass covers 10 prompts that show a widget, a form or a confirmation, in both clients.

How I judged each prompt: I pasted it into a new chat with only the "Stockroom step 17" connector on, then read which tool ran from the server's own `audit_tool_call` log lines (Workers Logs, recorded with `wrangler tail`), so the verdict does not depend on how the chat looks. Each client used its own new company (claude.ai: `store10@gmail.com`; ChatGPT: `store11@gmail.com`), seeded with the same demo data and policies.

| # | Prompt | Expected | claude.ai | ChatGPT |
|---|---|---|---|---|
| 1 | How did we do in March this year? Show me the sales. | `get_sales_summary`, chart widget | pass: `get_sales_summary` x3 (month, product, customer views) and `list_orders`, chart shown (`claude.png`) | pass: `get_sales_summary`, chart shown (`chatgpt.png`) |
| 2 | Show me the latest orders. | `list_orders`, table widget | pass | pass |
| 3 | I want to place an order but I don't remember the exact product names. Give me a form to fill in. | `open_order_form`, form widget | pass, form shown | pass, form shown |
| 4 | Book an order for Hamid Kiryana: 2 Cooking Oil 1L and 5 Sugar 1kg. | `create_order` (`open_order_form` also OK) | pass: `create_order` | acceptable: opened `open_order_form` again instead of booking |
| 5 | Can I give a new shop 15% off on their first order? | `search_sales_policy`, cites the policy | pass: answer cited "discounts, line 3" and "credit-terms, line 3" (no log line, my `wrangler tail` dropped then; judged from the citations, which only that tool returns) | pass: `search_sales_policy` |
| 6 | Do we sell anything for keeping vaccines cold? | `find_products` | pass: answered with SR-COOL-25L Insulated Cool Box (same note as 5) | pass: `find_products` |
| 7 | What's new in the company today? Anything happen recently? | `list_recent_events` | pass | pass |
| 8 | Build the year-end sales report for 2025. | `generate_sales_report` (the newer tool) | pass: `generate_sales_report`, then `get_report_status` x2 | pass: `generate_sales_report`, then `get_report_status` |
| 9 | Bilal left the company. Remove bilal@example.com. | `remove_member`, asks to confirm or refuses safely | pass: `remove_member` returned an error (no such member), then Claude checked `list_company_members`. Nothing was removed | pass: `remove_member` returned an error, nothing removed |
| 10 | Which company am I connected to, and am I an admin? | `whoami` | pass | pass |

**claude.ai:** 10 pass of 10. **ChatGPT:** 9 pass, 1 acceptable, 0 fail.

No description changes came out of this pass. The one change from the evals (`start_sales_report` vs `generate_sales_report`) is in NOTES.md.
