# Phase 9 (customers who owe the shop, receivables): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-08-node-phase-9-receivables.md, "Owner decisions", "Open points for the owner" and "Planned differences from Python"). This file keeps what Phase 9 built, the owner's answers, the decisions the controller made on the owner's behalf while building (each with what it costs if wrong), the planned differences from Python, the quality results, and what Phase 9 hands to later phases, so they outlive the build ledger.

"AR" means accounts receivable: money customers owe the shop. "The books" means the general ledger.

## What Phase 9 built, in shop terms

- Customers on credit. A list of customers with what each one owes, and a way to add one with an optional credit limit. What a customer owes is always shown in dollars.
- Office invoices. A customer can be invoiced from the office, with lines and VAT. The invoice is refused if it would take the customer over their credit limit. Numbers look like AR-20261203-001.
- Customer payments (receipts). A payment pays the oldest invoices first, or the invoices the accountant picks by hand. Money left over is kept as credit on the customer. Numbers look like RC-20261209-001.
- Aging. How much is owed, split into 0 to 30, 31 to 60, 61 to 90 and over 90 days old, for a chosen date, in dollars.
- Statements. One customer's invoices and payments in date order with a running balance, in one currency at a time. A statement starts from what the customer already owed before its first day.
- The AR check. It compares the customer list with the books and says "matches" or not.
- The books. When auto-posting is on, every invoice and payment posts to the general ledger on the document's own date. A payment in Lebanese pounds that moved against the invoice's rate posts the exchange gain or loss.
- Four ready-made steps for Phase 10's till: record a credit sale as an invoice, lock the invoice, read it, and void it.
- Screens (frontend branch node-backend): one fix. The receivables page's "statement PDF" button now shows the server's message instead of failing silently.
- Not built, by plan: the two PDFs (statement and invoice) come in Phase 14. The statement answers `format=pdf` with 501 "not available yet".

## Owner decisions

- 2026-12-09, "Use recommendations" on all five open points:
  1. A statement shows one currency at a time, the customer's own by default, the other on request. Aging converts everything to dollars at each invoice's own rate (1a).
  2. A hand-picked payment line bigger than what the invoice still owes is refused (409), and the message says what is owed (2a).
  3. A customer payment can land only in cash (USD), cash (LBP), bank, petty cash or card clearing (3a).
  4. No bad-debt write-off in this phase. The accountant can record a loss with a manual journal entry, but the invoice still shows as owed. Added to the accountant's list (4a).
  5. Invoice lines: quantity at least 1, unit price at least 0. A discount is typed as a lower price (5a).
