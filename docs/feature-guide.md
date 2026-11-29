# Feature guide: what the backend does today

This guide explains every feature of the FastAPI backend in plain words, in the order we will move them to Node. Read the section for a phase before that phase starts.

Each feature lists:
- what it is for
- how it works
- what it writes
- which known problems it has

Problem IDs (like `P1` or `G4`) point to [audit-2026-11-29.md](audit-2026-11-29.md).

All routes start with `/api`. "Admin" means the ADMIN role only. "Accounting" means ADMIN or ACCOUNTANT.

---

## Ideas you need for everything else

**Four kinds of stock.** The shop holds gold in four forms. Each one is counted its own way:

| Kind | Table | Counted by | Example |
|---|---|---|---|
| Product | `products` | whole units (`on_hand_qty`), with a weight per unit | a 4 g K18 chain, 5 in stock |
| Coin type | `coin_types` | whole units | an 8 g Lira coin |
| Ounce bar | `ounce_types` | whole units | a 1 oz K24 bar |
| Gold lot | `gold_lots` | grams left (`weight_remaining_grams`) | 100 g of pure gold bought back from customers |

**Karat and purity.** K18 is 75.0% gold, K21 is 87.5%, K22 is 91.7% and K24 is 99.9%. Prices and zakat multiply weight by purity.

**The gold rate.** Prices follow the live price of 24-karat gold per gram (`rate_24k`). A background job fetches it every few minutes.

**Two hash chains, the "tamper seal".** Every change to stock, and every login event, is written as a row that includes the fingerprint (SHA-256 hash) of the row before it. If anyone edits or deletes an old row, the fingerprints stop matching from that row on. Database triggers also refuse UPDATE and DELETE on these tables.
- `inventory_ledger` is for stock and business events.
- `auth_audit_log` is for logins.

The accounting journal has a third chain of its own.

**Double-entry accounting (the "GL", general ledger).** When accounting auto-posting is switched on in Settings, every sale, purchase, buyback and similar event also writes a journal entry. Debits must equal credits, both in dollars and in grams per karat. Auto-posting is off by default.

**Money is exact.** All money and grams use exact decimals, never floating point. Rounding happens at fixed points. Some places round half-up (2.345 → 2.35) and others use banker's rounding (2.345 → 2.34). Node must copy each place exactly.

---

## Phase 2 — Login and sessions

**Login** (`POST /auth/login`)
- **What it's for:** staff sign in with email and password.
- **How it works:**
  - The backend checks the password (bcrypt) and sets an `mz_token` cookie that lasts 8 hours.
  - The cookie holds a signed token with the user id, role and a version number.
  - The frontend's middleware checks that token on every page.
- **Protection:**
  - 5 tries per minute per IP address.
  - After 10 failures in 15 minutes, that email is locked for 15 minutes.
  - An unknown email takes as long to reject as a real one, so attackers can't tell which emails exist.
- **What it writes:** every success, failure and lock goes into `auth_audit_log`.
- **Known problems:** emails are case-sensitive (A1). Anyone can write junk audit rows through logout (A3).

**Me / logout / change password**
- `GET /auth/me` returns the signed-in user.
- Logout drops the cookie on this device only.
- Changing your password raises your version number. That signs you out everywhere else and gives you a fresh cookie here.
- **Known problem:** change-password has no limit on guesses (A10).

**Login history** (`GET /auth-audit`, `GET /auth-audit/verify`, admin)
- Lists login events.
- Verify recomputes the whole chain to prove nothing was edited.
- **Known problem:** verify sorts rows by clock time, which breaks once two servers write (D2).

## Phase 3 — Staff and settings

**Staff** (`/staff`, admin)
- List, add, edit and disable cashiers.
- Unlock a locked account.
- Force-logout signs someone out on every device.
- Disabling a person or resetting their password also signs them out everywhere.
- Every change is written to the inventory ledger, with the password shown as `***`.
- **Known problems:** a cashier can be given an empty password, and the seed script creates a cashier with a known password (A2). Emails are case-sensitive (A1).

**Settings** (`GET/PATCH /settings`)
- One row of shop-wide values: VAT %, maximum discount %, default margin and making charge, markups per karat, the LBP exchange rate, nisab grams, buyback margin, and the accounting auto-post switch.
- Only changed fields are written, and each change is recorded in the ledger.
- Auto-post can only be switched on when the chart of accounts is complete and this month's period is open.
- **Known problems:**
  - Values have no limits, so VAT can be negative (A5).
  - The refresh-minutes setting does nothing (A9).
  - K22 has no markup setting, so K22 always uses zero markup.

## Phase 4 — Gold rate

**Current rate** (`GET /gold-price`)
- An admin's manual override wins. Otherwise the newest fetched rate is used.
- The 22K, 21K and 18K rates are worked out from 24K.
- The rate is marked "stale" after 15 minutes and "market closed" after 45 minutes.

**History** (`GET /gold-price/history`): rates for the last 24 hours, 7 days or 30 days, or by day, month or year in Beirut time.

