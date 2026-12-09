# Phase 8 (melting, buybacks and polishing): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-03-node-phase-8-melt-buyback.md, "Owner decisions" and "Planned differences from Python"). This file keeps what Phase 8 built, the owner's answers, the decisions the controller made on the owner's behalf while building (each with what it costs if wrong), the planned differences from Python, the quality results, and what Phase 8 hands to later phases, so they outlive the build ledger.

## What Phase 8 built, in shop terms

- Buying gold back from walk-in customers, four kinds: pure gold by weight, gold coins, ounce bars, and used jewelry pieces. Each one gets a price quote, a receipt and a list you can filter by day.
- A safety check on the gold rate. If the rate moved more than the allowed percentage since the quote, the buyback is refused. If the rate feed is down and the rate is stale, the cashier must tick a box to confirm.
- Melting. An admin melts some or all pieces of a product, or a used piece that was bought back, into a new lot of gold. The weight box is the scale reading for the whole batch.
- Polishing. An admin turns a used piece into a product for sale.
- Undo melt. An admin can undo a melt made by mistake, but only while the new lot is untouched.
- The books. Every buyback, melt, polish and undo posts to the general ledger when auto-posting is on. Every stock change also writes a sealed history entry.
- Screens (frontend branch node-backend): a "pieces to melt" box, an "Undo melt" dialog on the lots screen, and a "Used pieces" column on the zakat page.

## Owner decisions

- 2026-12-03, "Use recommendations" on all five open points:
  1. Staff choose how many pieces to melt (default 1). The item reads MELTED only when its last piece is melted (1a).
  2. An "Undo melt" button, allowed only while the new lot is untouched. It puts the pieces back, empties the lot, records the reason and reverses the melt's books entry (2a).
  3. A polish that changes weight or karat is booked like a melt, "Melt / refining", with the same total cost. No new entry type (3a).
  4. The shared "take grams from a lot" helper and its race test are built in Phase 11 with supplier gold payments. Phase 8 races its own paths (4a).
  5. A negative margin at the till is refused. A higher payout is typed by hand and recorded as MANUAL (5a).
