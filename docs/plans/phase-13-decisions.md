# Phase 13 (reports, statements, Excel and the dashboard): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-09-node-phase-13-reports.md, "Open points for the owner", "Owner decisions" and "Planned differences from Python"). This file keeps what Phase 13 built, the owner's answers, the decisions the controller made on the owner's behalf while building (each with what it costs if wrong), the planned differences from Python, the quality results, and what Phase 13 hands to later phases, so they outlive the build ledger.

"The books" means the general ledger. "The statements" are the income statement (profit and loss), the balance sheet and the cash flow. "KPIs" are the accountant's ratios: days of stock (DSI), days to collect (DSO), days to pay (DPO), the cash cycle (CCC), margins and the current and quick ratios. "Base" is a ledger line's dollar figure. "The clearing account" (METAL_CLEARING) holds the grams of a cash gold purchase until they reach stock. "The oracle" is a copy of Python's dashboard code that the Node dashboard is compared with. "G7", "P8" and "P9" are finding names from the audit (docs/audit-2026-11-29.md); "R-3" and "R-4" are rulings in docs/plans/2026-12-09-phases-12-14-open-points.md. The plan explains each where it is used.

## What Phase 13 built, in shop terms

- The three statements for any period: income statement, balance sheet (with the gold held per karat) and cash flow. Every figure is in dollars from the books' base column, so a sale paid in pounds counts at its dollar value. Stone cost is now part of the cost of goods sold (G7), the gold schedule no longer nets in the clearing account's grams (G7), and the cash flow adds pounds as dollars no more, so it reconciles (G7).
- The account statement: one account's lines over a period with a running balance, as JSON or Excel.
- KPIs for any period, with stone in the cost of goods sold and stone stock counted as stock (owner decision 7).
- Excel downloads for all eight of Python's exports: trial balance, general ledger, the three statements, the account statement, KPIs and the quarterly VAT return. The files have Python's sheets, titles, headers, rows and bold rows, in English (owner decision 8). They stream to the browser as they are written, so a large ledger does not sit in the server's memory. The file name keeps only letters, digits, dot, dash and underscore.
- The owner's dashboard (admin only): today's and the week's sales, the 14-day chart, grams and making charges sold, top sellers, stock and its aging, loss prevention, profit, cash and the VAT position. A 3-line void counts as one void, not four (P8); units sold count quantities, not lines (P8); profit counts the stone's cost and the order's discount (P9); a sale with one item returned keeps the items that were kept (owner decision 6). One load reads everything in one snapshot on one connection, so it cannot slow the till.
- The statements' PDF answers 501 "PDF export is not available yet." until Phase 14 builds it.
- Not built, by decision: Arabic Excel files (decision 8), Excel for customer statements (Python has none), stone in the dashboard's stock value (R21), any change to the screens (the frontend calls these routes as they are).

The routes are five new ones under `/api/accounting/statements` (income statement, balance sheet, cash flow, account statement, KPIs) and the dashboard at `/api/reports/dashboard`; the trial balance, the general ledger and the VAT return gain their Excel answer. The statements, KPIs, trial balance, general ledger and VAT return need accounting access (accountant or admin); the dashboard needs an admin. One new dependency, `exceljs` 4.4.0, pinned exact, with its `unzipper` forced to 0.12.5 (ruling 3). No migration, no new index, and nothing in the phase writes to the database.

## Owner decisions

- 2026-12-09, "Use recommendations" on all fourteen points of the combined Phases 12–14 open-points file; Phase 13's are points 6 to 8:
  6. A sale with one item returned (open point 1): the dashboard counts what was kept, its total after the return and the units, grams and profit of the items kept; a sale returned in full, or voided, counts nowhere (6a). R5 and ruling 2 read it as "only lines with something kept".
  7. Stones as stock (open point 2): stone stock counts as stock in the KPIs (average stock, quick ratio), and paying for stones is "Supplier & purchase payments" in the cash flow (7a).
  8. The Excel files stay in English, as today; names typed in Arabic stay Arabic (8a).