**Refresh and override** (admin)
- Refresh fetches now: GoldAPI first, goldprice.org if that fails.
- Override sets a manual rate with a required reason, and the old rate is recorded.
- Clearing the override is recorded too.

**The poller**
- A background job fetches the rate every `GOLD_REFRESH_MINUTES`.
- After repeated failures it posts an alert to Discord, and another when it recovers.

**The stale-rate guard**
- If the market is closed and there is no override, a sale or buyback is refused with a special 409 error.
- The cashier must acknowledge the old rate, and that acknowledgement is recorded.

**Known problems:**
- Anyone on the internet can read the rate and its history (A6).
- The override has no size limit (A7).
- An outage of both feeds shows as a bare 500 error (A8).

## Phase 5 — Catalog

**Categories** (`/categories`)
- Names in English and Arabic, with a web-friendly name (slug) made from the English name.
- Hard delete is refused while products use the category.

**Products** (`/products`)
- One row per item type, with: code (FN-18K-0001), karat, weight per unit, margin %, making charge, optional stone value and cost, photos, and quantity on hand.
- Status follows the quantity: AVAILABLE above 0, SOLD at 0. MELTED and INACTIVE are set by hand or by melting.
- `GET /products/lookup/{code}` is what the till calls when a QR label is scanned. It returns the live price.
- **Known problems:**
  - The scan price leaves out the stone value (P1).
  - The edit form overwrites stock (I2).
  - Two people creating items at once can get the same code (P2).

**Photo upload** (`POST /products/upload-image`, admin)
- Stores the image in Cloudflare R2 and returns its public URL.
- **Known problem:** it accepts unsafe file types and reads the whole file before checking its size (I9).

**Coin types and ounce bars** (`/coins`, `/ounces`)
- Two identical catalogs, each with code, weight, karat, markup per gram, margin and quantity on hand.
- Each has its own price endpoint for the till.
- **Known problem:** the two files are exact copies of each other (I10).

**Gold lots** (`/lots`)
- Raw gold by weight. Lots are created by buybacks, supplier purchases or melting.
- An admin can only create seed or adjustment lots by hand.
- `/lots/totals` gives the grams left per karat.

**Stock alerts** (`GET /inventory/alerts`): coins, ounces and products at or below their minimum quantity.

## Phase 6 — Accounting core

**Chart of accounts** (`/accounting/accounts`)
- About 60 standard accounts, numbered the Lebanese way.
- Each account is money-only, gold-only (grams per karat), or both.
- Postings find accounts by a fixed key such as `CASH` or `METAL_INVENTORY`.

**Periods** (`/accounting/periods`)
- Months are opened and closed.
- A month can only be closed when every earlier month is closed and the journal's tamper seal is intact.
- **Year close** moves all income and expenses into retained earnings in one entry dated 31 December.

**Journal entries** (`/accounting/journal-entries`)
- Accountants can post entries by hand and reverse them.
- An entry must balance in dollars and in grams per karat.
- Each entry gets a number (JE-20261129-001) and joins the journal's hash chain.
- An entry can be reversed only once. A reversal itself can't be reversed.

**Trial balance and ledger** (`/trial-balance`, `/general-ledger`, `/ledger/verify`): balances per account up to a date, the lines behind one account, and the chain check.

**Opening balances** (`POST /accounting/opening-balances`, admin): one entry that loads today's stock, supplier debts and cash into the books.

**Tax codes** (`/accounting/tax/codes`): VAT rates used on vendor bills.

**Known problems:**
- Opening balances value stock wrongly, and both opening balances and year close can post twice (G3, G4).
- A closed year can be posted into again (G10).
- Period close checks the chain one entry at a time, which will time out (G6).
- Journal dates use the UTC day, not the Beirut day (G9).

## Phase 7 — Stock movements and zakat

**Inventory ledger** (`GET /ledger`, `GET /ledger/verify`): the tamper-sealed history of every stock and business event, searchable, with a full chain check.

**Manual adjustments** (`/adjustments`)
- Lot: add or remove grams, never below 0. A loss also posts to accounting.
- Coin or ounce stock: add or remove units.
- Product: today, +1 or −1 only switches the item between AVAILABLE and INACTIVE (I2).

**Stock-take** (`/stock-takes`, coins and ounces only)
- Staff count the shelf and enter counts while the stock-take is a draft.
- Submitting compares counts with the system.
- Each difference is then approved, which posts an adjustment, or rejected with a reason.
- **Known problem:** the system count is read at submit time, not at count time (I6).

**Reconcile** (`/inventory/reconcile`, `/inventory/reconcile-units`)
- Recomputes supplier debts and coin/ounce quantities from their history.
- Compares them with the stored values, and can alert Discord.
- **Known problem:** the unit check uses an old refund rule (I5).

**Zakat** (`/zakat`)
- Adds up the pure gold in all four stock types and takes 2.5%.
- Compares the total with the nisab.
- Snapshots are saved permanently, each with a fingerprint that is checked on every read.
- **Known problem:** about 1 in 10 snapshots wrongly reports tampering (I7).

