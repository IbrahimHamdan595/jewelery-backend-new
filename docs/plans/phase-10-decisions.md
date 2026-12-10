# Phase 10 (point of sale, the tills): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-08-node-phase-10-point-of-sale.md, "Owner decisions", "Open points for the owner" and "Planned differences from Python"). This file keeps what Phase 10 built, the owner's answers, the decisions the controller made on the owner's behalf while building (each with what it costs if wrong), the planned differences from Python, the quality results, and what Phase 10 hands to later phases, so they outlive the build ledger.

"The books" means the general ledger. "AR" means accounts receivable: money customers owe the shop. "Drop" means how much an order's stored total goes down when a line is refunded.

## What Phase 10 built, in shop terms

- Checkout at the till. Cash, card, mixed and credit sales. Staff pick the pieces, coins and bars; the server takes the gold rate fresh at the moment of sale and works out VAT, discount and the total in dollars and Lebanese pounds. Order numbers look like ORD-20261209-006 and follow the Beirut day.
- Credit sales. A sale on credit creates the customer's invoice through Phase 9's steps and is refused if it would take the customer over their credit limit.
- The order list with revenue. Filters by day, status and payment, and an admin-only CSV export.
- The sale receipt. It now says what became of the sale: a status, and for each line how many pieces were refunded.
- Void. An admin cancels a whole sale (same day, a mistake). The stock goes back, the books entry is reversed, and a credit sale's invoice is voided with it.
- Item refund. An admin returns some pieces of one line. The cash handed back is exactly what the books record.
- Races between two tills. Stock rows are locked in one fixed order, so two tills selling the last piece, or opposite carts, cannot deadlock or sell the same piece twice.
- Screens (frontend branch node-backend): the receipt prints a VOIDED, REFUNDED or PARTLY REFUNDED banner and "Refunded n of m" under each returned line, in English and Arabic.
- Not built, by decision: the "refund the whole sale" route (see Owner decisions, 1).

## Owner decisions

- 2026-12-09, "Use recommendations" on all five open points, plus the sixth decision on coins and bars:
  1. The whole-order refund route is removed (1a). A void, or a refund of every line, covers it. A direct call now gets "not found".
  2. A returned piece whose design was fully melted is counted back on the shelf. The design reads AVAILABLE again, because status follows the count (2a).
  3. A reprinted receipt after a partial return shows a "PARTLY REFUNDED" banner and "Refunded n of m" under each returned line (3a).
  4. In the CSV export, a cell that starts with `=`, `+`, `-` or `@` gets a `'` in front, so a spreadsheet does not run it as a formula (4a).
  5. A credit sale with any payment applied cannot be voided or refunded. The accountant handles it until a credit-note feature exists (5a).
  6. Coins and bars sold are taken out of stock in the books at Python's rate proxy, not at what they cost from the supplier. Added to the accountant's list (accountant-revisit.md).
- Contradictions: C1 settled by decision 1. C2 the `ORD` counter is taken after the stock and customer rows and before the inventory head; it cannot deadlock because only a checkout locks an `ORD` row, always at the same point. C3 (a void restores `quantity - refunded_qty`, which agrees with Python because a void is refused once any line is refunded) and C4 (void puts "all stock" back, but Python skipped melted designs) were resolved as written, C4 by decision 2.
- 2026-12-09: Phase 10 was reconciled with the Phase 9 plan. Phase 9's names (`createSaleInvoice`, `lockSaleInvoice`, `voidSaleInvoice`) and its lock order win: the void locks the invoice after the stock rows.

## Live checks (2026-12-09)

