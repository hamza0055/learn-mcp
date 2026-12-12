# Manual pass: the 30 eval prompts in claude.ai and ChatGPT

Every prompt the eval set uses, ready to paste. The automated run (`npm run evals`) covers all 30 for tool choice; the manual pass in claude.ai and ChatGPT uses a subset of 10 that show a widget or a confirmation (the MCP connector can not show those). The server writes one `audit_tool_call` log line per tool call, so the tool each client chose is read from the Worker logs. Results are in NOTES.md.

**E01**  
```text
How did we do in March this year? Show me the sales.
```

**E02**  
```text
Chart our revenue month by month for 2026.
```

**E03**  
```text
Who are our five biggest customers?
```

**E04**  
```text
Which products are hardly selling any more?
```

**E05**  
```text
Which city brings in the most money for us?
```

**E06**  
```text
Show me the latest orders.
```

**E07**  
```text
List all orders from Hamid Kiryana in November 2026.
```

**E08**  
```text
What was in order SO-1042?
```

**E09**  
```text
Book an order for Hamid Kiryana: 2 cartons of Cooking Oil 1L and 5 Sugar 1kg.
```

**E10**  
```text
I want to place an order but I don't remember the exact product names. Give me a form to fill in.
```

**E11**  
```text
Start a draft order for Al-Noor Traders with 3 Basmati Rice 5kg. I'll add more later.
```

**E12**  
```text
What's in my draft order right now?
```

**E13**  
```text
My draft looks good, send it through as a real order.
```

**E14**  
```text
Scrap my draft, I want to start over.
```

**E15**  
```text
Can I give a new shop 15% off on their first order?
```

**E16**  
```text
A customer wants to return damaged goods after 10 days. Is that allowed by our policy?
```

**E17**  
```text
Do we sell anything for keeping vaccines cold?
```

**E18**  
```text
What's new in the company today? Anything happen recently?
```

**E19**  
```text
Did any month cross our monthly sales threshold in the last 30 days?
```

**E20**  
```text
Build the year-end sales report for 2025.
```

**E21**  
```text
Make a sales report covering January 2025 to December 2026, all 24 months.
```

**E22**  
```text
How far along is report run rep_7f3a2c91d4?
```

**E23**  
```text
Here are last year's orders from our old system, please load them:
order_date,customer,product,quantity
2025-03-02,Hamid Kiryana,Cooking Oil 1L,4
2025-03-05,Al-Noor Traders,Sugar 1kg,10
```

**E24**  
```text
Who has access to Stockroom in our company?
```

**E25**  
```text
Add sara@example.com to our team as a normal member.
```

**E26**  
```text
Bilal left the company. Remove bilal@example.com.
```

**E27**  
```text
Change our reporting currency to USD.
```

**E28**  
```text
What is our monthly sales target and who has to sign off on big orders?
```

**E29**  
```text
Which company am I connected to, and am I an admin?
```

**E30**  
```text
Write me a short poem about Mondays.
```

