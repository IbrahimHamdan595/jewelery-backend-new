# Node Rebuild: Phase 6 (Accounting Core) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve the 23 accounting-core routes (`/api/accounting/…` and `/api/accounting/tax/codes…`) from Node with Python's shapes and messages, and build the GL posting engine plus the posting functions later phases call (sale, item refund, sale void, buyback, melt, adjustment, supplier payment), checked against Python's mappers and its line-by-line trial-balance oracle on the same documents. The phase fixes G3, G4, G6, G9 and G10, and refuses negative and `-0.00` amounts.

**Architecture:**
- **Core (`src/core/`), split by responsibility:**
  - `coa.ts`: the 67-row chart and the 3 tax codes, and their idempotent seeds.
  - `gl-lines.ts` (pure): line normalisation, Python's balance and denomination checks, reversal swap.
  - `gl.ts`: the posting engine. Lock order, period resolution, entry numbers, duplicate refusal, chained insert, reversal.
  - `gl-chain.ts`: the GL chain's hashed fields and its verify by links (D2, G6).
  - `gl-reports.ts`: trial balance (one GROUP BY) and the one-account ledger.
  - `period-close.ts`: close readiness, year-close preview, year close.
  - `opening-balances.ts`: the OPENING entry (G3, G4).
  - `gl-postings.ts`: the auto-post functions, each a pure line builder plus a thin DB wrapper.
  - `beirut.ts`: the Beirut day (G9).
- **Every GL write takes one lock first**, `lockGlChain(tx)`: the inventory-ledger head, then the GL head (design §6). Checks run after it, and conflicts answer 409 (G4). This covers postings, reversals, period open, close and reopen, year close and opening balances, so a period can never change state under an in-flight posting.
- **Routes** live in `src/routes/accounting/` (one plugin per area, registered at `/api/accounting`) and `src/routes/tax/` (at `/api/accounting/tax`). They follow Phases 2–3: `preValidation` auth hooks, Zod bodies with Pydantic-shaped 422s, one transaction per write.
- **Two comparisons with Python:**
  1. The phase-06 HTTP contract (recorded against `jewelry_ref`, replayed against Node).
  2. The GL oracle: a Python script runs Python's mappers and `tests/gl_replay_oracle.py`'s line-by-line trial balance over a fixed document set. Node posts the same documents and must produce the same entries and trial balance, apart from the planned differences.
- Choices made for scalability rather than copied from Python are marked **[SCALE]**.

**Tech Stack:** Fastify 5.12.8, TypeScript strict ESM, Zod 4.6.7, Drizzle 0.45.4 / drizzle-kit 0.31.11 on Postgres 17, decimal.js 10.6.0 (through `src/core/money.ts`), Vitest 5.1.2, StrykerJS 10.1.1. The Python oracle script runs on `jewelry_backend/.venv`. **No new dependencies.** Context7 was checked for the two Drizzle APIs this plan pins that the code does not use yet: `onConflictDoUpdate({ target, set: { col: sql\`${col} + 1\` } }).returning()` and `sum(column)` (returns `string | null`).

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 6, §§5–8, §10 (comparison oracles, race tests), §11.
- `backend-new/docs/feature-guide.md`: Phase 6.
- `backend-new/docs/audit-2026-11-29.md`: G3, G4, G6, G9, G10. Also P3/G1 (posting half only), G2, P10 (rounding kept per place), D2.
- Python reference (read-only):
  - `jewelry_backend/app/api/accounting.py`, `app/api/tax.py` (codes only), `app/schemas/accounting.py`
  - `app/core/gl.py`, `gl_postings.py`, `coa_seed.py`, `period_close.py`, `statements.py` (`account_statement`), `tax.py` (`seed_tax_codes`), `audit_chain.py` (GL field set), `permissions.py`, `ledger.py` (GL event names)
  - `tests/gl_replay_oracle.py`, and the tests ported below: `test_gl_validate`, `test_gl_posting`, `test_gl_postings_*`, `test_gl_refund_stone`, `test_gl_reversal_guard`, `test_gl_lock_order`, `test_gl_seed_opening`, `test_opening_metal`, `test_coa_lebanese`, `test_period_close`, `test_gl_trial_balance`, `test_accounting_api`, `test_tax_vat` (seed half)
- Frontend callers (no change in this phase): `jewelry_frontend/src/lib/accounting.ts` and `src/app/admin/accounting/{page,chart-of-accounts,periods,journal,trial-balance,general-ledger,tax}/page.tsx`.