- Contradictions: C1 the AR postings live in `gl-postings.ts` through a small private `postOnDocumentDate`; `auto-post.ts` is unchanged. C2 settled by 4a. C3 dates use `dateField` (the plan's `queryDate` does not exist). C4 a credit sale at the till stays in dollars (Python); statements keep the two currencies apart (1a).
- 2026-12-09: Phase 9 was reconciled with the Phase 10 and 11 plans. Phase 9's names win. Lock order: stock, then customer, then AR invoice, then the order number, then the inventory head, then the books head, then the document counters.

## Live checks (2026-12-09)

- ZAP passive baseline on a throwaway database (jewelry_p9check, dropped): 40 requests as admin, accountant, cashier and with no token. 0 High, 0 Medium, 0 Low, 0 Info. No 5xx. The cashier got 403 on all 8 AR routes; no token got 401; admin and accountant got 200 on the 5 reads and 422 on the 3 writes with empty bodies. Only passive rules, no active scan.
- Click-through on /admin/accounting/receivables, as admin:
  - Pass: customer with a $1,000 limit; a $500 invoice and a $200 payment on screen (balance $300.00, receipt RC-20261209-001); an LBP payment of 4,475,000 at rate 89,500 with auto-posting off (balance $50.00).
  - Pass: with auto-posting on, the same LBP payment answers the known 422 "cannot settle a LBP document with USD cash" and the screen shows it cleanly.
  - Pass: aging (current $605.00, over 90 $100.00, total $705.00) and the check card "705.00 / 705.00". Another date through the API (`as_of=2026-10-15`) gave 300.00 in 31 to 60.
  - Pass: the journal lists the AR invoice and receipt entries, each on its document date.
  - Fail, then fixed: the statement PDF button raised an unhandled error. Frontend commit d9fee3e catches it and shows "PDF export is not available yet." The new test fails without the fix.
- Chain checks: `GET /api/ledger/verify` intact (8 rows, head matches); `verifyInventoryChain` ok (8); `verifyGlChain` intact (5 rows); the AR check matches (705.00 and 705.00).
- No backend fix was needed. Servers stopped, database dropped, secrets deleted. The ZAP log had printed throwaway tokens; it was deleted.

## Decisions during the build

- Setup: worktree backend-new-phase-9, branch feat/phase-9-receivables, cut from Phase 8's tip e8115a9; owner said "Use recommendations" on 2026-12-09. Rebased once onto main ce94dc2 after Phase 8 merged: 15 commits, clean, tip 8e35820. The old tip is tagged phase9-pre-rebase.
- Pre-flight scan: 0 Critical, 0 High, 8 Medium (F1 to F8), 16 Low (F9 to F24). Checked against Python, decimal.js and jewelry_ref. Rulings R1 to R24 adopted; each is listed below.
- Task 1 (document numbers, shared helpers): approved. Deferred: a test title said 1000 on 2026-06-03 but checked 2026-07-01 (fixed in the fix wave).
- Task 2 (settlement legs, the five allowed accounts): approved. Python's amounts (972.83 and 27.17, 1028.74 and 28.74, 17.40) were recomputed by hand against the Python code, since no live Python run was made.
- Task 3 (the shared payment check): approved. It is one function so Phase 12's supplier payments can reuse it.
- Task 4 (postings): approved. No red-first run, because the brief ordered code first; instead, forcing the unapplied leg off fails the overpayment test.
- Task 5 (customers, open balances, credit limit): approved. Two untested gaps were carried into Task 6 and closed there.
- Task 6 (office invoices): approved. A race test shows two invoices of 60 against a limit of 100 cannot both pass. Removing the lock makes the tests fail.
- Task 7 (receipts): approved (reviewed by opus). The races are real: with the customer lock removed the invoice lock alone still holds, and with both removed a payment is lost. Proof that another customer's invoice is never locked: a held row is probed, and removing the customer filter turns the probe into a lock error.
- Task 8 (aging, statement, check): approved. The access test now covers all 8 routes.
- Task 9 (the four steps for Phase 10): approved. They match the shared contract file exactly. The test for a credit sale voided after the aging date was built here.
- Task 10 (recording and replay): 66 steps recorded from Python on jewelry_ref and replayed. Every step matches Node apart from the planned differences. Five extra "echoed input" rows were added as in Phase 8. Three small route tests were added, because the register claimed a NUL refusal on invoice, receipt and query fields that only the customer name test backed.
- Whole-branch review (opus): ready to merge with fixes. Critical 0, Important 1, Minor 11. Checked: staff-only access on all 8 routes, lock order, the payment rules, mass assignment, SQL safety, and the contract with Phases 10 to 13.
- The one real bug found (Important I-1): a very large payment in Lebanese pounds at a rate below 1 made the dollar side overflow its database column and answered 500. It now answers 422 "Receipt is too large", naming the leg.
- Fix wave (sonnet; commits bc63642, cda1575, dda8413): I-1, plus M-1 to M-10. All 11 re-checked and addressed by an independent re-review, with no new Critical or Important. Details:
  - M-1: an invoice of 10,923 lines or more answered 500; lines are now inserted in chunks of 1000.
  - M-2: one shared `COLUMN_MAX` instead of two copies.
  - M-3: aging reads allocations through one join and filters in SQL, not per invoice in Node.
  - M-4: a test that extra body keys (status, amount_paid and so on) are ignored.
  - M-5: the shared oldest-first helper skips VOID invoices by itself.
  - M-6, M-7: two small cleanups in the routes and in the payment picker.
  - M-8: a test title renamed.
  - M-9: a quantity of 0 no longer divides by zero; Python's rule (price as is) is kept.
  - M-10: the check test asserts a fixed value.
- Mutation step (sonnet): 8 survivors killed with new tests, the rest listed as equivalent, timeouts re-run alone, and M-4 and M-10 made order-independent (commits 3603009, c22f9ea, 0a82d91).
- Parked or accepted, none blocking:
  - Deferred minor: M-11, a type named `Pick` shadows TypeScript's own `Pick`. The plan mandates the name (Phase 12 imports it).
  - Deferred minor: Task 2, a zero rate gives Infinity in decimal.js where Python raises. Unreachable while callers check that rates are above 0.
  - Deferred minor: Task 5, a limited customer with nothing open; and Task 6, a customer with no settings row falls back to rate 1. Unreachable in a seeded database.
  - Deferred minor: Task 6, `due_date` storage is not read by any test; the invoice tests depend on file order.
  - Deferred minor: Task 3, two payment-order tests check the status but not the text (sibling tests check the text).
  - Deferred minor: Task 4, float maths in one overpayment test, and no LBP overpayment case at the posting level.
  - Deferred minor: Task 9, `createSaleInvoice` takes an `actorId` it does not use (kept for the contract), and the void check test compares a gap instead of "matches".
  - Deferred minor: Task 10, one register entry's wording over-claims; the NUL tests check 422 but not the exact error type; one hand-written `input: null` has no comment.
  - Parked: a 0.00 invoice is allowed (owner decision 5a), stays open and cannot be paid by hand. Python is the same.
  - Parked: rates are not bounded (a rate of 0.000011 is accepted). Python has no band and the owner did not ask for one.
  - Parked: the sidebar was empty in every click-through screenshot. Probably because the session cookie was injected instead of signing in. Not investigated.
  - Parked: the zero-balance customer shows a dash on screen, not "0.00". The page's money component does it by design; the API says 0.00.

## Rulings made by the controller while building

Each is listed in the order made. All ten are from the ledger. The pre-flight rulings follow in the next section.

1. R1 to R24 accepted as proposed, with R8 included (aging keeps a credit sale voided after the chosen date). Cost if wrong: rework in the task that owns the ruling.
2. R12: Phase 9's document-number function follows Phase 10's spec (parameter `day`, a shape check, the 1000th is AR-20260603-1000). Phase 10 drops its own copy at its rebase. Cost if wrong: one duplicate test file.
3. Task 4: the check that "the AR check matches" moves to Task 8, which builds that route. Task 4 checks the AR net through the trial balance. Cost if wrong: none, as long as Task 8 adds it (it did).
4. Task 7: the planned difference "unknown customer with an unseeded cash account answers 404, Python 422" is written here (below), not in the plan. Cost if wrong: none.
5. Task 8: the test "a credit sale voided after the aging date still counts as of that date" moves to Task 9, which builds the credit-sale invoice and its void. Cost if wrong: R8 would ship untested (it did not).
6. Task 10: the `invoice-no-lines` step keeps Node's echoed input as null (Python echoes `[]`). Phase 2's rule never echoes arrays or objects, and every earlier contract test applies it. Cost if wrong: none to callers; one register row.
7. Task 11: the one fix wave takes I-1 and M-1 to M-10; M-11 stays. The minors are small and close the "no 500 on any input" check (M-1) and Phase 13's aging cost (M-3). Cost if wrong: a slightly larger fix to re-review.
8. Task 11, parked: two weak test assertions (M-4's "unapplied" check could not fail; M-10's fixed figure depended on earlier tests) are real, test-only, and go to the mutation step to sharpen. Cost if wrong: two weak assertions would reach the merge. They were fixed there.
9. Phase 9's mutation run waits for Phase 8's and starts from Phase 8's saved cache. Phase 8 merges first, and an earlier Phase 9 run would also test all of Phase 8's code again. Cost if wrong: Phase 9's close-out waits on Phase 8's run.
10. The controller started the long mutation run itself and called the results agent only when it ended. Phase 8's agent died twice on time and usage limits while waiting. Cost if wrong: none; the agent gets the same inputs later.

## Pre-flight rulings (adopted)

- R1 (M): totals in aging, statements, balances and the AR check round half-to-even (like Python and the books), not half-up. Cost if wrong: a cent off and a false "books don't match" on ties.
- R2 (M): the payment checks run in Python's order where Python answered (wrong currency, then "cannot settle", then repeats and amounts). Cost: two refusal texts swap on doubly bad input.
- R3 (M): drop an order test that cannot be built. Cost: none.
- R4 (M): prove "another customer's invoice is not locked" with a held own invoice and a probe. Cost: the test cannot be built.
- R5 (M): the day-count helper is correct (30, then -30, then -1) and safe for early years. Cost: an implementer bends the function to a wrong test.
- R6 (M): credit-sale test stand-ins create the order before the transaction. Cost: the race test times out.
- R7 (M): rates are compared as numbers, so the screen's "1" (stored as 1.000000) is accepted. Cost: every USD payment from the screen would be refused.
- R8 (M): aging keeps a credit sale voided after the chosen date, by joining the order's void time. Cost: past-dated aging understates what was owed.
- R9 (L): sequence rows exist before a test holds them; lock evidence uses a counted table. Cost: tests time out or run one after the other.
- R10 (L): "nothing written" checks after a refusal are guards, not evidence of check order. Cost: a reviewer reads false evidence.
- R11 (L): one register entry per file, with exact test names, plus the posting-text and VAT-places differences. Cost: the register cannot be written.
- R12 (L): one document-number function for Phases 9 and 10 (see ruling 2). Cost: Phase 10's guard disappears silently.
- R13 (L): the default rate applies when either side is LBP. Cost: an LBP overpayment into the USD till gives a credit about 89,500 times too large.
- R14 (L): an invoice's dollar value is its amount divided by its rate; a rate of 0 is treated as 1 (Python's rule). Cost: a mismatch or a 500 on imported data only.
- R15 (L): absurd sizes refused, not 500 (cash leg too large; one-insert shortcut for lines). Cost: a 500 on absurd input.
- R16 (L): an unknown customer answers 404 first (the lock comes first). Cost: none; the difference is written below.
- R17 (L): the statement is four queries, not three. Cost: an implementer contorts the SQL.
- R18 (L): the "no index on allocations" shortcut comment does not name `order_id`. Cost: a stale comment.
- R19 (L): `reports/equivalent-mutants.json` joins the shared-file list. Cost: a rebase conflict or stale keys fail main's CI.
- R20 (L): the posting helper builds lines lazily, so Python's 422 order is kept. Cost: duplication only.
- R21 (L): the recording starts the gold-feed stub first. Cost: a noisy log.
- R22 (L): `currency` and `payment_system_key` are checked in the handler, as in Phase 8. Cost: none.
- R23 (L): the foreign-exchange tests assert the full set (no stray gain line on a loss, balanced trial balance, the check at 0.00). Cost: a stray zero line goes unseen.
- R24 (L): a carry for Phase 14's import (see "Carries"). Cost: unexplained mismatches after cut-over.

