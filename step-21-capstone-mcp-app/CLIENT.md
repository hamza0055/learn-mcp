# Client: Kainat Confectionery, Karachi

> Written from a real conversation I (Hamza) had with Kainat Confectionery on 12 Dec 2026. Their answers are given as they said them (translated from Urdu where needed). Where I didn't ask, or they didn't answer, it says so. Nothing here is invented.

## 1. Discovery notes

- **Business:** Kainat Confectionery, Karachi. "Items tou bohat hain" (a lot of items), and the customers are **walk-in** customers.
- **When:** 12 Dec 2026.
- **How they track stock today:** a paper **register**.
- **What went wrong last month (their words):** "Register mein stock tha, lekin physically nahi mil raha tha." (The register showed stock, but it couldn't be found on the shelf.)
- **Who orders and who approves:** the **manager** places orders with suppliers; the **owner** approves the **big** orders.
- **AI assistants today:** use ChatGPT or Claude "bohat kam" (very little).
- **What it would be worth, and a monthly price:** didn't answer.

### What I understood

1. **The register and the shelf disagree.** Sales, damaged or expired items and miscounts are not written down every time, so the register keeps showing stock that is gone. Nobody notices until a customer asks for it.
2. **They already have the approval rule** (manager orders, owner approves big ones), but it lives in people's heads; nothing stops a big order or reminds the owner.
3. **Many items, many small walk-in sales.** Writing down every single sale is not realistic at the counter. So the plan is: a shelf **count** of the fast-moving items at the end of the day (the count records what went out), and single entries only for damage, expiry and deliveries. A till/POS link would remove even the count, later.
4. **They barely use AI today**, so the product must work from plain requests ("kitna stock hai?", "3 dabbay bik gaye") and show a screen, not need them to learn commands.

### How Stockroom Inventory fits

| Their problem | What the app does | Tool / screen |
| --- | --- | --- |
| Register says there is stock, shelf is empty | A **count** sets the real number and records the gap as a movement, so the difference is visible (who, when, how many missing) instead of silently corrected | `record_stock_movement` reason `count`; `get_product` history |
| Sales and damage not written down | Staff say it in a sentence ("2 dabbay toot gaye", "5 bik gaye"); expiry and damage are their own reasons | `record_stock_movement` (sold, damaged) |
| Running out without knowing | Low and out items first; a reorder form grouped by supplier | stock table, reorder form |
| Owner approves big orders | Orders above the owner's limit wait for the owner, with reminders; the manager can't approve them | `create_purchase_order`, `approve_purchase_order` (manager role = owner) |
| Seeing the whole shop | Stock value, goods in and out, what's urgent | dashboard |

In the app, the shop's **owner** signs up and is the "manager" role; the shop's **manager** is invited as **staff** (can record stock and create orders, can't approve the big ones). *(Discuss with the owner: whether their manager should approve small orders, which is what the threshold does: orders under it go out without waiting.)*

## 2. One-page proposal

**Problem:** the register and the shelf don't match, so the shop finds out an item is missing only when a customer asks, and big orders depend on someone remembering to ask the owner.

**What Stockroom Inventory will do for them**
- Answer "kya khatam ho raha hai?" with a stock table, in the AI assistant on their phone
- A weekly shelf count that shows exactly what went missing, and since when
- Record sales, damage and expiry in one sentence each
- A reorder form by supplier; orders above the owner's limit wait for the owner's approval, with reminders
- A dashboard of stock value and goods in and out

**Not included:** a till/POS link, selling prices, sending orders to suppliers by WhatsApp.

**Plan:** one afternoon to load their products and suppliers and show the owner and manager; one week of daily use with me on call; then monthly.

## 3. Price, with my costs

| | Amount |
| --- | --- |
| One-time setup (loading products and suppliers, training owner and manager) | PKR 70,000 |
| Monthly (up to 5 users, support) | PKR 7,000 |
| My running cost for this shop (share of Cloudflare Workers Paid + Neon usage) | about USD 3 to 4 a month (see NOTES.md, Price) |

They didn't answer what a monthly price would be fair. Because they use AI very little, I will offer the first month free after setup, then the monthly fee only if the weekly count has found real missing stock. I haven't put the price to them yet; that is the next conversation.

## 4. Demo feedback

Shown on my phone in claude.ai with the sample shop: stock running low, a count, a big order waiting for approval.

- **Demo date:** 12 Dec 2026
- **What they liked (their words):** "Aik prompt pe jo cheez pata karni hoti hai woh aa jaati hai." (One prompt and what they need to know is there.)
- **What confused them:** not asked in this conversation.
- **What they asked for:** not asked in this conversation.
- **What I changed because of it:** because they have many items and walk-in customers, I changed the proposal from "record every sale" to "an end-of-day count of the fast items" (section 1, point 3).

## 5. Acceptance tests (in their words)

Written from their own problems and words (sections 1 and 4). Not yet signed off by the owner: that happens at setup, and any test they change is rewritten in their words.

| # | The owner or manager says | It passes when | Result |
| --- | --- | --- | --- |
| 1 | "Register mein jo likha hai woh shelf par bhi hona chahiye: maine gin liya, 20 hain." | The count sets stock to 20 and the history shows how many were missing and when | |
| 2 | "Batao kya khatam ho raha hai." | The stock table shows low and out items first, with what's already ordered | |
| 3 | "Manager ne bara order banaya hai, mujhse pooche baghair na jaye." | An order above the owner's limit stays "waiting for approval" and staff can't approve it | |
| 4 | "Aaj 3 dabbay toot gaye / expire ho gaye." | A damaged movement is recorded and the stock drops by 3 | |
| 5 | "Is hafte kya mangwana hai?" | The reorder form lists the items below their reorder point, grouped by supplier | |