**Prerequisite:** Phase 3 is merged into `main` of `backend-new`, including its final fix wave (`textField` in `src/core/fields.ts`, Phase 2's auth-audit query strings on `textField`). Branch `feat/phase-6-accounting-core` is cut from that `main`. Phases 4 and 5 are **not** required. Names used as given:
- **Phase 2:** `authHooks`, `AuthHooks`, `requireUser`, `requireAdmin`, `signedIn`, `HttpError` (detail may be `ValidationDetail[]`), `pydanticParams`, `toPydantic`, `pydanticJson`, `isoformat`, `appendChainRow`, `verifyByLinks`, `chainEnd`, `rehash`, `stampOrRaw`, `canonicalJson`, `entryHash`, `newId`, `Db`/`Tx`/`DbOrTx`, `queryInt`, `queryDatetime`; test helpers `harness`, `addUser`, `login`, `sessionOf`, `ADMIN`, `testConfig`, `freshIp`, `recordPhase`, `replayRecording`, `PlannedDifferences`, `nullInputs`.
- **Phase 3:** `decimalString`, `DecimalRule`, `textField`, `minChars`, `INVENTORY_EVENT`, `appendInventoryEvent`, `verifyInventoryChain`, `getSettings`, `SYSTEM_ACCOUNT_KEYS`, `unusableSystemAccounts`, `describeUnusableAccounts`, `beirutMonth`, `assertReadyForAutoPost`; test helpers `adminCookie`, `ledgerRows`, `seedSystemAccounts`.

### Shared names with Phases 4 and 5 (planned, not built)

Phase 6 needs a few helpers those plans also add. Rule: **if the name is already on `main` when the task starts, use it; otherwise add it in the same file with exactly the planned signature and wording**, so whichever phase merges second gets a no-op or a trivial union.

| Name | File | Planned by | Used here for |
|---|---|---|---|
| `type Karat`, `KARAT_PURITY: Readonly<Record<Karat, string>>` = `{ K18: '0.750', K21: '0.875', K22: '0.917', K24: '0.999' }` | `src/core/karat.ts` | Phase 4, Task 2 | opening-balance proxy cost (G3) |
| `intField(rule: { ge?: number; le?: number }): z.ZodType<number>` (`int_type`, `int_from_float`, `greater_than_equal`, `less_than_equal`; `undefined` → `missing`) | `src/core/fields.ts` | Phase 5, Task 1 | period `year`, `period_no` |
| `queryInt`, `queryDatetime` moved; `pageOffset(page, size)`; `readSnapshot(db, fn)` (repeatable read, read only) | `src/routes/query.ts` | Phase 5, Task 1 | paging, required query ints, read snapshots |
| `seedReferenceUsers(db)` | `test/helpers/contract.ts` | Phase 4 | the phase-06 contract set-up |
| `node422(field, type, msg, input, ctx?)` | `test/helpers/contract.ts` | Phase 5 | planned 422 answers |

Phase 6 widens one of them: `queryInt(fallback: number | undefined, ge, le?)`. An `undefined` fallback makes the parameter required (absent → `missing`, "Field required").

---

## Adjustments for parallel phases (2026-12-03)

These override the tasks below where they differ.

1. **Base and merge order.** Worktree `/Users/admin/Desktop/nexlor/projects/jewelry/backend-new-phase-6`, branch `feat/phase-6-accounting-core` cut from `main` at `1b45a7e` (Phase 3 squash). Phases 4 (gold rate) and 5 (catalog) are being finished in parallel and merge into `main` BEFORE Phase 6; the controller rebases this branch onto `main` after each of them merges.
2. **Migration numbers.** `main` has 0000–0004. Phase 4 adds 0005–0006 and Phase 5 adds 0007–0008. Generate Phase 6's migrations with drizzle-kit (names as the plan says; numbers are whatever drizzle-kit assigns now). On every rebase onto a `main` that gained migrations, drop Phase 6's generated SQL, snapshots and journal entries and regenerate them — never hand-merge `drizzle/meta/_journal.json`; any hand-added SQL inside a generated migration is re-applied and pinned by a test that runs the file.
3. **Helpers that Phases 4/5 also add.** Phases 4/5 already define (on their branches, not yet on `main`): `src/core/karat.ts` (Phase 4: `Karat`, `KARAT_PURITY`; Phase 5 appends `KARATS`, `KARAT_LABEL`, `parseKarat`), `maxChars` and `DECIMAL_TEXT` (Phase 4, `src/core/fields.ts`), `intField`, `shortTextField` (textField + maxChars(255)), `dropNull`/`keep`/`clear` (Phase 5, `src/core/fields.ts`), `pydanticJsonOrNull` (`src/core/datetime-out.ts`), `src/routes/query.ts` (`queryInt`, `queryBool`, `pageOffset`, `escapeLike`, `readSnapshot`), `pgError` (`src/core/pg-error.ts`), and in test helpers `node422`, `seedReferenceUsers`, `cashierCookie`, `runSqlFile`. If Phase 6 needs one of these before they reach `main`, add it with EXACTLY that name and signature (read it from /Users/admin/Desktop/nexlor/projects/jewelry/backend-new-phase-5, read-only) so the later rebase is a union, not a clash; never a second, differently named copy.
4. **Lessons from Phases 3–5 (bind every task):** every free-text input and string path/query parameter uses `textField`; every btree-indexed free text uses `shortTextField` (a ~3 KB value exceeds Postgres's 2704-byte index row → 500); `intField` maps -0 to 0; rows referenced by FKs from rows appended in the same request are locked FOR NO KEY UPDATE (hard deletes FOR UPDATE); `prefixTrailingSlash: 'no-slash'` on every `/` route; every PATCH has an "every writable key reaches its own column" test; distinct non-zero values in tests whose purpose is to catch a swapped column; exact 422 bodies, and "nothing written" checks; Fastify's default 100-character path-parameter limit answers 414 (register it if a route takes a free-text id).
5. **Leaner close-out (owner):** one combined review (code + `security-audit` + ponytail, opus) of the whole branch, one fix wave, then one mutation run (seed `reports/mutation/stryker-incremental.json` from the newest run on the main checkout or the last merged phase), then metrics; ZAP baseline; browser click-through of the accounting screens on a throwaway database.
6. **CPU:** while another phase's mutation run is going, run only single test files.

## Change list (read this first)

**backend-new**, branch `feat/phase-6-accounting-core` cut from `main` after Phase 3's squash merge:

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-02-node-phase-6-accounting-core.md` | new | A copy of this plan |
| `src/core/beirut.ts` | new | `beirutDate(at)`: the Beirut calendar day (G9) |
| `src/core/auto-post.ts` | changed | `beirutMonth` uses `beirutDate`. `SYSTEM_ACCOUNT_KEYS` is derived from `coa.ts`'s rows (the literal list goes) |
| `src/core/fields.ts` | changed | `dateField` and `parseIsoDate` (Pydantic date wording). `DecimalRule.minusZero: 'refuse'`. `intField` if Phase 5 has not landed |
| `src/core/money.ts` | changed | `fixedHalfEven(x, scale)`: Python's default `quantize` (ties to even), never `-0` |
| `src/core/chain.ts` | changed | `chainReport(rows, head)` and `ChainReport`/`FirstBreak`, moved from `auth-audit.ts` so the GL verify reuses them |
| `src/core/auth-audit.ts` | changed | Uses `chainReport`; its report is unchanged |
| `src/core/http-errors.ts` | changed | Pydantic's `list_type` wording for a non-array |
| `src/core/inventory-ledger.ts` | changed | `INVENTORY_EVENT` gains `GL_ENTRY_POSTED`, `GL_PERIOD_CLOSED`, `GL_PERIOD_REOPENED`, `GL_YEAR_CLOSED`, `GL_ACCOUNT_CREATED`, `GL_ACCOUNT_UPDATED` |
| `src/core/karat.ts` | new if absent | `Karat`, `KARAT_PURITY` (shared-name rule) |
| `src/core/coa.ts` | new | `SYSTEM_ACCOUNTS` (67 rows), `TAX_CODE_SEED`, `seedChartOfAccounts`, `seedTaxCodes`, `seedAccounting` |
| `src/core/gl-lines.ts` | new | Pure: `normaliseLine`, `negativeField`, `validateBalanced` (Python's messages), `swapLine` |
| `src/core/gl.ts` | new | `SOURCE`, `RESERVED_SOURCE_TYPES`, `lockGlChain`, `fiscalYearClosed`, `nextSequence`, `postEntry`, `reverseEntry`, `findLiveEntry`, `findReversal`, `systemAccountIds` |
| `src/core/gl-chain.ts` | new | `glChainFields`, `glChainRows`, `verifyGlChain`, `glChainIntact` (G6: two queries) |
| `src/core/gl-reports.ts` | new | `trialBalance` (one GROUP BY), `accountLedger` |
| `src/core/period-close.ts` | new | `closeReadiness`, `yearClosePreview`, `closeYear` (G4, G10) |
| `src/core/opening-balances.ts` | new | `openingLines` (pure, G3) and `postOpeningBalances` (G4) |
| `src/core/gl-postings.ts` | new | Pure builders and `postSale`, `postItemRefund` (P3 posting half), `postSaleVoid`, `postBuyback`, `postMelt`, `postAdjustment`, `postSupplierPayment` |
| `src/plugins/auth.ts` | changed | `requireAccounting`: ADMIN or ACCOUNTANT, else 403 "Accounting access required" |
| `src/routes/query.ts` | new if absent | `queryInt` (widened), `queryDatetime`, `queryDate`, `pageOffset`, `readSnapshot` |
| `src/routes/auth-audit/routes.ts` | changed | Imports the moved query parsers |
| `src/routes/accounting/routes.ts` | new | `accountingRoutes`: registers the five area plugins below |
| `src/routes/accounting/schemas.ts` | new | Amount rules, line and entry bodies, `accountOut`, `periodOut`, `entryOut` |
| `src/routes/accounting/accounts.ts` | new | `GET`/`POST /accounts`, `PATCH /accounts/:id`, `POST /seed-coa` |
| `src/routes/accounting/periods.ts` | new | `GET`/`POST /periods`, `POST /periods/:id/close`, `/reopen`, `GET /periods/close-readiness`, `/year-close-preview`, `POST /periods/close-year` |
| `src/routes/accounting/journal.ts` | new | `GET`/`POST /journal-entries`, `GET /journal-entries/:id`, `POST /journal-entries/:id/reverse`, `GET /ledger/verify` |
| `src/routes/accounting/reports.ts` | new | `GET /trial-balance`, `GET /general-ledger` (`format=xlsx` → 501 until Phase 13) |
| `src/routes/accounting/opening.ts` | new | `POST /opening-balances` |
| `src/routes/tax/routes.ts` | new | `POST /seed-codes`, `GET`/`POST /codes`, `PATCH /codes/:id` (Phase 12 adds `vat-return` here) |
| `src/app.ts` | changed | Registers `accountingRoutes` and `taxRoutes` |
| `src/db/schema.ts` | changed | `ix_gl_entries_occurred_at` on `(occurred_at, id)` **[SCALE]** |
| the next generated migration, named `gl_entries_occurred_at`, and `drizzle/meta/*` | new (generated) | That index |
| `tools/seed.ts` | changed | Calls `seedAccounting` after `seedDatabase`, so `npm run db:seed` loads the chart and tax codes (design §5) |
| `tools/ref/ref-env.sh` | new | The `Settings` exports moved out of `run-ref.sh`, plus `TZ=UTC` |
| `tools/ref/run-ref.sh` | changed | Sources `ref-env.sh` |
| `tools/ref/seed-accounting.sql` | new | Fixed accountant user, 7 custom accounts, 3 periods and 1 tax code, for the reference and Node's contract database |
| `tools/ref/gl_oracle.py`, `tools/ref/gl-oracle.sh` | new | Runs Python's mappers and the line-by-line trial balance over the oracle documents; writes `gl-oracle.json` |
| `tools/ref/README.md` | changed | Run `seed-accounting.sql` after the reset; how to run the GL oracle |
| `test/helpers/gl.ts` | new | `accountingHarness`, `roleCookie`, `systemAccountId`, `openPeriodRow`, `postManual`, `tbOracle` (port of `gl_replay_oracle.py`), `countQueries` |
| `test/helpers/contract.ts` | changed | `seedReferenceUsers`, `node422` if absent; `runSql(db, path)` |
| `test/fixtures/hash-vectors.json` | changed | One GL-entry vector (header plus two lines) |
| `test/fixtures/gl-oracle-documents.json` | new | The oracle's 14 documents |
| `test/unit/core/beirut.test.ts`, `gl-lines.test.ts`, `gl-chain.test.ts`, `coa.test.ts`, `opening-balances.test.ts`, `gl-postings.test.ts`; `test/unit/routes/query.test.ts` | new | Pure logic, including the port of `test_gl_validate` |
| `test/unit/core/fields.test.ts`, `money.test.ts`, `chain.test.ts`, `http-errors.test.ts` | changed | The new field rules, `fixedHalfEven`, `chainReport`, `list_type` |
| `test/integration/core/beirut.test.ts`, `coa.test.ts`, `gl.test.ts`, `gl-chain.test.ts`, `gl-reports.test.ts`, `period-close.test.ts`, `opening-balances.test.ts`, `gl-postings.test.ts` | new | Against Postgres, with the race and lock-order tests |
| `test/integration/routes/accounting-accounts.test.ts`, `accounting-journal.test.ts`, `accounting-reports.test.ts`, `accounting-periods.test.ts`, `accounting-opening.test.ts`, `tax-codes.test.ts` | new | Every route, every fix, the side effects |
| `test/integration/db/gl-scale.test.ts` | new | EXPLAIN: the journal list uses `ix_gl_entries_occurred_at` |
| `test/integration/plugins/auth.test.ts`, `test/tools/seed.test.ts` | changed | `requireAccounting`; the seed loads 67 accounts and 3 tax codes once |
| `test/contract/phase-06/requests.json`, `recording.json`, `accounting.contract.test.ts` | new | The HTTP recording and its replay |
| `test/contract/phase-06/gl-oracle.json`, `gl-oracle.contract.test.ts` | new | The GL oracle recording and its replay |
| `reports/phase-06.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend:** no change. Every Phase 6 screen already sends what Node accepts. The trial-balance and general-ledger Excel buttons show the 501 message until Phase 13.

**Not changed, and why:**
- **Supplier purchase posting is not built here** (open point 1). G2's rule depends on how Phase 11 values purchase items in each payment mode.
- **`seedDatabase` does not seed the chart.** The CLI does (open point 3). Phase 3's tests and recording expect an empty chart, and they stay untouched.
- **The GL history replay operator tool (`app/core/gl_replay.py`, `scripts/replay_gl_history.py`) is not ported.** Node starts empty, so there is no un-posted history to replay.
- **No Postgres error mapping** (`pgError`). Every duplicate is caught by `ON CONFLICT … DO NOTHING RETURNING` or by a check under `lockGlChain`.
- **No `/`-root routes**, so `prefixTrailingSlash` is not needed. Fastify registers no trailing-slash form, and `/api/accounting/accounts/` answers 404 (the inherited register entry).

## Scalability decisions [SCALE]

1. **One GL lock, taken first.** `lockGlChain` runs `SELECT … FOR UPDATE` on `inventory_ledger_chain_head` (id 1), then on `gl_journal_chain_head` (id 1). It serialises every GL write and every inventory append for the length of a posting. Python does the same; one shop with a few tills fits it.
2. **Entry numbers in one statement.** `INSERT INTO gl_entry_sequence (day_key, last_seq) VALUES ($k, 1) ON CONFLICT (day_key) DO UPDATE SET last_seq = gl_entry_sequence.last_seq + 1 RETURNING last_seq`. Python does a select, then an insert, then a flush.
3. **Verify in two queries (G6).** All entries, then all lines ordered by `(entry_id, line_no)`, in one repeatable-read snapshot, walked by links. Python ran one query per entry (about 10,000 a year).
   `// shortcut: loads the whole journal into memory; fine to ~1M lines, stream by prev_hash beyond that`
4. **System accounts in one query.** `systemAccountIds` reads every key a posting needs with `system_key = ANY($keys)`. Python ran one query per key (up to 9 per sale).
5. **Trial balance in one GROUP BY**, as Python's NEX-53 does. The test oracle stays line by line.
6. **Journal list:** count, page and the page's lines in three queries inside one snapshot. There is no N+1, and the new index `ix_gl_entries_occurred_at (occurred_at, id)` serves `ORDER BY occurred_at DESC, id DESC LIMIT n` as a backward index scan, not a sort of the whole journal.
7. **Readiness soft checks** are `count(*)` queries, not row loads.
8. **Year close opens next year's 12 periods in one insert**, with `ON CONFLICT (year, period_no) DO NOTHING`.
9. **Postings never re-read** what they inserted. `postEntry` returns the `RETURNING` rows, and the routes build `JournalEntryOut` from them. Python re-loads the entry with its lines.
10. **No new index for year-closed checks or `findLiveEntry`.** The existing `ix_gl_entries_source`, `uq_gl_entries_live_source` and `uq_gl_entries_reverses_entry_id` serve them.

## Global Constraints

Everything in the Global Constraints of the Phase 1–3 plans still holds. Verified against the Phase 3 worktree:
- **Stack:** Fastify 5.12.8, TypeScript strict ESM with `.js` import suffixes, Drizzle 0.45.4 / drizzle-kit 0.31.11 on Postgres 17, Zod 4.6.7 with the project's Pydantic-shaped 422s (`pydanticParams`, `toPydantic`), decimal.js through `src/core/money.ts` (`Dec`, `roundHalfEven`, `roundHalfUp`, `toScale`, `money`).
- **Layout:** `src/` code only, `test/` tests only, `tools/` tooling.
- **Code rules:** complexity ≤ 10 per function, no explicit `any`, numerics and timestamps stay strings (`client.ts` parsers), one transaction per request, `newId()` for every id.
- **Nothing new is installed.** Context7 is checked before any library API this plan does not already pin.
- **Owner's pipeline (overrides TDD order):** inside each task, write the code, then the tests, then run them, then commit. The close-out (Task 11) is the lean one the owner approved:
  1. one combined whole-branch review (code + `security-audit` + ponytail, opus)
  2. one fix wave
  3. ONE incremental mutation run. Seed `reports/mutation/stryker-incremental.json` from the main checkout first.
  4. the metrics gate: core 95/90/85, everything else 85/80/70
  5. ZAP baseline (this phase adds user input)
  6. browser click-through of the accounting screens
  7. squash merge, push, `graphify --update`
- **Migrations** are generated by drizzle-kit and numbered by it. Never hand-edit `drizzle/meta/_journal.json`. If `main` gains a migration before the merge, delete Phase 6's SQL, snapshot and journal entry, rebase, and run `npx drizzle-kit generate --name gl_entries_occurred_at` again.
- **Fields:**
  - Every free-text body field, every string path parameter and every string query parameter uses `textField`, or a NUL becomes a Postgres 22021 500. That covers `:id`, `account_id`, `format`, `code`, `name`, `memo`, `source_type`, `source_id`, `system_key` and `currency`.
  - Decimals use `decimalString` (strict, scale-aware, bounds before digit counts, ≤ 15 significant digits for JSON numbers).
  - Accounting amounts add `minusZero: 'refuse'`.
- **Rounding (P10 kept):** every GL quantize is Python's default context, **half-even** (`fixedHalfEven`, `roundHalfEven`). Nothing in this phase rounds half-up.
- **Locks:**
  - Order: business row, then the inventory-ledger head, then the GL head (all through `lockGlChain`), then the `gl_entry_sequence` row.
  - A row that FKs point at (`users`, `gl_accounts`, `gl_periods`) is never locked `FOR UPDATE`. Use `FOR NO KEY UPDATE`, or rely on `lockGlChain`. An UPDATE of non-key columns takes NO KEY UPDATE by itself.
  - G4: lock first, then check, then 409.
- **Auth:**
  - `requireAccounting` (ADMIN or ACCOUNTANT): the reads, accounts create and update, journal entries, reverse, the reports, verify, and the tax codes.
  - `requireAdmin`: seed-coa, open/close/reopen period, close-year, opening balances. Also deactivating a system account (403 "Only ADMIN may deactivate a system account").
  - The 401 texts come from Phase 2. The 403 texts are "Accounting access required" and "Admin access required".
- **Contract:**
  - Record only against the local `jewelry_ref`: `tools/ref/run-ref.sh`, then `reset-ref.sql`, then `seed-accounting.sql`. Never Neon, never read `jewelry_backend/.env`.
  - Replay against Node. Every difference is a narrow planned difference with a reason, plus a `NOT_IN_THE_RECORDING` register whose `pinnedBy` files exist.
  - Recordings carry no token (`grep -c eyJ` = 0).
  - Steps where Python changes state that Node refuses come last, so Python-only state never reaches a step that must match.
- **Dates (G9):** every journal date and every number's day part derived from an instant uses `beirutDate`. Tests cover both 2026 DST changes (29 March, 25 October) and the month and year rollovers.
- **Tests must be able to fail:**
  - No test starts from the state it asserts.
  - Race tests assert exact counts and chain order (`verifyGlChain` intact, entry numbers consecutive).
  - Lock tests prove the lock is held by observing a blocked or `NOWAIT`-refused statement, not by timing alone.

### Contract with the frontend (copied from Python)

- **`AccountOut`:** `{id, code, name, type, denomination, normal_balance, parent_id, currency, system_key, is_active}`. The list is `{items}`, ordered by `code`.
- **`PeriodOut`:** `{id, year, period_no, status, closed_at}`. The list is `{items}`, ordered by `(year, period_no)`.
- **`JournalEntryOut`:** `{id, entry_no, entry_date, period_id, memo, source_type, source_id, reverses_entry_id, actor_user_id, occurred_at, prev_hash, entry_hash, lines}`.
  - Each line is `{id, line_no, account_id, money_debit, money_credit, currency, fx_rate, base_debit, base_credit, metal_debit_grams, metal_credit_grams, karat, memo}`, ordered by `line_no`.
  - Decimals are strings at column scale: money 2, fx 6, grams 3.
  - `occurred_at` and `closed_at` go through `pydanticJson`. Dates are `YYYY-MM-DD`.
- **Journal list:** `{items, total, page, page_size}`, newest `occurred_at` first (Node adds `id DESC` as a tie-break).
- **Trial balance:** `{as_of, accounts: [{account_id, code, name, type, system_key, base_debit, base_credit, money_by_currency: {CUR: {debit, credit}}, metal_by_karat: {K: {debit_grams, credit_grams, net_grams}}, net_base}], total_base_debit, total_base_credit, balanced, metal_by_karat: {K: {debit_grams, credit_grams}}, metal_balanced}`.
  - Accounts are sorted by code. Currencies and karats are sorted by code point.
  - A karat bucket exists only where a line moved metal. A metal line with no karat goes to `"?"`.
  - Money is at scale 2, grams at scale 3.
- **General ledger:** `{account_id, code, name, type, system_key, start, end, opening_balance, closing_balance, opening_grams, closing_grams, rows: [{entry_id, entry_no, date, memo, debit, credit, running_balance, metal_debit_grams, metal_credit_grams, running_grams}]}`.
  - Rows are ordered `entry_date, entry_no` (Node adds `line_no`).
- **Close readiness:** `{year, period_no, can_close, hard: [{key: 'prior_periods_closed'|'chain_intact', ok, detail}], soft: [{key: 'unreconciled_bank_lines'|'open_vendor_bills', count, detail}]}`.
- **Year-close preview:** `{year, lines: [{account_id, code, name, system_key, debit, credit}], net_income, retained_earnings_delta, already_closed}`.
  - **A zero side is `"0"`, not `"0.00"`** (Python's `ZERO`). `net_income` is at scale 2.
- **Close year:** `{entry_id, entry_no, opened_periods: ['YYYY-MM', …]}`. That is every period of the next year, in month order.
- **Verify:** Phase 2's report shape: `{status: 'intact'|'empty'|'broken', total_rows, first_break, head_row_count, head_latest_hash, computed_latest_hash, head_matches}`.
- **Tax codes:**
  - seed: `{created}`
  - list: `{items: [{id, code, name, rate, is_active}]}`, by `code`
  - create: `{id, code, rate}`
  - update: `{id, code, rate, is_active}`
- **Statuses and messages:**
  - Every route answers 200 (Python's default), POSTs included.
  - Messages copied character for character:
    - 404: "Account not found", "Period not found", "Entry not found", "Entry to reverse not found", "Tax code not found"
    - 409: "Period already exists", `Fiscal year {Y} is already closed.`
    - 422: `Cannot close: {hard details joined '; '}`
  - The readiness texts: "all earlier periods closed", `earlier period(s) still open: {YYYY-MM, …}`, "ledger hash chain intact" / "ledger hash chain BROKEN", `{n} unreconciled bank statement line(s) this month`, `{n} open vendor bill(s) dated this month`.
  - Year close, all 422: `Cannot close year — open period(s): {…}` (an em dash), `No periods exist for {Y}.`, `Nothing to close for {Y} (no P&L balances).`
  - The engine, all 422: `No accounting period for {YYYY}-{MM}. Open it first.`, `Accounting period {YYYY}-{MM} is CLOSED.`, `Unknown GL account {id}`, `GL account {code} is inactive`, `GL system account {key} not seeded`. The balance errors are joined with `'; '`:
    - `money dimension unbalanced: base debits {d} != base credits {c}`
    - `metal dimension unbalanced for {K}: debit grams {d} != credit grams {c}`
    - `MONEY account {id} cannot carry a metal component`
    - `METAL account {id} cannot carry a money component`
    - `metal line on {id} requires a karat`
    - `at least one line is required`
  - Reserved source types (422): `source_type '{trimmed}' is reserved for entries the system posts itself. Post manual entries as MANUAL.`
  - Reversal (409):
    - `Entry {no} is a reversal and cannot itself be reversed. Post a correcting manual entry instead.`
    - `Entry {no} is the closing entry of fiscal year {Y}. A closed year cannot be reopened by reversing its closing entry; adjust with a correcting manual entry in the current period instead.`
    - `Entry {no} has already been reversed by {no2}.`
    - `A journal entry ({no}) has already been posted for this source.`

### Side effects (Python's, with Node's clean payloads per design §7)

| Action | `inventory_ledger` row | ref | Payload |
|---|---|---|---|
| Any posted entry | `GL_ENTRY_POSTED` | `gl_journal_entry` / id | `{entry_no, source_type, source_id, line_count, base_debit_total}`; the total at scale 2 |
| Account created | `GL_ACCOUNT_CREATED` | `gl_account` / id | `{code, name}` |
| Account updated | `GL_ACCOUNT_UPDATED`, only when something changed | `gl_account` / id | `{code, diff}` (`fieldDiff` over `name`, `parent_id`, `is_active`) |
| Period closed / reopened | `GL_PERIOD_CLOSED` / `GL_PERIOD_REOPENED` | `gl_period` / id | `{year, period_no}` |
| Year closed | `GL_YEAR_CLOSED` | `fiscal_year` / `'{Y}'` | `{year, net_income, entry_id}` |

Period open, the seeds and the tax codes write no row, as in Python.

### Planned differences from Python

Each one is recorded or tested, naming its finding.
- **G3:**
  - A lot is valued at the cost of the grams left: `cost × remaining / weight`, half-even to 0.01.
  - Coins, ounces and products without a tracked cost are valued at `gold_rate_24k × weight × purity × qty`. The rate comes from a new optional body field (open point 4). Python's API passed no rate, so they were $0.
- **G4:** opening balances and year close lock first, then check, then 409. A second opening (while a live one exists) answers 409 `Opening balances have already been posted ({entry_no}).` Every refusal in the engine runs under the lock.
- **G6:** verify, readiness and replay read the chain in two queries (not visible in responses).
- **G9:**
  - Auto-posted entries are dated `beirutDate(document instant)`. Python used the UTC day.
  - A reversal posted through the route is dated Beirut today. Python used the server's `date.today()`.
  - Entry numbers follow the entry date.
- **G10:** opening a period, reopening a period, or auto-opening one for a posting, in a year that has a year-close entry, answers 409 `Fiscal year {Y} is closed.` Python allowed all three.
- **Negative and `-0.00` amounts:**
  - Body amounts with a minus sign answer 422 `greater_than_equal` `{ge: 0}`, the zero ones included.
  - The engine refuses a negative line amount from any caller: 422 `Amounts cannot be negative (line {n}: {field} {value}).`
- **Strict input (the Phase 3 follow-up):**
  - More decimals than the column holds answer 422 (Python rounded them).
  - `karat` must be one of `K18|K21|K22|K24` (Python stored any text). `currency` must match `^[A-Z]{3}$` (open point 6).
  - `year` must be 1–9999 and `period_no` 1–12 in bodies and queries.
  - `is_active` takes only a JSON boolean (Python's tax update read `"false"` as true).
- **Python 500s become 4xx:**
  - 422: a bad account type or denomination; a tax code with a missing code or a bad rate; an opening cash line with an unknown key (`GL system account {key} not seeded`); readiness with `period_no=13`; a close-year body with no `year`.
  - 409: a duplicate account code (`Account code {code} already exists`); a duplicate tax code (`Tax code {code} already exists`); a chart seed whose code is already taken (`The chart seed cannot add {key}: account code {code} is already used by another account.`).
  - 404 "Account not found": the general ledger for an unknown account.
  - 422: an account with an unknown parent (`Unknown parent account {id}`).
- **Response details:**
  - Tax create returns the rate at column scale. Python echoed the input text.
  - `GL_ACCOUNT_UPDATED` carries `{code, diff}` and is written only on a change (open point 9).
  - `format=xlsx` answers 501 `Excel export is not available yet.` until Phase 13 (open point 7).
  - Readiness and close-year list periods in calendar order. Python's had no ORDER BY.
  - A date that is malformed in another way than "too short", "month" or "day" answers the single Pydantic-shaped wording `invalid date format`.
- **Races:**
  - A reversal race loser gets the sequential text (`Entry … has already been reversed by …`).
  - Two seeds or two period opens never answer 500.
- **Inherited:** 422 redaction (an array or a missing field's parent echoes `null`) and a trailing slash → 404.

## Review Focus

1. **Work after midnight in Beirut, and the DST nights.** A sale at 00:30 Beirut on 1 December (22:30 UTC on 30 November) is dated 1 December, numbered `JE-20261201-…`, and lands in period 2026-12. That holds even when 2026-11 is already closed. The same holds on 29 March and 25 October. Tests in Task 1 (`beirutDate` against Postgres's `Asia/Beirut` every 30 minutes across both DST days) and Task 8 (posting dates).
2. **Double clicks on one-time actions.** Year close, opening balances, reverse, period open and seed-coa, each fired twice at once. Exactly one entry or row results, the other answers 409 (or a sum of `created` that is exact), and the chain verifies. Tests in Tasks 2, 3, 4, 6 and 7.
3. **The journal screen's real payload.**
   - It sends `"0"` for empty cells, `karat: null`, LBP lines with `fx_rate` from settings (`"89500.00"`) and `base_debit` as `toFixed(2)` of a float.
   - A typed `-0.001` arrives as base `"-0.00"`.
   - Accepted payloads post. Negative and minus-zero ones answer a readable 422 naming the line field.
   - Test in Task 4.
4. **Closing a month while tills post into it.** A period close blocks behind an in-flight posting, and a posting blocks behind an in-flight close. No entry ever lands in a period after its close committed. Tests in Task 6 (a held chain lock blocks close, reopen, open and year close) and Task 3 (lock order by `NOWAIT`).
5. **A tampered journal row or line.** Edited under the maintenance flag:
   - `/ledger/verify` answers `broken`, with `first_break.id` naming the entry.
   - Readiness reports "ledger hash chain BROKEN".
   - Close answers 422 `Cannot close: ledger hash chain BROKEN`.
   - Tests in Tasks 3 and 6.

---

## Setup (controller, before Task 1)

- [ ] Cut `feat/phase-6-accounting-core` from `main` (after Phase 3's squash merge) in a worktree `backend-new-phase-6`. Copy this file to `backend-new/docs/plans/`.
- [ ] Note which shared names (table above) are already on `main`. The implementer of each task is told which to add.
- [ ] Run `npm ci && npm run lint && npm run typecheck && npm test`. Expected: green.
- [ ] Commit with `git commit -m "docs: Phase 6 plan"`.

### Task 1: Building blocks: Beirut day, date and int fields, minus zero, shared chain report, accounting role

**Files:**
- Create: `src/core/beirut.ts`. Also `src/routes/query.ts` and `src/core/karat.ts` if absent (shared-name rule).
- Modify:
  - `src/core/fields.ts`, `src/core/money.ts`, `src/core/chain.ts`, `src/core/auth-audit.ts`
  - `src/core/auto-post.ts`, `src/core/http-errors.ts`, `src/core/inventory-ledger.ts`
  - `src/plugins/auth.ts`, `src/routes/auth-audit/routes.ts`
- Test:
  - `test/unit/core/beirut.test.ts`, `test/integration/core/beirut.test.ts`, `test/unit/routes/query.test.ts` (new)
  - `test/unit/core/fields.test.ts`, `money.test.ts`, `chain.test.ts`, `http-errors.test.ts`, `test/integration/plugins/auth.test.ts`

**Interfaces:**
- Consumes: `pydanticParams`, `Wording`, `MISSING` (`http-errors.ts`); `Dec`, `roundHalfEven` (`money.ts`); `verifyByLinks`, `chainEnd`, `rehash` (`chain.ts`).
- Produces:
  - `beirutDate(at: Date | string): string`. `at` is a `Date`, an ISO instant, or Postgres `timestamptz` text. Returns `'YYYY-MM-DD'` on the Asia/Beirut calendar.
  - `parseIsoDate(raw: string): string | Wording` and `dateField: z.ZodType<string>`. Failures are `date_from_datetime_parsing`, "Input should be a valid date or datetime, {error}", ctx `{error}`. A non-string is `date_type`, "Input should be a valid date". `undefined` is `missing`.
  - `DecimalRule` gains `minusZero?: 'refuse'`.
  - `fixedHalfEven(x: DecInput, scale: number): string`
  - `type FirstBreak`, `type ChainReport` (Phase 2's `AuthChainReport`, renamed; `auth-audit.ts` keeps `AuthChainReport` as an alias only if a test imports it), and `chainReport(rows: ChainRow[], head: ChainHead): ChainReport`
  - `queryInt(fallback: number | undefined, ge: number, le?: number)`, `queryDatetime`, `queryDate` (required; Pydantic wording via `parseIsoDate`), `pageOffset`, `readSnapshot`
  - `AuthHooks.requireAccounting(req): Promise<void>`
  - `INVENTORY_EVENT.GL_ENTRY_POSTED | GL_PERIOD_CLOSED | GL_PERIOD_REOPENED | GL_YEAR_CLOSED | GL_ACCOUNT_CREATED | GL_ACCOUNT_UPDATED`
  - `Karat`, `KARAT_PURITY` (if absent)

- [ ] **Step 1: Write the code**
  - **`beirutDate`:** one `Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Beirut', year: 'numeric', month: '2-digit', day: '2-digit' })` built once. A string becomes `new Date(isoformat(text))` (`datetime-out.ts`). `isoformat` accepts Postgres text with any offset and up to six fraction digits, and ISO `Z` instants; `formatTimestamp` would throw on microseconds. `beirutMonth` in `auto-post.ts` becomes `beirutDate(now)` split.
  - **`parseIsoDate`** checks in this order, each with Pydantic's `error` text:
    1. length < 10: "input is too short"
    2. not `^\d{4}-\d{2}-\d{2}$`: "invalid date format" (Node's single wording, a planned difference)
    3. month 0 or > 12: "month value is outside expected range of 1-12"
    4. day 0 or past the month's end (leap years by `Date.UTC`): "day value is outside expected range"
    
    Split it into `shapeError` and `rangeError` to keep complexity ≤ 10.
  - **`decimalString`:** when `rule.minusZero === 'refuse'` and the input is a negative zero (a string whose value is zero and that starts with `-`, or `Object.is(input, -0)`), answer `greater_than_equal`, "Input should be greater than or equal to 0", ctx `{ge: 0}`. This runs before `readDecimal`'s normalisation. Without the flag, Phase 3's `"-0"` → `"0.00"` is unchanged.
  - **`fixedHalfEven`:** `roundHalfEven(x, scale)`. A zero prints as `new Dec(0).toFixed(scale)`.
  - **`chainReport`:** move `BROKEN`, `firstBreak` and the report assembly out of `auth-audit.ts` unchanged. `verifyAuthAuditChain` becomes snapshot → rows → `chainReport`.
  - **`requireAccounting`:** `currentUser`, then 403 "Accounting access required" unless the role is ADMIN or ACCOUNTANT.
  - **`http-errors.ts`:** add `['array', { type: 'list_type', msg: 'Input should be a valid list' }]` to `BY_EXPECTED`.
  - **`query.ts`:** with an `undefined` fallback and an absent raw value, push a custom issue with `pydanticParams('missing')`, "Field required".

- [ ] **Step 2: Write the tests**
  - **`test/unit/core/beirut.test.ts`**, table-driven:
    - month rollover: `2026-11-30T21:59:59Z`→`2026-11-30`, `2026-11-30T22:00:00Z`→`2026-12-01`
    - year rollover: `2026-12-31T22:00:00Z`→`2027-01-01`
    - spring forward: `2026-03-28T21:59:59Z`→`2026-03-28`, `2026-03-28T22:00:00Z`→`2026-03-29`
    - summer: `2026-07-31T20:59:59Z`→`2026-07-31`, `2026-07-31T21:00:00Z`→`2026-08-01`
    - fall back: `2026-10-24T20:59:59Z`→`2026-10-24`, `2026-10-24T21:30:00Z`→`2026-10-24` (the repeated 23:xx hour), `2026-10-24T22:00:00Z`→`2026-10-25`
    - Postgres text `'2026-11-30 22:30:00.123+00'`→`2026-12-01`; a `Date` is accepted
  - **`test/integration/core/beirut.test.ts`:** `"beirutDate agrees with Postgres AT TIME ZONE 'Asia/Beirut' every 30 minutes from 2026-03-27 to 2026-03-31 and from 2026-10-23 to 2026-10-27"`. That is one `generate_series` query, compared row by row.
  - **`fields.test.ts`:**
    - `"dateField"`:
      - `'2026-11-15'` and `'2024-02-29'` pass
      - `'abc'` → "input is too short"
      - `'2026-13-01'` → month text
      - `'2026-02-29'` and `'2026-04-31'` → day text
      - `'2026/11/15'`, `'2026-11-15T00:00:00'` → "invalid date format"
      - `5` → `date_type`
      - `undefined` → `missing`
    - `"minusZero refuse"` at `{18, 2, ge 0, minusZero: 'refuse'}`: `'-0'`, `'-0.00'`, `-0` → `greater_than_equal {ge: 0}`; `'0'` → `'0.00'`; `'-0.01'` → `greater_than_equal`. Without the flag, `'-0'` → `'0.00'`.
    - The `intField` cases, if it is added here.
  - **`money.test.ts`:** `fixedHalfEven`: `('2.345', 2)`→`'2.34'`, `('2.355', 2)`→`'2.36'`, `('-0.001', 2)`→`'0.00'`, `('10', 3)`→`'10.000'`, `('-1.0005', 3)`→`'-1.000'`.
  - **`chain.test.ts`:** `"chainReport: empty, intact, broken link (expected_prev_hash is the chain end), tampered row (expected_entry_hash is the rehash), head mismatch leaves status intact"`. The existing `auth-audit` route and core tests pass unchanged.
  - **`http-errors.test.ts`:** `"a non-array where a list is expected reads list_type"`.
  - **`test/unit/routes/query.test.ts`:**
    - `queryInt(undefined, 1, 12)`: absent → `missing` "Field required", `'13'` → `less_than_equal {le: 12}`, `'6'` → `6`
    - `queryDate`: absent → `missing`; `'2026-13-01'` → month text
  - **`auth.test.ts` (plugins):** `"requireAccounting: ADMIN and ACCOUNTANT pass; CASHIER and MANAGER → 403 'Accounting access required'; no session → 401 'Not authenticated'"`.

- [ ] **Step 3: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/unit test/integration/core/beirut.test.ts test/integration/plugins/auth.test.ts test/integration/routes/auth-audit.test.ts test/integration/core/auth-audit.test.ts test/integration/core/auto-post.test.ts`
  - Expected: all pass.
- [ ] **Step 4: Commit:** `git commit -m "feat(core): Beirut day (G9), date and int fields, minus-zero refusal, shared chain report, accounting role"`

### Task 2: Chart of accounts, seeds, account routes

**Files:**
- Create:
  - `src/core/coa.ts`
  - `src/routes/accounting/routes.ts`, `schemas.ts`, `accounts.ts`
  - `test/helpers/gl.ts`
- Modify: `src/core/auto-post.ts`, `src/app.ts`, `tools/seed.ts`
- Test:
  - `test/unit/core/coa.test.ts`, `test/integration/core/coa.test.ts`
  - `test/integration/routes/accounting-accounts.test.ts`, `test/tools/seed.test.ts`

**Interfaces:**
- Consumes: `textField`, `fieldDiff`, `appendInventoryEvent`, `INVENTORY_EVENT`, `requireAccounting`/`requireAdmin`, `signedIn`, `HttpError`, `newId`; enums `glAccountTypeEnum`, `glDenominationEnum`, `glNormalBalanceEnum`. `coa.ts` imports nothing from `auto-post.ts`.
- Produces:
  - `SYSTEM_ACCOUNTS: readonly { code; name; type; denomination; normalBalance; currency; systemKey }[]` (`as const`)
  - `type SystemKey = (typeof SYSTEM_ACCOUNTS)[number]['systemKey']`
  - `SYSTEM_ACCOUNT_KEYS` (in `auto-post.ts`, now `SYSTEM_ACCOUNTS.map((a) => a.systemKey)`)
  - `TAX_CODE_SEED = [{code: 'STANDARD', name: 'Standard 11%', rate: '11.00'}, {code: 'ZERO', name: 'Zero-rated (exports)', rate: '0.00'}, {code: 'EXEMPT', name: 'Exempt', rate: '0.00'}]`
  - `seedChartOfAccounts(tx: Tx): Promise<number>`, `seedTaxCodes(tx: Tx): Promise<number>`, `seedAccounting(db: Db): Promise<{ accounts: number; taxCodes: number }>`
  - `accountOut(row)`
  - `accountingRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/accounting`
  - Test helpers in `test/helpers/gl.ts`:
    - `accountingHarness(env?)`: `harness` + `seedAccounting`
    - `roleCookie(h, role: 'ACCOUNTANT' | 'CASHIER' | 'MANAGER'): Promise<string>`
    - `systemAccountId(db, key): Promise<string>`

- [ ] **Step 1: Write the code**
  - **`SYSTEM_ACCOUNTS`:** the 67 tuples of Python's `coa_seed.SYSTEM_ACCOUNTS`, copied in file order, with the same code, name, type, denomination, normal balance, currency (`'USD'`, `'LBP'` for `CASH_LBP`) and key. Python's `currency=None for METAL` branch never fires (no METAL row), so copy as is.
  - **`seedChartOfAccounts`:**
    1. **[SCALE]** One insert of all 67 rows (`id: newId()`, `isActive: true`) with `.onConflictDoNothing()` (any unique constraint) and `.returning({ id })`. `created` is the number of rows back.
    2. Then one query of its own, `SELECT system_key FROM gl_accounts WHERE system_key = ANY($keys)`. This is not `unusableSystemAccounts`: `auto-post.ts` imports `coa.ts`, and the reverse import would be circular. If any key is missing, its code was taken by another account. Throw 409 `The chart seed cannot add {key}: account code {code} is already used by another account.` naming the first missing key in chart order. The transaction rolls back, so the seed is never partial.
  - **`seedTaxCodes`:** one insert with `onConflictDoNothing({ target: taxCodes.code })`, `isActive: true`.
  - **`seedAccounting`:** both, in one transaction. `tools/seed.ts` calls it after `seedDatabase` and prints `chart: N new accounts, tax codes: M new`.
  - **Routes** (`accounts.ts`):
    - **`GET /accounts`** (`requireAccounting`): `{items}` ordered by `code`.
    - **`POST /accounts`** (`requireAccounting`):
      - Body `{code: textField, name: textField, type: enum, denomination: enum default 'MONEY', normal_balance: enum, parent_id: textField nullish, currency: textField nullable default 'USD'}`. An explicit `null` currency stays null, as in Python.
      - A given parent must exist (one PK read), else 422 `Unknown parent account {id}`.
      - **[SCALE]** `insert … onConflictDoNothing({ target: glAccounts.code }).returning()`. No row back → 409 `Account code {code} already exists`.
      - Write `GL_ACCOUNT_CREATED {code, name}`. Reply `accountOut`.
    - **`PATCH /accounts/:id`** (`requireAccounting`):
      - Body `{name, parent_id: textField nullish, is_active: z.boolean() nullish}`. `null` means unchanged, so a parent cannot be cleared (Python).
      - In the transaction: `SELECT … FOR NO KEY UPDATE` (lines and children point at the row), or 404 "Account not found".
      - `is_active === false` on a row with `system_key` and a non-ADMIN user → 403 "Only ADMIN may deactivate a system account".
      - A parent check as on create.
      - `diff = fieldDiff({name, parent_id, is_active})`. An empty diff returns the row with no write. Otherwise UPDATE `RETURNING` and write `GL_ACCOUNT_UPDATED {code, diff}`.
    - **`POST /seed-coa`** (`requireAdmin`): `{created: await seedChartOfAccounts(tx)}`.
  - Register in `app.ts`: `await app.register(accountingRoutes, { prefix: '/api/accounting', db, auth })`.

- [ ] **Step 2: Write the tests**
  - **`test/unit/core/coa.test.ts`:**
    - `"67 rows; codes and keys unique"`
    - `"SYSTEM_ACCOUNT_KEYS keeps the Phase 3 order"`: the existing `auto-post.test.ts` case keeps passing.
    - `"Python's codes"`, a spot table from `test_coa_lebanese.py`:
      - `CASH 530001 ASSET MONEY DEBIT USD`
      - `CASH_LBP 530011 … LBP`
      - `METAL_INVENTORY 370011 DUAL`
      - `OPENING_BALANCE_EQUITY 101901 EQUITY DUAL CREDIT`
      - `SALES_DISCOUNTS 709000 INCOME MONEY DEBIT`
      - `FA_ACCUM_DEP_OFFICE 282621 ASSET MONEY CREDIT`
      - `FA_DISPOSAL_NBV 681200 EXPENSE DEBIT`
    - `"no RESULT_PERIOD_PROFIT or RESULT_PERIOD_LOSS"`
  - **`test/integration/core/coa.test.ts`:**
    - `"seed creates 67 then 0"`
    - `"race: two seeds at once → created sums to 67, exactly 67 system accounts"`
    - `"a custom account holding code 530001 → 409 naming CASH and 530001, and nothing is inserted"` (count before = after)
    - `"seedTaxCodes creates 3 then 0"`
  - **`accounting-accounts.test.ts`** (on `accountingHarness`):
    - **Access:** `"GET as cashier → 403 'Accounting access required'"`, `"seed-coa as accountant → 403 'Admin access required'"`, `"no session → 401"`.
    - `"list is ordered by code and has the AccountOut keys only"`
    - **Create:**
      - `"defaults MONEY/USD/active; GL_ACCOUNT_CREATED {code, name}"`
      - `"currency null stays null"`
      - `"duplicate code → 409, one row"`
      - `"type 'ASSETS' → 422 enum with the five values"`
      - `"unknown parent → 422"`
      - `"NUL in name → 422"`
    - **Update:**
      - `"rename → diff {name}"`
      - `"null fields change nothing and write no row"`
      - `"accountant deactivating CASH → 403 'Only ADMIN may deactivate a system account'; admin → 200 and diff {is_active: {from: true, to: false}}"`
      - `"unknown id → 404 'Account not found'"`
      - `"/api/accounting/accounts/ → 404"`
    - `"seed-coa as admin → {created: 0} on the seeded harness"`, and `{created: 67}` on a bare `harness()`.
  - **`test/tools/seed.test.ts`:** `"db:seed loads 67 accounts and 3 tax codes, and a second run adds none"`.

- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/coa.test.ts test/unit/core/auto-post.test.ts test/integration/core/coa.test.ts test/integration/core/auto-post.test.ts test/integration/routes/accounting-accounts.test.ts test/tools/seed.test.ts test/integration/routes/settings.test.ts`. Expected: all pass. Phase 3's settings tests are untouched: the harness has no chart.
- [ ] **Step 4: Commit:** `git commit -m "feat(accounting): chart of accounts and tax code seeds, account routes"`

### Task 3: Posting engine, GL chain and verify (G4, G6)

**Files:**
- Create: `src/core/gl-lines.ts`, `src/core/gl.ts`, `src/core/gl-chain.ts`
- Modify: `test/fixtures/hash-vectors.json`, `test/helpers/gl.ts`
- Test: `test/unit/core/gl-lines.test.ts`, `test/unit/core/gl-chain.test.ts`, `test/integration/core/gl.test.ts`, `test/integration/core/gl-chain.test.ts`

**Interfaces:**
- Consumes: `fixedHalfEven`, `Dec`; `appendChainRow`, `appendInventoryEvent`, `INVENTORY_EVENT`; `chainReport`, `verifyByLinks`, `stampOrRaw`; `beirutDate`; schema tables.
- Produces:
  - **`gl-lines.ts`:**
    - `type GlLineIn = { accountId: string; moneyDebit?: DecInput; moneyCredit?: DecInput; currency?: string; fxRate?: DecInput; baseDebit?: DecInput; baseCredit?: DecInput; metalDebitGrams?: DecInput; metalCreditGrams?: DecInput; karat?: string | null; memo?: string }`
    - `type GlLine`: every field a string at column scale (money 2, fx 6, grams 3), plus `karat: string | null` and `memo`.
    - `normaliseLine(l: GlLineIn): GlLine`. Defaults: `'0'`, `'USD'`, `'1'`, `null`, `''`. Uses `fixedHalfEven`.
    - `negativeField(l: GlLine): string | null` (the first negative field's name)
    - `validateBalanced(lines: (GlLine & { denomination: 'MONEY' | 'METAL' | 'DUAL' })[]): string[]`
    - `swapLine(l: GlLine): GlLineIn` (debits ↔ credits in both dimensions; memo `reversal of {memo}`, or `reversal` when empty)
  - **`gl.ts`:**
    - `SOURCE` (the 16 strings), `RESERVED_SOURCE_TYPES: ReadonlySet<string>` (the 15 other than `MANUAL`), `UNIQUE_LIVE_SOURCES` (`ORDER, ORDER_REFUND, SUPPLIER_PURCHASE, SUPPLIER_PAYMENT, BUYBACK, MELT, ADJUSTMENT`)
    - `lockGlChain(tx: Tx): Promise<void>`
    - `fiscalYearClosed(q: DbOrTx, year: number): Promise<boolean>`
    - `nextSequence(tx: Tx, dayKey: string): Promise<number>`
    - `type EntryIn = { entryDate: string; memo: string; sourceType: string; sourceId: string | null; reversesEntryId?: string | null; lines: GlLineIn[]; actorId: string; openPeriod?: boolean; allowClosedPeriod?: boolean }`
    - `type PostedEntry = { entry: typeof glJournalEntries.$inferSelect; lines: (typeof glJournalLines.$inferSelect)[] }`
    - `postEntry(tx: Tx, e: EntryIn): Promise<PostedEntry>`
    - `reverseEntry(tx: Tx, r: { originalId: string; actorId: string; entryDate: string; memo?: string; openPeriod?: boolean }): Promise<PostedEntry>`
    - `findLiveEntry(q: DbOrTx, sourceType: string, sourceId: string)`, `findReversal(q: DbOrTx, entryId: string)`
    - `systemAccountIds<K extends SystemKey>(q: DbOrTx, keys: readonly K[]): Promise<Record<K, string>>`
  - **`gl-chain.ts`:**
    - `glChainFields(entry: { entryNo; entryDate; memo; sourceType; sourceId; reversesEntryId; actorUserId; occurredAt }, lines: GlLine-shaped[]): Record<string, CanonicalValue>`
    - `glChainRows(q: DbOrTx): Promise<ChainRow[]>`
    - `verifyGlChain(db: Db): Promise<ChainReport>`
    - `glChainIntact(q: DbOrTx): Promise<boolean>`
  - **Test helpers:**
    - `openPeriodRow(db, year, month, status = 'OPEN'): Promise<string>`
    - `postManual(db, actorId, entryDate, lines: GlLineIn[]): Promise<PostedEntry>`
    - `adminId(db): Promise<string>`
    - `countQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }>` (spies on `pg.Client.prototype.query` and `pg.Pool.prototype.query`)

- [ ] **Step 1: Write `gl-lines.ts`**
  - `validateBalanced` copies Python's checks and their order:
    1. empty → `at least one line is required`
    2. Σ base debit ≠ Σ base credit → the money text, sums at scale 2
    3. for each karat that a metal line carries, in code-point order: debit ≠ credit grams → the metal text, at scale 3. A null karat on a metal line never forms a bucket (Python's `"None"` bucket always nets to 0).
    4. per line, in order: the MONEY and METAL denomination texts, then the missing-karat text.
  - Split it into `moneyError`, `metalErrors`, `lineErrors`.
- [ ] **Step 2: Write `gl.ts` and `gl-chain.ts`**
  - **`lockGlChain`:** `SELECT 1 FROM inventory_ledger_chain_head WHERE id = 1 FOR UPDATE`, then the same on `gl_journal_chain_head`. Re-locking inside one transaction is a no-op, so `appendChainRow` and `appendInventoryEvent` keep working after it.
  - **`fiscalYearClosed`:** `SELECT 1 FROM gl_journal_entries WHERE source_type = 'YEAR_CLOSE' AND entry_date = '{Y}-12-31' LIMIT 1`. Node refuses to reverse a closing entry, so no reversal exclusion is needed.
  - **`nextSequence`:** [SCALE] 2.
  - **`postEntry`**, in this order (precedence is Python's; the lock is first, per G4):
    1. `normaliseLine` each line, then `negativeField`. A negative → 422 `Amounts cannot be negative (line {n}: {field} {value}).`, before any lock. That is pure and internal only: bodies refuse earlier.
    2. `lockGlChain(tx)`.
    3. **`resolvePeriod`:** find `(year, month)` of `entryDate`.
       - Missing with `openPeriod`: `fiscalYearClosed` → 409 `Fiscal year {Y} is closed.` (G10); else insert it OPEN with `onConflictDoNothing({ target: [year, periodNo] })` and re-read.
       - Missing otherwise → 422 "No accounting period…".
       - Not OPEN and not `allowClosedPeriod` → 422 "… is CLOSED.".
    4. **`resolveAccounts`:** one `id = ANY` query. Unknown → 422 `Unknown GL account {id}` (first in line order). Inactive → 422 `GL account {code} is inactive`. Attach each account's `denomination`.
    5. `validateBalanced`: any errors → 422 joined `'; '`.
    6. **`refuseDuplicate`:**
       - With `reversesEntryId`, `findReversal` → 409 `This entry has already been reversed by {no}.`
       - With a `sourceType` in `UNIQUE_LIVE_SOURCES` and a `sourceId`, `findLiveEntry` → 409 `A journal entry ({no}) has already been posted for this source.`
    7. `entryNo = 'JE-' + YYYYMMDD + '-' + String(seq).padStart(3, '0')`, from `nextSequence(tx, YYYYMMDD of entryDate)`.
    8. `appendChainRow(tx, glJournalChainHead, (at) => glChainFields({…header, occurredAt: at}, lines), insert)`. The `insert` writes the entry, then all lines in one multi-row insert (`line_no` 0…n-1, `id: newId()`), both with `.returning()`.
    9. `appendInventoryEvent(GL_ENTRY_POSTED, ref gl_journal_entry/id, {entry_no, source_type, source_id, line_count, base_debit_total})`.
    10. Return `{entry, lines}`.
    
    Keep each step a helper, so `postEntry` itself stays ≤ 10.
  - **`reverseEntry`:**
    1. `lockGlChain`, then load the original → 404 "Entry to reverse not found".
    2. Refuse in order: it is a reversal → 409; it is a `YEAR_CLOSE` → 409 (year from its `entry_date`); `findReversal` → 409 `Entry {no} has already been reversed by {no2}.`
    3. Read its lines by `line_no`. `postEntry` with `swapLine` of each, `sourceType: 'REVERSAL'`, `sourceId: original.id`, `reversesEntryId: original.id`, and memo `r.memo || 'Reversal of {entry_no}'`.
  - **`systemAccountIds`:** [SCALE] 4. A key with no row → 422 `GL system account {key} not seeded` (the first missing, in `keys` order). Inactive accounts are refused later by `postEntry`, as in Python.
  - **`glChainFields`** hashes Python's protocol field set, in Node's canonical format (design §7):
    - the header `entry_no, entry_date, memo, source_type, source_id, reverses_entry_id, actor_user_id, occurred_at`
    - `lines`: an array in `line_no` order of `{account_id, money_debit, money_credit, currency, fx_rate, base_debit, base_credit, metal_debit_grams, metal_credit_grams, karat, memo}`, decimals as column-scale strings
    
    `period_id` and the line ids are not hashed (as in Python).
  - **`glChainRows`:** [SCALE] 3, with `stampOrRaw(occurred_at)`. `verifyGlChain` runs it in `readSnapshot` and returns `chainReport` against the GL head row.

- [ ] **Step 3: Write the tests**
  - **`gl-lines.test.ts`** (port of `test_gl_validate.py`, through `normaliseLine`):
    - `"balanced money only → []"`
    - `"unbalanced → ['money dimension unbalanced: base debits 100.00 != base credits 90.00']"`
    - `"empty → ['at least one line is required']"`
    - `"dual sale balances money and K21 metal → []"`
    - `"K21 10 vs 9 → ['metal dimension unbalanced for K21: debit grams 10.000 != credit grams 9.000']"`
    - `"MONEY account with grams → 'MONEY account cash cannot carry a metal component'"`
    - `"metal without karat → two 'requires a karat' texts, no metal-unbalanced text"`
    - `"three errors keep Python's order (metal K24, METAL money, MONEY metal)"`
    - `"normaliseLine rounds half-even: '10.005' → '10.00', '10.015' → '10.02'; grams '1.0005' → '1.000'; '-0.001' → '0.00'"`
    - `"negativeField names base_credit for '-5'"`
    - `"swapLine swaps both dimensions and prefixes the memo"`
  - **`gl-chain.test.ts`:** `"glChainFields equals the hash-vectors GL vector and its sha256"`. Add the vector `gl_entry_two_lines` to `hash-vectors.json`: header `JE-20261115-001`, `2026-11-15`, two DUAL lines with K21. Its sha256 is computed once and frozen.
  - **`test/integration/core/gl.test.ts`:**
    - `"post: entry and lines stored at column scale, JE-20261115-001, head advanced, one GL_ENTRY_POSTED {entry_no, source_type: 'MANUAL', source_id: null, line_count: 2, base_debit_total: '100.00'}"`
    - `"entry numbers per day: 001, 002, then 001 on the next day"`
    - `"missing period → 422 text; CLOSED → 422 text; allowClosedPeriod posts"`
    - `"openPeriod creates the month OPEN; in a closed fiscal year it answers 409 'Fiscal year 2025 is closed.' and creates nothing"` (G10)
    - `"unknown account → 422; inactive → 422 with its code"`
    - `"denomination comes from the database, not the caller"` (a MONEY account with grams is refused)
    - `"negative line from a caller → 422, nothing locked or written"`
    - **Reverse:**
      - `"swaps and nets the original to zero in money and grams"`
      - `"second reversal → 409 'Entry JE-… has already been reversed by JE-….'"`
      - `"reversing a reversal → 409"`
      - `"reversing YEAR_CLOSE → 409 naming its year"`
      - `"unknown → 404"`
      - `"a reversal may land in a later period"`
    - **Duplicates:** `"a second live ORDER entry for one source → 409; REVERSAL, OPENING, YEAR_CLOSE and MANUAL may repeat"`.
    - **Races:**
      - `"20 postings at once on one day → JE-…-001…020 unique and consecutive, chain intact with 20 rows"`
      - `"two reversals of one entry at once → one entry, one 409, one REVERSAL row, chain intact"`
    - **`"lock order: inventory head before GL head"`:**
      1. Test tx A holds `gl_journal_chain_head … FOR UPDATE`.
      2. Start a `postManual` (it blocks).
      3. From connection C, `SELECT … FROM inventory_ledger_chain_head FOR UPDATE NOWAIT` → error `55P03`, because the posting already holds the inventory head.
      4. Release A. The posting completes.
      
      If the order were reversed, step 3 would succeed and the test fails.
    - `"a posting, an inventory append and a staff PATCH at once complete without 40P01"`
  - **`test/integration/core/gl-chain.test.ts`:**
    - `"empty → status empty, head_matches true"`
    - `"three entries → intact, total_rows 3"`
    - `"a line amount edited under app.ledger_maintenance → broken, first_break.id is its entry"` (Review Focus 5)
    - `"a deleted middle entry → broken link"`
    - `"G6: verify makes the same number of queries for 5 and for 60 entries"` (`countQueries`)
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/gl-lines.test.ts test/unit/core/gl-chain.test.ts test/unit/core/canonical.test.ts test/integration/core/gl.test.ts test/integration/core/gl-chain.test.ts`
- [ ] **Step 5: Commit:** `git commit -m "feat(gl): posting engine with lock-first checks (G4), chained entries, verify by links in two queries (G6)"`

### Task 4: Journal entry routes and ledger verify

**Files:**
- Create: `src/routes/accounting/journal.ts`
- Modify: `src/routes/accounting/schemas.ts`, `src/routes/accounting/routes.ts`, `src/db/schema.ts`, the next generated migration (`gl_entries_occurred_at`)
- Test: `test/integration/routes/accounting-journal.test.ts`, `test/integration/db/gl-scale.test.ts`

**Interfaces:**
- Consumes: `postEntry`, `reverseEntry`, `verifyGlChain`, `RESERVED_SOURCE_TYPES`, `beirutDate`, `decimalString`, `dateField`, `textField`, `queryInt`, `pageOffset`, `readSnapshot`.
- Produces:
  - `MONEY_RULE = { precision: 18, scale: 2, ge: 0, minusZero: 'refuse' }`, `GRAMS_RULE = { precision: 14, scale: 3, ge: 0, minusZero: 'refuse' }`, `FX_RULE = { precision: 18, scale: 6, gt: 0 }`
  - `journalLineBody`, `journalEntryBody`
  - `entryOut(p: PostedEntry): JournalEntryOut`

- [ ] **Step 1: Write the schemas**
  - **`journalLineBody`**, keys in Python's order:
    - `account_id`: `textField`
    - `money_debit`, `money_credit`, `base_debit`, `base_credit`: `decimalString(MONEY_RULE).default('0.00')`
    - `currency`: `textField` refined to `^[A-Z]{3}$` (`string_pattern_mismatch`, "String should match pattern '^[A-Z]{3}$'", ctx `{pattern}`), default `'USD'`
    - `fx_rate`: `decimalString(FX_RULE).default('1.000000')`
    - `metal_debit_grams`, `metal_credit_grams`: `decimalString(GRAMS_RULE).default('0.000')`
    - `karat`: `z.enum(karatEnum.enumValues).nullable().default(null)`
    - `memo`: `textField.default('')`
  - **`journalEntryBody`:**
    - `entry_date: dateField`, `memo: textField.default('')`, `source_type: textField.default('MANUAL')`, `source_id: textField.nullable().default(null)`
    - `lines: z.array(journalLineBody)`, refined to at least one item: `too_short`, "List should have at least 1 item after validation, not 0", ctx `{field_type: 'List', min_length: 1, actual_length: 0}`
  - **`entryOut`** builds the contract shape from the `RETURNING` rows: `pydanticJson(occurredAt)`, lines sorted by `line_no`.
- [ ] **Step 2: Write `journal.ts`** (all `requireAccounting`)
  - **`GET /journal-entries`:**
    - Query `page: queryInt(1, 1)`, `page_size: queryInt(50, 1, 200)`.
    - In `readSnapshot` (**[SCALE]** 6): `count()`, the page `ORDER BY occurred_at DESC, id DESC LIMIT/OFFSET pageOffset(…)`, then `lines WHERE entry_id = ANY(page ids) ORDER BY entry_id, line_no`.
  - **`GET /journal-entries/:id`:** the entry and its lines, or 404 "Entry not found".
  - **`POST /journal-entries`:**
    1. `source_type.trim().toUpperCase()` in `RESERVED_SOURCE_TYPES` → 422 with Python's text, quoting the trimmed value in single quotes.
       `// shortcut: Python's repr switches to double quotes when the value holds a single quote; not copied`
    2. Otherwise `postEntry` in one transaction, with `source_type` stored as sent (untrimmed, as Python).
    3. Reply `entryOut`.
  - **`POST /journal-entries/:id/reverse`:** `reverseEntry(tx, { originalId, actorId, entryDate: beirutDate(new Date()), memo: '' })` (G9). No `openPeriod`, as in Python.
  - **`GET /ledger/verify`:** `verifyGlChain(db)`.
  - **Migration:** add `index('ix_gl_entries_occurred_at').on(table.occurredAt, table.id)` to `glJournalEntries` in `schema.ts`. Run `npx drizzle-kit generate --name gl_entries_occurred_at`. A second `generate` must report no changes.
- [ ] **Step 3: Write the tests** (`accounting-journal.test.ts`, on `accountingHarness` with periods 2026-11 and 2026-12 OPEN)
  - **Access:** each of the five routes → cashier 403 "Accounting access required", no session 401. Accountant → 200 on list and create.
  - **Create:**
    - `"what the journal screen sends posts"` (Review Focus 3). A two-line USD entry with every amount `"0"` except the debit and credit, `karat: null`, no `memo` on the lines. Plus an LBP line `{currency: 'LBP', fx_rate: '89500.00', money_debit: '895000', base_debit: '10.00'}` against a USD credit of `'10'`. Expect 200, line values `'895000.00'`, `'89500.000000'`, `'10.00'`, and `source_id: null`.
    - `"leaving source_type out means MANUAL; source_id 'ref-1' may repeat"`
    - `"every reserved source type → 422 'reserved'; ' order ' too; nothing written"` (port of `test_manual_entry_rejects_every_reserved_source_type`, iterating `RESERVED_SOURCE_TYPES`)
    - `"RESERVED_SOURCE_TYPES has exactly the 15 Python constants"`
    - `"negative money_debit '-5' → 422 greater_than_equal at ['body','lines',0,'money_debit']"`
    - `"base_debit '-0.00' (a typed -0.001) → 422 greater_than_equal, input '-0.00'"`
    - `"money_debit '10.005' → 422 decimal_max_places {decimal_places: 2}"`
    - `"karat 'K99' → 422 enum \"Input should be 'K18', 'K21', 'K22' or 'K24'\""`
    - `"currency 'usd' → 422 string_pattern_mismatch"`
    - `"lines [] → 422 too_short, input null"`
    - `"lines 'x' → 422 list_type"`
    - `"NUL in memo → 422"`
    - `"unbalanced, unknown account, inactive account, no period → 422 with Python's texts"`
  - **Get:** `"by id → JournalEntryOut with lines in line_no order"`; `"unknown → 404 'Entry not found'"`.
  - **List:**
    - `"newest first; total; page 2 of size 3 holds the 4th entry"`
    - `"page_size 500 → 422 less_than_equal {le: 200}"`
    - `"three entries with one occurred_at order by id DESC"` (the tie-break)
  - **Reverse:**
    - `"accountant reverses: entry_date is beirutDate(now), source_type REVERSAL, reverses_entry_id set, entry_no on that day"` (G9; the test computes `beirutDate(new Date())` itself)
    - `"twice → 409"`
    - `"today's period missing → 422 'No accounting period for …'"`
    - `"unknown → 404 'Entry to reverse not found'"`
  - **Verify:** `"three entries → {status: 'intact', total_rows: 3, first_break: null, head_row_count: 3, head_matches: true}"`.
  - **Race:** `"two POSTs at once → two entries, consecutive numbers, chain intact"`.
  - **`gl-scale.test.ts`:** with `SET LOCAL enable_seqscan = off`, EXPLAIN of the list's page query shows `Index Scan Backward using ix_gl_entries_occurred_at`.
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/accounting-journal.test.ts test/integration/db`, then `npx drizzle-kit generate` → "No schema changes".
- [ ] **Step 5: Commit:** `git commit -m "feat(accounting): journal entries, reversal on the Beirut day (G9), ledger verify; occurred_at index"`

### Task 5: Trial balance and general ledger

**Files:**
- Create: `src/core/gl-reports.ts`, `src/routes/accounting/reports.ts`
- Modify: `src/routes/accounting/routes.ts`, `test/helpers/gl.ts`
- Test: `test/integration/core/gl-reports.test.ts`, `test/integration/routes/accounting-reports.test.ts`

**Interfaces:**
- Consumes: `sum` (Drizzle), `Dec`, `fixedHalfEven`, `readSnapshot`, `queryDate`, `textField`.
- Produces:
  - `type TrialBalance` (the contract shape), `trialBalance(q: DbOrTx, asOf: string): Promise<TrialBalance>`
  - `accountLedger(q: DbOrTx, p: { accountId: string; start: string; end: string }): Promise<AccountLedger | null>` (null when the account is unknown)
  - Test helper `tbOracle(db, asOf): Promise<TrialBalance>`: `tests/gl_replay_oracle.py`, ported line by line. It selects every line joined to its entry and account with `entry_date <= asOf`, and accumulates in TypeScript. Do not "tidy" it; its value is that it does not move with the code.

- [ ] **Step 1: Write the code**
  - **`trialBalance`** (**[SCALE]** 5): one select over `gl_journal_lines` joined to entries and accounts, `WHERE entry_date <= asOf`.
    - It groups by `(a.id, a.code, a.name, a.type, a.system_key, l.currency, l.karat)`.
    - It returns `sum()` of the six amount columns and `count(*) FILTER (WHERE metal_debit_grams <> 0 OR metal_credit_grams <> 0)`.
    - Accumulate with `Dec`. Split it into `addGroup`, `finishAccount` and `totals`.
    - Every printed amount goes through `fixedHalfEven` (scale 2 or 3).
    - `balanced` and `metal_balanced` are as in Python. Zero lines give `{accounts: [], total_base_debit: '0.00', total_base_credit: '0.00', balanced: true, metal_by_karat: {}, metal_balanced: true}`.
  - **`accountLedger`:** in one snapshot:
    - one PK read of the account
    - `opening` = one `sum(base_debit - base_credit)`, `sum(metal_debit - metal_credit)` over lines with `entry_date < start` (**[SCALE]**: not a row load)
    - the window lines, ordered `entry_date, entry_no, line_no`
    
    The running balances are computed with `Dec`. `start > end` gives empty rows.
  - **`GET /trial-balance`** (`requireAccounting`): query `as_of: queryDate`, `format: textField.optional()`. `format === 'xlsx'` → 501 `Excel export is not available yet.` (open point 7).
  - **`GET /general-ledger`** (`requireAccounting`): query `account_id: textField`, `start` and `end` as `queryDate`, `format`. Unknown account → 404 "Account not found". `format=xlsx` → 501.
- [ ] **Step 2: Write the tests**
  - **`gl-reports.test.ts`:**
    - `"identity and per-karat"`: a sale-shaped entry (CASH 111 / SALES 100 / VAT 11) and COGS/INV 525 at 10 g K21. `CASH.base_debit '111.00'`, `METAL_COGS.metal_by_karat.K21.net_grams '10.000'`, `balanced` and `metal_balanced` true.
    - `"as_of excludes later entries"`
    - `"money_by_currency splits LBP and USD on one account"`
    - `"a karat-tagged money-only line makes no karat bucket"`
    - **`"SQL equals the line-by-line oracle"`**: 40 mixed entries (USD, LBP, K18/K21/K24, reversals) at three `as_of` dates. `trialBalance(db, d)` deep-equals `tbOracle(db, d)`. This is the port of `test_trial_balance_sql_matches_python_replay`.
    - **`"oracle equality also holds on lines that skip validation"`**: inserted directly under the maintenance flag, including a metal line with no karat (`"?"` bucket). Port of `test_trial_balance_sql_matches_replay_on_unvalidated_lines`.
    - `"accountLedger: opening 700.00 from before start, running balance per line, grams running for a DUAL account, closing equals the last running"`
    - `"unknown account → null"`
  - **`accounting-reports.test.ts`:**
    - access (cashier 403, accountant 200)
    - `"as_of missing → 422 missing ['query','as_of']"`
    - `"as_of '2026-13-01' → 422 month text"`
    - `"format=xlsx → 501 'Excel export is not available yet.' on both routes"`
    - `"general-ledger unknown account → 404 'Account not found'"`
    - `"NUL in account_id → 422"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/core/gl-reports.test.ts test/integration/routes/accounting-reports.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(accounting): trial balance (one GROUP BY, checked against the line-by-line oracle) and general ledger"`

### Task 6: Periods, close readiness, year close (G4, G6, G10)

**Files:**
- Create: `src/core/period-close.ts`, `src/routes/accounting/periods.ts`
- Modify: `src/routes/accounting/schemas.ts`, `src/routes/accounting/routes.ts`
- Test: `test/integration/core/period-close.test.ts`, `test/integration/routes/accounting-periods.test.ts`

**Interfaces:**
- Consumes: `lockGlChain`, `fiscalYearClosed`, `postEntry`, `glChainIntact`, `trialBalance`, `systemAccountIds`, `appendInventoryEvent`, `intField`, `queryInt`, `readSnapshot`.
- Produces:
  - `closeReadiness(q: DbOrTx, year: number, periodNo: number): Promise<Readiness>`
  - `yearClosePreview(q: DbOrTx, year: number): Promise<YearPreview>`
  - `closeYear(tx: Tx, year: number, actorId: string): Promise<{ entry: …; openedPeriods: string[] }>`
  - `periodOut(row)`

- [ ] **Step 1: Write `period-close.ts`**
  - **`closeReadiness`:**
    - Earlier OPEN periods are `(year < Y) OR (year = Y AND period_no < P)`, `ORDER BY year, period_no`.
    - Chain intact is `glChainIntact(q)` (G6).
    - **[SCALE]** The soft checks are two `count(*)`:
      - bank lines with `matched_gl_line_id IS NULL` and `stmt_date` in the month
      - vendor bills `status IN ('OPEN','PARTIAL')` and `bill_date` in the month
    - Texts and keys are as in the contract.
  - **`yearClosePreview`:**
    - Take the `trialBalance` as of `{Y}-12-31`.
    - INCOME balance = credit − debit → a line `{debit: bal, credit: '0'}`. EXPENSE balance = debit − credit → `{debit: '0', credit: bal}`. Skip zero balances. Keep TB order.
    - `net_income = fixedHalfEven(income − expense, 2)`.
    - Append a `RETAINED_EARNINGS` line (`systemAccountIds` → 422 if missing) with credit `net` when > 0, or debit `−net` when < 0.
    - `already_closed: fiscalYearClosed(q, Y)`.
  - **`closeYear`**, under `lockGlChain` first (G4), in Python's order:
    1. OPEN periods in Y (`ORDER BY period_no`) → 422 `Cannot close year — open period(s): …`
    2. no period in Y → 422 `No periods exist for {Y}.`
    3. `fiscalYearClosed` → 409 `Fiscal year {Y} is already closed.`
    4. preview has no lines → 422 `Nothing to close for {Y} (no P&L balances).`
    5. December missing → insert it CLOSED.
    6. `postEntry` money-only lines (memo `year close`, USD), `entryDate '{Y}-12-31'`, memo `Year close {Y}`, `sourceType 'YEAR_CLOSE'`, `allowClosedPeriod: true`.
    7. `GL_YEAR_CLOSED {year, net_income, entry_id}`, ref `fiscal_year`/`'{Y}'`.
    8. **[SCALE]** 8: insert next year's 12 periods.
    9. `openedPeriods` = every period of Y+1, ordered, as `'YYYY-MM'`.
- [ ] **Step 2: Write `periods.ts`**
  - **`GET /periods`** (`requireAccounting`).
  - **`POST /periods`** (`requireAdmin`):
    - Body `{year: intField({ge: 1, le: 9999}), period_no: intField({ge: 1, le: 12})}`.
    - In the transaction: `lockGlChain`; `fiscalYearClosed` → 409 `Fiscal year {Y} is closed.` (G10).
    - **[SCALE]** `insert … onConflictDoNothing({ target: [year, periodNo] }).returning()`. None → 409 "Period already exists".
  - **`POST /periods/:id/close`** (`requireAdmin`):
    1. `lockGlChain`, then the period or 404 "Period not found".
    2. `closeReadiness(tx, …)`. If not `can_close`, 422 `Cannot close: …` with the failed hard details.
    3. UPDATE `status 'CLOSED', closed_by_user_id, closed_at now()` RETURNING. Write `GL_PERIOD_CLOSED`.
    
    Closing a CLOSED period re-closes it, as in Python (open point 10).
  - **`POST /periods/:id/reopen`** (`requireAdmin`): `lockGlChain`; 404; `fiscalYearClosed(period.year)` → 409 (G10). UPDATE `status 'OPEN', closed_at null`; `closed_by_user_id` is kept, as Python does. Write `GL_PERIOD_REOPENED`.
  - **`GET /periods/close-readiness`** (`requireAccounting`): query `year: queryInt(undefined, 1, 9999)`, `period_no: queryInt(undefined, 1, 12)`. Runs in `readSnapshot` (one snapshot, so a concurrent append is never seen half-written).
  - **`GET /periods/year-close-preview`** (`requireAccounting`): query `year`. Runs in `readSnapshot`.
  - **`POST /periods/close-year`** (`requireAdmin`): body `{year: intField({ge: 1, le: 9999})}`. Reply `{entry_id, entry_no, opened_periods}`.
- [ ] **Step 3: Write the tests**
  - **`period-close.test.ts`** (ports of `test_period_close.py`):
    - `"readiness blocks an earlier open month and counts soft items"`: 2026-05 and 2026-06 open, one unmatched bank line and one OPEN bill in June. `can_close` false, details exact, counts 1 and 1.
    - `"readiness ok when the earlier month is closed"`
    - `"a tampered line → chain_intact false, 'ledger hash chain BROKEN'"`
    - `"preview nets income"`: revenue 1000, rent 300 → `net_income '700.00'`, RE credit `'700.00'`, debit `'0'`, `already_closed` false.
    - `"close year zeroes P&L money and keeps metal"`: Python's values. SALES/COGS/RENT net `'0.00'`, RE credit − debit = 300.00, COGS K21 net grams `'40.000'`, balanced.
    - `"close year opens the next year's 12 periods; a second close → 409 'Fiscal year 2026 is already closed.'"`
    - `"an open month → 422 'Cannot close year — open period(s): 2026-06'"`
    - `"no periods → 422 'No periods exist for 2024.'"`
    - `"no P&L → 422 'Nothing to close …'"`
    - `"a closed year's P&L still shows in its own year's statement window"`: TB as of 2026-06-30 still shows revenue 1000.
  - **`accounting-periods.test.ts`:**
    - access per route (admin-only ones: accountant → 403 "Admin access required")
    - `"open → PeriodOut OPEN; again → 409; period_no 13 → 422 less_than_equal {le: 12}; year '2026' (a string) → 422 int_type"`
    - `"close is blocked with 'Cannot close: earlier period(s) still open: 2025-12, 2026-10'"` (calendar order)
    - `"close → CLOSED, closed_at set, GL_PERIOD_CLOSED {year, period_no}"`
    - `"reopen → OPEN, closed_at null, closed_by kept"`
    - `"unknown id → 404 on close and reopen"`
    - `"readiness: missing period_no → 422 missing; 13 → 422"`
    - **G10:**
      - `"after close-year 2025: reopen 2025-12 → 409 'Fiscal year 2025 is closed.'"`
      - `"open 2025-06 → 409"`
      - `"a manual entry dated 2025-06-15 → 422 'No accounting period for 2025-06. Open it first.'"`
    - **Races** (Review Focus 2):
      - `"double-click close-year → one 200, one 409, exactly one YEAR_CLOSE entry, exactly 12 periods in 2026, chain intact"`
      - `"two opens of 2026-10 → one 200, one 409, one row"`
    - **Lock** (Review Focus 4): `"close, reopen, open and close-year each wait for a held GL chain lock"`.
      1. A test transaction holds `gl_journal_chain_head FOR UPDATE`.
      2. Fire the request. Assert it has not answered after 300 ms.
      3. Commit the holder. Assert it answers.
      
      Without the lock the request answers at once and the test fails.
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/core/period-close.test.ts test/integration/routes/accounting-periods.test.ts`
- [ ] **Step 5: Commit:** `git commit -m "feat(accounting): periods, close readiness (G6), year close locked first (G4), closed years stay closed (G10)"`

### Task 7: Opening balances (G3, G4) and tax codes

**Files:**
- Create: `src/core/opening-balances.ts`, `src/routes/accounting/opening.ts`, `src/routes/tax/routes.ts`
- Modify: `src/routes/accounting/routes.ts`, `src/app.ts`
- Test:
  - `test/unit/core/opening-balances.test.ts`, `test/integration/core/opening-balances.test.ts`
  - `test/integration/routes/accounting-opening.test.ts`, `test/integration/routes/tax-codes.test.ts`

**Interfaces:**
- Consumes: `lockGlChain`, `postEntry`, `systemAccountIds`, `KARAT_PURITY`, `fixedHalfEven`, `seedTaxCodes`, `decimalString`, `dateField`.
- Produces:
  - `type OpeningState = { lots; products; units; balances }` (plain rows)
  - `openingLines(s: OpeningState, ids: Record<SystemKey, string>, cash: { accountId: string; amount: string }[], rate24k: string | null): GlLineIn[]`
  - `postOpeningBalances(tx: Tx, p: { asOf: string; actorId: string; cashLines: { systemKey: string; amount: string }[]; goldRate24k: string | null }): Promise<PostedEntry>`
  - `taxRoutes` at `/api/accounting/tax`

- [ ] **Step 1: Write `opening-balances.ts`**
  - **`openingLines`** (pure) keeps Python's line order and memos:
    1. lots `opening lot {id}`
    2. products `opening product {code}`
    3. coins `opening coin {code}`, then ounces `opening ounce {code}`
    4. supplier CASH balances `opening AP`, GOLD ones `opening metal AP`. A GOLD balance with karat `''` is booked as K21, as Python does.
    5. cash `opening cash`
    6. the equity money plug `opening balance equity` (credit if > 0, debit if < 0)
    7. the per-karat metal plugs `opening metal equity` (credit) or `opening metal equity (net owed)` (debit), in first-seen karat order
    
    **G3 values:**
    - lot cost = `fixedHalfEven(cost × remaining / weight, 2)`, `'0.00'` when the weight is 0
    - a product with a tracked cost = `cost × qty`
    - an untracked product, a coin or an ounce = `fixedHalfEven(rate × weight × purity × qty, 2)`
    
    Every amount is rounded **before** it enters the equity sum, so the entry always balances. Split it into `stockLines`, `debtLines`, `equityLines`.
  - **`postOpeningBalances`:**
    1. `lockGlChain` (G4).
    2. A live OPENING entry (`source_type = 'OPENING' AND NOT EXISTS (reversal of it)`, raw `sql` subquery) → 409 `Opening balances have already been posted ({entry_no}).`
    3. **[SCALE]** five reads, one per table:
       - lots: `is_depleted = false`, ordered `acquired_at, id`
       - products: `status IN ('AVAILABLE','RESERVED') AND on_hand_qty > 0`, by code
       - coins and ounces: `on_hand_qty > 0`, by code
       - supplier balances: `balance <> 0`, by `supplier_id, unit, karat`
    4. If any untracked item exists and `goldRate24k` is null → 422 `Opening balances need gold_rate_24k to value stock without a tracked cost: {first 5 codes}{, …}.`
    5. `systemAccountIds` for `METAL_INVENTORY, METAL_AP, AP, OPENING_BALANCE_EQUITY` plus the cash keys. An unknown cash key → 422 `GL system account {key} not seeded`.
    6. `postEntry({ entryDate: asOf, memo: 'Opening balances', sourceType: 'OPENING', sourceId: null })`.
- [ ] **Step 2: Write the routes**
  - **`POST /accounting/opening-balances`** (`requireAdmin`):
    - Body `{as_of: dateField, cash_lines: z.array(z.object({system_key: textField, amount: decimalString(MONEY_RULE)})).default([]), gold_rate_24k: decimalString({precision: 10, scale: 2, gt: 0}).optional()}`.
    - Reply `entryOut`.
  - **`taxRoutes`** (all `requireAccounting`):
    - **`POST /seed-codes`:** `{created}`.
    - **`GET /codes`:** `{items}` by code, `rate` at scale 2.
    - **`POST /codes`:**
      - Body `{code: textField, name: textField.optional(), rate: decimalString({precision: 5, scale: 2, ge: 0, le: 100, minusZero: 'refuse'}).default('0.00')}`.
      - **[SCALE]** `onConflictDoNothing({ target: taxCodes.code }).returning()`. None → 409 `Tax code {code} already exists`.
      - Reply `{id, code, rate}`; `name` defaults to `code`.
    - **`PATCH /codes/:id`:** body `{rate?, name?: textField, is_active?: z.boolean()}`. One `UPDATE … RETURNING` of the given keys, or 404 "Tax code not found". Reply `{id, code, rate, is_active}`.
  - Register `taxRoutes` in `app.ts` at `/api/accounting/tax`.
- [ ] **Step 3: Write the tests**
  - **`opening-balances.test.ts`** (unit, `openingLines`):
    - `"G3: a 100 g lot costing 5000 with 60 g left → METAL_INVENTORY debit '3000.00' and 60.000 g K21"`
    - `"G3: 5 coins of 8 g K21 at rate 60 → '2100.00' and 40.000 g"`
    - `"untracked product, 2 × 4 g K18 at 60 → '360.00'"`
    - `"tracked product cost 150 × 3 → '450.00'"`
    - `"a 100 g K21 lot with 100 g left costing 5000, cash 1500, AP 2000 and metal AP 30 g K21 → equity credit '4500.00' and metal equity credit 70.000 g K21"` (Python's `test_opening_balances_balances_with_equity` figures)
    - `"owing more grams than on hand → metal equity debit 'net owed'"`
    - `"a supplier balance of 100.005 is booked 100.00 (half-even) and the entry still balances"`
    - `"lines keep Python's order and memos"`
  - **`test/integration/core/opening-balances.test.ts`:**
    - `"balances in both dimensions with the equity plug"` (port of `test_opening_balances_balances_with_equity`)
    - `"the chain verifies after an OPENING with DUAL lines"`
    - `"G4: a second opening → 409 naming the first entry_no"`
    - `"after reversing the opening, a new one posts"` (open point 5)
    - `"race: two at once → one OPENING, one 409, chain intact"` (Review Focus 2)
    - `"coins on hand and no rate → 422 listing their codes; nothing posted"`
  - **`accounting-opening.test.ts`:**
    - accountant → 403 "Admin access required"
    - `"cash only → JournalEntryOut CASH debit 1500.00 / OBE credit 1500.00"`
    - `"unknown key → 422 'GL system account NOPE not seeded'"`
    - `"amount '-1' and '-0.00' → 422"`
    - `"as_of without a period → 422 'No accounting period …'"`
  - **`tax-codes.test.ts`:**
    - cashier 403
    - `"seed 3 then 0"`
    - `"list by code"`
    - `"create → {id, code, rate: '5.00'}; name defaults to code"`
    - `"duplicate → 409"`
    - `"rate 'abc' → 422 decimal_parsing; '150' → less_than_equal {le: 100}; missing code → 422 missing"`
    - `"update rate and is_active; is_active 'false' → 422 bool_type"`
    - `"unknown → 404 'Tax code not found'"`
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/opening-balances.test.ts test/integration/core/opening-balances.test.ts test/integration/routes/accounting-opening.test.ts test/integration/routes/tax-codes.test.ts`
- [ ] **Step 5: Commit:** `git commit -m "feat(accounting): opening balances valued from what is on hand (G3), posted once (G4); tax codes"`

### Task 8: Posting functions for later phases

**Files:**
- Create: `src/core/gl-postings.ts`
- Test: `test/unit/core/gl-postings.test.ts`, `test/integration/core/gl-postings.test.ts`

**Interfaces:**
- Consumes: `getSettings`, `lockGlChain`, `findLiveEntry`, `findReversal`, `systemAccountIds`, `postEntry`, `reverseEntry`, `beirutDate`, `fixedHalfEven`, `Dec`, `Karat`.
- Produces (amounts are strings; instants are timestamptz text):
  - `type PaymentMethod = 'CASH' | 'CARD' | 'MIXED' | 'CREDIT'`
  - `type SaleItem = { karat: Karat; weightGrams: string; quantity: number; makingCharge: string; costBasisUsd: string; stoneCostAtSale: string | null }`. `costBasisUsd` is the line's metal cost for its whole quantity, the snapshot Phase 10 stores in `order_items.cost_basis_usd`.
  - `type SaleDoc = { id: string; orderNumber: string; createdAt: string; paymentMethod: PaymentMethod; subtotal: string; discountAmount: string; vatAmount: string; totalUsd: string; items: SaleItem[] }`
  - `type ItemRefundDoc = { order: { id: string; orderNumber: string; paymentMethod: PaymentMethod }; item: SaleItem & { id: string }; qty: number; seq: number; value: string; discount: string; vat: string; cash: string; at: string }`
    - `seq` is the line's cumulative refunded quantity after this refund.
    - `value`, `discount`, `vat` and `cash` are the handler's drops in subtotal, discount, VAT and total (P3).
  - `type SaleVoidDoc = { order: { id: string; orderNumber: string }; at: string }`
  - `type BuybackDoc = { id: string; occurredAt: string; karat: Karat | null; weightGrams: string | null; buyPriceUsd: string }`
  - `type MeltDoc = { id: string; occurredAt: string; fromKarat: Karat; fromGrams: string; toKarat: Karat; toGrams: string; costUsd: string }`
  - `type AdjustmentDoc = { id: string; occurredAt: string; karat: Karat | null; grams: string | null; costUsd: string }`
  - `type SupplierPaymentDoc = { id: string; paidAt: string; unit: 'CASH' | 'GOLD'; karat: Karat | null; amount: string }`
  - Pure builders: `saleLines(d, ids)`, `itemRefundLines(d, ids)`, `buybackLines`, `meltLines`, `adjustmentLines`, `supplierPaymentLines`, each returning `GlLineIn[]`
  - `postSale(tx, d, actorId)`, `postItemRefund(tx, d, actorId)`, `postSaleVoid(tx, d, actorId)`, `postBuyback`, `postMelt`, `postAdjustment`, `postSupplierPayment`, each `Promise<PostedEntry | null>`

- [ ] **Step 1: Write the code**
  - **One private skeleton**, `autoPost(tx, { sourceType, sourceId, at, memo, keys, build, actorId })`:
    1. If the settings flag `accountingAutoPostEnabled` is off → `null` (one PK read).
    2. `lockGlChain` (lock first, then check).
    3. `findLiveEntry` → `null` (idempotent).
    4. `ids = systemAccountIds(tx, keys)`.
    5. `postEntry({ entryDate: beirutDate(at), openPeriod: true, lines: build(ids), … })`.
    
    Each `post*` is one call to it, after its own skip rule.
  - **`saleLines`** (Python's `post_sale`; P10 half-even):
    1. Cash key: CREDIT→`AR`, CARD→`CREDIT_CARD_CLEARING`, otherwise `CASH`. Cash debit `totalUsd`.
    2. `SALES_REVENUE` credit `subtotal − making`, where `making = Σ making × qty`.
    3. `MAKING_CHARGE_REVENUE` credit `making` if > 0. `VAT_PAYABLE` credit `vatAmount` if > 0. `SALES_DISCOUNTS` debit `discountAmount` if > 0.
    4. Per karat, in first-seen order: `METAL_COGS` debit and `METAL_INVENTORY` credit of `Σ costBasisUsd` with `Σ weight × qty` grams.
    5. If `Σ stone × qty` > 0: `STONE_COGS` debit and `STONE_INVENTORY` credit.
    
    Memos: `sale cash`, `sale revenue`, `making charge`, `output VAT`, `discount allowed`, `metal COGS`, `metal out`, `stone COGS`, `stone out`. Entry memo `Sale {orderNumber}`, source `ORDER`/`id`. Split it into `saleMoneyLines`, `cogsLines`, `stoneLines`.
  - **`itemRefundLines`** (P3 posting half: Python's line set and order, the handler's amounts):
    - `SALES_REVENUE` debit `value − making × qty`, then `VAT_PAYABLE` debit `vat`.
    - `MAKING_CHARGE_REVENUE` debit `making × qty` (inserted third, if > 0).
    - The sale's cash key credits `cash`.
    - `METAL_INVENTORY` debit and `METAL_COGS` credit of the cost slice, with `weight × qty` grams.
    - `SALES_DISCOUNTS` credit `discount` (if > 0).
    - The stone pair `STONE_INVENTORY` debit, `STONE_COGS` credit of `stone × qty` (if > 0).
    
    **The cost slice is cumulative**, so the slices of a fully refunded line add up to exactly its sale cost:
    ```
    slice = fixedHalfEven(cost × seq / quantity, 2) − fixedHalfEven(cost × (seq − qty) / quantity, 2)
    ```
    Memos: `refund revenue`, `refund VAT`, `refund making`, `refund cash out`, `metal back`, `reverse COGS`, `reverse discount`, `stone back`, `reverse stone COGS`. Entry memo `Refund {orderNumber} line`, source `ORDER_REFUND`/`'{item.id}:{seq}'`.
    
    Skip rules (each → `null`): flag off; no live `ORDER` entry; that entry is reversed (`findReversal`); a live `ORDER_REFUND` for the source id.
  - **`postSaleVoid`:** flag off, no live ORDER, or already reversed → `null`. Otherwise `lockGlChain` and `reverseEntry({ entryDate: beirutDate(at), memo: 'Void {orderNumber}', openPeriod: true })`.
  - **`buybackLines`:** `METAL_INVENTORY` debit cost and grams (`buyback in`); `CASH` credit cost (`buyback cash out`); `METAL_CLEARING` credit grams (`metal acquired (clearing)`). Memo `Walk-in buyback`. Null karat or zero grams → `null`.
  - **`meltLines`**, from karat `fk` to `tk`:
    - `INV` credit cost and `fg` grams (`melt consume`)
    - `CLEARING` debit `fg` (`melt clearing A`)
    - `INV` debit cost and `tg` grams (`melt result`)
    - `CLEARING` credit `tg` (`melt clearing B`)
    
    Memo `Melt / refining`. Same karat and same grams → `null`.
  - **`adjustmentLines`:** `ADJUSTMENT_EXPENSE` debit cost (`inventory loss`); `INV` credit cost and grams (`metal written off`); `CLEARING` debit grams (`metal loss (clearing)`). Memo `Inventory adjustment`. Null karat or zero grams → `null`.
  - **`supplierPaymentLines`:**
    - CASH: `AP` debit, `CASH` credit, `fixedHalfEven(amount, 2)` (`pay AP`, `cash out`).
    - GOLD: `METAL_AP` debit grams, `INV` credit grams (`pay metal AP`, `metal out`).
    
    Memo `Supplier payment`.
- [ ] **Step 2: Write the tests**
  - **`gl-postings.test.ts`** (unit, the builders with fake ids `{CASH: 'cash', …}`; exact lines):
    - `"cash sale"` (Python's `test_post_sale_posts_balanced_entry_with_cogs`): subtotal 100, VAT 11, total 111, K21 10 g, cost 525.00 → `[CASH D 111.00, SALES C 100.00, VAT C 11.00, METAL_COGS D 525.00 10.000 K21, METAL_INVENTORY C 525.00 10.000 K21]`
    - `"discount goes to contra revenue"`: subtotal 100, discount 10, VAT 11, total 101 → SALES C 100.00, DISCOUNTS D 10.00, CASH D 101.00
    - `"card → CREDIT_CARD_CLEARING; credit → AR; mixed → CASH"`
    - `"making and stone"`: the oracle's `sale-cash` document, all 11 lines
    - `"two karats aggregate per karat in first-seen order"`
    - **P3:**
      - `"refund 1 of a 2-unit K21 line of 10 g each costing 1050.00, making 0, with handler amounts value 50, discount 5, vat 4.95, cash 49.95 → [SALES D 50.00, VAT D 4.95, CASH C 49.95, INV D 525.00 10.000 K21, COGS C 525.00 10.000 K21, DISCOUNTS C 5.00]"`
      - `"the audit's example: value 1000, discount 100, vat 110, cash 1010 → CASH C 1010.00"`
    - `"cumulative cost slices: a 3-unit line costing 100.00 refunded one at a time → 33.33, 33.34, 33.33"`
    - `"buyback: 500 for 10 g K21 → INV D 500.00 10.000, CASH C 500.00, CLEARING C 10.000"`
    - `"melt K21 20 g → K24 17 g at 1200"`: four lines, each karat balanced
    - `"adjustment K24 1 g at 60"`
    - `"supplier cash 2000.000 → AP D 2000.00 / CASH C 2000.00; gold 30 g K21 → METAL_AP D 30.000 / INV C 30.000"`
  - **`test/integration/core/gl-postings.test.ts`** (`accountingHarness`, flag on):
    - `"flag off → null, nothing written"` for each function
    - `"sale is idempotent: second call → null, one entry"`
    - **G9:**
      - `"a sale at 2026-11-30T22:30:00Z is dated 2026-12-01, numbered JE-20261201-001, and opens 2026-12"`, even with 2026-11 CLOSED (Review Focus 1)
      - `"a sale at 2026-12-31T22:30:00Z opens 2027-01"`
      - `"a sale at 2026-03-28T22:00:00Z is dated 2026-03-29"`
    - `"an existing CLOSED period for the Beirut day → 422 'Accounting period 2026-11 is CLOSED.'"`
    - `"G10: a back-dated posting into a missing month of a closed year → 409 'Fiscal year 2025 is closed.'"`
    - `"void reverses the sale; a second void → null; a void after the sale was reversed by hand → null"` (port of `test_gl_reversal_guard` 405–435)
    - `"item refund after a hand reversal of the sale → null; same seq twice → one entry"`
    - `"a missing system account → 422 'GL system account STONE_COGS not seeded'"`
    - `"an inactive CASH account → 422 'GL account 530001 is inactive'"`
    - `"race: two postSale for one order at once → one ORDER entry, the other returns null"`
    - `"each posting writes one GL_ENTRY_POSTED and the chains verify"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/gl-postings.test.ts test/integration/core/gl-postings.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(gl): posting functions for sale, item refund (P3 posting half), void, buyback, melt, adjustment, supplier payment; Beirut dates (G9)"`

### Task 9: The GL oracle: Python's mappers against Node's postings

**Files:**
- Create:
  - `tools/ref/ref-env.sh`, `tools/ref/gl_oracle.py`, `tools/ref/gl-oracle.sh`
  - `test/fixtures/gl-oracle-documents.json`
  - `test/contract/phase-06/gl-oracle.contract.test.ts`
- Generate: `test/contract/phase-06/gl-oracle.json`
- Modify: `tools/ref/run-ref.sh`, `tools/ref/README.md`

**Interfaces:**
- Consumes: Task 8's posting functions; `trialBalance`; `seedAccounting`; `createTestDatabase`, `seedDatabase`.
- Produces: `gl-oracle.json`: `{recordedAt, costs: {itemId: string}, steps: [{name, entry: null | {entry_no, entry_date, memo, source_type, source_id, reverses_source_id, lines: [{system_key, money_debit, money_credit, currency, fx_rate, base_debit, base_credit, metal_debit_grams, metal_credit_grams, karat, memo}]}}], trial_balances: {asOf: TB with account_id replaced by system_key}}`

- [ ] **Step 1: Write the fixture** `test/fixtures/gl-oracle-documents.json`

  The documents are snake_case, read by both sides. The settings carry `vat_percent: "11"`, and `as_of` is `["2026-11-19"]`. The 14 steps are in this order:

  | name | kind | document (instants UTC) | Why |
  |---|---|---|---|
  | `sale-cash` | sale | O1 `ORD-20261110-001`, `2026-11-10T09:00:00Z`, CASH. Subtotal 1000.00, discount 50.00, VAT 104.50, total 1054.50. Items: I1 COIN K21 10.000 g × 1, making 5.00, rate 60.00, cost 525.00; I2 PRODUCT (no product id) K18 4.000 g × 2, making 10.00, rate 60.00, stone 25.00, cost 360.00 | making, discount, stone, two karats |
  | `sale-card` | sale | O2 `2026-11-11T10:00:00Z`, CARD. K24 31.103 g × 1, rate 62.50, cost 1941.99. Subtotal 2100.00, VAT 231.00, total 2331.00 | card clearing, half-even cost |
  | `sale-credit` | sale | O3 `2026-11-12T11:00:00Z`, CREDIT. K21 5.000 g, cost 262.50. Subtotal 400.00, VAT 44.00, total 444.00 | AR |
  | `sale-mixed` | sale | O4 `2026-11-12T12:00:00Z`, MIXED. K18 3.000 g, making 2.00, cost 135.00. Subtotal 300.00, VAT 33.00, total 333.00 | second number on a day |
  | `void-card` | void | O2 at `2026-11-13T09:00:00Z` | reversal |
  | `buyback` | buyback | B1 `2026-11-14T10:00:00Z`, K21 20.000 g, 1000.00 | |
  | `buyback-late` | buyback | B2 `2026-11-14T22:30:00Z`, K24 10.000 g, 600.00 | **G9** |
  | `buyback-no-karat` | buyback | B3, karat null | `null` both |
  | `melt` | melt | M1 `2026-11-16T10:00:00Z`, K21 20.000 → K24 17.000, cost 1000.00 | |
  | `melt-noop` | melt | M2, K21 5.000 → K21 5.000 | `null` both |
  | `adjustment` | adjustment | A1 `2026-11-17T10:00:00Z`, K24 1.000 g, 60.00 | |
  | `payment-cash` | supplier_payment | P1 `2026-11-18T10:00:00Z`, CASH 2000.000 | |
  | `payment-gold` | supplier_payment | P2 `2026-11-18T11:00:00Z`, GOLD K21 30.000 | |
  | `item-refund` | item_refund | O1/I2, 1 of 2 at `2026-11-20T10:00:00Z`, seq 1. `python: {refund_value: "300.00"}`; `node: {value: "300.00", discount: "15.00", vat: "31.35", cash: "316.35"}` | **P3**, last and on its own day |

  Items carry `id`, `item_kind`, `karat`, `weight_grams`, `quantity`, `making_charge`, `gold_rate_at_sale`, `stone_cost_at_sale` and `cost_basis_usd`.
- [ ] **Step 2: Write the Python side**
  - **`ref-env.sh`:** the `export` lines moved verbatim from `run-ref.sh`, plus `export TZ=UTC` (Render's zone). `run-ref.sh` sources it.
  - **`gl-oracle.sh`:**
    1. Guard that `jewelry_ref` is the target.
    2. `psql jewelry_ref -f tools/ref/reset-ref.sql`.
    3. Source `ref-env.sh`.
    4. `cd ../jewelry_backend && PYTHONPATH="$PWD" .venv/bin/python "$ROOT/tools/ref/gl_oracle.py" "$ROOT/test/fixtures/gl-oracle-documents.json" "$ROOT/test/contract/phase-06/gl-oracle.json"`.
    
    It never reads `jewelry_backend/.env`, because every `Settings` field is exported.
  - **`gl_oracle.py`** (about 120 lines, `asyncio`; uses only `app.core.coa_seed`, `app.core.gl_postings`, `app.core.gl_postings._cogs_cost_for_item`, `tests.gl_replay_oracle` and `app.models` enums):
    1. Open an `AsyncSession` on `DATABASE_URL`, then `seed_chart_of_accounts`.
    2. Build each document as a `SimpleNamespace`, with `Decimal` amounts, enum members (`PaymentMethod`, `Karat`, `OrderItemKind`, `DebtUnit`), `datetime.fromisoformat` instants and `product_id=None`.
    3. Assert `_cogs_cost_for_item(item) == Decimal(cost_basis_usd)` for every item, and dump those costs.
    4. Call the mapper with `SimpleNamespace(accounting_auto_post_enabled=True, vat_percent=Decimal('11'))` and actor `ref_admin_0000000000000000000001`. A void calls `post_order_refund(…, refunded_item=None, entry_date=<UTC date of at>)`, and an item refund passes `refund_value`, `refund_qty`, `refund_seq` and `entry_date`.
    5. Re-read each entry's lines from the database by `line_no`, joined to `gl_accounts.system_key`, with Decimals as `str`.
    6. Compute `compute_trial_balance_replay` at each `as_of`, mapping `account_id` to `system_key`.
    7. **Roll back** (jewelry_ref keeps nothing), then write the JSON.
- [ ] **Step 3: Write `gl-oracle.contract.test.ts`**
  - **Setup:** `createTestDatabase`, `seedDatabase`, `seedAccounting`, then set `accounting_auto_post_enabled = true`. The actor is the seeded admin; actors are not compared.
  - **For each step:** map the snake_case document to Task 8's input type and call the posting function in its own `db.transaction`. Map the result's lines to `system_key` through one accounts read.
  - **Planned differences:**
    - `buyback-late` (G9): Node `entry_date: '2026-11-15'`, `entry_no: 'JE-20261115-001'`; the lines are equal.
    - `item-refund` (P3): Node's lines exactly as follows:
      - `SALES D 290.00`, `VAT D 31.35`, `MAKING D 10.00`
      - `CASH C 316.35`
      - `INV D 180.00 4.000 K18`, `COGS C 180.00 4.000 K18`
      - `DISCOUNTS C 15.00`
      - `STONE_INV D 25.00`, `STONE_COGS C 25.00`
      
      Python's recorded lines (VAT 33.00, cash 318.00) are kept in the recording as the "before".
  - **Tests:**
    - `"the fixture's costs equal Python's _cogs_cost_for_item"`
    - `"every planned difference names a recorded step"`
    - `"each other step's entry (entry_no, entry_date, memo, source, lines in order) equals Python's"`
    - `"null steps are null on both sides"`
    - `"Node's SQL trial balance at 2026-11-19 equals Python's line-by-line oracle"`. That date covers both days of `buyback-late` and excludes `item-refund`.
- [ ] **Step 4: Record and run**
  1. Make sure no reference server is using `jewelry_ref`'s chain heads in a way that matters (the script rolls back).
  2. Run `tools/ref/gl-oracle.sh`.
  3. Read `gl-oracle.json`: 14 steps, 2 nulls (`buyback-no-karat`, `melt-noop`), and `buyback-late` dated `2026-11-14` by Python.
  4. Run: `npx vitest run test/contract/phase-06/gl-oracle.contract.test.ts && npm run lint && npm run typecheck`.
  
  If an unplanned difference shows up, fix Node, not the recording, unless the plan's planned list names it.
- [ ] **Step 5: Commit:** `git commit -m "test(gl): Python mapper and line-by-line trial-balance oracle replayed against Node's postings (G9, P3 planned)"`

### Task 10: Phase-06 HTTP recording and replay

**Files:**
- Create: `tools/ref/seed-accounting.sql`, `test/contract/phase-06/requests.json`, `test/contract/phase-06/accounting.contract.test.ts`
- Generate: `test/contract/phase-06/recording.json`
- Modify:
  - `tools/ref/README.md`
  - `test/helpers/contract.ts`: `runSql(db, path)`, plus `seedReferenceUsers` and `node422` if absent

**Interfaces:**
- Consumes: `recordPhase`, `replayRecording`, `PlannedDifferences`, `nullInputs`, `node422`, `seedReferenceUsers`, `buildApp` (now with Tasks 2–7).
- Produces: `runSql(db: Db, path: string): Promise<void>` (reads the file and runs it with `db.execute(sql.raw(text))`; plain SQL only, no psql meta-commands).

- [ ] **Step 1: Write `seed-accounting.sql`** (plain SQL; a `DO` block refuses any database but `jewelry_ref` or `jewelry_test_%`). Fixed rows, `created_at '2026-01-01 00:00:0N+00'`:
  - **User:** `ref_accountant_00000000000000001`, `accountant@example.com`, 'Accountant', `ACCOUNTANT`, active, with `reset-ref.sql`'s hash.
  - **Accounts:**
    - `ref_acct_till` 900001 'Contract Till' ASSET MONEY DEBIT USD
    - `ref_acct_sales` 900002 'Contract Sales' INCOME MONEY CREDIT USD
    - `ref_acct_rent` 900003 'Contract Rent' EXPENSE MONEY DEBIT USD
    - `ref_acct_gold` 900004 'Contract Gold' ASSET DUAL DEBIT USD
    - `ref_acct_gold_eq` 900005 'Contract Gold Equity' EQUITY DUAL CREDIT USD
    - `ref_acct_bar` 900006 'Contract Bars' ASSET METAL DEBIT NULL
    - `ref_acct_old` 900007 'Contract Closed Account' ASSET MONEY DEBIT USD, inactive
  - **Periods** (all OPEN): `ref_period_202512` (2025, 12), `ref_period_202611` (2026, 11), `ref_period_202612` (2026, 12).
  - **Tax code:** `ref_tax_custom` 'CUSTOM5' 'Custom 5%' 5.00, active.
- [ ] **Step 2: Write `requests.json`**, exactly these steps in this order.
  - Sections A–G hold steps that match, or that differ with no Python state change (a Python 500 rolls back).
  - Section H holds the steps where Python saves something Node refuses. Nothing after H must match.
  - `P = "/api/accounting"`. Write the full path in each step.

```json
[
  { "name": "tb-without-session", "method": "GET", "path": "/api/accounting/trial-balance?as_of=2026-11-30", "cookies": "none" },
  { "name": "login-cashier", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.30" }, "body": { "email": "cashier@example.com", "password": "Reference-Pass-2026" } },
  { "name": "accounts-as-cashier", "method": "GET", "path": "/api/accounting/accounts" },
  { "name": "seed-coa-as-cashier", "method": "POST", "path": "/api/accounting/seed-coa" },
  { "name": "login-accountant", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.31" }, "body": { "email": "accountant@example.com", "password": "Reference-Pass-2026" } },
  { "name": "accounts-as-accountant", "method": "GET", "path": "/api/accounting/accounts" },
  { "name": "seed-coa-as-accountant", "method": "POST", "path": "/api/accounting/seed-coa" },
  { "name": "period-open-as-accountant", "method": "POST", "path": "/api/accounting/periods", "body": { "year": 2026, "period_no": 10 } },
  { "name": "period-close-as-accountant", "method": "POST", "path": "/api/accounting/periods/ref_period_202611/close" },
  { "name": "close-year-as-accountant", "method": "POST", "path": "/api/accounting/periods/close-year", "body": { "year": 2025 } },
  { "name": "opening-as-accountant", "method": "POST", "path": "/api/accounting/opening-balances", "body": { "as_of": "2026-11-01", "cash_lines": [] } },
  { "name": "tax-seed-as-accountant", "method": "POST", "path": "/api/accounting/tax/seed-codes" },
  { "name": "login-admin", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.32" }, "body": { "email": "owner@example.com", "password": "Reference-Pass-2026" } },

  { "name": "seed-coa", "method": "POST", "path": "/api/accounting/seed-coa" },
  { "name": "seed-coa-again", "method": "POST", "path": "/api/accounting/seed-coa" },
  { "name": "accounts-list", "method": "GET", "path": "/api/accounting/accounts" },
  { "name": "account-create", "method": "POST", "path": "/api/accounting/accounts", "body": { "code": "900010", "name": "Contract Petty", "type": "ASSET", "normal_balance": "DEBIT" } },
  { "name": "account-create-duplicate-code", "method": "POST", "path": "/api/accounting/accounts", "body": { "code": "900010", "name": "Again", "type": "ASSET", "normal_balance": "DEBIT" } },
  { "name": "account-create-bad-type", "method": "POST", "path": "/api/accounting/accounts", "body": { "code": "900011", "name": "X", "type": "ASSETS", "normal_balance": "DEBIT" } },
  { "name": "account-rename", "method": "PATCH", "path": "/api/accounting/accounts/ref_acct_till", "body": { "name": "Contract Drawer" } },
  { "name": "account-parent", "method": "PATCH", "path": "/api/accounting/accounts/ref_acct_bar", "body": { "parent_id": "ref_acct_gold" } },
  { "name": "account-deactivate", "method": "PATCH", "path": "/api/accounting/accounts/ref_acct_rent", "body": { "is_active": false } },
  { "name": "account-reactivate", "method": "PATCH", "path": "/api/accounting/accounts/ref_acct_rent", "body": { "is_active": true } },
  { "name": "account-update-unknown", "method": "PATCH", "path": "/api/accounting/accounts/no-such-account", "body": { "name": "X" } },

  { "name": "periods-list", "method": "GET", "path": "/api/accounting/periods" },
  { "name": "period-open", "method": "POST", "path": "/api/accounting/periods", "body": { "year": 2026, "period_no": 10 } },
  { "name": "period-open-again", "method": "POST", "path": "/api/accounting/periods", "body": { "year": 2026, "period_no": 10 } },
  { "name": "period-open-month-13", "method": "POST", "path": "/api/accounting/periods", "body": { "year": 2026, "period_no": 13 } },
  { "name": "close-readiness", "method": "GET", "path": "/api/accounting/periods/close-readiness?year=2026&period_no=11" },
  { "name": "close-readiness-missing", "method": "GET", "path": "/api/accounting/periods/close-readiness?year=2026" },
  { "name": "close-readiness-month-13", "method": "GET", "path": "/api/accounting/periods/close-readiness?year=2026&period_no=13" },
  { "name": "period-close-blocked", "method": "POST", "path": "/api/accounting/periods/ref_period_202611/close" },
  { "name": "period-close-unknown", "method": "POST", "path": "/api/accounting/periods/no-such-period/close" },
  { "name": "period-reopen-unknown", "method": "POST", "path": "/api/accounting/periods/no-such-period/reopen" },

  { "name": "je-list-empty", "method": "GET", "path": "/api/accounting/journal-entries" },
  { "name": "je-sale-2025", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2025-12-15", "memo": "Contract sale", "source_type": "MANUAL", "lines": [ { "account_id": "ref_acct_till", "money_debit": "1000", "base_debit": "1000" }, { "account_id": "ref_acct_sales", "money_credit": "1000", "base_credit": "1000" } ] } },
  { "name": "je-rent-2025", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2025-12-20", "memo": "Contract rent", "lines": [ { "account_id": "ref_acct_rent", "money_debit": "300", "base_debit": "300" }, { "account_id": "ref_acct_till", "money_credit": "300", "base_credit": "300" } ] } },
  { "name": "je-gold-2026", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-15", "memo": "Contract gold", "lines": [ { "account_id": "ref_acct_gold", "money_debit": "4000", "base_debit": "4000", "metal_debit_grams": "100", "karat": "K21" }, { "account_id": "ref_acct_gold_eq", "money_credit": "4000", "base_credit": "4000", "metal_credit_grams": "100", "karat": "K21" } ] } },
  { "name": "je-lbp-2026", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-16", "memo": "Contract LBP", "lines": [ { "account_id": "ref_acct_till", "currency": "LBP", "fx_rate": "89500", "money_debit": "895000", "base_debit": "10.00", "money_credit": "0", "base_credit": "0", "metal_debit_grams": "0", "metal_credit_grams": "0", "karat": null }, { "account_id": "ref_acct_sales", "money_credit": "10", "base_credit": "10" } ] } },
  { "name": "je-unbalanced", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "lines": [ { "account_id": "ref_acct_till", "money_debit": "100", "base_debit": "100" }, { "account_id": "ref_acct_sales", "money_credit": "90", "base_credit": "90" } ] } },
  { "name": "je-metal-unbalanced", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "lines": [ { "account_id": "ref_acct_gold", "metal_debit_grams": "10", "karat": "K21" }, { "account_id": "ref_acct_gold_eq", "metal_credit_grams": "9", "karat": "K21" } ] } },
  { "name": "je-wrong-denominations", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "lines": [ { "account_id": "ref_acct_bar", "money_debit": "50", "base_debit": "50" }, { "account_id": "ref_acct_till", "money_credit": "50", "base_credit": "50", "metal_credit_grams": "1", "karat": "K24" } ] } },
  { "name": "je-metal-no-karat", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "lines": [ { "account_id": "ref_acct_gold", "metal_debit_grams": "2" }, { "account_id": "ref_acct_gold_eq", "metal_credit_grams": "2" } ] } },
  { "name": "je-unknown-account", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "lines": [ { "account_id": "no-such-account", "money_debit": "1", "base_debit": "1" }, { "account_id": "ref_acct_sales", "money_credit": "1", "base_credit": "1" } ] } },
  { "name": "je-inactive-account", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "lines": [ { "account_id": "ref_acct_old", "money_debit": "1", "base_debit": "1" }, { "account_id": "ref_acct_sales", "money_credit": "1", "base_credit": "1" } ] } },
  { "name": "je-no-period", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-09-10", "lines": [ { "account_id": "ref_acct_till", "money_debit": "1", "base_debit": "1" }, { "account_id": "ref_acct_sales", "money_credit": "1", "base_credit": "1" } ] } },
  { "name": "je-reserved", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "source_type": "ORDER", "lines": [ { "account_id": "ref_acct_till", "money_debit": "1", "base_debit": "1" }, { "account_id": "ref_acct_sales", "money_credit": "1", "base_credit": "1" } ] } },
  { "name": "je-reserved-spaced", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "source_type": " order ", "lines": [ { "account_id": "ref_acct_till", "money_debit": "1", "base_debit": "1" }, { "account_id": "ref_acct_sales", "money_credit": "1", "base_credit": "1" } ] } },
  { "name": "je-empty-lines", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-17", "lines": [] } },
  { "name": "je-missing-date", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "lines": [ { "account_id": "ref_acct_till" } ] } },
  { "name": "je-get-unknown", "method": "GET", "path": "/api/accounting/journal-entries/no-such-entry" },
  { "name": "je-reverse-unknown", "method": "POST", "path": "/api/accounting/journal-entries/no-such-entry/reverse" },
  { "name": "je-list", "method": "GET", "path": "/api/accounting/journal-entries" },
  { "name": "je-list-page-2", "method": "GET", "path": "/api/accounting/journal-entries?page=2&page_size=3" },
  { "name": "je-list-page-size-too-big", "method": "GET", "path": "/api/accounting/journal-entries?page_size=500" },

  { "name": "tb-2025", "method": "GET", "path": "/api/accounting/trial-balance?as_of=2025-12-31" },
  { "name": "tb-2026", "method": "GET", "path": "/api/accounting/trial-balance?as_of=2026-11-30" },
  { "name": "tb-missing-as-of", "method": "GET", "path": "/api/accounting/trial-balance" },
  { "name": "tb-bad-month", "method": "GET", "path": "/api/accounting/trial-balance?as_of=2026-13-01" },
  { "name": "tb-too-short", "method": "GET", "path": "/api/accounting/trial-balance?as_of=abc" },
  { "name": "gl-drawer", "method": "GET", "path": "/api/accounting/general-ledger?account_id=ref_acct_till&start=2025-12-01&end=2026-11-30" },
  { "name": "gl-gold", "method": "GET", "path": "/api/accounting/general-ledger?account_id=ref_acct_gold&start=2026-11-01&end=2026-11-30" },
  { "name": "gl-unknown-account", "method": "GET", "path": "/api/accounting/general-ledger?account_id=no-such-account&start=2026-11-01&end=2026-11-30" },
  { "name": "ledger-verify", "method": "GET", "path": "/api/accounting/ledger/verify" },

  { "name": "period-close-2025-12", "method": "POST", "path": "/api/accounting/periods/ref_period_202512/close" },
  { "name": "year-close-preview-2025", "method": "GET", "path": "/api/accounting/periods/year-close-preview?year=2025" },
  { "name": "close-year-missing-year", "method": "POST", "path": "/api/accounting/periods/close-year", "body": {} },
  { "name": "close-year-2024", "method": "POST", "path": "/api/accounting/periods/close-year", "body": { "year": 2024 } },
  { "name": "close-year-2025", "method": "POST", "path": "/api/accounting/periods/close-year", "body": { "year": 2025 } },
  { "name": "close-year-2025-again", "method": "POST", "path": "/api/accounting/periods/close-year", "body": { "year": 2025 } },
  { "name": "year-close-preview-2025-after", "method": "GET", "path": "/api/accounting/periods/year-close-preview?year=2025" },
  { "name": "je-into-closed-period", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2025-12-28", "lines": [ { "account_id": "ref_acct_till", "money_debit": "1", "base_debit": "1" }, { "account_id": "ref_acct_sales", "money_credit": "1", "base_credit": "1" } ] } },
  { "name": "tb-2025-after", "method": "GET", "path": "/api/accounting/trial-balance?as_of=2025-12-31" },
  { "name": "ledger-verify-after", "method": "GET", "path": "/api/accounting/ledger/verify" },

  { "name": "opening-unknown-key", "method": "POST", "path": "/api/accounting/opening-balances", "body": { "as_of": "2026-11-01", "cash_lines": [ { "system_key": "NOPE", "amount": "1" } ] } },
  { "name": "opening-balances", "method": "POST", "path": "/api/accounting/opening-balances", "body": { "as_of": "2026-11-01", "cash_lines": [ { "system_key": "CASH", "amount": "1500" } ] } },
  { "name": "tb-opening", "method": "GET", "path": "/api/accounting/trial-balance?as_of=2026-11-30" },
  { "name": "tax-codes-list", "method": "GET", "path": "/api/accounting/tax/codes" },
  { "name": "tax-seed-again", "method": "POST", "path": "/api/accounting/tax/seed-codes" },
  { "name": "tax-create", "method": "POST", "path": "/api/accounting/tax/codes", "body": { "code": "REDUCED", "name": "Reduced 5%", "rate": "5.00" } },
  { "name": "tax-create-duplicate", "method": "POST", "path": "/api/accounting/tax/codes", "body": { "code": "CUSTOM5", "rate": "5.00" } },
  { "name": "tax-create-bad-rate", "method": "POST", "path": "/api/accounting/tax/codes", "body": { "code": "BAD", "rate": "abc" } },
  { "name": "tax-create-missing-code", "method": "POST", "path": "/api/accounting/tax/codes", "body": { "name": "X" } },
  { "name": "tax-update", "method": "PATCH", "path": "/api/accounting/tax/codes/ref_tax_custom", "body": { "rate": "6.00", "is_active": false } },
  { "name": "tax-update-unknown", "method": "PATCH", "path": "/api/accounting/tax/codes/no-such-code", "body": { "rate": "1.00" } },
  { "name": "tax-codes-list-after", "method": "GET", "path": "/api/accounting/tax/codes" },

  { "name": "opening-again", "method": "POST", "path": "/api/accounting/opening-balances", "body": { "as_of": "2026-11-01", "cash_lines": [ { "system_key": "CASH", "amount": "1500" } ] } },
  { "name": "period-reopen-closed-year", "method": "POST", "path": "/api/accounting/periods/ref_period_202512/reopen" },
  { "name": "period-open-in-closed-year", "method": "POST", "path": "/api/accounting/periods", "body": { "year": 2025, "period_no": 6 } },
  { "name": "je-into-closed-year-month", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2025-06-15", "lines": [ { "account_id": "ref_acct_till", "money_debit": "1", "base_debit": "1" }, { "account_id": "ref_acct_sales", "money_credit": "1", "base_credit": "1" } ] } },
  { "name": "je-negative", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-20", "lines": [ { "account_id": "ref_acct_till", "money_debit": "-5", "base_debit": "-5" }, { "account_id": "ref_acct_sales", "money_debit": "5", "base_debit": "5" } ] } },
  { "name": "je-minus-zero", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-20", "lines": [ { "account_id": "ref_acct_till", "base_debit": "-0.00" }, { "account_id": "ref_acct_sales", "base_credit": "0" } ] } },
  { "name": "je-three-places", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-20", "lines": [ { "account_id": "ref_acct_till", "money_debit": "10.005", "base_debit": "10.01" }, { "account_id": "ref_acct_sales", "money_credit": "10.01", "base_credit": "10.01" } ] } },
  { "name": "je-bad-karat", "method": "POST", "path": "/api/accounting/journal-entries", "body": { "entry_date": "2026-11-20", "lines": [ { "account_id": "ref_acct_gold", "metal_debit_grams": "1", "karat": "K99" }, { "account_id": "ref_acct_gold_eq", "metal_credit_grams": "1", "karat": "K99" } ] } },
  { "name": "tax-update-active-string", "method": "PATCH", "path": "/api/accounting/tax/codes/ref_tax_custom", "body": { "is_active": "false" } },
  { "name": "ledger-verify-end", "method": "GET", "path": "/api/accounting/ledger/verify" }
]
```

- [ ] **Step 3: Write `accounting.contract.test.ts`**
  - **Set-up:**
    1. `createTestDatabase()`.
    2. `seedReferenceUsers(t.db)`.
    3. `seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' })`. This seeds no chart, as the reference has none.
    4. `runSql(t.db, 'tools/ref/seed-accounting.sql')`.
    5. `buildApp` with Phase 2's contract config.
  - **Planned differences.** Use `node422` for the body 422s; the loc for a line field is `['body', 'lines', n, field]`.

    | Step | Why | Node's answer |
    |---|---|---|
    | `je-empty-lines`, `je-missing-date` | 422 redaction | `nullInputs` |
    | `account-create-duplicate-code` | Python 500 | 409 `Account code 900010 already exists` |
    | `account-create-bad-type` | Python 500 | 422 `enum` at `type`, "Input should be 'ASSET', 'LIABILITY', 'EQUITY', 'INCOME' or 'EXPENSE'" |
    | `close-readiness-month-13` | Python 500 | 422 `less_than_equal {le: 12}` at `['query', 'period_no']`, input `'13'` |
    | `gl-unknown-account` | Python 500 | 404 "Account not found" |
    | `close-year-missing-year` | Python 500 | 422 `missing` at `['body', 'year']` |
    | `opening-unknown-key` | Python 500 | 422 "GL system account NOPE not seeded" |
    | `tax-create-duplicate` | Python 500 | 409 `Tax code CUSTOM5 already exists` |
    | `tax-create-bad-rate` | Python 500 | 422 `decimal_parsing` at `rate`, input `'abc'` |
    | `tax-create-missing-code` | Python 500 | 422 `missing` at `code` |
    | `opening-again` | G4 | 409 `Opening balances have already been posted (JE-20261101-001).` |
    | `period-reopen-closed-year`, `period-open-in-closed-year` | G10 | 409 `Fiscal year 2025 is closed.` |
    | `je-into-closed-year-month` | G10 (Python opened 2025-06) | 422 "No accounting period for 2025-06. Open it first." |
    | `je-negative` | negative amounts | 422: two `greater_than_equal {ge: 0}` items at line 0 `money_debit` then `base_debit`, input `'-5'` |
    | `je-minus-zero` | -0.00 | 422 `greater_than_equal` at line 0 `base_debit`, input `'-0.00'` |
    | `je-three-places` | strict decimals | 422 `decimal_max_places {decimal_places: 2}` at line 0 `money_debit` |
    | `je-bad-karat` | strict karat | 422: two `enum` items at lines 0 and 1 `karat` |
    | `tax-update-active-string` | strict boolean | 422 `bool_type` at `is_active` |
    | `ledger-verify-end` | Python's state after H | `{status: 'intact', total_rows: 6, first_break: null, head_row_count: 6, head_latest_hash, computed_latest_hash, head_matches: true}` (hashes masked) |

    If the recording shows Python's answer already equal to Node's for any row, drop that row. If a Pydantic `ctx` or message differs from Node's wording on a step expected to match, fix Node's wording, not the recording.
  - **`NOT_IN_THE_RECORDING`**, each with an existing `pinnedBy`:

    | Difference | Pinned by |
    |---|---|
    | reverse success, twice, of a reversal, of YEAR_CLOSE; G9 reversal date (Python dates reversals by its server clock) | `test/integration/routes/accounting-journal.test.ts` |
    | get entry by id (ids are generated) | same |
    | an accountant deactivating a system account → 403 (system ids are generated); chart seed code collision → 409; `/api/accounting/accounts/` → 404 | `test/integration/routes/accounting-accounts.test.ts`, `test/integration/core/coa.test.ts` |
    | G4 races (year close, opening, reverse, period open) | `accounting-periods.test.ts`, `test/integration/core/opening-balances.test.ts`, `accounting-journal.test.ts` |
    | G6 query count | `test/integration/core/gl-chain.test.ts` |
    | G9 posting dates; P3 posting half | `test/integration/core/gl-postings.test.ts`, `test/contract/phase-06/gl-oracle.contract.test.ts` |
    | G3 valuation | `test/unit/core/opening-balances.test.ts` |
    | `format=xlsx` → 501 | `test/integration/routes/accounting-reports.test.ts` |
    | year and period bounds; strict JSON integers (Python accepts `"2026"`); open periods listed in calendar order | `accounting-periods.test.ts` |
    | the seed loads the chart and tax codes | `test/tools/seed.test.ts` |

  - **Tests:** `"every planned difference names a recorded step"`; `"every NOT_IN_THE_RECORDING entry is pinned by a file that exists"`; `"Node matches the FastAPI recording for phase 06, apart from the planned fixes"` (60 s timeout).
- [ ] **Step 4: Record**
  1. Start `tools/ref/run-ref.sh &` fresh, and wait for `/health`.
  2. Run `psql jewelry_ref -f tools/ref/reset-ref.sql && psql jewelry_ref -f tools/ref/seed-accounting.sql && npm run record -- phase-06`.
  3. Stop uvicorn and confirm port 8000 is free. Check `grep -c eyJ test/contract/phase-06/recording.json` → 0.
  4. Check sections A–G got the statuses this plan expects. In particular:
     - `seed-coa` → `{created: 67}`
     - `close-readiness` → `can_close: false`, "earlier period(s) still open: 2025-12, 2026-10"
     - `close-year-2025` → `entry_no: 'JE-20251231-001'` and 12 `opened_periods`
     - `year-close-preview-2025` zero sides are `"0"`
     - `tax-seed-as-accountant` → `{created: 3}`
- [ ] **Step 5: Run and commit**
  - Run: `npx vitest run test/contract && npm run lint && npm run typecheck && npm test`. Expected: all pass. Phases 1–3's replays are unchanged.
  - `git commit -m "test(contract): phase-06 recording and replay with planned differences (G3, G4, G9, G10, strict amounts)"`

### Task 11: Phase 6 close-out

**Files:**
- Create: `reports/phase-06.md` (generated)
- Modify: `reports/equivalent-mutants.json`, tests where mutants survive, `tools/ref/README.md` (the GL oracle section, if not done)

- [ ] **Step 1: One combined whole-branch review** (opus): `superpowers:requesting-code-review` + `ponytail:ponytail-review` + the `security-audit` lens on `main..feat/phase-6-accounting-core`. Focus:
  - every route's guard (accounting vs admin)
  - no 500 on any body, query or path input (NUL, huge numbers, arrays, nested objects)
  - lock order and lock-first-then-check on every GL write
  - `-0.00` and negatives never stored or hashed
  - G9 dates in every posting path
  - the hashed field set
  - SQL built only through Drizzle or parameterised `sql`
  - no secret in `gl_oracle.py` or the recordings
- [ ] **Step 2: One fix wave.** Small fixes may go in directly; each one gets its test.
- [ ] **Step 3: ONE mutation run.**
  1. Copy `backend-new/reports/mutation/stryker-incremental.json` (main checkout) into this worktree's `reports/mutation/`.
  2. `npm run test:coverage && npm run mutation`.
  3. Kill every survivor with a sharper test, or list it in `equivalent-mutants.json` with the reason. Never lower a target or widen an exclude.
- [ ] **Step 4: Metrics gate.** `npm run metrics -- phase-06`. Expected: exit 0, with `src/core` at 95/90/85 and the rest at 85/80/70, complexity ≤ 10, and 0 tsc, ESLint or `any` errors. Commit with `git commit -m "chore: phase 06 metrics report"`.
- [ ] **Step 5: ZAP baseline** (`zap-scan`) against `http://localhost:8001`, a throwaway local database, admin session. Every new route is user input.
- [ ] **Step 6: `playwright-cli` click-through** (frontend `node-backend` on :3000, Node on :8001, a throwaway database seeded with `npm run db:seed` so the chart and tax codes exist):
  1. **Accounting landing:** the verify tile shows intact.
  2. **Chart of accounts:** 67 accounts are listed, and seed-coa shows nothing new.
  3. **Periods:**
     1. Open 2026-11 and 2026-12.
     2. Check 2026-12 readiness: blocked by 2026-11.
     3. Close 2026-11. Reopen it. Close it again.
     4. Run the year preview for 2026.
  4. **Journal:**
     1. Post a USD entry and an LBP entry. Each shows `JE-…`.
     2. An unbalanced entry shows the 422 text.
     3. A negative amount shows the field error.
  5. **Trial balance:** as of today, balanced. The Excel button shows "Excel export is not available yet."
  6. **General ledger:** for the drawer account, with running balances.
  7. **Tax:** seed the codes, then list them.
  8. **Sign in as an accountant.** Every screen except period actions works. Period open shows "Admin access required".
  
  Take screenshots. Fix what looks wrong, with a test per fix.
- [ ] **Step 7: Chain checks on that database.** `GET /api/accounting/ledger/verify` → `intact`. `verifyInventoryChain` prints `ok: true`.
- [ ] **Step 8:** `superpowers:finishing-a-development-branch`: squash merge, push, then `/graphify . --update` from the project root.

---

## Self-review

- **Spec coverage:**
  - Design Phase 6 routes:
    - accounts and seed: Task 2
    - periods, readiness, year close: Task 6
    - journal and reversal: Task 4
    - trial balance and general ledger: Task 5
    - verify: Task 4
    - opening balances and tax codes: Task 7
  - Posting functions: Task 8. Supplier purchase is deferred (open point 1). The oracle check is Task 9, read as "Python's mappers plus `tests/gl_replay_oracle.py`".
  - Fixes:
    - G3: Task 7
    - G4: Tasks 3, 6, 7
    - G6: Tasks 3, 6
    - G9: Tasks 1, 4, 8, 9
    - G10: Tasks 3, 6
    - negative and `-0.00`: Tasks 1, 3, 4, 7
    - Excel waits: Task 5
  - Design §5: the seed covers the chart and tax codes (Task 2).
  - Design §10 race tests:
    - a double-clicked year close and opening balances: Tasks 6, 7
    - two appends at once: Tasks 3, 4
  - The ported Python tests are named in each task.
- **Types:**
  - `GlLineIn`, `GlLine`, `PostedEntry`, `EntryIn`, `SystemKey`, `TrialBalance`, `ChainReport`, `MONEY_RULE`/`GRAMS_RULE`/`FX_RULE` and the doc types are each defined once.
  - Later tasks use them by the same names.
  - `beirutDate` is the only date-from-instant helper.
- **Precedence:** each refusal order is Python's (period, then accounts, then balance, then duplicate), with the lock moved first per G4.
- **Proportion:** the code blocks are the oracle documents and `requests.json` (load-bearing order) and one formula. Everything else is signatures, values and test names.

## Open points for the owner

Answer "use recommendations", or pick per point. The plan is written with the recommended defaults.

1. **Supplier purchase posting (G2).** The design lists it in Phase 6, but G2's rule (the owner's decision 1) depends on how Phase 11 values items in CASH, GOLD and MIXED purchases (unit costs, trade markup, stone share).
   - (a) **Defer it to Phase 11**, where G2 is built and checked against the oracle then. Cost: Phase 6 checks 7 of the 8 posting shapes.
   - (b) Build Python's rule now, so the oracle matches exactly. Cost: a known-wrong posting (PRODUCT_INVENTORY never relieved) lives in Node until Phase 11 rewrites it.
   - (c) Build G2 now. Cost: guessing Phase 11's purchase shape, with likely rework.
   - **Recommended: (a).**
2. **Item refund posting (P3, a Phase 10 fix).**
   - (a) **Build it now with the P3 rule**: the handler passes its drops in subtotal, discount, VAT and total, so the cash line equals the drawer. The cost slice is cumulative. Cost: one planned oracle difference.
   - (b) Copy Python's rule now and fix it in Phase 10. Cost: code written twice.
   - **Recommended: (a).**
3. **Where the chart and tax codes are seeded.**
   - (a) **In `npm run db:seed` (`tools/seed.ts` → `seedAccounting`)**, not inside `seedDatabase`. Cost: test harnesses call `accountingHarness` when they need a chart.
   - (b) Inside `seedDatabase`. Cost: Phase 3's settings tests, the auto-post test and the phase-03 replay assume an empty chart and need reworking.
   - **Recommended: (a).**
4. **The gold rate for G3** (coins, ounces and untracked products at opening).
   - (a) **An optional `gold_rate_24k` in the request body, required only when such stock is on hand** (422 naming the codes). It needs no Phase 4.
   - (b) Read Phase 4's live rate. Cost: Phase 4 becomes a prerequisite, and a stale rate gets used silently.
   - (c) Refuse opening balances while such stock exists. Cost: blocks launch data entry.
   - **Recommended: (a).**
5. **A second opening after the first is reversed.**
   - (a) **Allowed**: the check is "a live, unreversed OPENING entry". Cost: none; it is the only way to correct a wrong opening.
   - (b) Once ever. Cost: a wrong opening can only be fixed by manual entries.
   - **Recommended: (a).**
6. **Strict `karat` and `currency` on manual journal lines.**
   - (a) **`karat` ∈ K18/K21/K22/K24; `currency` three capital letters.** Cost: two planned differences. The screen only sends these.
   - (b) Python's free text. Cost: a "K99" bucket can enter the trial balance and per-karat checks.
   - **Recommended: (a).**
7. **`format=xlsx` before Phase 13.**
   - (a) **501 "Excel export is not available yet."** The screen shows it.
   - (b) Ignore `format` and send JSON. Cost: the browser saves JSON as `.xlsx`.
   - (c) 404. Cost: reads like a broken route.
   - **Recommended: (a).**
8. **Stone stock in opening balances.** Python loads no STONE_INVENTORY, and it is unknown whether `products.cost_basis_usd` includes the stone.
   - (a) **Keep Python's (no stone line).** Cost: selling an opening stone piece drives STONE_INVENTORY negative until an accountant posts the stone opening by hand.
   - (b) Load `stone_cost_usd × qty`. Cost: may double count if cost includes stone.
   - **Recommended: (a), revisit with the accountant before launch data (design §11a.4).**
9. **`GL_ACCOUNT_UPDATED` payload.**
   - (a) **`{code, diff}`, written only on a change**, as Phase 3 does for staff and settings.
   - (b) Python's `{code}` on every PATCH.
   - **Recommended: (a).**
10. **Closing a period that is already CLOSED.**
    - (a) **Keep Python's re-close** (`closed_at` moves, a second `GL_PERIOD_CLOSED`).
    - (b) 409 "Period already closed". Cost: a new text and a planned difference.
    - **Recommended: (a).** It is harmless, and the screen hides the button.

## Owner decisions (2026-12-03)

The owner chose the recommended default for all ten open points ("Use recommendations"):

1. Supplier purchase posting (G2) is deferred to Phase 11; Phase 6 checks the other 7 posting shapes against the oracle.
2. Item refund posting is built now with the P3 rule (the cash line equals the drawer; one planned oracle difference).
3. The chart of accounts and tax codes are seeded by `npm run db:seed` (`seedAccounting`), not inside `seedDatabase`; harnesses call `accountingHarness` when they need a chart.
4. G3 opening valuation takes an optional `gold_rate_24k` in the request, required only when coins, ounces or untracked products are on hand (422 naming the codes).
5. A second opening is allowed once the first is reversed (the check is "a live, unreversed OPENING entry").
6. Manual journal lines: `karat` ∈ K18/K21/K22/K24 and `currency` three capital letters (two planned differences).
7. `format=xlsx` answers 501 "Excel export is not available yet." until Phase 13.
8. Opening balances keep Python's behaviour for stones (no STONE_INVENTORY line); revisit with the accountant before launch data.
9. `GL_ACCOUNT_UPDATED` carries `{code, diff}` and is written only on a change.
10. Closing an already-CLOSED period keeps Python's re-close.

Building starts only when the owner says "start".

- Owner (2026-12-03, during Task 6 review): a year close sweeps only entries dated in that year ("Each year its own"); years can be closed in any order; every year with P&L must be closed itself. Planned difference from Python's cumulative sweep.