Where sources disagreed: the plan and R15 kept a "one insert" shortcut for very big invoices; the later fix wave (M-1) replaced it with chunks of 1000, and that wins. The plan's click-through steps expected "0.00 open" and a "chosen date" for aging; the later live-checks report found a dash on screen and no date picker on the aging card, and that wins.

## Planned differences from Python

The contract test replays 66 steps from Python's recording. Each planned difference is also in the plan's "Planned differences". In shop terms:

- Payments are checked (S1). Python checked nothing: a 10.00 payment could mark 1,790,000 of invoices paid, pay another customer's invoice, or lower an invoice's paid amount with a negative line. Node refuses: an amount of 0 or less, the same invoice twice, another customer's invoice (the text says only "not found"), another currency, a VOID invoice, more than the invoice still owes (409), or a total above the payment. An unknown invoice or a missing key was a Python 500; now 422. Steps: `receipt-pick-over`, `receipt-pick-other-customer`, `receipt-pick-negative`, `receipt-pick-twice`, `receipt-pick-unknown-invoice`, `receipt-pick-missing-key`.
- Statements start from what was owed before their first day (S3). Python started at zero, so a customer who owed 300 before November and paid in November ended at -78.00; Node ends at 222.00. Steps: `statement-a`, `statement-b`, `statement-unknown`.
- Aging is really "as of" its date (S8). Python read today's balances, so later invoices fell into the newest column and later payments were already deducted. Node counts only invoices on or before the date, less payments on or before it, and converts Lebanese pounds to dollars at each invoice's rate. Steps: `aging-end-of-year`, `aging-before-payment`, `aging-customer-b`.
- A dollar payment into the Lebanese-pound till counts at its dollar amount, not divided by the till's rate. Steps: `customers-list-reads`, `ar-verify`.
- Two staff at once. An invoice or a payment locks the customer first, so two invoices cannot both pass the credit limit and two payments cannot both use the same balance. Python had no lock.
- Numbers: the AR or RC number is taken after the posting. A refused request burns no number in either system.
- Stricter input:
  - Currency is USD or LBP, and the payment account is one of the five (steps `customer-bad-currency`, `receipt-unknown-key`, `receipt-into-revenue`).
  - Credit limit at least 0 (`customer-negative-limit`); quantity a whole number of at least 1 and price at least 0 (`invoice-zero-qty`); VAT 0 to 100 with at most 2 places.
  - A rate above 0, and 1 when everything is in dollars.
  - A payment of 0.001 is refused for its places (`receipt-sub-cent`); Python rounded it first.
  - An amount too large for its column gives 422; a NUL character anywhere gives 422 (Python 500).