- Contradictions, resolved as recommended: C1 Python's dashboard oracle stays untouched and the updated one is a marked copy in `tools/ref/dash_oracle.py`; C2 the statements' PDF waits for Phase 14 (501 until then); C3 the cash flow reports `reconciles` rather than refusing to answer.
- Rulings R-3 and R-4 of the combined file: launch day includes pressing "Adopt seeded accounts" (R22 adds a check for it); a missing VAT account gives the dashboard a clear 422 instead of a crash (R6).

## Live checks

Backend worktree at 028a914 (the fix wave's tip before the rebase; a81a6d0 now), frontend `node-backend` at 4994d77 (unchanged), on a throwaway database `jewelry_p13check` (dropped). The seven Review Focus 1 entries were posted through the journal API; auto-posting stayed off.

- ZAP passive baseline: 312 requests over all 9 routes for four identities (no token, cashier, accountant, admin), each as JSON, `format=xlsx` and `format=pdf`, plus 106 edge shapes for the accountant and admin (start after end, year 0000 and 10000, 30 February, NUL, 10,000-digit dates, every shape of `format` and `lang`, empty, NUL, 10,000-character, SQL-like, encoded-path and header-injection account ids, odd VAT years and quarters, a trailing slash). 0 High, 0 Medium, 0 Low, 0 Informational. No 5xx apart from the ten planned PDF 501s; no error-level log line. Passive rules only.
- Roles: no token got 401 on all 9 routes; a cashier 403 on all 9; the accountant 200 on the eight accounting routes and 403 `Admin access required` on the dashboard; the admin 200 on all 9.
- Click-through (admin, headless browser), 5 of 5 pass, every figure equal to Review Focus 1:
  1. Statements, Q1 2026: income cost of goods 750.00, gross 500.00, opex 300.00, net 200.00; balance sheet total assets 7,432.00, balanced, K21 4.000 g; cash flow sales 1,382.00, purchases −1,250.00, expenses −300.00, owner 7,100.00, closing 6,932.00. Three Excel files; the PDF button shows "PDF export is not available yet."
  2. KPIs, Q1: DSI 30.00 days, turnover 3.00, gross margin 40.00 %, net margin 16.00 %, current ratio 56.30, quick ratio 52.52 (all checked by hand). The Excel file's CCC inputs read "DSO None + DSI 30.00", as Python's do.
  3. Trial balance (11,782.00 each side, balanced, K21 nets to zero) and general ledger of cash (closing 4,082.00): both Excel files, no more refusal.
  4. VAT return, Q1: output 132.00, input nil, net payable 132.00; the Excel file has both sheets.
  5. Dashboard after a sale, a 3-line order voided and a 3-ring sale at 10 % off with one ring refunded: 1 voided order; today's revenue 1,726.34 (the net); 19.000 g sold; top sellers by quantity; gross profit 130.63, checked by hand, and it counts the discount (without it about 216.60).
- The seven Excel files were read back with exceljs, not openpyxl (not installed; installing it would have been an unrequested download). An open in Python's openpyxl or in Excel itself is left to the owner.
- Chain checks: ledger verify intact (24 rows); `verifyInventoryChain` ok (24); `verifyGlChain` intact (7, exactly the seven posted entries), so nothing in Phase 13, ZAP's requests included, wrote to the books or the stock.
- Observed, not changed: the dashboard answers 503 "No gold rate available yet" until a rate is fetched (planned); `seed-reports.sql` cannot be loaded after `npm run db:seed` (the twelve system accounts already exist), so the agent inserted its bank accounts and Q1 periods by SQL; the balance sheet's "as of" and the tax quarter default to today and Q2; the 7-day chart's axis rounds to whole thousands (existing screen behaviour).
- A slip, contained: one unquoted shell variable printed the three generated passwords of the throwaway database; all three were regenerated and re-hashed before ZAP ran, the JWT secret was never printed, and the database and credentials file were deleted.

## Decisions during the build

- Setup: worktree backend-new-phase-13, branch feat/phase-13-reports, cut on 2026-12-09 from Phase 12's plan commit (Phase 11's tip 49d6d5f below it); the owner said "Use recommendations" that day. Rebased twice onto Phase 12's growing branch (2026-12-10: onto 304ed39 for the VAT return, tag phase13-pre-rebase-12; onto f57f67e for Phase 12's recording, one conflict in `tools/ref/README.md`, tag phase13-pre-rebase-12b). On 2026-12-21, after Phase 12's squash merge, moved onto main 3574342 with `git rebase --onto main f57f67e` (tag phase13-pre-rebase-main; 17 commits, no conflicts). The branch now stands at 22 commits on main 3574342, HEAD 39eead2 before this file. The ledger's commit hashes below are pre-rebase; "Sources I could not place" maps them.
- Pre-flight scan (preflight.md, 2026-12-09): 23 findings, 0 Critical, 0 High, 7 Medium, 16 Low. The scanner worked the Q1 statements, the KPIs, decision 6's three-ring sale and the receivables differences by hand and checked exceljs 4.4.0 with Context7; one cross-plan ordering gap (F1). Each finding F`n` has the ruling R`n`, listed below.
- Task 1 (the Excel writer, the download headers, the Excel reader for recordings; 9c28b1a, 0413f41, 5cd1f1c; sonnet): `npm audit` showed a high advisory in exceljs's `unzipper` (ruling 3); R12's strip was not needed (ruling 4). Review found one Important: the column-width code spread every row into `Math.max`, which crashes above about 100,000 rows; fixed with a running maximum and a 200,000-row test. 50,000 rows streamed in about 1.7 s with 34 MB of heap. Deferred: listed under "Carries" (test and tooling notes).
- Task 2 (trial balance and general ledger in Excel; fd05990; sonnet): approved first time; both sheets compared cell by cell with the JSON. Deferred: listed under "Carries".
- Task 3 (the statements, G7, decision 7; 1df8e9f; opus): approved first time. The implementer ran Python's three functions on the Q1 fixture: every "Python:" figure matched, and each G7 fix fails on Python's rule. The reviewer worked Q1 by hand. A cash-to-bank transfer always nets to zero in dollars, so the "Transfers" line is dropped, as Python lists only non-zero categories. Carry: `cashFlow` runs inside one snapshot (done in Task 4; Phase 14 Task 5 must do the same). Deferred: listed under "Carries".
- Task 4 (statement routes and their Excel; 4c5c716; sonnet): approved first time; every statement reads in one snapshot; the PDF answers 501. The brief's June running balances (6000.00, 5850.00) were pinned as 10082.00, 9932.00, because the shared fixture also holds Q1's 4082.00. Deferred: listed under "Carries".
- Task 5 (KPIs; c32b0f8; sonnet): approved first time. The reviewer checked Python's fixture by hand (DSI 70.71, DSO 52.50, DPO 12.86, CCC 110.36; rounded parts would give 110.35, so the unrounded rule is pinned). Deferred: listed under "Carries".
- Task 9, Python half (the dashboard oracle: `dash_oracle.py`, `dash-oracle.sh`, the generated `dashboard-oracle.json`; f99c72e; opus): split from its replay (ruling 5); every hand-worked figure matched (live case profit 400.71 against legacy 409.07, units 4/4/4/1 against 4/3/2/1). Rulings 6 and 7.
- Task 7 (the dashboard core, P8, P9, decision 6; 14f6039; opus): approved first time; the reviewer traced the three-ring line (partly refunded, 10 % off, a stone) by hand through every section; 19 statements for a small and a large shop; summer and winter Beirut midnights pinned. Frontend carry: a purchase with no date shows "01 Jan 1970". Deferred: listed under "Carries".
- Task 8 (the dashboard route; 10cc5af; sonnet): approved first time; admin check before any read; R6's 422 tested. Ruling 8 (the midnight flake). Deferred: listed under "Carries".
- Task 6 (the VAT return in Excel; 0741f12; sonnet): approved first time; matches Python's `_vat_sheets`; Phase 12's 501 test renamed "format=xlsx → an Excel file" and its register row removed (R1). Deferred: the tests use output-only data (the final review found the recording would catch a swapped row; stays).
- Task 9, replay (21e8376; opus): 6/6; Node equals the updated oracle on every case apart from R2's planned receivables in the live and override cases; the legacy and updated oracles differ only on R3's sets; Python's rules put back one at a time each fail. Approved with the Python half. Deferred: listed under "Carries".
- Task 10 (recording and replay; 4cfbde9; opus): waited for Phase 12's live checks (ruling 9). 38 steps recorded from Python on `jewelry_ref`; 9 planned rows, all as the plan expected, with two more figures on `kpis-q1` (DPO's cost of goods 750.00 and CCC's DSI 30.00, both G7's rule); register rows for R6, R7 and R12. The reviewer recomputed every planned Node value by hand from the seven entries. Deferred: the plan's table under-listed those two figures (resolved in the fix wave); the rest listed under "Carries".
- Whole-branch review (Task 11 Step 1; opus; code review, ponytail-review and a security-audit lens over the branch): Approved, 0 Critical, 0 Important, 6 Minor. Review Focus 1–5 hold; Phase 11's real postings have the recording's shape, so G7 holds on real data, not only the fixture; no earlier test deleted or skipped.
- Fix wave (sonnet; 2c01555, df7e0fa, 028a914; ruling 10): the plan's `kpis-q1` row lists DPO's cost of goods and CCC's DSI; the dashboard route's unused `clock` option is gone; a download that fails mid-stream is now logged before the stream is destroyed (with a test). Re-review: approved, no finding in scope.
- Live checks (Task 11 Steps 5–7; sonnet; rulings 11 and 12): above. No fix needed.
- Mutation step (opus; Task 11 Steps 3 and 4): results below.
- Parked or accepted, none blocking:
  - Final review Minor 2: the recording's Excel reader checks bold in column A only (ruling 10; a carry).
  - Final review Minor 4: `lang` has no `'en'` default (ruling 10; Phase 14's handlers already default it; a carry).
  - Final review Minor 6: the deferred minors re-checked; none compounds.
  - Declined to judge: the column widths differ from Python's by up to two characters (planned, not recorded); a future change to Lebanese daylight saving is read from two clocks (Postgres's for grouping, Node's for windows; pinned for today's rules only).

