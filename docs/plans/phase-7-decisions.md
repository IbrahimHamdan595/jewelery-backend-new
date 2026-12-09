# Phase 7 (stock movements and zakat): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-03-node-phase-7-stock-zakat.md, "Owner decisions" and "Adjustments for parallel phases"). This file keeps the owner's answers, the decisions the controller made on the owner's behalf while building (each with what it costs if wrong), the planned differences from Python, and what Phase 7 hands to later phases, so they outlive the build ledger.

## Owner decisions

- 2026-12-03, "Use recommendations" on all eight open points:
  1. A product adjustment changes the count; 0 reads SOLD, above 0 reads AVAILABLE; a melted item is refused with 409 (1a).
  2. A new history entry, "product stock adjusted", carries the counts before and after (2a).
  3. An "Adjust stock" button on the products list reuses the coins dialog (3a).
  4. A new column holds the stock-take's count-time system number (4a).
  5. Race two adjustments on one lot, one coin type and one product now; the shared "take grams from a lot" helper and its race test arrive with melts (Phase 8) and supplier gold payments (Phase 11) (5a).
  6. Keep Python's posting rule: with auto-posting on, only a lot loss posts; revisit with the accountant before launch (6a).
  7. The stock reconcile stays coins and bars only (7a).
  8. The recording tool carries a created id into the next request (8a).
- Contradictions: C1 keep design section 11 (code, then tests); C2 see point 5; C3 keep Node's fingerprint format and re-fingerprint only if old snapshots are ever imported; C4 and C6 were resolved by Phase 6 (runSqlFile; dateField refuses year 0); C5 nothing to guard, Task 5 pins it.
- During the build the owner gave no new answers. The controller told the owner about the RESERVED ruling below.

## Live checks (2026-12-08)

- ZAP passive baseline on a throwaway database (jewelry_p7check, dropped): 0 High, 0 Medium, 0 Low, 0 Info over 16 requests (12 GETs, 4 POSTs, all Phase 7 routes); no 5xx. Only passive rules, no active scan.
- Click-through, all pass: lot adjust (80.000 to 77.500 to 78.750; -500 refused with the below-zero text); coin and bar adjust and the whole-number text; product adjust (a sold item back at the till and scannable in the POS); a full stock-take (a sale between count and submit shows no false variance; approve one line, reject one, take CLOSED); both reconcile reports and the alert box; ledger filters; zakat live and snapshot (reads OK); Arabic zakat page in RTL.
- Chain checks: `GET /api/ledger/verify` intact (14 rows, head matches); `verifyInventoryChain` ok (14).
- Minor findings, filed in docs/plans/carries/phase-14-carries.md: the ledger filter lists omit the stock-take events and refs; the stock-take review table shows truncated ids, not names. `discord_alerted: true` with no webhook set is Python parity.
- Servers stopped, database dropped, secrets deleted. No frontend or backend fix was needed.

## Decisions during the build