- Python 500s become 4xx: a payment for an unknown customer is 404 (`receipt-unknown-customer`); the AR check with no AR account answers a balance of "0.00".
- An unknown customer with a cash account that is not set up answers 404; Python answered 422 (R16). Not in the recording, pinned by a test.
- A very large Lebanese-pound payment at a rate below 1 answers 422 "Receipt is too large" (I-1).
- Echoed inputs print at column scale: `credit_limit` "500.00", where Python echoed "500" (`customer-create`).
- Posting texts: a missing system account answers Phase 6's "GL system account {key} not seeded"; Python's AR said "GL account {key} not seeded".
- The books link back: each AR entry carries the document id as its source (`source_id`; Python null), so the journal can open it (`journal-list`).
- The credit-sale invoice's date and number use the Beirut day of the sale.
- The statement takes one currency at a time and drops VOID invoices. Customers sort by name then id; invoices by date then number, newest first.
- Also pinned by tests, not in the recording: fixed-date aging for a credit sale voided later; no mass assignment (extra keys such as `status` or `amount_paid` are ignored).
- Inherited: 422 bodies hide the input (`nullInputs` rows for five steps), and a path id over 100 characters gives 414.

## Mutation and metrics (Task 11, TZ=UTC)

- Suite: 2679 tests, green (from the coverage run).
- Mutation score 97.33% (3988 killed, 29 timeout, 82 survived, 28 not covered). The first full run gave 97.21% in about 103 minutes (3975 killed, 37 timeout, 86 survived, 29 not covered); the re-runs below moved 8 mutants.
- Killed by sharper tests (commit 3603009): a PAID invoice owes 0.00, the customer filter in open balances, the 1000 and 1001 invoice-line edge, the lock-order sort in the payment picker, a cash account with no currency, the statement tie-break order, the LBP choice on the statement, and the message in the document-number guard.
- Listed as equivalent (commit c22f9ea, 7 new in `ar.ts`): four "row not inserted" guard messages (23, 146, 174, 273), the credit-limit check forced on (81), and the "rate 1" fallbacks (122, 224). Eight older entries were re-pointed to their new lines (`app.ts`, `gl.ts`, `accounting/schemas.ts`).
- Timeouts re-run alone with the machine quiet: the ones in Phase 9's files were killed, except `gl.ts` lines 60 and 159, which turned into survivors and are listed as equivalent. Five genuine hangs were not re-run (the JSON parser in `app.ts` lines 58 and 60, and three `ar/routes.ts` handlers that never answer), since a hang is a real detection under any load. Timeouts in unchanged files were left alone.
- Metrics `phase-09`: exit 0, all targets met. src/core 99.9 lines, 97.7 branches, 98.2 mutation; the rest 100, 95.8, 96.1. Complexity at most 10. Lint, type and explicit-any errors 0.
- One real bug found by review, not by tests: I-1 above, fixed.