## Rulings made by the controller while building

Each is listed in the order made. All twelve are `Ruling:` lines in the ledger. The pre-flight rulings follow in the next section.

1. R1 to R23 accepted as proposed; the scanner worked the statements, the KPIs, decision 6's three-ring sale and decision 7 by hand and checked exceljs 4.4.0 with Context7. Cost if wrong: rework in the owning task.
2. R5 (only lines with something kept form dashboard rows) is the full reading of owner decision 6, not a new rule. Cost if wrong: a fully returned item inside a partly returned sale shows again as a 0-unit row.
3. exceljs's `unzipper` is forced to 0.12.5 (GHSA-2756-j7rr-9464, a Zip Slip, high). The fix exists, so it did not go to the owner; exceljs loads `unzipper` only in its streaming reader, which no code of ours uses. After it, `npm audit` shows 0 high and 6 moderate (archiver, archiver-utils, glob, rimraf, uuid, zip-stream), listed and left. Cost if wrong: the recording tools read Excel through jszip, unaffected; worst case a one-line revert.
4. R12's control-character strip stays out: R12 made it conditional on the `\u0001` test failing, and it passes because exceljs drops the character itself. Cost if wrong: none; the test pins the behaviour.
5. Task 9 is split: its Python half (the oracle, the script, the recording) runs while Phase 13 waits for Phase 12's VAT task; the replay follows Task 7, and one review covers both. Cost if wrong: one extra dispatch.
6. The oracle's EDIT 5 (dates printed with `+00:00`) applies to both Python answers at record time: it is output format, and applying it to one side would break R3's "the dormant case differs in nothing". Cost if wrong: none.
7. No oracle case has a fully refunded line inside a counted order, so R5's filter is tested by Task 7's own test, not by widening the oracle's audit case. Cost if wrong: a Node/oracle difference on R5 only Task 7's test would catch.
8. The dashboard route tests seed from the real clock and can fail within a second of Beirut midnight (about 1 run in 30,000); accepted rather than adding a clock to the whole app. Cost if wrong: a rare red CI run that passes on re-run. (The fix wave then removed the route's unused clock option, so this stands.)
9. Task 10's recording waits for Phase 12's live checks: both start the gold feed stub on port 8099, and the recording needs a quiet port 8000. Cost if wrong: none, a short queue.
10. The fix wave takes final review Minors 1 (the unused clock option), 3 (log a failed download) and 5 (the plan's KPI row). Minor 4 (`lang` default) is parked: Phase 13 reads `lang` nowhere, Phase 14's handlers already default it to `'en'`, and changing it here would only conflict on Phase 14's rebase. Minor 2 (bold read in column A only) is parked: it is tooling, every Phase 13 recording is made, and Phase 14 is mid-recording with the same reader. Minor 6 needs nothing. Cost if wrong: a header cell that is not bold goes unnoticed in a future recording.
11. The live checks run before the one mutation run, as in Phase 12. Cost if wrong: none.
12. The live checks run at once on 028a914, before the rebase onto main: the screens under test are Phase 13's own, and the CPU was free until Phase 12's mutation run. Cost if wrong: a re-check of any screen the rebase changes (the rebase had no conflicts).

## Pre-flight rulings (adopted)

Severity: M is a test that cannot fail, an owner rule not fully enforced or a stale instruction; L duplication, a 500 on absurd input, wording, hardening or a note for another phase. There was no C or H. Where the build changed a ruling, it says so.

- R1 (M): Task 6 also waits for Phase 12's recording task, so the 501 test is not renamed before Phase 12's register row that pins it exists. Cost if wrong: one task queues a little longer.
- R2 (M): the dashboard replay plans the receivables difference in the live and override cases (Node owes the invoice less receipts dated by then, over every non-void invoice; Python owed total less `amount_paid`): Node 3,661.14 against the oracle's 3,260.83. Cost if wrong: a further difference is listed the same way.
- R3 (M): the legacy and updated oracles may differ only on a set of figures given per case (none for the dormant case). Cost if wrong: none.
- R4 (M): the trial balance's metal column lists karats in code-point order (K18 before K21), as Python and Phase 6. Cost if wrong: none.
- R5 (M): only lines with something kept form dashboard rows (ruling 2). Cost if wrong: a 0-unit row in top sellers and a 0.00 profit tile for a week whose only costed sale was returned.
- R6 (M): R-4 is tested: the dashboard with the books live and VAT_RECEIVABLE missing answers 422 `GL system account VAT_RECEIVABLE not seeded` (Python 500). Cost if wrong: one test.
- R7 (M): the "414" in the plan cannot happen (no Phase 13 route has a path parameter); a 10,000-character `account_id` → 404 `Account not found` is pinned instead. Cost if wrong: none.
- R8 (L): KPIs from 0001-01-01 answer 200 with an empty opening (Python 500). Cost if wrong: a 500 on an absurd input.
- R9 (L): the account statement and the general ledger load the whole period before the file streams; a shortcut comment marks it. Cost if wrong: a multi-year export of a busy account holds tens of MB for one request.
- R10 (L): the writer pauses every 1,000 rows so the file flows out while it is written; the 50,000-row test reads while writing. Cost if wrong: a few lines.
- R11 (L): cells are written by position, so a row whose first cell is empty does not shift left. Cost if wrong: none.
- R12 (L): Excel text is never a formula (a name starting with `=` stays text); control characters are dropped (ruling 4). Cost if wrong: two tests.
- R13 (L): exceljs is imported one way only (the default import). Cost if wrong: none.
- R14 (L): the "never −0.00" test is a guard, not G7 evidence (decimal.js never prints −0.00). Cost if wrong: none.
- R15 (L): the dashboard's `gold_rate_24k` reads the last fetched rate even under an override, as Python. Cost if wrong: the override case would show the override.
- R16 (L): margin and profit per gram come from the unrounded gross profit. Cost if wrong: one test.
- R17 (L): each stock-aging bucket is counted on its own, so a lot with no acquired date counts in none. Cost if wrong: one test.
- R18 (L): the oracle's load fills order line numbers, loads tables in foreign-key order and gives the audit case's void rows their own hashes. Cost if wrong: none.
- R19 (L): plan text fixes (Task 8 waits with Task 7; the seed's bank rows get a name; the 20,000-line statement test is built from a few hundred entries). Cost if wrong: none.
- R20 (L): the Task 1 report quotes `npm audit`; a high goes to the owner unless fixed (ruling 3 fixed it). Cost if wrong: none.
- R21 (L): the dashboard's stock value keeps leaving stone cost out (decision 7 names the KPIs and the cash flow only); the controller was to add it to the accountant list. Cost if wrong: the tile understates stock by the stones' cost until the owner asks.
- R22 (L): a launch check for R-3: after "Adopt seeded accounts", the bank list shows CASH, CASH_LBP and BANK. Without bank accounts the cash flow shows zeros with `reconciles: true`, silently (Python the same). Cost if wrong: none.
- R23 (L): the "same rows as the route" test for supplier aging now races a real second writer, so it can fail. Cost if wrong: one test.
- Status at close: the final review found R1 to R23 followed in code and tests. R21's line is not yet in `docs/plans/carries/accountant-revisit.md`.

Where sources disagreed: R12 expected a strip if exceljs kept control characters; it drops them, so ruling 4 left the strip out. The plan's Task 11 Step 6 loads `seed-reports.sql` after `npm run db:seed`; the live checks showed that cannot work (see "Sources I could not place").

## Planned differences from Python

The contract test replays 38 steps from Python's recording with 9 planned rows, and Excel answers are compared cell by cell (sheet names, titles, headers, row texts, number cells, bold rows, file name). A register of 17 entries (`NOT_IN_THE_RECORDING`, 39 live test titles) lists the differences the recording cannot show. In shop terms:

- G7, stone cost: stone cost of goods is cost of goods, so Q1's cost of goods is 750.00 (Python 600.00) and gross profit and opex fall by 150.00; net profit is unchanged. The KPIs that read it follow: DSI, turnover, gross margin, DPO's cost-of-goods input and the cash cycle's DSI (30.00, Python 18.75) (steps `income-q1`, `income-xlsx`, `kpis-q1`, `kpis-xlsx`).
- G7, the gold schedule leaves out the clearing account's grams: K21 4.000 g (Python −6.000) (`balance-mar`, `balance-xlsx`).
- G7, the cash flow counts each cash line in dollars: Q1 sales 1,382.00 (Python 4,476,332.00, the pounds added as dollars) and `reconciles` true (Python false) (`cashflow-q1`, `cashflow-xlsx`).
- Decision 7: stone stock counts in the KPIs' stock and a stone payment is a purchase in the cash flow.
- P8: a 3-line void counts 1 (Python 4); units sold are quantities (Python counted lines).
- P9: profit counts the stone's cost and the order's discount; the audit ring shows 139.50, not 405.00.
- Decision 6: a partly returned sale counts what was kept (Python left the whole sale out).
- Receivables on the dashboard follow Phase 9's S8 rule (R2).
- Python 500s become 404, 422 or 503: an unknown account → 404 `Account not found` (`account-unknown`); KPIs from year 1 (R8); no gold rate → 503; the dashboard with a VAT account missing → 422 (R6); a purchase with no date shows `occurred_at: null`.
- PDF before Phase 14: 501 `PDF export is not available yet.` on the three statements.
- Excel: text is never a formula (R12; openpyxl wrote a leading `=` as one); the file name keeps only `[A-Za-z0-9._-]`; column widths are measured on Node's printed number, up to two characters narrower (not recorded); the file streams, so a failure mid-download leaves a cut-off file under a 200, now logged (Python built it in memory and answered 500; nothing can trigger it today).
- Stable order: top sellers by units, revenue, then code, name, karat; recent orders and purchases newest first with an id tie-break; karats in code-point order; the cash flow's counterpart tie goes to the lowest line number.
- Never −0.00.
- Inherited: 422 redaction; a trailing slash → 404; NUL → 422. The 414 was replaced by the long-`account_id` 404 (R7).

## Mutation and metrics (Task 11, TZ=UTC)

- Suite: 3570 tests in the metrics report (the controller's coverage run; the 10 tests added in the mutation step are not in that count).
- The one full mutation run (168 minutes, 2026-12-21, seeded from main's cache after Phase 12) gave 97.22 % (covered 97.85 %): 5770 killed, 151 timeout, 130 survived, 39 not covered. The gate failed on 38 unlisted mutants (33 in Phase 13's files, 5 static mutants carried in the seed). After re-running and killing or listing: 97.73 % (covered 98.36 %): 5807 killed, 145 timeout, 99 survived, 39 not covered.
- Re-run 1 (52 targets, 40 minutes, `--force`) and re-run 2 (`statements.ts:199` alone, 8 minutes). Each kill was first checked by applying the mutant by hand and watching the test fail. 29 of Phase 13's survivors were killed by new tests (0b71799 statements and KPIs, e590c30 the Excel writer and download, 29b3f3b a cash flow with start after end does not reconcile; before that test, `reconciles` held for any ordinary period whatever the code did). 4 of 6 timeouts and 7 of 8 timeout-only kills became real kills; the rest are existing equivalents.
- Equivalents (df1eeaa): 3 new entries (`statements.ts:151`, an all-cash entry nets to zero and is dropped; `kpis.ts:69` `.slice`, Postgres reads the full timestamp as the same date; `dashboard.ts:201` the '—' supplier, unreachable because every purchase has a named supplier) and 3 re-pointed (`app.ts` 63 to 64 and 103 to 104; `tax/routes.ts` 22 to 24).
- Metrics `phase-13` (39eead2): exit 0, all targets met. src/core lines 99.9, branches 97.9, mutation 98.2; the rest 100, 95.2, 96.9. Complexity at most 10. Lint, type and explicit-any errors 0. 50 stale equivalent entries, none in a file Phase 13 changed.
- The five static mutants (`bank/schemas.ts:29`, `expenses/schemas.ts:21` and `:43`, `orders/schemas.ts:90` and `:91`) were killed again under `--force`, and the local incremental file records it. CI's `stryker-main-*` caches made since 3574342 must be cleared before the merge push, or a cached "Survived" comes back.
- Three runtime errors came from the seed cache (`daterange.ts:85`, `gold-feed.ts:21`, `supplier-payments.ts:88`), none in Phase 13's files; not counted.
- Concerns, all accepted: the balanced-false test changes a posted line under ledger-maintenance mode (it proves the flag catches a broken ledger, not a state the app can produce); the Excel yield test reads the worksheet's last row through exceljs's own writer, so an exceljs upgrade would show there first; the test count predates the 10 new tests.
- Real defects found by review, not by tests: the column-width crash above about 100,000 rows (Task 1 review); the silent cut-off download (final review). Found by the pre-flight before any code: the 0-unit rows (R5), the year-1 KPI 500 (R8), the shifted Excel row (R11), the override shown as the market rate (R15), the rounding order of margin and per-gram (R16), the lot with no date (R17), and a race test that could not fail (R23). The live checks found none.

## Carries to later phases

- Phase 14 (docs/plans/carries/phase-14-carries.md): written with this file. In short: the statement PDFs call `cashFlow` inside one snapshot and replace only the 501 (renaming its test and rewriting its register row); confirm on rebase that `lang` defaults to `'en'`; `seed-reports.sql` says `jewelry_ref` only or inserts with `ON CONFLICT DO NOTHING`; the recording reader's bold check should cover every cell; R22's launch check after adopting the seeded accounts; the dashboard's "01 Jan 1970" for a purchase with no date; the Excel buttons' missing error line on the KPI and VAT pages (already Phase 14's Task 10).
- Accountant list (docs/plans/carries/accountant-revisit.md): R21's stone-in-stock-value line. Not yet written there.
- At merge: clear CI's cached mutation report for the five static mutants named above.
- Test and tooling notes (deferred minors, none blocking; for whoever next touches the file):
  - Excel and recording tools: the Excel reader turns dates, rich text and formula results into nothing (`contract-types.ts:316`); `readAnswer` reads the content type twice; a planned row that rebuilds a whole answer stops checking its file name; a title of `''` is treated differently from Python's; an empty cell's width (Python 2, Node 10); the error-path download test asserts nothing if the request itself fails; the fix-wave log test checks the log, not the destroyed stream (covered by the test above it).
  - Trial balance: the unit title says null where the sheet holds `''`; R4's karat order needs a K21-before-K18 input to be truly pinned.
  - Statements: the opening/closing cash sum has no upper date bound (performance only); `PURCHASE_KEYS` repeats the payables keys instead of spreading `MONEY_AP_KEYS` (the mutation tests now pin each key); `cashFlow`'s comment does not say "call inside a snapshot"; two tests do not assert `balanced` or the empty "other" lines; the snapshot order is pinned for the cash flow only; the route test's ROUTES list mixes strings and a function; no Arabic file-name test; the 20,000-line test posts 200 entries in turn (watch CI time).
  - KPIs: start after end and `lang` untested; the ten KPI keys are listed three times; the "day before" sum is inline; `snapshot` sits at complexity 10.
  - Dashboard: two time-zone sources (Postgres for grouping, Node for windows); no shortcut comment on the profit precision bound (`dashboard.ts:127`); no week crossing a daylight-saving change; untested: loss-prevention week bounds, inactive products, id tie-breaks, top sellers' open upper bound; the 503 test seeds the rate after its assertion, so later tests depend on it; one tautology in the dormant test.
  - Oracle: the column filter is silent (`dashboard-oracle.contract.test.ts:79`); the override case's receivables are not pinned to R2's figures; `dash-oracle.sh` rewrites the tracked `dashboard-oracle.json` in place (restore it after a run); no case exercises the top sellers' code/name/karat tie-break.

## Left for the owner

- Stone cost and the dashboard's stock value (R21): the stock tile values pieces at cost without their stones, while the KPIs now count stone stock (decision 7). Adding the stones is a one-line change if you want the tile to match. Recommended: decide with the accountant before launch.
- Launch day (R-3, R22): press "Adopt seeded accounts" once, then check the bank list shows CASH, CASH_LBP and BANK. Without it the cash flow shows zeros and still says it reconciles, and the cash tile shows 0.00.
- The dashboard answers "No gold rate available yet" until the first gold rate is fetched, so right after setup it shows an error until the rate refreshes.
- The Excel files were opened with the project's own reader, not with Excel or Python's openpyxl. Please open one or two in Excel before launch.
- The KPI file's cash-cycle inputs read "DSO None + DSI 30.00" when DSO has no value, word for word as Python.
- The dashboard shows a supplier purchase with no date as "01 Jan 1970" until the screen shows "—" (a frontend carry).
- The statements screen's balance sheet date and the tax screen's quarter default to today and Q2, not the last finished quarter; the 7-day chart's axis rounds to whole thousands (existing screen behaviour).
- A rare test failure near Beirut midnight (ruling 8) can turn one CI run red; a re-run passes.
- Nothing was pushed. The branch is local, 22 commits on main 3574342 before this file; CI's mutation cache needs clearing for the static mutants before the merge push. The frontend is unchanged.

## Sources I could not place

- Commit hashes. The ledger's task commits are pre-rebase; after the three rebases the same work reads, matched by subject: plan fd38295 → 2e3c8f8; Task 1 9c28b1a → a2dae8c, 0413f41 → 5daa5e9, 5cd1f1c → bb33f1e; Task 2 fd05990 → 03f7a4b; Task 3 1df8e9f → e315e9a; Task 4 4c5c716 → 27ba70a; Task 5 c32b0f8 → a16e2d3; Task 9 Python half f99c72e (427661a after the second rebase) → 5be70a2; Task 7 14f6039 (149ce9d) → 07027df; Task 8 10cc5af → cb720d9; Task 6 0741f12 → c9b386c; Task 9 replay 21e8376 → 31e377d; Task 10 4cfbde9 → 0463c1f; fix wave 2c01555 → 57b9d47, df7e0fa → 541ef7c, 028a914 → a81a6d0. The mutation step's five commits were made after the rebase and keep their hashes. I matched these by subject, not by content.
- The number of rulings: the ledger holds twelve `Ruling:` lines; with the pre-flight's R1 to R23 the total is thirty-five. This file lists both sets.
- `seed-reports.sql`: the plan's Task 11 Step 6 loads it after `npm run db:seed`, and its header says "after reset-ref.sql and seed-accounting.sql" or a `jewelry_test_*` database. The contract test loads it on a test database whose seed has no chart, so it works there; after `db:seed` (which seeds the chart) it fails. I followed the live checks and the ledger's deferred minor and made it a carry.
- Complexity: the Task 5 review says the KPIs' `snapshot` sits at 10, and the mutation report says none of the ten functions at 10 is Phase 13's. The metrics report lists only ten functions at 10, so it may cut the list short; both say the limit holds, and I give the review's line as a note.
- The ledger has two "Task 11 Steps 3–4 DONE" lines with slightly different wording; they agree on the figures, and I used the mutation report for the detail.
- The live-check report gives no date; the ledger places the checks after the fix wave and before the 2026-12-21 rebase.
- The ledger's "rebase onto main" line counts 17 commits; the branch has 22 because the mutation step's five commits came after it.