- Setup: worktree backend-new-phase-7, branch feat/phase-7-stock-zakat cut from Phase 6's tip; owner said "Start" on 2026-12-03; all 8 recommended defaults. Phase 7 started before Phase 6 merged (Adjustment 1).
- Pre-flight scan (opus): 69 rows, 28 findings (Critical 0, High 0, Medium 9, Low 19). Checked by running Zod field behaviour, Pydantic wordings and the plan's SQL in a rolled-back transaction on jewelry_ref. Rulings R1 to R28 adopted as written; each is listed below.
- Ruling (Task 3 review, I1, plan-mandated): a RESERVED product follows the count, like the plan says; INACTIVE and SOLD follow it too. No code path in Python or Node writes RESERVED, and Node starts from an empty database. Cost if wrong: none today; a future reservation feature could see a held item return to the till. Carry: the phase that adds reservations must not reuse the item-level RESERVED status with counted stock; give it a reserved count and revisit adjustProductStock then. Pinned by an explicit RESERVED 2, -1 gives 1 AVAILABLE test.
- Rebases, by the controller: onto Phase 6's Task 2 tip (roleCookie); R1 onto Phase 6's tip (readSnapshot moved to src/db/client.ts and repointed; Phase 6's countQueries kept; migration regenerated as 0010_stock_take_count_time after Phase 6's 0009; every rebased commit typechecked; 17 files, 328 tests green); R2 onto Phase 6's Task 9 and 10 tooling (17 commits, no conflicts); R3 onto main after Phase 6's squash merge (19 commits, one conflict in fields.test.ts imports, resolved as a union; Phase 6's dead-export sweep had removed queryDate, so zakat schemas use dateField; full suite 116 files, 2193 tests). The old tip is tagged phase7-pre-rebase.
- Task 1 (ledger list and verify, shared helpers): review needed one fix, a tail-delete test for the verify report. Parked: GET /api/stock-takes/ reaches the /:takeId route with an empty id and answers 404 "Stock-take  not found" (inherited Fastify behaviour; the test still discriminates).
- Task 2 (lot, coin, bar adjustments): lock mode NO KEY UPDATE confirmed right, because appended rows reference users only and other tables reference the lot, coin or bar from other requests. Review fix: the coin race now counts ledger rows.
- Task 3 (product adjustments): MELTED answers 409; the stock-take rows of R23 belong to Tasks 3 and 5. Follow-ups: actor pin, RESERVED pin; productStatusAfter duplicated in products/routes.ts went to the final fix wave.
- Task 4 (lot-loss posting) waited for Phase 6's postAdjustment and the R1 rebase. Amounts equal Python's post_adjustment, including half-even (3.33, 0.02, 0.04). Lock order is lot, inventory head, GL head, the same as sales. Parked: removing lockGlChain from Phase 6's autoPost survives in this file's tests (postEntry locks the GL head itself) but Phase 6's race tests pin it, so it is not redundant. Python dates the entry by server date.today(); Node by the Beirut day (planned G9).
- Task 5 (stock-take drafts and lines): migration stock_take_count_time (nullable column), regenerated at the rebase. The "two adds of one coin" race cannot fail without the lock (the FK check also blocks, and the unique index gives 201 plus 409), so the SUBMITTED tests are the lock proofs. Parked: a line that has no count-time number falls back to the submit-time read.
- Task 6 (submit, approve, reject, close once): owner 6a means no GL posting here. Submit reads the type rows without locking; approve locks one type row, re-reads, and applies the frozen variance to today's quantity, so sales after submit are kept. A below-zero result refuses that one line only (Python). Parked shop note: a sale between the physical count and the line entry shows as a false +1, because the count-time read is unlocked; locking at submit would not shrink it.
- Task 7 (reconcile reports): review fix: supplierDrifts printed with toScale(..., 3), which throws on a legacy JSON gram with more than 3 places and would 500 the whole report; it now prints at max(3, places) with a 4-place test. Parked (equivalent mutants at Task 11): COALESCE(s.name,'?') is unreachable. Parity: a non-numeric JSON gram value gives 500 (register).
- Task 8 (zakat, fingerprint): maths checked line by line against zakat.py and a hand fixture; the R4 vector rebuilt with Python json.dumps and shasum. Parked, all accepted: a taken_at tampered outside years 1 to 9999 answers 500 (house-wide, in the register); the snapshot POST reads in read committed (parity, the snapshot is self-consistent); the settings-missing guard is equivalent; -0.000 is unreachable.
- Task 9 (frontend, jewelry_frontend node-backend 4023d4a, b8cc552): StockAdjustDialog exported for PRODUCT; Adjust button disabled on MELTED with an en/ar reason; PRODUCT_STOCK_ADJUSTED preset (29 presets); lint stays at its limit of 11.
- Task 10 (recording and replay): 103 steps, 25 planned differences, 44 register rows; id capture (fillPath/captureVars, about 18 lines); masking clean; seed-stock.sql guarded to jewelry_ref and jewelry_test_*. Parked: the lot-loss posting is not recorded (auto-post off); register rows pin it, and Phase 6's gl-oracle compares post_adjustment.
- Whole-branch review (opus, requesting-code-review, ponytail-review and security-audit): ready after fixes, 0 Critical, 0 Important. Checked: 19 routes behind requireAdmin, no 500 on request input, NO KEY UPDATE lock order, mass assignment, SQL safety, zakat hash, Discord text, rebase.
- Fix wave (sonnet, commits 182653e and 54a2811; 2194 tests): productStatusAfter used in products/routes.ts; one lock-helper set in test/helpers/app.ts (holdRowLock with gl_journal_chain_head and `before`; waitForLockWaiters(url, n, table) on its own autocommit client, which is as strong as Phase 6's) with Phase 6's hold/release/waiters/untilWaiting removed from gl.ts and each file's lock-removed race evidence recorded; expectPinned skips commented lines and the phase-07 register uses it; nine unused exports dropped; the R23 sentence added to the plan; ledger uses pydanticJsonOrNull; planOf rolls back. A first attempt was cut by an API error and left two lockGlChain lines commented; the controller restored them and checked that no commented locks remain in src.
- Decided, no change: canonicalHash export skipped (saves one line, adds an export to Phase 1's chain module, and the two hashes differ on purpose). R22(d) stays with Phase 8.
- Parked: zakat snapshot overflow 500 (below).

## Pre-flight rulings (adopted)

- R1 (M): `ledger-bad-since` is a planned difference, and the shared datetime wording stays. Cost if wrong: one red replay step, or a shared-helper change that breaks the Phase 2 and 5 pins.
- R2 (L): `zakat-snapshot-year-zero` is an ordinary match (Pydantic gives Node's exact body); dropped from the planned table. Cost: none.
- R3 (M): `snapshotOut` never throws on a tampered row; a TypeError or RangeError from canonicalJson reads `integrity_ok: false`, so the list still answers. Cost: one try/catch.
- R4 (M): freeze the zakat fingerprint with a hand-written canonical text and a shasum taken outside the code, plus Python's ten field names. Cost: none.
- R5 (M): port the quantity tests to run against the holdings SQL, because a unit test cannot see a dropped `* on_hand_qty`. Cost: none.
- R6 (M): access tests (401, cashier 403, accountant 403 on the ledger, 414 on a long :lineId) on every Phase 7 route. Cost: none.
- R7 (M): every NUL claim in the register is pinned by a real test. Cost: none.
- R8 (M): the lot-loss date test gets a wiring proof (a spy on postAdjustment); the day-boundary proof is Phase 6's. Cost: none.
- R9 (L): tighten Task 4's tests (all seven decimal columns per line; honest half-even labels; drop the smoke test that could not deadlock). Cost: none.
- R10 (M): correct the shared-names table and the stale "if absent" items (fixedHalfEven, beirutDate, accountingHarness already exist; no second Beirut module). Cost: a plan edit.
- R11 (L): one countQueries; at the Phase 6 rebase keep Phase 6's. Cost: a tsc error at the rebase.
- R12 (M): EXPLAIN the route's own statement (ledgerPage exported), not a hand copy. Cost: one export.
- R13 (L): reconcile SQL types (text to text on unit; JSON dues read only from JSON objects; computed cast to int). Cost: none (each was a 42883 or a 500 on PG17).
- R14 (L): Discord in reconcile tests waits for the POST; notify.flush moves into its own preClose hook. Cost: a flaky test, or an alert lost at shutdown.
- R15 (L): no dead branches in the stock-take core; closeIfResolved returns the closed row or null; two "unreachable" branches pinned. Cost: none.
- R16 (L): parseChoice is the only choice parser. Cost: three one-line edits.
- R17 (L): one chain loader for verify and the report. Cost: none.
- R18 (L): one set of order and supplier row builders in test/helpers/stock.ts. Cost: none.
- R19 (L): lock helpers a failing test cannot leak (holdRowLock with `before`, always released in finally). Cost: none.
- R20 (L): Task 5 specifics (PATCH as one statement; mass-assignment test; GET inside readSnapshot). Cost: none.
- R21 (L): small correctness items (variance printed at scale 3; settings-missing guard; no-rate 503 test; half-up tie tests; seedRate then invalidate). Cost: none.
- R22 (L): complete NOT_IN_THE_RECORDING (counted_qty limits, 414s, ledger payload scale, below-zero text scale, id DESC tie-breaks). Cost: an "unexplained difference" in review.
- R23 (L): lock modes pinned by one table-driven test; the line-row exception written down (approve and reject update the line after the inventory head; lines are reachable only under the take lock, so no deadlock). Cost: none.
- R24 (L): port `test_rejected_variance_stays_visible_as_live_drift`. Cost: none.
- R25 (L): carries for Phases 8, 10 and 11 (see Carries). Cost: false drift, a missing race test, or a 500 in reconcile.
- R26 (L): a lot gained past its original weight keeps Python's cost rule and gets a shortcut comment; added to the accountant revisit list. Cost: an over-posted loss on a lot corrected upward.
- R27 (L): zero new frontend lint warnings (limit 11). Cost: a red lint.
- R28 (L): say in a comment that a ref_id filter without ref_type cannot use ix_inventory_ledger_ref and scans; no index added. Cost: none.

## Planned differences from Python

The contract test's planned list has 25 steps, each checked to change what Python answered; the replay without the list fails on exactly those 25. Each is also in the plan's "Planned differences".

- `ledger-bad-since`: Node's one datetime wording (Pydantic says "input is too short" for a 9-character value).
- `zakat-live`, `zakat-live-after`: gold_rate_24k prints at 2 places ("100.00"), not Python's float text ("100.0") (I7).
- `ledger-list`: the same rate wording inside the ZAKAT_SNAPSHOT_CREATED payload.
- `zakat-snapshot`, `zakat-snapshot-get`, `zakat-snapshots`: integrity_ok is true; Python's write and read fingerprints disagreed for a rate ending in 0 (I7).
- `zakat-snapshot-missing-date`, `adjust-missing-delta`: the 422 body redacts the input (house rule).
- `reconcile`, `reconcile-alert`: supplier drifts sorted by (supplier_id, unit, karat) and printed at 3 places.
- `reconcile-units`, `reconcile-units-after`: Python's false drifts on a partly refunded and a refunded coin or bar are gone (I5).
- `line-delete`: a 204 with no content type.
- `adjust-product-two`: a product adjustment moves the count by any whole number (I2; Python only +1 or -1).
- `adjust-product-half`: a fractional product delta answers 422 "delta must be an integer for PRODUCT adjustments".
- `adjust-product-sold-remove`: a SOLD item has 0 on hand, so -1 answers 422 below zero (Python: SOLD immutable).
- `adjust-product-sold-restock`: +1 brings a SOLD item back to the till (Python: only INACTIVE restores).
- `adjust-product-melted`: a melted product answers 409 "Cannot adjust REF-MELT-0001: it was melted." (owner 1a).
- `adjust-lot-four-places`: more than 3 decimals answers 422 (Python rounded -0.0005 into the column).
- `adjust-lot-huge`: more than 9 whole digits answers 422 (Python 500).
- `adjust-lot-above-column`: a result past 9999999.999 answers 422 (Python 500).
- `line-add-string-qty`: counted_qty takes only a JSON integer (Python accepted "5").
- `take4-submit`: submit freezes the count-time expected quantity (8), so a sale before submit shows no false +1 and the take closes (I6).
- `ledger-verify-end`: Node writes PRODUCT_STOCK_ADJUSTED and STOCK_TAKE_CLOSED where Python wrote other rows, so the verify counts move by 2.

Not in the recording, each pinned by named tests in the register (44 rows): race and lock-mode proofs for lots, coins, bars, products and takes (I1); the lot-loss posting and its G9 Beirut day (Python: server date); count-time number fallbacks; NUL (422, Python 500), over-long ids (422 or 414, Python 404), trailing-slash 404s and id DESC tie-breaks on every list; counted_qty limits; zakat I7 at a second rate and tampered snapshots reading false, never 500; the zakat hash format (Node canonical sha256, masked in the replay); no-rate 503; date inputs strict YYYY-MM-DD; supplier amounts at balance scale; Discord texts and flush at shutdown; one-statement reports ([SCALE]); a taken_at tampered outside years 1 to 9999 gives 500 (parity).

## Mutation and metrics (Task 11, TZ=UTC)

- Metrics phase-07 exit 0, "all targets met": src/core 99.9 lines, 98.1 branches, 97.7 mutation; rest 100, 95.7, 95.4. Complexity at most 10; lint 0; type errors 0; 2197 tests in 94 s.
- Five survivors killed by new or sharpened tests (716238b): shutdown flush, reject ref_type, id tie-break, a plain hashing error surfaces instead of reading as tampered, the missing-settings log text.
- 14 equivalents added to reports/equivalent-mutants.json (guards after INSERT ... RETURNING, the `'/'` path under no-slash, the unreachable reconcile drift 0, and similar); 10 entries moved by line.
- 2 Timeouts and 57 test-timeout "kills" in Phase 7 files were re-run alone in UTC: all real kills or listed (zakat/routes.ts:32 added; 7 deterministic hangs). Those 59 entries were dropped from the incremental cache so CI re-tests them. Under load, local Stryker counts timeouts as kills, so check CI after the push.
- No behaviour bugs found.

## Carries to later phases

- Phase 8: switch adjustments.test.ts's local childInsert and ITEM SQL to test/helpers/app.ts exports (R22(d); stays with Phase 8, not done here); at Phase 8's rebase 5 direct `waitForLockWaiters(h.db, 1)` calls become `(h.url, 1, table)`; the shared lot-consumer helper and its "two consumers on one lot" race test arrive with melts.
- Phase 10: a VOIDED order restores exactly quantity less refunded_qty, or unitDrifts reports false drift (R25; in phase-10-carries).
- Phase 11: build the shared take-grams-from-a-lot helper and its race test with the supplier gold payment; supplier JSON grams stay at scale 3; every coin or bar quantity change keeps its history row (R25; in phase-11-carries).
- Phase 14: snapshot overflow answers 500 (Postgres 22003) when holdings pass numeric(14,3) or (14,2), for example after a typo'd adjustment of 2,000,000,000 coins; accepted as Python parity, consider a 422 guard before launch. Also the two click-through minors above, and (from Phase 8) imported MELTED products need quantity set to 0.
- Accountant revisit (docs/plans/carries/accountant-revisit.md): owner 6a (only a lot loss posts, so books inventory can drift from the shelf) and R26 (a lot gained past its weight then lost posts more than its cost basis).
- Any phase adding reservations: do not reuse RESERVED with counted stock (see the RESERVED ruling).
- Close-out still open: the phase-06 and phase-07 register checks could share one helper; Phase 7 already uses expectPinned. `describe.skip` is not caught by it.
