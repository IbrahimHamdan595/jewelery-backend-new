# Phase 6 (accounting core): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-02-node-phase-6-accounting-core.md, "Owner decisions (2026-12-03)" and "Adjustments for parallel phases"). This file keeps the owner's answers at the phase end and the decisions the controller made on the owner's behalf while building, each with what it costs if wrong, so they outlive the build ledger.

## Owner decisions during the build and at the phase end

- 2026-12-03: a year close sweeps only that year's own entries ("Each year its own"). Planned difference from Python, which swept all history up to 31 December.
- 2026-12-04, all four recommended defaults ("Allow, warn in guide", "No, accountant fixes", "Keep it", "Keep it"):
  1. A new opening dated before the reversal of the old one is allowed; README.md tells the accountant to date it on or after the reversal (both openings count for the days in between otherwise).
  2. With auto-posting off at void time, a sale that was already posted stays in the books; the accountant reverses it by hand (Python parity).
  3. A year with no P&L (for example the go-live year, holding only OPENING) answers "Nothing to close" and stays open (Python parity).
  4. The accountant may reverse OPENING and auto-posted sales by hand from the journal; a later till void then posts nothing (Python parity).
- FYI given to the owner: the new soft readiness item `unclosed_earlier_years` warns, without blocking, when an earlier year with P&L is still open.

## Live checks (2026-12-04)