- ZAP passive baseline on a throwaway database (jewelry_p10check, dropped): 175 requests with no token, as a cashier and as admin, covering checkout with 22 different bodies, the list with 15 query shapes, export, detail, receipt, void and item refund, and the removed whole-order refund route. 0 High, 0 Medium, 0 Low, 0 Info. No 5xx. The cashier got 403 on export, void and refund only; no token got 401 on all 7 routes. Only passive rules, no active scan.
- Click-through (admin, headless browser):
  - Pass: a discount of 10.125 at the till is refused and no order is made. The screen shows the server's text in the confirm dialog (the max discount was raised to 12 first, because the cart clamps typed values to the maximum).
  - Pass: a sale of a ring twice and a Lira at 10% off, paid in cash: ORD-20261209-006, $2,557.32, with a receipt that matches.
  - Pass: the orders list (6 orders, revenue $3,194.31, completed orders only), the day and status filters, and the CSV with exact two-decimal amounts.
  - Pass: refunding one of two rings gives PARTLY REFUNDED and "Refunded 1 of 2"; refunding the rest gives REFUNDED. The three refunds (863.55, 863.55, 830.22) add to the original 2,557.32.
  - Pass: a void shows the VOIDED stamp and banner, and the stock goes back (ring 1 to 2).
  - Pass: the ledger lists the SALE_*, ORDER_VOID and ORDER_ITEM_REFUND rows. With auto-posting on, the journal shows the sale, the three line refunds (cash equals each drop) and the void's reversal of every line.
  - Pass with a seed artefact: reconcile first showed Gold Lira +3 and 1 oz bar +1. Those are the starting counts that `seed-catalog.sql` writes with no ledger row, not a Phase 10 drift. After zeroing them in the throwaway database, reconcile shows zero drift.
- Chain checks: `GET /api/ledger/verify` intact (35 rows, head matches); `verifyInventoryChain` ok (35); `verifyGlChain` intact (14 rows).
- No backend or frontend fix was needed. Servers stopped, database dropped, secrets deleted. The ZAP log had echoed throwaway tokens; it was deleted. The print dialog itself was not exercised in the headless browser.

## Decisions during the build