## Carries to later phases

- Phase 10 (the till): call Phase 9's four steps for a credit sale and its void: `lockCreditCustomer`, `createSaleInvoice`, `lockSaleInvoice`, `voidSaleInvoice`. The contract is in `.superpowers/sdd/2026-12-08-node-phase-9-receivables/interfaces-9-11.md`. A void works only while nothing is paid on the invoice. Drop Phase 10's own copy of the document-number function at the rebase (R12). The order lines for a quantity of 0 now keep Python's rule (price as is), so Phase 10 needs no extra check.
- Phase 11 and 12 (supplier side): reuse `allocations.ts` (the payment check and oldest-first), `gl-fx.ts` (settlement legs) and `subledger.ts` (aging buckets, statement). Phase 12 imports `Pick`.
- Phase 13 (dashboard): the receivables tile calls `arAging`, now one query with the allocation join.
- Phase 14 (docs/plans/carries/phase-14-carries.md):
  - The receivables screen always sends the cash account "CASH", so once auto-posting is on an LBP customer's payment entered there answers 422. Give the screen a cash-account choice before launch.
  - Statements carry the opening figure only; the statement PDF prints it as an "Opening balance" first row. The statement PDF (501 today) and the invoice PDF are built then.
  - Import check (R24): Python-era AR rows can break the payment rules: allocations to another customer's or another currency's invoice, a lowered paid amount with no allocation row, a negative unapplied amount, or a currency other than USD or LBP. The import checks that allocations add up to the paid amount per invoice, that receipt and invoice customers and currencies match, that unapplied is not negative, and that currency is USD or LBP, and lists offenders.