- ZAP baseline on a throwaway database (jewelry_p6check, dropped): 0 High, 0 Medium, 0 Low, 0 Info over 110 requests; 99 carried real sessions (74 admin, 25 accountant); 42 authenticated 2xx, 5 expected accountant 403s, 9 expected 401s; no 5xx.
- Click-through: every plan step passes, plus the year preview sweeping only its own year, the `unclosed_earlier_years` warning, and Arabic on four screens. The one failure (the trial balance's Excel button showed nothing on the 501) is fixed in jewelry_frontend eebb410, with a test.
- Chain checks: `GET /api/accounting/ledger/verify` → intact; `verifyInventoryChain` → ok.
- Smaller findings, all also true under Python, filed in docs/plans/carries/phase-14-carries.md (readiness text not translated, readiness panel not refreshed after a close, LBP column labels, negative amount accepted by the form, RTL sidebar, admin-only buttons shown to the accountant, no journal memo length limit). The accountant's rights (accounts, reversals, tax codes) match Python's require_accounting set.

## Decisions during the build

- Setup: plan copied + adjustments; npm ci done.
- Pre-flight DONE → preflight.md (92 rows, 40 findings: 1 Critical F1 year close refuses itself after any discount; 3 High F2 negative supplier balances block opening, F3 unbounded btree text → 500, F4 year 0 → 500).
- Rulings: R1–R40 in preflight.md adopted as written, except R8 amended: instead of waiting for Phases 4–5 to merge, the branch is rebased onto Phase 5's tip now (fdb64c8, which contains Phase 4) — done: plan commit d431efe → 7a96c55 on fdb64c8. Build here; after Phases 4 and 5 squash-merge, `git rebase --onto main <phase-5 tip at that time>` (same as Phase 5's R-A/R-B). R8's "extend, never create" holds: query.ts, query.test.ts, karat.ts exist now. Cost if wrong: a rebase with a few test-file conflicts after the merges.
- Owner-visible rulings to report: R1 (year close posts contra balances on the other side; Python posted negatives), R2 (supplier credit at opening → AP debit), R40 (an overdrawn bank at opening must be a manual entry after OPENING, because negative amounts are refused per owner decision).
- Task 1: dispatched implementer (sonnet), BASE 7a96c55 (rulings 4, 5, 6, 7, 8 amended, 28, 36 + every T1 row in preflight).
- Task 1: implementer DONE_WITH_CONCERNS 8513dc7 (15 files / 409 tests green; R4–R8, R36 applied; beirutDate in daterange.ts; requiredQueryInt new; queryDate = dateField; isCalendarDate exported; AuthChainReport alias dropped). Concern: worktree node_modules lacked @aws-sdk/client-s3 and @fastify/multipart (declared by Phase 5) → controller ran npm install (lockfile unchanged), tsc clean. Review (opus) dispatched.
- Task 1: review (opus) → Needs fixes: (I-1, ruling-mandated by R4 rule 2b) year-0 check runs before month/day; Pydantic checks month and day first (venv-verified: 0000-13-01 / 0000-00-00 → month text; 0000-02-30 → day text). Sent with: m-1 byteLength (Pydantic counts UTF-8 bytes), m-2 pin numeric-string and float timestamps as refused (planned difference; Task 10 register says int, float, numeric string), m-3 queryDate year-0 case, m-4 -0.004 pin, m-5 one DATE_SHAPE constant. LEAVE m-6 (epochMicros years 0–99, unreachable).
- Task 1: fix round 1 implementer DONE f64af02 (fields/query/daterange 176 tests; I-1 order month → day → year 0; m-1..m-5 done). Accepted concern: 86400.0 and 86400 are the same JS number → both date_type. Carried to Task 10's register: numeric timestamps (int and float → date_type; numeric string → invalid date format), Python accepts all three. Scoped re-review dispatched.
- Task 1: fix round 1/5 (I-1 + m-1..m-5 addressed, 0 open; commits 8513dc7..f64af02).
- Task 1: complete (commits 7a96c55..f64af02, review clean after 1 round). Minor: the 86400.0 pin duplicates 86400 (same JS number).
- Task 2: dispatched implementer (sonnet), BASE f64af02 (rulings 3, 8 amended, 11, 12, 14, 23, 25, 28, 29, 38 + preflight rows 1.2, 2.3, 2.4, 2.21).
- Task 2: implementer DONE_WITH_CONCERNS e421e22 (8 files / 178 tests; lint + typecheck clean; no migration — gl_accounts and tax_codes already in schema). Concerns: changed shared src/core/http-errors.ts (missing required enum → 422 missing, Pydantic parity); no parent_id cycle check (Python same); PATCH unknown parent → 422 even with no other change; R38 carried to Task 3 (systemAccountIds takes string keys). Review (opus) dispatched.
- Task 2: review (opus) → Needs fixes: (I1) parent_id '' treated as no parent → FK 500 on create and PATCH (repro'd); (I2, ruling-mandated R11) roleCookie in gl.ts duplicates cashierCookie → move to app.ts as roleCookie(app, db, role), cashierCookie delegates; (I3, R25) 414 pin missing on PATCH /accounts/:id. Verified OK: SYSTEM_ACCOUNTS = Python's 67 tuples; http-errors 'missing' change matches Pydantic and changes no earlier recording (0 enum hits). Sent with minors: scope pg_locks probe to current_database(); seed CLI 409 → one stderr line + exit 1; 401 body pin; drop no-op prefixTrailingSlash on non-'/' paths. LEAVE: unreachable 404 at accounts.ts:45 (equivalent mutant). Carried to Task 10's register: non-string type/normal_balance/denomination null → Node enum vs Python string_type.
- Task 2: fix round 1 implementer DONE 20e0b77 (I1 '' → 422 create + PATCH, nothing written; roleCookie(app, db, role) in test/helpers/app.ts, cashierCookie delegates; 414 pin; probe scoped; 401 body; seed CLI 409 one line + exit 1; no-op prefixTrailingSlash removed). Scoped re-review dispatched.
- Task 2: fix round 1/5 (I1, I2, I3 + 4 minors addressed, 0 open; commits e421e22..20e0b77).
- Task 2: complete (commits f64af02..20e0b77, review clean after 1 round).
- Task 3: dispatched implementer (opus — money core), BASE 20e0b77 (rulings 8 amended, 15, 20, 21, 26, 27, 34, 35, 38 + preflight rows 1.3, 2.2, 2.3, 2.5–2.9, 2.13, 2.15 and §5 rows citing T3).
- Task 3: implementer DONE_WITH_CONCERNS a1722af (65 tests: gl-lines 20, gl-chain unit 1, canonical 12, gl integration 24 ×4 runs, gl-chain integration 8; 12 hand mutations of money/lock paths each failed a test; FOR UPDATE on staff PATCH reproduced 40P01). Concerns: core gl-chain.ts imports readSnapshot from routes/query.ts (first core→routes import); negative fx_rate refused (internal only); negativeField returns {field, value}; pg_stat_activity is frozen inside a transaction → poll waiters from a separate autocommit connection (carry to Tasks 4, 6, 7 and Phase 7); IntegrityError→409 fallback not ported (unreachable under lock). Review (opus) dispatched.
- Task 3: review (opus) → Needs fixes: (I1, plan-mandated) core gl-chain.ts imports readSnapshot from routes/query.ts → move readSnapshot to src/db/client.ts, repoint importers (one definition). Verified OK: check order vs gl.py with lock first (G4); 17 texts verbatim; R15 line through post/store/event/verify/reverse; R27 vector recomputed with Python; R34, R35 (5 statements for 5 and 60 entries); FK-target lock modes grep-checked; races real; 6 of 12 hand mutations reasoned. Concerns 2 (negative fx refused: keep, register), 3 (accepted), 5 (LEAVE: unreachable under lock, register). Sent with minors: shared lock-wait helpers in test/helpers/gl.ts; countQueries returns texts (third spy copy removed); export total() for base_debit_total; pins for openPeriod pass-through and YEAR_CLOSE condition. Carry to Phase 7: readSnapshot's new path (src/db/client.ts) and the shared lock helpers — Phase 7 Task 1's ledger.ts imports readSnapshot from query.ts and must be repointed at its Phase 6 rebase.
- Task 3: fix round 1 DONE e9397fb (I1 + m1–m4; 10 files / 368 tests green). Controller check: one readSnapshot (src/db/client.ts:10), no src/core → routes import, tsc clean, base_debit_total change byte-identical by construction (scoped re-review done by the controller: mechanical move).
- Task 3: complete (commits 20e0b77..e9397fb, review clean after 1 round). Register for Task 10: negative fx_rate refused (Node-only); IntegrityError→409 fallback not ported (unreachable); plus the 10 rows in task-3-report.md.
- Task 4: dispatched implementer (sonnet), BASE e9397fb (rulings 3, 4, 8 amended, 15, 21, 25 + preflight rows 1.4, 2.1, 2.5 and §5 rows citing T4).
- Task 4: implementer DONE d4181a5 (accounting-journal 31, gl-scale 1, migrate+baseline 25; tsc + eslint clean; occurred_at index migration, second generate clean; 5/6 hand mutations caught, M2 id DESC tie-break equivalent under the (occurred_at, id) index — guarded by the plan pin). Concerns: reverse tests fake Date (jose ignores iat); Python repr quoting of a quoted source_type not copied (register). Review (sonnet) dispatched.
- Task 4: review (sonnet) → Approved, 0 Critical/Important. Minors sent as follow-ups: repr comment (no difference; drop the register row), Python strip vs JS trim (–, �), tie-break SQL-text pin, DST route pins, reverseAt comment, over-wide amount + fx msg pins, order-independent race numbers.
- Task 4: follow-ups DONE fb5b2b4 (journal 32 + gl-scale 1; id DESC mutant killed by SQL-text pin; strip matches Python; DST route pins; repr row dropped). Controller accepted (minor follow-ups to an approved review).
- Task 4: complete (commits e9397fb..fb5b2b4, approved; follow-ups only).
- Task 5: dispatched implementer (sonnet), BASE fb5b2b4 (rulings 4, 6, 7, 8 amended, 15, 33 + preflight rows 1.5, 2.10 and §5 rows 5.9, 5.10).
- Task 5: implementer DONE 4e3fd62 (gl-reports 18 + accounting-reports 22; TB one GROUP BY deep-equal to tbOracle over 40 entries; R15 DUAL line through TB, money_by_currency and GL; 12 hand mutants killed; TB 1 select, GL 3, one snapshot). Concerns: xlsx format checked after data (Python order); integer-like JS object keys sort first (unreachable). Review (opus) dispatched.
- Task 5: review (opus) → Approved, 0 Critical/Important (oracle independent; sum-then-round equals Python per-group quantize at exact scales; columns, GL boundaries <, >=/<=, memo, code-point sort, snapshot counts 1 and 3; scale OK). Follow-ups sent: line_no tie-break pin, key-order pin + byKey-unsorted mutant, Issue/issues helper shared, register wording (legacy rows), opening-sum shortcut comment. Optional LEAVE: narrow window select, xlsx-before-scan.
- Task 5: follow-ups DONE 988da61 (line_no tie-break pinned with -1; METAL_COGS key order; byKey-unsorted mutant killed by karat + oracle tests; Issue helper shared; opening-sum shortcut; register wording).
- Task 5: complete (commits fb5b2b4..988da61, approved; follow-ups only).
- Task 6: dispatched implementer (opus — year close is permanent money), BASE 988da61 (rulings 1, 4, 7, 8 amended, 12, 21, 22, 24, 25, 34 + preflight row 1.6 and §5 rows 5.1, 5.11, 5.16–5.18, 5.20).
- Task 6: implementer DONE_WITH_CONCERNS 686fffd (period-close 17 + accounting-periods 26 on 3 runs; 17 hand mutants failed incl. R1 with Python's signs → 422 money_credit -20.00, lock moved after checks → [200, 200], now() → R22 fail, no next-year guard → G10/R24 fail). R1 fixture uses SALARIES_EXPENSE 300 (ruling's numbers need two expense accounts). Concerns: (1) closing years out of order sweeps the earlier year's P&L twice (Python same) — suggested 409 while a later year is closed; (2) year-close entry is USD-only → LBP money columns on P&L stay non-zero (base nets to zero; Python same); (3) clock_timestamp() ms behind latest occurred_at after a burst; (4) S6 is Phase 12's (controller's brief error). Review (opus) dispatched.
- Task 6: review (opus) → Needs fixes: (I1) year-close preview sums all history (trialBalance as of 12-31, no lower bound) → closing years out of order sweeps the earlier year's P&L twice into a permanent entry (reachable via routes; Python same). Options: (a) 409 refuse → dead end (no reopen-year route); (b) per-year sweep (trialBalance from Y-01-01) — recommended; (c) parity. Put to the owner. Verified OK: R1 worked by hand (preview, posted entry, TB), loss year tested, G4/G10/R24/R21, readiness = Python's set and order, inputs/access. Concern 2 → keep Python's USD-only close, pin and document (Phase 13 reads base). Concern 3 → leave. Minors M1–M3 + comment sent now; I1 waits for the owner.
- Task 6: minors DONE 4314bf7 (METAL_COGS USD bucket pinned; report corrected; register row 9 names year and period_no; yearEnd/periodLabel exported once from gl.ts; comment reworded). I1 waits for the owner; its fix lands after Task 7 (no two agents in one worktree).
- Task 7: dispatched implementer (opus — opening money), BASE 4314bf7 (rulings 2, 3, 4, 8 amended, 12, 13, 14, 16, 21, 23, 25, 38, 40 + preflight rows 1.7, 2.4, 2.17, 2.18, 5.2–5.4).
- Owner decision (2026-12-03): year close sweeps only the year's own entries (option b, 'Each year its own'). Planned difference from Python (cumulative sweep). Fix (I1) queued for right after Task 7: trialBalance(q, asOf, from?) with gte(entryDate, from); period-close.ts passes Y-01-01; rework period-close.test.ts out-of-order test (2025 revenue posted before close(2026): 2026 sweeps 1000, 2025 sweeps 40, SALES net 0 at both year-ends, RE -1040 at 2026-12-31); register row 18; dropping the lower bound must fail the test.
- Task 7: implementer committed 97925d6 (opening balances G3/G4 + tax codes) before the session restart; report missing → implementer resumed to verify and write task-7-report.md. Review follows the report; the year-close fix (owner: each year its own) follows Task 7.
- Task 7: implementer DONE_WITH_CONCERNS 97925d6 (unit 13, core 9 ×3, routes 11, tax 17; failing-first: R2 Python rule → 422, sum-then-round → 1400.00 vs 1400.01, check-before-lock → two OPENINGs). A leftover rounding mutant from the killed session was reverted before the commit. Concerns: five stock reads not one snapshot; gold_rate_24k null → decimal_type; free-text supplier karat booked as-is (carry to Phase 11). Review (opus) dispatched.
- Task 6 I1 fix (owner: each year its own) sent to the Task 6 implementer on top of 97925d6 (trialBalance from?, period-close passes Y-01-01, out-of-order test reworked, register row 18, plan note committed).
- Task 6 I1 fix DONE 386cc8b (trialBalance from?; yearStart in gl.ts; out-of-order test 1000/40/RE -1040; dropping the bound fails it (1040.00); new in-order test = Python's numbers; register row 18; plan note committed). Controller checked the src diff.
- Task 6: complete (commits 988da61..386cc8b, review + owner decision). Candidate for the whole-branch review: a soft readiness warning when an earlier year with P&L is not closed (owner's rule means it is never swept otherwise).
- Task 7: review (opus) → Approved, 0 Critical/Important (lines vs coa_seed.py; rounding per line then plug; G3 filters and lot cost × remaining/weight; G4 lock/check/409; tax codes vs Python; hand-worked fixture). Concern verdicts: five reads consistent because the opening holds the inventory head (snapshot would break G4); null rate → keep(); free-text karat → Phase 11 carry. Follow-ups sent: M1 null-keeps from non-default, M2 NUL pins, M3 keep() on gold_rate_24k, M6 register, M4 README line, readState comment. Owner question for the phase-end list: refuse a re-opening dated before the reversal date? (default: no, README guidance). M5 → close-out: fold the 6 state() copies into glState(db).
- Task 7: follow-ups DONE e22b919 (M1, M2, M3 keep() rate, M4 README, M6 register, readState comment; failing-first for M1 and M3).
- Task 7: complete (commits 386cc8b..e22b919 on top of 4314bf7..97925d6, approved; follow-ups only).
- Task 8: dispatched implementer (opus — posting functions for Phases 7, 8, 10, 11), BASE e22b919 (rulings 8 amended, 11, 15, 16, 17, 18, 19, 20, 37 + preflight rows 1.8, 2.11, 2.19, 2.20 and §5 rows 5.5, 5.6, 5.9, 5.10, 5.14, 5.15, 5.19; check signatures against Phase 7 Task 4 and Phase 8's Shared names).
- Task 8: implementer DONE_WITH_CONCERNS 11869ab (gl-postings unit 15 + integration 25 ×3; every function = Python mapper output except planned P3 VAT/cash and R19 cash account; 20 hand mutants caught; signatures fit Phase 7 postAdjustment and Phase 8 postBuyback/postMelt). Review (opus) dispatched.
- graphify --update after Phases 4–5 DONE (2026-12-04): 134 code + 5 docs re-extracted; 6271 nodes, 19355 edges, 215 communities; health warning 23 self-loop edges; graph.json written with force=True because the README's re-extraction replaced its old semantic nodes; labels are folder-based.
- Task 8: review (opus) → Approved, 0 Critical/Important (reviewer's own Python run: 50 lines × 11 columns equal; R16/R17/R18/R19/R37 comment; G9 incl. both DST nights; races real). Follow-ups sent: M1 discount 0 refund, M2 stone-key refund, M3 unused-month period pin, M4 G9 on buyback/melt/adjustment/payment, M5 total() instead of sum, M6 verifyGlChain in races. M7 → close-out glState. Owner question for the phase-end list (M9): with auto-posting off at void time, a sale already posted stays in the books (Python parity).
- Task 8: follow-ups DONE 2703ea7 (M1–M6; each new pin failed-first).
- Task 8: complete (commits e22b919..2703ea7, approved). Phase 7 can rebase onto 2703ea7 for postAdjustment.
- Task 9: dispatched implementer (opus), BASE 2703ea7 (rulings 8 amended, 30, 31, 32 + preflight rows 1.9, 2.11, 2.12; isolated Python side: no app.config, no .env, no network).
- Task 9: implementer DONE_WITH_CONCERNS 4475160 (gl-oracle.contract 17/17 on 3 recordings; 3 mutations caught; Python on its own in-memory SQLite with app.config and app.db.session blocked; no src change). Concerns: TZ=UTC added to ref-env.sh also affects the reference server (Phases 1–5 re-records); oracle refund only on CASH (R19 and cumulative slice pinned only by Task 8); TB key order not compared; re-records change the void source_id. Review (sonnet) dispatched.
- Task 9: review (sonnet) → Approved, 0 Critical/Important (isolation strict: app.config and app.db.session blocked before import; exactly two PLANNED entries with a 'still differs' guard; R30 by reverses_source_id). Concern verdicts: keep TZ=UTC in shared ref-env.sh (Render is UTC; only fallback date.today() paths, none in Phases 1–5); add a CARD refund pair (R19 + cumulative slice visible in the oracle); key order and void source_id masking accepted. Follow-ups sent: CARD sale + two refunds, reversal source_id per side, a 22:30Z sale for G9, comment in gl-oracle.sh.
- Task 9: follow-ups DONE e622868 (CARD sale + refunds: R19 and cumulative slice planned in the oracle; sale-late 22:30Z planned G9 (Python 11-18, Node 11-19); reversal source_id per side; oracle 24/24; each new override proven necessary).
- Task 9: complete (commits 2703ea7..e622868, approved).
- Task 10: dispatched implementer (opus), BASE e622868 (rulings 1, 3, 5, 8, 9, 10, 19, 25, 28, 32, 40; register rows collected from task-1..9 reports and the ledger; Python reference on jewelry_ref only, one at a time).
- Task 10: implementer DONE_WITH_CONCERNS ea56b03 (96 steps; 21 planned, each checked to change Python's answer; 75 register rows with file + test-title check; readiness recorded in calendar order; masking clean; seed-accounting.sql guard test; 25 contract/pinning files pass one at a time incl. phases 01–05; added 3 pins for Task 2/7 register rows). Concerns: Task 5 digit-only key order has no pin (concern, not a row); register check proves the test exists, not that it passes. Review (sonnet) dispatched.
- Task 10: review (sonnet) → Approved, 0 Critical/Important (96 steps re-parsed; 21 planned = brief; 8 pins opened, all can fail; masking clean; guard test OK). Follow-ups sent: R5 row string → real case row; register check requires a test/each line and rejects .skip/.todo/.fails; guard refuses jewelryxtestx_; legacy digit-only key pin + register row. Same hardening sent to Phase 7 Task 10.
- Task 10: follow-ups DONE 2b344ca (76 register rows; register check requires real test lines and rejects skip/todo/fails, proven on the old R5 string; guard refuses jewelryxtestx_; digit-only legacy currency order pinned).
- Task 10: complete (commits e622868..2b344ca, approved).
- Task 11 close-out: whole-branch review (opus; code + security-audit + ponytail) dispatched; then one fix wave, rebase onto main (Phase 5 squash 1f425da), mutation (seed from main, TZ=UTC timeout re-run), metrics, ZAP + click-through, squash merge.
- For the fix wave: extract the hardened register check (phase-06 accounting.contract.test.ts:115-117, 278-283) into test/helpers/contract.ts with SKIPPED = /\.(skip\w*|todo|fails|runIf)/; Phase 7 adopts it at its rebase.
- Task 11 whole-branch review (opus) → ready after fixes; 0 Critical (auth, input hygiene, SQL, mass assignment, G4 lock order incl. Phase 7 callers, chain, secrets, money traced end to end all pass). Important: gl.ts inserts all lines in one INSERT → >4,681 lines exceed 65,535 params → opening for ~4,700 pieces 500s → chunk by 1,000. Adopted controller idea: soft readiness 'unclosed_earlier_years'. Fix wave (sonnet) dispatched with items 1–9.
- Owner questions for the phase end: (1) refuse a re-opening dated before its reversal? default no; (2) auto-post off at void leaves a posted sale (parity); (3) a year with no P&L (e.g. go-live year with only OPENING) can never be closed ('Nothing to close', parity) → stays reopenable; (4) an accountant can reverse the OPENING and auto-posted sales from the journal; a later till void then posts nothing (parity); (5) FYI the new soft readiness item.
- Fix wave DONE c86e32d (chunked inserts + 4,700-line test failed first then passed; unclosed_earlier_years soft item with tests a/b/c + can_close unchanged, contract replay unchanged, register row; accounts.ts unreachable 404 removed; glState/maintain/periodsOf/snapshotSelects shared; register check in test/helpers/contract.ts with skip\w*|runIf; 86400.5; queryDate alias removed; dead exports dropped; contra-only year test; glChainIntact shortcut comment). Readiness snapshot selects 6 → 7. Scoped re-review (sonnet) dispatched.
- Fix wave: scoped re-review clean (all 9 closed; no new breakage; glState superset only stricter). Controller made two small follow-ups 8f69d0c (posted.lines order pinned across chunks; shortcut comment on the readiness scan); gl.test 27/27, tsc clean. Local maintain wrappers left (optional).
- Next: rebase onto main 1f425da (git rebase --onto main fdb64c8) → mutation → metrics → live checks → merge.
- Rebase onto main DONE: 1f425da → HEAD f2c6e94 (24 commits, tsc after each; 1 conflict, fields.test.ts import line; diff vs old HEAD = exactly Phase 5's close-out; tsc + lint clean; npm test 101 files / 1898 tests; drizzle no changes).
- Task 11 mutation + metrics dispatched (seed incremental from main; TZ=UTC; --timeoutMS 60000 --timeoutFactor 4 from the start).
- CI run 47329085704 (Phase 5 push) failed at metrics -- ci with 19 survivors (scores: core 97.3, rest 94.4). Main CI fix dispatched (opus) on backend-new main: kill or document each, targeted TZ=UTC Stryker per file, commit without push; controller pushes and watches CI.
- CI fix 687d822 pushed to main (6 killed, 13 equivalent; static mutants are never activated by Stryker 10.1.1's vitest runner — tooling issue, owner decision later). CI run 47416225845 started; watcher running.
- Owner answers (2026-12-04), all recommended defaults: (1) a re-opening dated before its reversal is allowed, README guidance stays; (2) auto-post off at void leaves the posted sale, accountant reverses by hand (parity); (3) a year with no P&L stays 'Nothing to close' (parity); (4) the accountant may reverse OPENING and auto-posted sales by hand, a later void posts nothing (parity). (5) FYI given: soft readiness 'unclosed_earlier_years'. These go into docs/plans/phase-6-decisions.md at merge.
- Correction to the 687d822 note above: Stryker 10.1.1 with vitest 5 DOES run static mutants (control runs 2026-12-04, client-ip.ts:3, 6/7 killed with vitest.related true and false). No runner decision is needed; never list a survivor as 'never activated'.
- Task 11 (mutation + metrics): DONE 70610d7 (metrics phase-06 exit 0: src/core 99.9/98.1/97.7, rest 100/96.6/95.4; 1911 tests; Killed 3048, Survived 92 + NoCoverage 13 all listed, Timeout 3 (2 genuine infinite loops); 13 new tests; equivalents 77→101; no src change).
- Rebase note for the merge: main now has 687d822, e435050 (staff mixed-null tests kill staff/routes.ts:30–31, entries removed), e874f86 (ci cache save, client-ip reason). Union equivalent-mutants.json by hand; drop the staff:30/31 entries if this branch re-added them; keep main's staff tests.
- Live checks dispatched (sonnet): ZAP baseline + playwright click-through (plan Step 6 + year preview, unclosed_earlier_years, Arabic) + chain checks, throwaway jewelry_p6check, Node :8001, frontend :3105, report only.

## Pre-flight rulings (adopted)


1. **Ruling: Year close flips contra balances to the other side.**
   - Applies to: **T6**, and **T10's** register.
   - In `yearClosePreview`:
     - An INCOME `bal = credit − debit` < 0 becomes `{debit: '0', credit: |bal|}`.
     - An EXPENSE `bal = debit − credit` < 0 becomes `{debit: |bal|, credit: '0'}`.
     - The non-zero side is at scale 2; the zero side is `"0"`.
     - `closeYear` posts exactly these lines.
   - Planned difference: Python shows (and posts) a negative debit or credit.
   - Tests:
     - SALES 1000 credit, SALES_DISCOUNTS 50 debit, RENT 300, and an expense refund leaving RENT_EXPENSE −20 → preview lines, `net_income '670.00'`, close posts, TB P&L money nets to `'0.00'`.
     - Add to NOT_IN_THE_RECORDING, pinned by `period-close.test.ts`.
   - Why: the engine refuses negatives (l. 525), and every shop with a discount has a debit-balance INCOME account.
   - Cost if wrong: the first year close in production answers 422 and the year cannot be closed.
2. **Ruling: Opening books negative supplier balances on the debit side.**
   - Applies to: **T7**.
   - A CASH balance < 0 becomes AP debit `|b|` (`opening AP`), and the equity sum gains `|b|`.
   - A GOLD balance < 0 becomes METAL_AP debit `|b|` grams (`opening metal AP`), and the karat's metal net gains `|b|`.
   - Unit test: a −200.00 CASH and a −5.000 g K21 GOLD balance, balanced in both dimensions.
   - Why: `supplier_balances.balance numeric(12,3)` has no sign check. Python's negative credits are now refused.
   - Cost if wrong: opening balances cannot be posted while any supplier holds a credit.
3. **Ruling: `shortTextField` on every btree-indexed input.**
   - Applies to: **T2, T4, T7, T10**.
   - Fields: account `code`, tax `code`, and journal `source_type` and `source_id`. Use Phase 5's `textField.pipe(maxChars(255))`.
   - Tests: 256 characters → 422 `string_too_long`, nothing written. 255 four-byte characters post.
   - Add to the register: "Python has no limit and 500s".
   - Why: Adjustment 4 and Phase 5 I1 (54000 above 2704 bytes).
   - Cost if wrong: a 500 on four create paths.
4. **Ruling: `dateField` refuses year 0 with Pydantic's wording, and reuses Phase 4's calendar check.**
   - Applies to: **T1**, and **T4–T7** through `dateField`/`queryDate`.
   - Add rule 2b: year `0000` → type `date_parsing`, msg "Input should be a valid date in the format YYYY-MM-DD, year 0 is out of range", ctx `{error: 'year 0 is out of range'}`.
   - Range-check through `daterange.ts`'s `calendarDate`/`isCalendarDate` (export them), never `Date.UTC`.
   - Tests: `'0000-01-01'` → that exact body (body and query); `'0004-02-29'` passes; `'0100-02-29'` → day text.
   - Why: verified on the reference venv. Postgres refuses year 0 (22008 → 500), and Phase 4's Ruling 23 bans `Date.UTC`.
   - Cost if wrong: a 500 on four routes.
5. **Ruling: Register strict `YYYY-MM-DD` as a behaviour difference, not a wording one.**
   - Applies to: **T1, T10**.
   - Name the accepted-by-Python inputs Node refuses: `'2026-11-15T00:00:00'` and integer timestamps.
   - Pin them in `fields.test.ts`, and list them in NOT_IN_THE_RECORDING.
   - Why: Pydantic accepts both (checked), so "single wording" understates it.
   - Cost if wrong: a reviewer files it as an unexplained difference.
6. **Ruling: One Beirut module.**
   - Applies to: **T1**.
   - `beirutDate` goes into `src/core/daterange.ts` and uses its `BEIRUT_TZ`. Strings are parsed with `epochMicros` (Phase 4), not `new Date(isoformat())`.
   - Format with `formatToParts`, padding the year to 4 digits. `en-CA` prints year 99 as `99-06-01` (checked).
   - Drop `src/core/beirut.ts` and import from `daterange.ts`. The tests stay as planned.
   - Why: a second Beirut constant beside Phase 4's.
   - Cost if wrong: two modules drifting on the zone name.
7. **Ruling: Required query ints get their own name.**
   - Applies to: **T1, T5, T6**.
   - Add `requiredQueryInt(ge, le?)` to `src/routes/query.ts`, sharing `intComplaint`, with output `number`. Absent → `missing` "Field required".
   - Leave `queryInt(fallback: number, …)` unchanged.
   - Why: Phase 5's `queryBool(undefined)` already means "optional, absent is undefined". The same shape meaning "required" is a trap, and widening changes a shared helper's output type to `number | undefined`.
   - Cost if wrong: one more export.
8. **Ruling: Build on main after Phases 4 and 5 merge.**
   - Applies to: **all tasks; T1 first**.
   - Start Task 1 only after rebasing onto `main` with Phases 4 and 5. They are in close-out, and T1, T2, T4, T7 and T10 touch their files.
   - Then extend, never create: `query.ts`, `test/unit/routes/query.test.ts`, `karat.ts`.
   - If the owner wants to start earlier, run only T2's `coa.ts` and T3's pure `gl-lines.ts`, which touch no shared file.
   - Why: add/add conflicts in 5+ files (3.1, 3.3, 3.4, 3.15, 3.16) and duplicate helpers.
   - Cost if wrong: a wait of the merge window, or several manual conflict resolutions.
9. **Ruling: `runSqlFile`, and one guarded DO block.**
   - Applies to: **T10**.
   - Drop `runSql`; use `runSqlFile(t.url, 'tools/ref/seed-accounting.sql')`.
   - Write `seed-accounting.sql` as one DO block whose first statement is the guard `current_database() = 'jewelry_ref' OR LIKE 'jewelry\_test\_%'`, with fixed `created_at` (users at `…:03+00`).
   - Why: Phase 5's I3 ruling. A separate guard lets `psql -f` keep writing after a refusal.
   - Cost if wrong: a duplicate helper, and a guard that does not guard.
10. **Ruling: Widen `node422` to take a full loc.**
    - Applies to: **T10**.
    - The first parameter becomes `string | (string | number)[]`. An array is the whole loc (`['body','lines',0,'money_debit']`, `['query','period_no']`).
    - Two-item answers (`je-negative`, `je-bad-karat`) are written inline with Phase 5's `json(422, {detail: [...]})` pattern.
    - Why: `node422` today builds only `['body', field]` with one item.
    - Cost if wrong: a red replay, or a second 422 builder.
11. **Ruling: Reuse the Phase 4/5 test helpers.**
    - Applies to: **T2–T8**.
    - `roleCookie(app, db, role)` goes into `test/helpers/app.ts` beside `cashierCookie`, which becomes `roleCookie(app, db, 'CASHIER')`.
    - Opening and readiness fixtures use `addLot`, `addProduct` and `addUnitType` from `test/helpers/catalog.ts`.
    - `test/helpers/gl.ts` keeps only GL helpers.
    - Why: Adjustment 3.
    - Cost if wrong: parallel helpers that drift.
12. **Ruling: Use `keep()` for PATCH nulls and `pydanticJsonOrNull` for `closed_at`.**
    - Applies to: **T2, T6, T7**.
    - Account PATCH `name`, `parent_id`, `is_active` and tax PATCH `name`, `rate`, `is_active` use `keep(...)` (null → unchanged).
    - `periodOut.closed_at` uses `pydanticJsonOrNull`.
    - Why: Phase 5 consolidated these after an I1 for verbatim copies.
    - Cost if wrong: a review finding, and copies.
13. **Ruling: Tax PATCH with nothing to set reads the row.**
    - Applies to: **T7**.
    - An empty set (`{}` or only nulls/unknown keys) → `SELECT` the row → 200 `{id, code, rate, is_active}` or 404.
    - Test: `{}` → 200 unchanged.
    - Why: Drizzle throws "No values to set" (a 500). Python returns the row.
    - Cost if wrong: a 500 on an empty save.
14. **Ruling: Column-map and null-keeps tests for both PATCH routes.**
    - Applies to: **T2, T7**.
    - Every writable key reaches its own column:
      - Accounts: `{name, parent_id, is_active}` together, with distinct values, checked in the response, the row and `diff`.
      - Tax: `{rate: '6.25', name, is_active: false}`.
    - "Null changes nothing" starts from an account that has a parent and a non-default name, so writing null would show.
    - Why: Adjustment 4 and Phase 5 R13/R14.
    - Cost if wrong: a swapped or cleared column ships.
15. **Ruling: One all-distinct DUAL line through every path.**
    - Applies to: **T3, T4, T5**.
    - The line, on a DUAL account: `money_debit 1.11`, `money_credit 2.22`, `fx_rate 3.333333`, `base_debit 4.44`, `base_credit 5.55`, `metal_debit_grams 6.666`, `metal_credit_grams 7.777`, K21, balanced by a counter line.
    - Post it, then check:
      - `GET` by id, the list and `verifyGlChain` intact
      - `reverseEntry`: every field swapped pairwise
      - TB equals `tbOracle`, with `money_by_currency` ≠ base.
    - Why: USD fixtures have money == base, so a swapped mapping passes every planned test.
    - Cost if wrong: a swapped column in hashed, immutable rows.
16. **Ruling: Spell out each posting line's columns.**
    - Applies to: **T7, T8**.
    - Rules, copied from Python:
      - MONEY-account lines set `base_*` and `money_*` equal.
      - DUAL lines (METAL_COGS, METAL_INVENTORY, METAL_CLEARING, METAL_AP) set `base_*` and grams only, with money 0.
      - Metal-only lines set grams only.
      - The OPENING_BALANCE_EQUITY money plug sets base and money.
    - Task 8 and 7 unit tests assert all 7 decimal columns per line.
    - Why: `gl_postings.py` l. 124–164, 418–423, 449–455 and `coa_seed.py` l. 242–284. TB `money_by_currency` depends on it. T9 would otherwise find it late.
    - Cost if wrong: oracle failures in T9, or a wrong USD money column in the TB.
17. **Ruling: Void and item refund check every skip rule after `lockGlChain`.**
    - Applies to: **T8**.
    - `autoPost` gets an optional `skip(tx)` that runs after the lock and the flag read.
    - The refund's "no live ORDER" and "ORDER reversed" checks and the void's two checks run there.
    - `postSaleVoid` calls `reverseEntry` only after them.
    - Tests: two voids at once → one REVERSAL, the other `null` (not 409). A void and a refund of one order at once → never both.
    - Why: G4 (l. 18). Python checks before the lock.
    - Cost if wrong: a 409 that rolls back a till void, or a refund on a voided sale.
18. **Ruling: `itemRefundLines` asserts its inputs.**
    - Applies to: **T8**.
    - Assert `1 ≤ qty ≤ seq ≤ item.quantity` and `item.quantity ≥ 1`, else throw a `RangeError` (a programming error).
    - Unit test for each bound.
    - Why: a wrong `seq` silently over-relieves COGS. A quantity of 0 already throws deep in `Dec`.
    - Cost if wrong: COGS off by a slice, found only at reconciliation.
19. **Ruling: The refund cash key per payment method is a listed P3 difference.**
    - Applies to: **T8, T10**.
    - Keep "the sale's cash key" (CARD → CREDIT_CARD_CLEARING, CREDIT → AR), add it to the P3 planned differences, and add card and credit refund unit tests.
    - Register: pinned by `test/unit/core/gl-postings.test.ts`.
    - Why: Python always credits CASH (`gl_postings.py` l. 238). The plan's oracle step (a CASH sale) cannot show it.
    - Cost if wrong: an unexplained behaviour change in review.
20. **Ruling: Keep `refuseDuplicate` as a pinned backstop.**
    - Applies to: **T3**.
    - Keep both branches with Python's texts, and pin each with a direct `postEntry` test:
      - `reversesEntryId` of an already-reversed entry → 409 "This entry has already been reversed by JE-…."
      - A second live ORDER → 409.
    - Comment that `reverseEntry` and `autoPost` check first under the same lock.
    - Why: Phase 5 R16 precedent. Unpinned, it is a survivor at the mutation run.
    - Cost if wrong: equivalent-mutant entries.
21. **Ruling: Lock tests watch `pg_locks` and prove lock-then-check by changing state while blocked.**
    - Applies to: **T3, T4, T6, T7**.
    - Replace "not answered after 300 ms": poll until the request's backend holds an ungranted lock (`pg_locks … NOT granted`) on `gl_journal_chain_head`.
    - The NOWAIT test (T3) waits for that before step 3.
    - Prove G4 deterministically: while the request waits, the holder transaction makes the check fail, then commits. Expected answers:
      - close-year: a 2025 OPEN period appears → 422 "open period(s)"
      - opening: an OPENING posts → 409
      - reverse: a reversal posts → 409
      - period open: the row is inserted → 409
      - close: an earlier OPEN period appears → 422
    - Why: Global Constraints l. 187, Phase 3–5 timing lessons, and the close-year test passing even with check-then-lock.
    - Cost if wrong: flaky CI, and G4 not actually pinned.
22. **Ruling: `closed_at` uses `clock_timestamp()`.**
    - Applies to: **T6**.
    - The close UPDATE sets `closed_at = clock_timestamp()`.
    - Test: `closed_at` ≥ the `occurred_at` of an entry the close waited behind.
    - Why: `now()` is the transaction start, before the wait (Phase 4 minor).
    - Cost if wrong: an audit trail where postings seem to land after the close.
23. **Ruling: Pin actor, `closed_by` and ledger references.**
    - Applies to: **T2–T7**.
    - The close test asserts `closed_by_user_id` is the admin.
    - The journal POST test asserts `actor_user_id` is the accountant.
    - Every GL ledger-row test uses `toMatchObject({refType, refId, actorUserId, payload})` (Phase 5 style).
    - Why: columns no test pins.
    - Cost if wrong: mutation survivors, or wrong audit attribution.
24. **Ruling: Out-of-order fixtures, the December-missing path, and no OPEN months in a closed next year.**
    - Applies to: **T6**.
    - Readiness and close-year tests insert periods in non-calendar order (2026-10 before 2025-12), so ORDER BY is proven.
    - Add "close year with only 2025-06 CLOSED → December inserted CLOSED, entry dated 2025-12-31".
    - Step 8 skips inserting Y+1 months when `fiscalYearClosed(Y+1)`, with a test.
    - Why: the order tests could pass without ORDER BY, the December branch had no test, and the G10 hole.
    - Cost if wrong: untested code, and an OPEN month in a closed year.
25. **Ruling: Complete NOT_IN_THE_RECORDING.**
    - Applies to: **T10**, with pins in T2/T4/T6/T7.
    - Add entries, each with a pinning test:
      - `:id` over 100 characters → 414 `FST_ERR_MAX_PARAM_LENGTH` (7 routes)
      - `fx_rate` must be > 0
      - tax `rate ≤ 100`
      - strict booleans on account PATCH (Python reads `"false"` as false)
      - the 255-character limits (R3)
      - year 0 and strict date (R4, R5)
      - year-close preview without RETAINED_EARNINGS → 422 (Python 500)
      - nested `lines: ['x']` → `model_attributes_type` where Pydantic says `model_type` (or map it in `http-errors.ts`, with a test)
      - the refund cash key (R19)
      - the year-close flip (R1)
    - Why: each is a Node-only refusal or wording the plan does not list.
    - Cost if wrong: the review files "unexplained difference" rows.
26. **Ruling: `negativeField` reads the raw sign.**
    - Applies to: **T3**.
    - Refuse when the input `Dec` is negative and non-zero, before `normaliseLine` rounds.
    - Test: `'-0.004'` → 422 `Amounts cannot be negative (line 0: base_debit -0.004).`
    - Why: "refuses a negative from any caller" (l. 263).
    - Cost if wrong: sub-cent negative inputs silently become zero.
27. **Ruling: The GL hash vector carries a hand-written `canonical` string.**
    - Applies to: **T3**.
    - Add `gl_entry_two_lines` with `fields`, `prev` and a hand-written `canonical`; take sha256 from `shasum` over that string, not from Node's code.
    - `canonical.test.ts` then checks it independently; `gl-chain.test.ts` checks `glChainFields(...)` deep-equals `fields`.
    - Why: a sha256 computed by the code under test tests nothing.
    - Cost if wrong: a wrong field set frozen forever.
28. **Ruling: Single-file runs while another mutation run is going.**
    - Applies to: **T1, T10, T11**.
    - Replace `npx vitest run test/unit …` with the named files. Run `npm test` (T10 Step 5) only when no other phase's mutation run is active.
    - Why: Adjustment 6.
    - Cost if wrong: CPU contention that skews another phase's mutation timings.
29. **Ruling: Update the seed CLI stdout test.**
    - Applies to: **T2**.
    - Expected stdout: `'seeded: admin created\nchart: 67 new accounts, tax codes: 3 new\n'`, then `'…already existed\nchart: 0 new accounts, tax codes: 0 new\n'`.
    - Why: the existing exact-stdout assertion.
    - Cost if wrong: a red test at Step 3.
30. **Ruling: The oracle compares reversals by the reversed source; documents carry every instant.**
    - Applies to: **T9**.
    - For `source_type 'REVERSAL'`, drop `source_id` from the comparison and compare `reverses_source_id` (the original's `source_type:source_id`, e.g. `ORDER:O2`) on both sides.
    - Give B3 and M2 explicit instants (2026-11-15T10:00Z and 2026-11-16T11:00Z).
    - The Python script awaits `_cogs_cost_for_item(db, item)`.
    - Why: a void's `source_id` is a random entry id on both sides.
    - Cost if wrong: a red or hand-edited oracle step.
31. **Ruling: `gl_oracle.py` builds its own engine and never imports `app.config`.**
    - Applies to: **T9**.
    - Use `create_async_engine(os.environ['DATABASE_URL'])` and import only the listed modules.
    - End with `assert 'app.config' not in sys.modules and 'app.database' not in sys.modules`.
    - Why: `app/config.py` l. 92 has a module-level `Settings()` with `env_file='.env'`, which would read `jewelry_backend/.env`. The GL import chain does not import it today; the assert keeps it that way.
    - Cost if wrong: the Neon `.env` is read on the next refactor.
32. **Ruling: Recording prerequisites.**
    - Applies to: **T9, T10**.
    - `ref-env.sh` is cut from Phase 4's `run-ref.sh` (stub URL and proxy lines).
    - T10 Step 4 starts `npx tsx tools/ref/feed-stub.ts &` first (README step 2).
    - T9 and T10 run one after the other.
    - If `close-readiness` or `period-close-blocked` record in another order, add planned differences naming the calendar-order fix.
    - Why: Python's readiness query has no ORDER BY, so the expected match relies on heap order.
    - Cost if wrong: a broken recording run, or two red steps.
33. **Ruling: Ledger rows use the entry memo; reports sort by code point in TS.**
    - Applies to: **T5**.
    - `accountLedger` rows carry `entry.memo` (Python `statements.py` l. 285).
    - TB and ledger sorting happens in TS by code point (not `localeCompare`, not SQL collation).
    - Why: the plan is ambiguous, and Python sorts in Python.
    - Cost if wrong: wrong memo text on the GL screen.
34. **Ruling: `glChainIntact` also requires `head_matches`.**
    - Applies to: **T3, T6**.
    - `glChainIntact = report.status !== 'broken' && report.head_matches`.
    - This is a planned difference, visible only on tampered data. Test: delete the newest entry under the maintenance flag → readiness "ledger hash chain BROKEN".
    - Why: Python checks rows only, so truncating the tail passes a close. The head exists to catch exactly that, and in normal use it always matches.
    - Cost if wrong: one readiness text differs from Python on a tampered ledger.
35. **Ruling: `countQueries` spies on `pg.Client.prototype.query` only.**
    - Applies to: **T3**.
    - Follow the existing `auth-audit.test.ts` pattern.
    - Why: `Pool.query` delegates to `Client.query`, so counting both doubles pool queries.
    - Cost if wrong: misleading counts (the equality test still holds).
36. **Ruling: Drop `fixedHalfEven`'s zero branch.**
    - Applies to: **T1**.
    - `fixedHalfEven = roundHalfEven(x, scale).toFixed(scale)`. Keep the `('-0.001', 2) → '0.00'` test.
    - Why: decimal.js 10.6.0 never prints `-0.00` (checked), so the branch is an equivalent mutant.
    - Cost if wrong: one equivalent-mutant entry.
37. **Ruling: Carry "no void after a partial refund" to Phase 10.**
    - Applies to: **T8**, and Phase 10's plan.
    - Add a line to the Phase 10 follow-ups: the void and full-refund handlers keep Python's 400 for PARTIALLY_REFUNDED/REFUNDED orders (`orders.py` l. 546).
    - A comment on `postSaleVoid` names that dependency.
    - Why: the engine cannot see refunds by order id.
    - Cost if wrong: the refunded slice reversed twice.
38. **Ruling: `systemAccountIds` takes string keys.**
    - Applies to: **T3, T7**.
    - Signature: `systemAccountIds<K extends string>(q, keys: readonly K[]): Promise<Record<K, string>>`. Callers pass `SystemKey` literals or body strings.
    - Why: T7 passes body `system_key` strings, and the 422 for "NOPE" must stay reachable.
    - Cost if wrong: a cast in T7.
39. **Ruling: Amend the lock-order bullet.**
    - Applies to: **Global Constraints (l. 171)**.
    - New text: "business rows FKs point at (accounts, users) → inventory head → GL head → period rows and `gl_entry_sequence`". Period rows are only ever locked under `lockGlChain`.
    - Why: the code the plan mandates locks heads before period rows. It is safe, but the bullet says otherwise.
    - Cost if wrong: a reviewer flags a false lock-order violation.
40. **Ruling: Accept the overdraft-at-opening refusal and write it down.**
    - Applies to: **T7, T10**.
    - Keep negative `cash_lines` refused (owner decision "negative amounts").
    - Add a README and register line: an overdrawn bank at opening is posted as a manual entry after the OPENING.
    - Why: Python accepted negative opening cash; Node has no credit cash line.
    - Cost if wrong: the owner discovers it while loading launch data.