- Setup: worktree backend-new-phase-10, branch feat/phase-10-point-of-sale, cut from Phase 8's tip e8115a9; owner said "Use recommendations" on 2026-12-09. Stacked on Phase 9: rebased onto Phase 9 Task 1 (cc84fab), later onto Phase 9's tip 38e1a4f, then onto main e8e81b1 after Phase 9 merged (19 commits, clean, old tip tagged phase10-pre-rebase), then onto main 9a68387 (Phase 9's CI fix; 23 commits; one conflict in `reports/equivalent-mutants.json`, joined by hand to 144 entries; old tip tagged phase10-pre-rebase-main2). Tests, lint and typecheck were clean after each.
- Pre-flight scan (opus): 0 Critical, 1 High (F1), 7 Medium (F2 to F8), 13 Low (F9 to F21). Checked against Python, Pydantic and Decimal in the Python venv, and read-only against jewelry_ref. Rulings are listed below.
- Task 1 (event names, the day counter, the migration, order reads, the detail route): approved after one fix round. The "1000th ORD" test depended on file order; fixed. Deferred: no bool or array refusal case for `decimalText`; the `orders` member of `holdRowLock` untested (later used by the refund tests); an import out of alphabetical order in `app.ts`.
- Task 2 (checkout, cash, card, mixed): approved (opus). Quantity defaults to 1 as in Python. Deferred: the total could still overflow its column at 11% VAT (fixed in Task 3); the stock key built through a `table:id` string (fixed in Task 3); a few helper-name nits; a non-credit sale with `customer_id ''` answering 404 is untested; one test nit. Carried to Task 8: a credit sale must treat `customer_id ''` as missing (422).
- Task 3 (checkout races): needed one fix round. The "-001/-002" order-number check depended on file order; it now compares with the day's counter. Deferred: the GL side of the chain check cannot fail with auto-posting off; "counter unchanged" is trivially true after a rollback; lock-removed failures show as waiter timeouts rather than stock -1; the adjustment race runs one branch per run; after the re-review, the order-number sort assumes the counter stays at 999 or less, and a Beirut-midnight rollover between reading the counter and the race could flake.
- Task 4 (list and CSV export): needed one fix round. The statement-count tests filtered on `from "orders"`, so an N+1 on order lines or cashiers would have passed; they now count every statement in the snapshot. Deferred: the Beirut-edge test covers summer only; no test pinned the empty export (see ruling 4); no red-first run for `csv.test.ts`; `csvRow` leaves numbers unguarded (a note for Phase 14 reuse); a bare autocommit select outside the snapshot is neither counted nor caught.
- Task 5 (the sale receipt): approved. Deferred: the settings-missing 500 is untested; the unit test builds the order through `as unknown as`.
- Task 6 (void): needed one fix round. The `voided_by` check compared the response with the same row and could not fail. Deferred: a void of one stock row named on two lines was untested (fixed in the fix wave as M1); a line with nothing left to return still writes a ledger row (imported data only); the report misplaced where one mutant fails. A hard-deleted stock row cannot be built (order-line foreign keys block it), so that skip is tested with a line that names no stock row.
- Task 7 (item refund; the review stopped at a usage limit and was resumed): needed one fix round. The refund's `FOR NO KEY UPDATE` on the order was not pinned, and the Beirut-day test would pass with `created_at` instead of `refunded_at`; the same blind spot in the void's test was fixed in the same round. The implementer noted the brief says "debiting discount back" while the entry credits the discount account; the tests assert the credit. Deferred: the NULL-cost fallback's product branch is unasserted; a stale-copy port is caught by status, not the line check; the R10 refund test skips the ledger row's stock part; a seed total of 333.33 LBP was wrong and one flag redundant (fixture only); losing race texts unasserted; some comments and test titles inaccurate; `refundItem` sits at complexity 10; a refund with no body is untested (it answers 422).
- Task 8 (credit sales and their invoice; opus): approved. Routes were already transactional, so `routes.ts` is unchanged. Nine hand-made mutations were all caught; with the customer lock removed, both racing sales get 201. Deferred: voiding a completed credit order whose invoice is already VOID gives 500 (not reachable through the API); the AR-control test's "matches" depends on file order; invoice lines are read by `ORDER BY ctid` in a test; the race test takes its day from the machine clock and can cross Beirut midnight.
- Task 9 (frontend banner, commit 68fb502 on node-backend, base d9fee3e): approved. Five new tests fail without the source change. Deferred: the no-banner test omits the purchase fixture; Arabic is tested only for PARTLY REFUNDED; VOIDED and REFUNDED share one amber colour (text-only difference; a `status-voided` colour already exists in the frontend config).
- Task 10 (recording and replay): 66 steps recorded from Python on jewelry_ref and replayed, 12 planned differences and a 14-entry register. Python answered 200 on `void-credit-paid`, `refund-credit`, `whole-order-refund` and `void-credit-open`, 500 on `list-bad-status` and `checkout-bad-payment`, and 201 on `checkout-qty-string`. Phases 6 to 9 replays stayed green. The recording has 0 token strings and only example.com addresses. Deferred: the "unitDrifts clean" register claim names no test (the tests exist in `orders-refund.test.ts`); "a refused checkout burns no number" is filed under the GL row but pinned by the races test; the receipt unit price rounding for quantity above 1 had no register row (recorded below); one seeded partial order keeps its pre-refund totals; the recording used a feed stub at rate 100 from another worktree (data unaffected). The controller confirmed no stub or server was left running.
- Whole-branch review (opus): ready to merge with fixes. Critical 0, Important 0, Minor 7 (M1 to M7). Checked: staff-only access on every route, lock order on every path, the money identities, input strictness, mass assignment, SQL safety, CSV quoting, all six owner decisions and the ledger's rulings. Deferred-minor triage: 45 items, 3 to fix or record before merge, the rest stay.
- Fix wave (sonnet; commits 76af06f, b5711b2): M1 a void test for one stock row on two lines (red once: "expected 3 to be 5"); M2 a discount with more than 2 places is refused; M3 a cart over 500 lines is refused; M4 mass-assignment tests on checkout and refund; the empty-export test; M6 the paging shortcut comment; M7 a dead karat check removed and `CheckoutLine` un-exported. An independent re-review found every item addressed and no new breakage. Minor notes: `atMost` has no direct unit test, and the fix report gives counts, not raw output. The agent's stray edit to `orders.ts:363` was found and reverted before the commit.
- Mutation step (sonnet, after a network drop and a resume): 24 survivors and no-coverage mutants in Phase 10's files resolved (15 killed by new tests, 9 listed as equivalent); results below.
- Parked or accepted, none blocking (the deferred minors above stay as listed, plus):
  - The till lets a cashier type a 3-place discount and shows the server's raw text ("discount_percent: Decimal input should have no more than 2 decimal places"); the cart clamps typed discounts to the settings maximum.
  - The order detail and receipt keep the original line price after a partial refund while the totals drop (owner decision 3's "Refunded n of m" explains it).
  - An admin refund of an already REFUNDED order answers 400 before the quantity is judged.
  - The seed photo URL does not resolve, so the ring thumbnail is broken (seed data).
  - Revenue leaves out partly refunded orders; Python's own comment says this waits on a decision from the shop (parity).
  - Any signed-in user can read every order and the revenue (Python and the plan's auth table).
  - A date-only `to_date` stops at that day's midnight (Python parity; the screen uses the calendar filter).
  - The CSV guard covers `= + - @` only, not a leading tab or return (owner decision 4 names four).
  - An INACTIVE product flips back to AVAILABLE on a void or refund (ruling 6, recorded below).
  - Admin settings that overflow a column (an LBP rate above about 10^6 with a very large sale; a coin or bar in PERCENT mode with a margin of 1000 or more) are admin misconfiguration, same as Python.

## Rulings made by the controller while building

Each is listed in the order made. All twelve are `Ruling:` lines in the ledger. The pre-flight rulings follow in the next section.

1. R1 accepted (the void locks order, then stock rows, then invoice, everywhere in the plan; a test pins "stock before invoice"). This is the reconciled order; the old one could deadlock. Cost if wrong: none, both plans now say it.
2. R2 and R14 superseded (stacking on Phase 9). Phase 10 uses Phase 9's `nextDocNo` (parameter `day`, a shape check, per Phase 9's R12), Phase 9's `holdRowLock` edit (Phase 10 adds only `orders`), Phase 9's `gl-doc-no.test.ts` (Phase 10 adds only the ORD cases) and Phase 9's test helpers; `addOrderLine` is unchanged. One copy of each shared piece, no rebase conflicts. Cost if wrong: Phase 10 Task 1 waits about an hour for Phase 9 Task 1.
3. R3 to R11 and R15 to R21 accepted as proposed. R12 is a note for Phase 11's plan. R13: Phase 9 already dropped `ar_invoices.order_id` from its shortcut comment; the close-out re-checked it. The ledger gives no cost for this ruling; each pre-flight ruling carries its own cost below.
4. An export with no matching orders returns the header line. Python returns nothing, because it only writes inside its loop. Recorded as a planned difference. Cost if wrong: a one-line revert; the screen downloads a header-only file instead of an empty one.
5. Task 6's "a void racing an item refund" test and its R37 books test ("an item refund then a void gives 400; the books hold the refund entry only") move to Task 7, which builds the refund. Task 6 pins the 400 with a fixture row. Cost if wrong: none if Task 7 adds both (it did).
6. R10's INACTIVE line was missing from the plan's planned differences. It is written here, with the MELTED line. Cost if wrong: none.
7. Task 8 runs on opus, because of the cross-phase locks and three race rulings (R1, R8, R9). Cost if wrong: higher spend on one task.
8. R8's "both 201" wording was wrong. Phase 9's standalone invoice route answers 200 (Python parity), so the test asserts 201 and 200. Cost if wrong: none; a wording fix for this file.
9. Task 10 (recording) runs before Task 9 (frontend banner). They are independent, and Task 9 waits until Phase 8's live checks stop committing to the frontend branch. Cost if wrong: none.
10. M2: a discount with more than 2 decimal places is refused with 422 `decimal_max_places`, the review's recommended default. Python applied 10.125 but stored 10.13, so the receipt showed a percent that did not match the amount and partial refunds shifted by cents. Cost if wrong: a cashier typing a 3-place discount is refused where Python accepted it.
11. M3: the cart is capped at 500 lines, 422 `too_long`, not just a shortcut comment. About 3,900 lines hit Postgres's 65,535-parameter limit and the brief asks for no 500 on any input. Cost if wrong: a 501-line cart is refused; no real till cart is that long.
12. M5 is handled at close-out. This file records the four parked entries (the empty export, R10's INACTIVE line beside MELTED, R8's 201-and-200 wording, the receipt unit price rounding for quantity above 1) plus M2 and M3, and the fix wave adds the empty-export test. Cost if wrong: none.

## Pre-flight rulings (adopted)

Severity: H is a real defect or a design change, M a test that cannot fail or a stale instruction, L wording, hardening or a note for another phase. Where the ledger changed a ruling, it says so.

- R1 (H): the void locks the invoice after the stock rows, everywhere in the plan, with a test that fails if the invoice is locked first. Cost if wrong: an intermittent deadlock 500 at the till when a credit return, a sale of the same coin and a payment by that customer meet. Accepted (ruling 1).
- R2 (M): one `nextDocNo` in both plans. Cost: a conflict, two test files for one counter, a review round. Superseded by the stacking ruling (ruling 2).
- R3 (M): test the order number's day where it can fail: the number carries the Beirut day of `created_at`, and the day boundary is pinned in `beirutDate`'s own tests (the plan's 21:59:59 case had the wrong day and could not be built). Cost: an implementer cannot write the test or asserts the wrong day.
- R4 (M): a void test with a line that has a refunded quantity (an imported shape), so a `quantity` mutant cannot survive. Cost: a surviving mutant, or a later edit passes review.
- R5 (M): the receipt reads three statements, not two (order with cashier, lines, settings). Cost: a test that fails against a correct build.
- R6 (M): `from_date=` and `to_date=` with an empty value mean "no filter", as in Python. Cost: Node answers 422 where Python lists everything.
- R7 (M): the CSV test follows the guard first, then Python's quoting, so `=A1,B1` becomes `"'=A1,B1"`. Cost: the export ships without the guard, or a red test.
- R8 (M): race the credit checkout and Phase 9's standalone invoice on the inventory head with auto-posting on (holding the GL head cannot make two requests wait). Cost: a test that hangs or proves nothing.
- R9 (L): race on the row both requests really reach (two different stock rows for the credit-limit race; wait for the request to be a waiter before checking a lock mode). Cost: a hung race test or a lock test that cannot fail.
- R10 (L): list the INACTIVE case and pin it: a returned piece of a product made INACTIVE after the sale goes back on the count and reads AVAILABLE. Cost: an unexplained review difference; a deactivated design reappears on the till. If the owner prefers INACTIVE to stay INACTIVE, it is one condition.
- R11 (L): strict-input wording: drop `2.0` (JSON cannot tell it from 2, and Python accepts it too) and add that a discount past the double range (`1e400`) gives 422 `decimal_parsing`. Cost: an implementer chases an impossible refusal.
- R12 (L): Phase 11's note about `ReceiptOut` should read: Phase 10 builds a separate `SaleReceiptOut`. For Phase 11's plan. Cost: a Phase 11 implementer looks for a union member that is not there.
- R13 (L): Phase 9's shortcut comment and lock-order line go stale; the close-out re-checks them. Cost: a later phase "adds" an index that exists, or doubts the `ORD` position. The final review found nothing left to change.
- R14 (L): one `holdRowLock` edit, no `addOrderLine` edit. Cost: a merge conflict in a file every integration test imports. Superseded with R2 (ruling 2).
- R15 (L): refuse totals past the column (22003 would be a 500). The fix was extended to the order total as well as the subtotal. Cost: a 500 on absurd input.
- R16 (L): a Phase 14 carry for imported orders that Python's whole-order refund marked REFUNDED with the stock still out (see "Carries"). Cost: stock counts short after cut-over with no way to explain it.
- R17 (L): say that "lines in cart order" holds for Node orders only; Python-era lines keep a stable but arbitrary order. Cost: a reviewer expects cart order on imported receipts.
- R18 (L): one pinning file per register row. Cost: the register check cannot be written.
- R19 (L): move `void-credit-open` into the section of steps where the two systems change state differently. Cost: a later step reading AR state gives an unexplained mismatch.
- R20 (L): name `stone_value` in the column-scale difference: `"0.00"` for a product with no stones, where Python wrote `"0"`. Cost: a reviewer flags the payload as a contract break.
- The ledger says "R3 to R11, R15 to R21 accepted". The pre-flight file lists rulings R1 to R20 only; see the end of this file.

Where sources disagreed: the plan header and Task 6's placeholder put the invoice before the stock rows; the reconciled Interfaces block and Task 8 put it after, and the later one wins (R1). The plan's Task 8 race held the GL head; R8 replaced it. The plan said the whole sale's void "puts all stock back"; decision 2 and C4 settled it.

## Planned differences from Python

The contract test replays 66 steps from Python's recording, with 12 planned differences. A register of 14 entries lists the differences the recording cannot show, each with the file and test names that pin it. In shop terms:

- Order numbers (P2). Numbers come from a locked counter per Beirut day. Python counted the UTC day's orders with no lock, so two tills could share a number and the second got a 500.
- Refund cash equals cash handed back (P3). The refund's books entry credits exactly what the customer got back, at the order's own VAT and discount, through the sale's own account (a card sale refunds through card clearing). Python used today's VAT, worked the discount out again after zeroing it (a $1,000 sale at 10% off and 11% VAT credited $1,110 cash for $1,010 handed back), and always credited cash. Pinned by the register's "1010.00 sale refunded as 1 + 1" test.
- The whole-order refund is gone (P4), with a 404 (step `whole-order-refund`). Python's marked the order REFUNDED, reversed the books and left the stock out, so the sale could then be neither voided nor refunded. Imported orders hit by this are a Phase 14 carry.
- Credit sales (P5). A credit sale can be voided only while no payment is applied to its invoice (409 otherwise, step `void-credit-paid`), and the void sets the invoice VOID. An item refund on a credit sale answers 409 (step `refund-credit`). Python left the invoice open (the step `void-credit-open` sits in the last section of the recording, because the two systems change state differently there).
- The receipt says what happened (P6). It carries `status` and each line's `refunded_qty` (steps `receipt-new`, `receipt-partial`).
- Locks. Stock rows are locked `FOR NO KEY UPDATE`, all before any check, sorted per table. Python locked line by line in cart order, which deadlocks opposite carts. Pinned by the races tests.
- A returned piece whose design was fully melted goes back on the count (decision 2). Python skipped melted products on void and refund. The same holds for a product made INACTIVE after the sale (ruling 6): it comes back and reads AVAILABLE.
- Lines in cart order (`line_no`). Python returned them in table order, which moved a line after it was refunded. Python-era imported lines keep a stable but arbitrary order (R17).
- Stricter input:
  - A quantity must be a JSON integer, at most 2147483647 (step `checkout-qty-string`: Python accepted `"1"` and answered 201).
  - A bad `payment_method` is a 422 at validation (step `checkout-bad-payment`: Python 500, after the stock checks). Bad `status`, `payment` and date filters are 422 too (step `list-bad-status`: Python 500).
  - A NUL character anywhere is 422 (Python 500).
  - A discount with more than 2 decimal places is 422 `decimal_max_places` (ruling 10, M2). Python applied 10.125 and stored 10.13.
  - A cart of more than 500 lines is 422 `too_long` (ruling 11, M3). Python had no cap.
  - A discount past the double range (`1e400`) is 422 `decimal_parsing` (R11).
  - A total past the column's size is 422, not a 500 (R15).
- Python 500s become 4xx: a non-credit sale naming an unknown customer is 404 "Customer not found" (Python: a foreign-key failure, 500). An empty `from_date=` or `to_date=` means no filter (R6).
- A discount message prints a JSON number as JavaScript does (`1e2` and `100.0` print `100`; Python `100.0`). The till sends plain numbers, so its messages match.
- Column-scale text in the ledger payload: `gold_rate_at_sale` `"100.00"` (Python `"100.0"`, step `ledger-sales`) and `stone_value` `"0.00"` for a product with no stones (Python `"0"`, R20).
- Receipt unit price is `money(final price divided by quantity)`, Phase 8's rule (Python printed 28 digits). For a quantity above 1 this is a difference with no step of its own; pinned by the "33.33" test in `orders-reads.test.ts`.
- The list adds `id DESC` after `created_at DESC`, so the order is stable.
- CSV cells that start with `=`, `+`, `-` or `@` get a leading `'` (decision 4). Python wrote them as is. The guard comes before the quoting.
- An export with no orders in the range returns the header row, not an empty file (ruling 4). Now pinned by a test.
- A void restores `quantity - refunded_qty` (C3), which also holds for imported data.
- End-of-run chain count: `ledger-verify-end` is 4 rows shorter in Node than Python's (void-credit-paid 2, refund-credit 1, checkout-qty-string 1).
- Two steps differ only in how a 422 echoes input (`checkout-missing-payment`, `void-missing-reason`): FastAPI echoes the container, Node null (Phase 2).
- Also pinned by tests, not in the recording: mass assignment (extra keys such as `status`, `total_usd`, `cashier_id`, `order_number`, `final_price`, `refunded_qty` are ignored); a void of one stock row named on two lines; the Beirut-day number and `beirutDate` edges.
- Inherited: 422 redaction, a trailing slash gives 404, a path id over 100 characters gives 414.

## Mutation and metrics (Task 11, TZ=UTC)

- Suite: 2870 tests, green (from the coverage run: 148 files, lines 99.96%).
- Mutation score 97.38% (covered 98.07%): 4283 killed, 34 timeout, 85 survived, 31 not covered. The first full run (95 minutes, exit 0) gave 97.09% (4266 killed, 38 timeout, 97 survived, 32 not covered, 2 runtime errors); the close-out moved the score up.
- Phase 10's files: the 19 survivors and 5 uncovered mutants were each killed by a new test or listed as equivalent. Killed (commits a4ebc00, 033ebb5): the quantity cap of exactly 100 for a coin or bar, stray ids of another kind on a cart or void line, the refund's per-table locks, a cash void issuing no invoice statement, the list's date and granularity defaults, the receipt with no settings row (500), and a line quantity of 2147483648. Each new test was checked by applying its mutant by hand and watching it fail.
- Listed as equivalent (commit c93f2dd, nine entries): the "order not inserted" guard, the dropped or reworked sort of returned lines (two) and the `select {}` check in `orders.ts`; the `'0'` fallbacks (two) and the `app.post('')` path in the orders routes; and the default discount text. Three older entries were re-pointed to their new lines (`app.ts` 57 to 58 and 97 to 98, `fields.ts` 179 to 190).
- Timeouts re-run alone with the machine quiet: the four in Phase 10's files gave two real kills and two equivalents. Of eleven timeout-kills, four were re-run (three real; `schemas.ts:14` was killed by a new test; `app.ts:58` was equivalent). Seven genuine hangs were not re-run (the JSON parser callback in `app.ts` lines 59 to 62, and two orders-route handlers that never answer), since a hang is a real detection under any load. Two runtime errors (`daterange.ts:85`, `gold-feed.ts:21`) are in unchanged files and are excluded. Thirty-three equivalent entries that were already stale before Phase 10 were left alone and listed.
- Metrics `phase-10`: exit 0, all targets met. src/core 99.9 lines, 97.9 branches, 98.3 mutation; the rest 100, 95.3, 95.9. Complexity at most 10. Lint, type and explicit-any errors 0. Regenerated after the last rebase (commit d3600d2).
- Phase 9's `ar/schemas.ts` survivors showed as timeouts here; they were fixed on main (9a68387).
- Real defects found by review, not by tests: M1 (a void that would lose stock if a line were simplified) and M2 (a discount stored at 2 places but applied at full precision). Both are fixed.

## Carries to later phases

- Phase 11 (supplier side): `ReceiptOut` stays `'BUYBACK' | 'SUPPLIER_PURCHASE'`; the sale receipt has its own `SaleReceiptOut` (R12). A sale relieves what a purchase puts in: the line's cost and stone cost are stored with the sale, and coins and bars use the rate proxy (decision 6).
- Phase 14 (docs/plans/carries/phase-14-carries.md). The ledger names these as carries; they are not yet written into the carries file, because the plan's close-out step for it (Task 11, Step 7) was still open when the ledger closed:
  - Imported Python orders numbered on the cut-over day collide with Node's counter. Seed each day's `ORD{YYYYMMDD}` row from the imported maximum (plan Adjustment 13).
  - Imported orders that Python's whole-order refund marked REFUNDED still have their stock out, and Node can neither void nor refund them. At import, list them for the owner and correct stock by Phase 7 adjustments, or leave them as sold (R16).
  - The till shows the server's raw text on a 3-place discount, and the cart clamps typed discounts to the settings maximum. Give the till a friendlier message if wanted.
  - `csvRow` does not guard numbers (none can be negative today); keep that in mind if Phase 14 reuses it.
  - The frontend branch stays unmerged until Phase 14. Optionally give VOIDED and REFUNDED banners different colours.
- Accountant list (docs/plans/carries/accountant-revisit.md): coins and bars are relieved at the rate proxy, not their cost (decision 6).
- Test and fixture notes: `seed-catalog.sql` writes coin and bar stock with no ledger row, so reconcile on a fresh seeded database shows Lira +3 and bar +1 (fixture, not product). The race tests that read the machine clock can flake if CI runs across Beirut midnight (21:00 or 22:00 UTC).

## Left for the owner

- Nothing is waiting on an answer; all six decisions are made. The items below are for your information.
- Credit sales that were started being paid. A return on such a sale is not possible in the till (decision 5a); the accountant handles it with a journal entry and a manual stock correction until a credit-note feature exists. The till does not offer credit sales today.
- Discounts. A cashier typing more than 2 decimal places is refused with the server's plain text, and a cart above 500 lines is refused. Both differ from the old app (rulings 10 and 11).
- Returns of melted or deactivated designs. A returned piece of a melted design, or of one deactivated since the sale, goes back on the count and the design reads AVAILABLE again. If you would rather a deactivated design stay inactive, it is one condition in the code (R10).
- Old data. Orders that the old "refund the whole sale" button marked REFUNDED have their stock missing; Phase 14's import will list them for you.
- Coins and bars in the books are relieved at the rate proxy, not at cost, so the books' stock value can drift from cost (decision 6, on the accountant's list).
- The receipt after a partial return shows the original line price and "Refunded n of m", while the totals show the reduced amount. That is decision 3's design.
- Nothing was pushed. The branch is local; the plan is a squash merge into main after Phase 9, with the push after main's CI re-run has saved its cache. The frontend commits stay local until you say so.
- Another session's playwright-cli browser session named `default` was left open during the live checks; it was not ours and was not touched.

## Sources I could not place

- The ledger says R21 was accepted; the pre-flight lists rulings R1 to R20. R21 is not in the pre-flight file.
- The live-check report names the frontend head as 9775d1c (unchanged), while the ledger names Task 9's commit as 68fb502 on the same branch.