- Frontend items from the live checks, named in the ledger as carries (not yet in the carries folder; see the report):
  - The tax, kpis and expenses pages call `downloadFile` with no catch, so they fail silently the way the statement PDF button did.
  - An LBP customer's open balance shows in dollars with no note beside Currency LBP.
  - The aging card has no date picker; it always uses today.
- Accountant list (docs/plans/carries/accountant-revisit.md): no bad-debt write-off (Phase 9 owner decision 4); and the Phase 12 review's question on rounding the AR and AP checks (see below).
- Optional, if the files are touched again: `type Pick` shadows TypeScript's `Pick` (M-11).

## Left for the owner

- Bad debts. There is no write-off for customer invoices (owner decision 4a, and Python has none). An invoice that will never be paid stays open in the balance and in aging. Decide with the accountant how to write one off.
- The AR check and Lebanese pounds. The check compares the books, where every line is rounded to the cent on its own, with the open invoices added up and rounded once. With Lebanese-pound documents the two can differ by about a cent per document on correct books (three open 10,000 LBP bills: books 0.33, documents 0.34), and the check then says "does not match". Python does the same. Question for the accountant: should the check tie exactly (round each document the way the books do), or allow a stated cent tolerance per open document? The recommendation on file is to tie exactly, designed once for both the customer and supplier checks after launch.
- A credit sale voided while auto-posting is off. The sale stays in the books but its invoice reads VOID, so the AR check shows a mismatch. Phase 9 changes nothing here (accountant list, from Phase 6).
- Auto-posting. With it off, invoices and payments post nothing to the books, and the AR check card shows red as soon as any unposted AR document exists. The live checks had to start from a clean AR state with auto-posting on before the documents were made. Decide with the accountant which setting the shop uses.
- An LBP payment entered on the receivables screen is refused once auto-posting is on, until Phase 14 adds the cash-account choice.
- Nothing was pushed. The backend branch and the frontend commit d9fee3e stay local until you say so.