## Phase 8 — Melt, polish and buybacks

**Buybacks** (`/buybacks`, cashiers)
- The shop buys gold from a walk-in customer. The price is the rate × purity, minus a margin, or a price typed by hand.
- The result depends on what was bought:
  - pure gold becomes a new lot
  - coins and bars are added to stock
  - a used piece of jewellery waits to be melted or polished
- A buyback is refused if the rate moved more than 2% since the quote.
- The stale-rate guard applies.

**Melt** (`POST /melts`)
- Turns a product, or a used-jewellery buyback, into a gold lot.
- The weight and karat can be overridden after testing.
- **Known problem:** melting one unit removes the whole item type from stock (I3).

**Polish** (`POST /polish`)
- Turns a used-jewellery buyback into a product for resale.
- **Known problem:** a weight or karat change is not posted to accounting (I8).

## Phase 9 — Customers who owe the shop (AR, accounts receivable)

- Credit customers with a credit limit.
- Invoices are in the customer's currency, numbered AR-20261129-001.
- Payments received are applied to the oldest invoice first.
- Also: aging (how overdue), statements, and invoice and statement PDFs.
- **Known problems:**
  - Hand-picked payment allocations aren't checked (S1).
  - Statements start from zero (S3).
  - Aging mixes currencies (S8).

## Phase 10 — Point of sale

**Checkout** (`POST /orders`)
- The cashier's cart arrives. Each item is locked, checked for stock, priced from the live rate, and taken out of stock.
- Price per item = metal (rate × purity + karat markup, × weight) + margin + making charge + stone value.
- Then: VAT on the subtotal, discount (capped in Settings), and the total in USD and LBP.
- One database transaction writes the order, its lines, the ledger rows and the accounting entry.
- Order numbers look like ORD-20261129-014.

**Orders list, receipt, export** (`GET /orders`, `/orders/{id}/receipt`, `/orders/export`)
- The receipt is JSON that the frontend prints.
- The export is a CSV file.

**Void** (admin): cancels a whole sale. All stock goes back and the accounting entry is reversed.

**Item refund** (admin)
- Returns some units of one line.
- Stock goes back and the totals are recalculated.
- The cash returned is the drop in the total.

**Known problems:**
- The scan price misses the stone value (P1).
- Duplicate order numbers are possible (P2).
- The item-refund accounting entry doesn't match the cash (P3).
- Whole-order refund loses stock (P4).
- Voiding a credit sale leaves its invoice open (P5).
- Reprinted receipts hide voids (P6).

## Phase 11 — Suppliers and money the shop owes (AP, accounts payable)

**Suppliers and purchases** (`/suppliers`)
- A purchase brings stock in. It can be paid in cash, in gold from lots, or both.
- The unpaid part becomes debt: in dollars, and in grams per karat.

**Supplier payments**
- Pay down cash debt or gold debt. Overpaying is refused.
- Gold payments draw grams from lots.

**Balances, aging, statements, checks**
- `/accounts-payable` and `/accounting/ap/*` show what is owed and how old it is.
- They also check that the debt records agree with the accounts.

**Known problems:**
- Cash purchases are never removed from product inventory in the accounts (G2).
- Statements start from zero (S3).
- Amounts are not limited to the right number of decimals (S9).
- Lots can lose a deduction when two people use the same lot (I1).

## Phase 12 — Expenses, bank and VAT return

**Expenses** (`/accounting/expenses`)
- Vendor bills, either paid now or on credit, with input VAT from tax codes.
- Bill payments are applied oldest first.
- Reports by category and by vendor.

**Bank** (`/accounting/bank`)
- Bank and cash accounts, each linked to its own ledger account.
- Transfers, including across currencies.
- The cash position, a CSV statement import, and reconciliation, with automatic matching within ±5 days.

**VAT return** (`/accounting/tax/vat-return`): VAT due minus VAT reclaimable for a quarter.

**Known problems:**
- A bill in LBP marked "paid now" lands in USD cash (S2).
- A bank line can be matched twice (S4).
- Completed reconciliations can still change (S6).
- The statement import is unsafe (S7).
- The VAT return counts the VAT payment itself (G8).

## Phase 13 — Reports and dashboard

**Financial statements** (`/accounting/statements/*`)
- Income statement, balance sheet, cash flow, account statement and KPIs.
- Available as JSON, Excel, or PDF in Arabic or English.

**Dashboard** (`GET /reports/dashboard`, admin)
- Today's and this week's sales, top sellers, grams sold per karat, and the gold rate tile.
- Stock levels and dead stock, supplier and customer aging, cash, VAT, and loss-prevention alerts.

**Known problems:**
- Dashboard counts and profit are wrong (P8, P9).
- The statements leave out stone cost and mix currencies (G7).

## Phase 14 — PDFs and switch-off

- Statements, invoices and bills are rendered to PDF by WeasyPrint, which handles Arabic letter-joining and right-to-left text.
- **Known problem:** rendering blocks every till while it runs (P7).