- Contradictions: C1 settled by 4a (Phase 8's melt never takes grams from a lot; the first thing that does is the supplier gold payment). C2 follow Python (ack year 0 gives 422; years 1 to 99 are read as written, then give 409 mismatch). C3 Phase 8 keeps its own texts and does not use Phase 7's `quantityAfter`. C4 resolved (`beirutDate` is in daterange.ts).
- 2026-12-04, during the build, on the two owner notes from the pre-flight (R22):
  - (a) Pending used pieces now count in zakat, by karat and weight: "Count them". This is a planned difference from Python. Old snapshots keep their figures and still verify.
  - (b) A server-side "pending" filter on the buyback list: "Later, at launch prep". Filed in phase-14-carries.
- 2026-12-04: "start phase 8 review in parallel" with Phase 7's close-out.

## Live checks (2026-12-09)

- ZAP passive baseline on a throwaway database (jewelry_p8check, dropped): 104 requests as admin, accountant, cashier and with no token. 0 High, 0 Medium, 0 Low, 0 Info. No 5xx. Cashier and accountant got 403 on melt, polish and undo. Only passive rules, no active scan.
- Click-through, all pass:
  - Buybacks at the till: pure gold ($855.00), two Liras ($1,435.20), an ounce bar at a manual price ($3,100.00) and two used pieces, each with a receipt. Print was clicked, but headless Chromium cannot show a print dialog, so printing is not proven beyond the receipt showing.
  - Rate moved 100 to 103: the red 3.00% drift message (409). Feed down: the "gold feed down" banner and the confirm box; the button stays off until ticked; the ledger row `SALE_ON_STALE_RATE_ACK` is written.
  - Admin buybacks list (pending pieces), polish of a used piece (FN-21K-0001, 7.500 g, cost carried), melt of a used piece, melt 2 of 5 chains (3 left on sale, K18 lot 9.600 g), undo with a reason (item back to 5, lot 0.000 g and depleted).
  - Day filter on the buyback list, the four ledger filters (counts match the database), the reconcile report, and the journal with auto-posting on (four buyback entries, two melt entries, one reversal).
- Chain checks: `GET /api/ledger/verify` intact (50 rows, head matches); `verifyInventoryChain` ok (50); `verifyGlChain` intact (7 rows).
- No frontend or backend fix was needed. Servers stopped, database dropped, secrets deleted. One leftover (see "Left for the owner").

## Decisions during the build

- Setup: worktree backend-new-phase-8, branch feat/phase-8-melt-buyback cut from Phase 7's tip; owner said "start phase 8" on 2026-12-04; all 5 recommended defaults. Later rebased four times (R1 to R4) as Phases 6 and 7 changed and merged; the final tip is 0c9a12b and the old tips are tagged phase8-pre-rebase and phase8-pre-rebase-2.
- Pre-flight scan (opus): 77 rows, 22 findings (Critical 0, High 0, Medium 9, Low 13). Checked by running Pydantic, FastAPI and Decimal in the Python venv, tsx against the source, and rolled-back checks on jewelry_ref. Rulings R1 to R22 adopted as written; each is listed below.
- Task 1 (event names, ack check): approved. Six small follow-ups done (one bounds helper, shared calendar check, schema-level pins, three register rows). Carry for Task 3: the buyback body must use `staleRateAckField`, because a plain string lets +25:00 roll over.
- Task 2 (price and quote): approved. Python's ties checked (77.945 gives 77.95; 96.285 gives 96.29; 94.905 gives 94.91; 474.525 gives 474.53). The quote echoes the weight and margin at column scale (planned difference). Any signed-in user may quote, as in Python.
- Task 3 (create a buyback): approved. Follow-ups: guard-before-drift order and drift-on-MANUAL pinned; lots counted in the books check; shared order-line SQL helper; a month-boundary hardening.
- Task 4 (list, get, receipt): approved. Unit price prints 33.33, not Python's 33.333…3 (planned). Beirut-day bounds, including a summer boundary, tested. The list's index use is checked with EXPLAIN on the route's own statement.
- Task 5 (melt with a quantity): approved. The maths was worked by hand: 2 of 5 gives a 9.600 g lot at 240.00, and the last 3 turn the item MELTED. Cost is per piece, as in Python.
- Task 6 (polish): approved. Follow-ups: a name_ar length pin and a lock-mode probe. The polish keeps the buyback's total cost.
- Task 7 (undo): approved. A melt lot is "untouched" only if its weight is unchanged and it has no adjustment and no consumption row (R8). A Python-era melt row with no quantity is refused (R9). An INACTIVE product returns AVAILABLE after undo, because status follows the count.
- Task 8 (postings): approved. Polish posts through the melt posting; undo reverses the melt entry dated by its Beirut day. Every undo takes the GL lock (already serialised by the inventory lock). An undo in a CLOSED month with a posted melt answers 422 (R18). One test needs a fresh database. Python never refused a polish for a closed period.
- Task 9 (frontend, jewelry_frontend): approved after follow-ups. Review found the weight comparison unpinned (9.6 against 9.600), a Cancel button live mid-request, and a layout flaw; all fixed with tests. A goldRate test that had been failing since Phase 4 (the Refresh button is admin-only) was fixed by rendering as admin and adding a non-admin case.
- Task 10 (recording and replay): 81 steps recorded on jewelry_ref, 16 planned differences, 44 register rows. Every predicted value matched the recording (bangle 7.500 g and 600.00 under Python against 15.000 g and 1200.00 under Node; 75.0000 and -5.0000; 1435.20; FN-18K-0001; ledger rows Python minus 3).
- Whole-branch review (opus): ready after one small fix wave, 0 Critical, 0 Important. Checked: auth on all routes, lock order, mass assignment, SQL safety, seller data kept out of logs and Discord, the money rules 1a to 5a, and the rebase onto Phase 6's final accounting API.
- Fix wave A (sonnet): `createLot` in src/core/lots.ts shared by the lots route, buybacks and melts; a shortcut comment on the batch-grams line; a test that a partly melted product stays adjustable (red when refused); one race title corrected; the tests' books check now uses the shared `glState`; the undo hint in the frontend says "empties the new lot and reverses its books entry".
- Fix wave B (sonnet): one `heldNoKeyUpdate` lock-mode helper used by four test files; adjustments tests share `childInsert`; the phase-8 register uses `expectPinned` (red once when a pinned title was commented out); zakat counts pending used pieces as a fifth source (owner R22(a)); the frontend "Used pieces" column.
- Parked or accepted, none blocking:
  - Deferred minor: a melt that changes neither karat nor grams posts nothing, by design (`postMelt` returns null), so its undo makes no reversal either.
  - Deferred minor: the undo's reversal memo is the default "Reversal of JE-…". Optional to reword.
  - Deferred minor: `postMeltUndo` beside `postSaleVoid` was skipped as low value, since the reversal ignores the auto-post flag.
  - Parked: the test that makes a stale rate had to move `fetched_at` back three hours, because the stub's 503 alone does not make a fresh row stale.
  - Parked: on buyback and product pages a dialog showed a thin white strip above the overlay in a headless window. Cosmetic, not investigated.
  - Parked: the ledger screen's ref-type list has no polish-related ref; typing in the event-type box works.
  - Parked: reconcile after a fresh catalog seed shows the opening stock as drift (same as Phase 7).
  - Parked: a corrupt Python import makes an undo answer 500 on purpose, with nothing written. The import check is in Phase 14.
  - Parked: the polish route in the recording answers 500 for an unknown category under Python. Node answers 422.

## Rulings made by the controller while building

Each is listed in the order made. All four are from the ledger. The pre-flight rulings follow in the next section.

1. Keep the buyback posting in Task 3, where the implementer put it (done, tested, Python parity). Task 8 must not add a second `postBuyback` call. Cost if wrong: none; Task 8 only got smaller.
2. Keep the melt posting in Task 5, the same call as in ruling 1. Task 8 does only the polish posting and the undo. Cost if wrong: none; Task 8 only got smaller. The ledger gives no separate cost line for this one.
3. Phase 8's mutation agent kept stopping at a time limit while its third isolated re-run was going. The controller left it to resume on its own when that run ended and watched the log. Stopping it could have killed the run. Cost if wrong: an idle hour until the watcher fired. If the agent had not resumed, a fresh agent would have taken the remaining steps.
4. The 6 vitest-timeout kills in Phase 8 files stay as kills without isolated re-runs. Five make the request hang, which is a real detection under any load. One empties the product update schema, so edits fail their assertions. Cost if wrong: CI's mutation run reports a survivor after the push, and it is fixed then.

## Pre-flight rulings (adopted)

- R1 (M): the ack timestamp is judged in Pydantic's real order (month, day, time, offset, year 0), then Phase 4's zone rule. Cost if wrong: an ack 422 typed differently from Python, or a red test.
- R2 (M): test year 99 against a 1999 rate, the only case that can fail. Cost: none.
- R3 (M): correct the plan's "waits" and "planned" statuses before Task 1; the carry (b) reconcile test and the zakat test become mandatory. Cost: an unpinned carry or an unpinned I3 zakat check.
- R4 (M): Task 8's posting calls use Drizzle's names and the nullable columns; the polish returns its narrowed source. Cost: type errors, or a `!` that hides a real null.
- R5 (M): the Beirut-day test proves the wiring with spies on the exact `occurred_at` of each row, not the time of day. Cost: none.
- R6 (M): EXPLAIN the list route's own statement, not a copy. Cost: one export.
- R7 (M): races between two different operations queue in a fixed order, so they cannot pass by chance. Cost: a removed lock survives review.
- R8 (M): "untouched" also means no adjustment and no consumption row. Cost: one indexed read per undo.
- R9 (M): a melt row without a quantity (Python-era) cannot be undone: 409. Cost: such a melt waits for the Phase 14 import decision.
- R10 (L): one lock-mode helper; the undo's source lock is pinned. Cost: a hung test.
- R11 (L): use the shared lock helpers in test/helpers/app.ts. Cost: none.
- R12 (L): polish `category_id` reuses `blankToNull`; the difference is registered. Cost: an unregistered strictness difference.
- R13 (L): a melt `quantity` of null means 1. Cost: none.
- R14 (L): a melt cost above 9999999999.99 answers 422, not a 500. Cost: none.
- R15 (L): tests that read the rate refresh the cache. Cost: flaky tests.
- R16 (L): drop or relabel tests that cannot fail. Cost: none.
- R17 (L): small code and test items. Cost: one red test or one 500 on absurd data.
- R18 (L): closed-period refusals prove nothing was written, and the undo in a closed month is covered. Cost: none.
- R19 (L): stay clear of Phase 6's fix wave. Cost: rebase conflicts or type errors.
- R20 (L): the recording's register and seed guard (jewelry_ref and jewelry_test_ only). Cost: an unpinned register row, or a guard that admits a look-alike name.
- R21 (L): frontend details (number comparison, presets). Cost: a button test that passes on numbers only.
- R22 (L): owner notes and carries: pending used pieces and the 50-row screen (owner answers above), imported MELTED products (Phase 14), lock order for Phase 11, shared helpers (Phase 7). Cost: a missed carry.

## Planned differences from Python

The contract test's planned list has 16 steps, each checked to change what Python answered. Each is also in the plan's "Planned differences". In shop terms:

- Melting takes a number of pieces (I3). Python moved one piece's weight into the lot and marked the whole item MELTED, so the other pieces left the till, the alerts and zakat. Steps: `melt-bangle-two`, `product-bangle`, `melt-bangle-rest`, `melt-chain-over` (409 "only 5 on hand"), `melt-buyback-qty` (422, only a product melt takes a quantity), `product-spare`, `lots-melt-after`.
- `ledger-verify-end`: Node writes 3 fewer ledger rows than Python for the same steps (21 against 18).
- The gold rate prints at 2 places ("100.00"), not Python's float text ("100.0"): `quote-usd`, `quote-percent`, `buyback-drift`, `ledger-buybacks`.
- `quote-margin-too-big`: the refusal text prints money at its own scale.
- `receipt-coin-manual`: a unit price of 33.33, not 33.333…3.
- `buyback-missing-kind`: the 422 body redacts the input (house rule).
- `buyback-qty-string`: `quantity` takes only a JSON integer; Python accepted "2".
- `polish-unknown-category`: 422 "Category not found"; Python answered 500.
- Also planned, not in the recording but pinned by tests (44 register rows):
  - Polish with a changed karat or weight posts to the books (I8). Python posted nothing.
  - Undo a melt is a new route.
  - Every posting is dated by its Beirut day (G9). Python used the server's day.
  - A negative margin, an `expected_rate` at or below 0, and `-0` are refused. Decimals past their column are refused, not rounded. A NUL anywhere gives 422 (Python 500). No rate gives 503 (Python 500).
  - Polish photos must be http(s) URLs.
  - Coin, bar and product rows are locked "no key update", so a sale of the same coin does not wait. Python used a stronger lock.
  - The list breaks ties by id descending.
  - Zakat counts pending used pieces as a fifth source (owner R22(a)). Python has four.
  - Inherited: 422 redaction, a trailing slash gives 404, a path id over 100 characters gives 414.

## Mutation and metrics (Task 11, TZ=UTC)

- Suite after the last rebase: 126 files, 2479 tests, green.
- Mutation score 96.90% (3639 killed, 17 timeout, 95 survived, 22 not covered, of 6617). The first full run gave 96.85% in about 3.5 hours under load.
- Killed by sharper tests (commit 00a9a65): the ack regex in gold-guard.ts (5), month 1 in gold-guard.ts, the granularity default in buybacks/schemas.ts, and the name_ar default in polish/schemas.ts.
- Listed as equivalent (10 new): unreachable 500-guard messages (melts.ts 169 and 184, buybacks.ts:69, polish.ts:62, buybacks/routes.ts:44), a `select {}` at melts.ts:211, and the route paths '' against '/' in three route files. 13 older entries were re-pointed after the rebase.
- In Phase 8's 23 changed source files nothing is open: every survivor and timeout is killed or listed. The 8 remaining timeouts are in files Phase 8 did not change (chain.ts, unit-schemas, unit-types, lots/schemas, stock-takes/schemas), already green in main's CI.
- Metrics `phase-08`: exit 0, all targets met. src/core 99.9 lines, 98.1 branches, 98.1 mutation; the rest 100, 95.8, 95.2. Complexity at most 10. Lint 0 errors; frontend lint stays at its limit of 11 warnings. Frontend suite 963 tests after fix wave A, and the zakat tests added in wave B.
- No behaviour bugs found.
- Under load, local Stryker counts timeouts as kills, so check CI after the push.

## Carries to later phases

- Phase 11: build the shared take-grams-from-a-lot helper and its two-consumers race test with the supplier gold payment (owner 4a). Never lock a product or a buyback before a lot: the undo locks lot, then source. Supplier JSON grams stay at scale 3.
- Phase 14 (docs/plans/carries/phase-14-carries.md):
  - Products melted under Python keep their quantity. Set quantity to 0 for imported MELTED products, or adjustments and undo see stock that left.
  - A MELT row written by Python has no quantity; Node's undo refuses it with 409.
  - An imported INACTIVE product that was melted returns AVAILABLE on undo. Decide at import whether to map Python's INACTIVE to inactive-flag.
  - Import check: every MELT row's source exists, and a buyback MELT points at its lot (else an undo answers 500).
  - A server-side "pending" filter on GET /api/buybacks, used by the admin buyback screen (owner R22(b), "Later, at launch prep").
- Phase 7 items closed here: childInsert and the order-line SQL are shared; `waitForLockWaiters(url, n, table)` is used at every call.
- Close-out minor, optional: `postMeltUndo` beside `postSaleVoid` if melts.ts is touched again.

## Left for the owner

- With auto-posting off, buybacks, melts and polishes post nothing to the books; the stock history entries are still written. The live checks ran with it off first, then on. Decide with the accountant before launch which setting the shop uses.
- A melt that changes neither karat nor grams posts nothing, so its undo reverses nothing. This is by design, but the accountant may ask.
- An undo in a closed accounting month is refused (422) when the melt was posted. Reopen the month or correct with an adjustment.
- An undo is allowed only while the new lot is untouched. After a sale, adjustment or supplier payment from that lot, correct it with an adjustment instead.
- The admin buyback screen filters "pending" over the newest 50 buybacks only. Older pending pieces can still be melted or polished by id. The server-side filter is set for launch prep.
- Optional: the undo's books entry says "Reversal of JE-…" without the reason. Say if you want the reason in the memo.
- Print is not proven in a real browser; the receipt shows and the Print button works, but no print dialog was seen. Try one receipt on the shop printer.
- Cleanup left to you: ZAP's home folder (`/private/tmp/claude-501/s/089588366255/scratchpad/p8check/zaphome`) was not deleted, because the delete was refused. It may hold throwaway tokens that are dead now (the database is dropped and the secret is gone).
- Nothing was pushed. The branch and the frontend commits stay local until you say so.
