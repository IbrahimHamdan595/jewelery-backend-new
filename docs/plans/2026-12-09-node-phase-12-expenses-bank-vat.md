# Node Rebuild: Phase 12 (Expenses, Bank and VAT Return) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve 21 of Python's 22 expense, bank and VAT-return routes from Node with Python's shapes and messages, plus one new route (unmatch):
- **Expenses** (`/api/accounting/expenses`, 7 of Python's 8 routes): expense accounts, vendor bills (create, list), vendor payments, the two reports, the AP check. The bill PDF route is Phase 14's (design §9: "All routes except the bill PDF"); Phase 12 does not register it, as Phase 9 left the invoice PDF route to Phase 14 (Adjustment 13).
- **Bank** (`/api/accounting/bank`, 13 routes and the new unmatch): bank and cash accounts, adopting the seeded ones, the cash position, transfers, the CSV statement import and its lines, and reconciliation (start, read, suggestions, match, auto-match, complete).
- **VAT return** (`/api/accounting/tax/vat-return`): the quarter's output VAT less input VAT. Its Excel form answers 501 until Phase 13.

The phase fixes:
- **S2:** a bill paid now is credited to a cash or bank account in its own currency, through Phase 9's settlement helper.
- **S4:** a ledger line is matched once, on its own account, for its own amount. Backed by a partial unique index; a wrong match can be undone (new unmatch route).
- **S6:** a completed reconciliation never changes, and owner decision 2 holds: it cannot be completed while any difference remains.
- **S7:** the statement import is safe (account check, size and line limits, UTF-8 only, real amounts, no doubled lines).
- **S10:** a transfer's received amount must be positive, and only USD and LBP accounts exist.
- **G5:** a multi-line LBP bill balances.
- **G8:** the VAT payment no longer shrinks the return.
- **S1, vendor side:** Phase 9's allocation check also guards vendor payments.

**Architecture:**
- **Core (`src/core/`), split by responsibility:**
  - **`bank.ts` (new):** accounts, the seeded-account adoption, the cash position, and transfers:
    - `nextBankAccountCode`, `createBankAccount`, `adoptSeededAccounts`, `cashPosition`
    - `usdBase`, `transferLines` (pure), `postTransfer`
    - `lockBankAccount`
  - **`bank-statements.ts` (new):** `readStatementCsv` (pure: decode, parse, check) and `importStatement` (lock, skip duplicates, one insert).
  - **`csv.ts` (changed):** `parseCsv`, a small RFC 4180 reader next to the built `csvRow` (Phase 10's orders export).
  - **`reconciliation.ts` (new):** `startReconciliation`, `reconciliationFigures`, `readReconciliation`, `suggestMatches`, `matchLine`, `unmatchLine`, `autoMatch`, `completeReconciliation`.
  - **`expenses.ts` (new):**
    - `listExpenseAccounts`, `createBill`, `listBills`
    - `createVendorPayment`, `verifyVendorAp`
    - `expenseByCategory`, `vendorSpend`
  - **`gl-postings.ts` (changed):** `VendorBillDoc`, `vendorBillLines` (S2, G5), `postVendorBill`, `VendorPaymentDoc`, `vendorPaymentLegs`, `postVendorPayment`. All post on the document's own date through Phase 9's private `postOnDocumentDate`.
  - **`vat.ts` (new):** `quarterRange`, `vatReturn` (G8).
- **Routes:**
  - Folders: `src/routes/expenses/`, `src/routes/bank/` (with `import.ts`, the only multipart scope), and `src/routes/tax/routes.ts` (changed).
  - Every route uses `requireAccounting`, Zod schemas with Pydantic-shaped 422s, and one transaction per write.
- **Locks** (each `FOR NO KEY UPDATE`; G4: every lock first, then the checks):
  - **Reconciliation writes and imports:** bank account → reconciliation. The account lock serialises every write to the account's statement lines, so the lines need no lock of their own.
  - **Vendor payments:** bills in id order → inventory head → GL head (inside the posting) → `JE` / `VP` counters.
  - **Bills and transfers:** inventory head → GL head (posting) → `JE` / `BILL` counters.
  - **Bank account creation:** a transaction advisory lock, then the inventory head (its ledger row).
- **Contract:** Python's answers are recorded as phase-12 against `jewelry_ref`, using the existing `seed-accounting.sql`; every other row is made through recorded requests. They are replayed against Node with Phase 7's id capture and Phase 5's multipart upload steps.
- **No comparison oracle:** design §10's three oracles (GL replay, dashboard, AP aging) cover none of this phase's postings.
- Choices made for scalability rather than copied from Python are marked **[SCALE]**.

**Tech Stack:**
- Fastify 5.12.8, TypeScript 6 strict ESM with `.js` import suffixes, Zod 4.6.7.
- Drizzle 0.45.4 / drizzle-kit 0.31.11 on Postgres 17.
- decimal.js 10.6.0 (through `src/core/money.ts`), Vitest 5.1.2, StrykerJS 10.1.1.
- @fastify/multipart 10.1.9, already installed and used by Phase 5's upload.

**No new dependency.**
- The CSV reader is about 40 lines of our own code, not a library: one call site, and Python's `csv` default dialect is simple to match.
- UTF-8 checking uses the platform's `TextDecoder('utf-8', { fatal: true })`.

**No Context7 lookup is needed:** every library API this plan names is already used in the code.
- `uniqueIndex(...).where(sql…)` is in `schema.ts` (`uq_gl_entries_reverses_entry_id`).
- `onConflictDoNothing({ target })` is in `routes/accounting/accounts.ts`.
- multipart `limits` and `toBuffer` are in `routes/products/upload.ts`.

**One migration:** the S4 partial unique index, generated by drizzle-kit.

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 12, §§5–8, §10, §11 (owner decision on S6), §11a, §12.
- `backend-new/docs/feature-guide.md`: the "Phase 12 — Expenses, bank and VAT return" section.
- `backend-new/docs/audit-2026-11-29.md`:
  - S2 (`expenses.py:80-90`), S4 (`bank.py:195-203`), S6 (`core/bank.py:220-228,265-273`), S7 (`api/bank.py:97-112`), S10 (`schemas/bank.py:32`), G5 (`expenses.py:76-88`), G8 (`tax.py:56-73`)
  - S1's vendor half (`expenses.py:142-149`, C1)
  - G9 and G10 inside Phase 6's engine
- Carries: none are addressed to Phase 12 (`docs/plans/carries/`). Close-out step 9 adds this phase's own carries.
- Python reference (read-only), in `jewelry_backend/`:
  - API: `app/api/expenses.py`, `app/api/bank.py`, `app/api/tax.py` (`vat_return`).
  - Core: `app/core/expenses.py`, `app/core/bank.py`, `app/core/tax.py` (`compute_vat_return`, `_quarter_range`), `app/core/gl_fx.py`, `app/core/ledger.py` (`EVENT_GL_ACCOUNT_CREATED`).
  - Schemas: `app/schemas/expenses.py`, `app/schemas/bank.py`.
  - Tests ported below:
    - `test_bank_accounts` (adopt 5 then 0, petty and card clearing, the band code, the API path, card clearing to bank)
    - `test_bank_transfer` (`usd_base`, same currency, cross currency, same account)
    - `test_bank_reconcile` (import and auto-match, compute and complete)
    - `test_expenses_bills` (on credit, paid now, FIFO and tie-out), `test_expenses_reports` (by category, vendor spend, the API bill and verify)
    - `test_tax_vat` (standard VAT on a bill, no tax code, the return Q2/Q1, the API return)
    - `test_fx.test_ap_lbp_bill_payment_at_moved_rate_books_fx_gain`
- Frontend callers, in `jewelry_frontend/src/` (branch `node-backend`):
  - **`lib/accounting.ts`:**
    - `bank.*`: `adoptSeeded`, `listAccounts`, `createAccount`, `cashPosition`, `transfer` with `dest_amount?`, `startRec`, `autoMatch`, `complete`
    - `expenses.*`: `expenseAccounts`, `createBill`, `listBills`, `pay`, `byCategory`, `verify`
    - `tax.vatReturn`
  - **`app/admin/accounting/bank/page.tsx`** uses only the cash position, adopt, create (types BANK/CASH/PETTY_CASH, currencies USD/LBP) and transfer. **No screen imports statements, matches lines or reconciles:** `startRec`, `autoMatch` and `complete` have no caller (open point 5).
  - **`app/admin/accounting/expenses/page.tsx`:**
    - Bills are booked with `bill_date` today, one line with `description: ""`, and `payment_system_key` `null`/`CASH`/`BANK`.
    - The currency is USD or LBP, with `fx_rate` `"1"` or the settings rate.
    - The page also has the PDF button, the by-category report (first of the month to today) and the verify badge.
  - **`app/admin/accounting/tax/page.tsx`:** the VAT return and its xlsx download (Phase 13).
  - **No screen calls** `pay`, vendor spend, statement lines, suggestions or match.

**Prerequisite:** this branch stacks on Phase 11's tip: `feat/phase-11-payables` at 49d6d5f, worktree `backend-new-phase-11`, which already holds Phases 9 and 10. Merge order 8 → 9 → 10 → 11 → 12.

---

## Adjustments for parallel phases

These override the tasks below where they differ.

1. **Order of work.**
   - Phase 12 runs in its own worktree `backend-new-phase-12`, branch `feat/phase-12-expenses-bank-vat`, cut from 49d6d5f (or Phase 11's newest tip when the owner says "start").
   - Every name this plan consumes is already built on that base. After Phases 8–11 merge, the controller rebases onto `main`.
   - Phase 13 is planned alongside and reads this phase's tables and `vatReturn` (Interfaces block). It merges after Phase 12. Phase 14 merges last and reads only this phase's tables and carries.
2. **Migrations.** Phase 12 adds one, generated with drizzle-kit after the newest migration on the base (`0012_supplier_balance_karat` today):
   - Its number is whatever drizzle-kit assigns. Never hard-code it, and never hand-merge `drizzle/meta/_journal.json`.
   - On a journal conflict during a rebase, drop Phase 12's SQL, snapshot and journal entry, rebase, and generate again.
3. **Files other phases also edit:**
   - `src/app.ts`, `src/db/schema.ts`, `src/core/gl-postings.ts`, `src/core/csv.ts`
   - `src/routes/tax/routes.ts` (Phase 13 replaces the xlsx 501), `src/routes/products/upload.ts` (two exports)
   - `test/helpers/app.ts` (`holdRowLock`'s table list), `tools/record/upload-fixtures.ts`, `tools/ref/README.md`
   - A rebase conflict there is a union: keep both sides. The one exception is the xlsx branch of `/vat-return`, where Phase 13's version wins.
4. **Shared fields** (`src/core/fields.ts`): every free-text input and every string path or query parameter uses `textField`. Text that lands in a btree index uses `shortTextField`: here `vendor_name`, which is indexed by `ix_vendor_bills_vendor_status`.
5. **Locks** (Phase 3 Ruling 8): every row lock is `FOR NO KEY UPDATE`; Phase 12 has no hard delete. The order is the one in the Architecture. Never lock a reconciliation before its bank account.
6. **Routes:** Python's paths have no trailing-slash root, so no `prefixTrailingSlash` is added. A trailing slash answers 404 (inherited).
7. **Contract registers:**
   - The phase uses a narrow `planned` list, plus a `NOT_IN_THE_RECORDING` register whose `pinnedBy` tests exist (`expectPinned`).
   - The recording runs the Python reference on port 8000 against `jewelry_ref` only. The controller serialises it with other phases' recordings.
8. **Frontend:** Task 9 edits `jewelry_frontend` on the shared `node-backend` branch. The controller serialises frontend edits with Phases 13 and 14.
9. **Leaner close-out:** Task 11. The controller may make small review fixes directly.
10. **CPU:** while another phase's mutation run is going, run only single test files.
11. **Equivalent mutants:** `reports/equivalent-mutants.json` is keyed `file:line:mutator`. After every rebase, re-check the line numbers of entries in files this phase touches (`gl-postings.ts`, `csv.ts`, `upload.ts`, `app.ts`, `tax/routes.ts`).
12. **Moved helpers:**
    - Phase 5's private `parseFailure` and `MISSING_FILE` in `src/routes/products/upload.ts` are exported (Task 6). Nothing else changes in that file.
    - Phase 9's private `postOnDocumentDate`, `COLUMN_MAX` and `positive` are used inside `gl-postings.ts` as they are.
13. **Reconciled with Phases 13 and 14 (2026-12-09).** These override the tasks below:
    - **No bill PDF route, no `billPdfData`.** Design §9 gives Phase 12 "all routes except the bill PDF", and Phase 9 left its invoice PDF route unregistered for Phase 14. Phase 14 registers `GET /api/accounting/expenses/bills/:bill_id/pdf` and owns its data read (`billPdfData` in `src/core/pdf-data.ts`). Until then the path answers Fastify's 404. Task 3 drops the route, `billPdfData`, `BillPdfData` and their tests; Task 10 drops `bill-pdf-unknown` and `bill-pdf`.
    - **No binary answer in the recording.** The recorder stores bodies as text today; Phase 13 adds Excel cells and Phase 14 the PDF marker. Task 10 drops `vat-return-xlsx` too; the 501 is pinned by `vat-return.test.ts` in `NOT_IN_THE_RECORDING`, and Phase 13's Task 6 replaces that test and row when it serves the file.
    - **`/vat-return` builds the data first** (Python's order), then `format === 'xlsx'` → 501, so Phase 13 swaps that one line for `sendXlsx(reply, vatReturnSheets(data), …)`.
    - **Type name:** `VatReturnOut` is this phase's and Phase 13 uses it (Phase 13 had written `VatReturn`).
    - **Not consumed by Phase 13:** `cashPosition` (the dashboard sums cash in its own statement), `expenseByCategory` and `vendorSpend` (Python has no Excel for them). They stay route helpers.
    - **Carries (Task 11 step 9)** are sorted by Phase 14: the reconciliation screen is combined open point 5; Python-era bank and expense data is "leave" (nothing is imported, design §2).
    - **Open points** are numbered 1–5 in `docs/plans/2026-12-09-phases-12-14-open-points.md`.

## Shared names with earlier phases (built)

Phase 12 changes no built signature. It only adds members to `holdRowLock`'s table list and `UploadFixture`, and exports two Phase 5 constants. Every name below is on the base (49d6d5f).

| Name | File | Status | Used here for |
|---|---|---|---|
| `checkAllocations(picks, locked, payment, 'bill', between?)`, `fifoAllocate`, `applyPayment`, `OpenDoc`, `Pick`, `DocStatus` | `src/core/allocations.ts` | built (Phase 9) | vendor payments (S1) |
| `settlementLegs`, `assertTender`, `Leg`, `SettleAllocation`, `TENDER_KEYS`, `TenderKey` | `src/core/gl-fx.ts` | built (Phase 9) | S2's paid-now credit; vendor payment legs; the allowed cash keys |
| private `postOnDocumentDate`, `autoPostEnabled`, `COLUMN_MAX`, `positive`, `q2`; `arReceiptLines(legs, ids)` | `src/core/gl-postings.ts` | built (Phase 9) | bill and vendor payment postings |
| `postEntry`, `lockGlChain`, `systemAccountIds`, `nextDocNo(tx, prefix, day)`, `SOURCE.VENDOR_BILL`, `SOURCE.VENDOR_PAYMENT`, `SOURCE.TRANSFER`, `SOURCE.YEAR_CLOSE`, `PostedEntry` | `src/core/gl.ts` | built (Phase 6) | postings, `BILL`/`VP` numbers |
| `GlLineIn`, `total` | `src/core/gl-lines.ts` | built (Phase 6) | posting lines |
| `verifyGlChain` | `src/core/gl-chain.ts` | built (Phase 6) | chain checks |
| `INVENTORY_EVENT.GL_ACCOUNT_CREATED`, `appendInventoryEvent`, `verifyInventoryChain` | `src/core/inventory-ledger.ts` | built (Phases 3, 6) | the bank account's ledger row |
| `Dec`, `fixedHalfEven`, `roundHalfEven`, `money` | `src/core/money.ts` | built | amounts |
| `textField`, `shortTextField`, `parseChoice`, `decimalString`, `dateField`, `orNull`, `nonEmpty` | `src/core/fields.ts` | built | every schema |
| `requiredQueryInt` | `src/routes/query.ts` | built | `year`, `quarter` |
| `readSnapshot`, `Db`, `Tx`, `DbOrTx` | `src/db/client.ts` | built | reads |
| `isoformat`, `pydanticJsonOrNull` | `src/core/datetime-out.ts` | built | `last_reconciled_at` |
| `compareCodePoints` | `src/core/canonical.ts` | built | Python's string sorts |
| `pgError` | `src/core/pg-error.ts` | built | the S4 index's 23505 |
| `getSettings`, `HttpError`, `newId` | `src/core/settings.ts`, `http-errors.ts`, `ids.ts` | built | the LBP rate, errors, ids |
| `parseFailure`, `MISSING_FILE` (private today; exported by Task 6) | `src/routes/products/upload.ts` | built (Phase 5) | the statement upload's multipart errors |
| `AuthHooks.requireAccounting`, `signedIn` | `src/plugins/auth.ts` | built | auth |
| `harness`, `addUser`, `adminCookie`, `roleCookie`, `cashierCookie`, `ledgerRows`, `holdRowLock`, `heldNoKeyUpdate`, `race`, `queued`, `waitForLockWaiters`, `seedSystemAccounts`, `seedRate` | `test/helpers/app.ts` | built | integration tests and races |
| `accountingHarness`, `systemAccountId`, `openPeriodRow`, `postManual`, `glState`, `countQueries`, `issues`, `adminId` | `test/helpers/gl.ts` | built (Phase 6) | posting tests, [SCALE] counts |
| `addSupplier` | `test/helpers/stock.ts` | built | a bill's `supplier_id` |
| `runSqlFile`, `node422`, `nullInputs`, `seedReferenceUsers`, `replayRecording`, `PlannedDifferences`, `expectPinned` | `test/helpers/contract.ts` | built | the phase-12 replay |
| `ContractRequest.upload`, `ContractUpload`, `multipartBody`, `UploadFixture`, `ContractRequest.capture`, `captureVars`, `fillPath` (and `fillBody`, added by Task 10 for ids in request bodies) | `tools/record/contract-types.ts`, `upload-fixtures.ts` | built (Phases 5, 7) | the CSV upload steps |
| `isCalendarDate` | `src/core/daterange.ts` | built | the statement dates |
| Phase 6 period readiness: `unreconciled_bank_lines` (`matched_gl_line_id IS NULL`) and `open_vendor_bills` | `src/core/period-close.ts` | built | unchanged. Phase 12 keeps both meanings: a MATCHED line always has its id. |

## Interfaces with Phases 12–14

**What Phase 12 provides to Phase 13** (all *planned (Phase 12)*):

| Name and shape | Where | For Phase 13 |
|---|---|---|
| Tables, unchanged columns, written only by Phase 12:<br>`vendorBills` (`vendor_bills`): `bill_date`, `currency`, `fx_rate`, `subtotal`, `vat_amount`, `total`, `amount_paid`, `status` OPEN/PARTIAL/PAID, never VOID<br>`vendorBillLines` (`vendor_bill_lines`): `expense_account_id`, `amount` in the bill's currency<br>`vendorPayments` (`vendor_payments`): `currency`, `fx_rate`, which is the cash leg's rate<br>`vendorPaymentAllocations`<br>`bankAccounts` (`bank_accounts`): `gl_account_id` unique, `currency` USD or LBP, `is_active`<br>`bankStatementLines`<br>`reconciliations`<br>`taxCodes` | `src/db/schema.ts` | dashboard and KPIs, if they read them |
| GL entries:<br>`VENDOR_BILL` (source id = bill id): DR expense accounts, DR `VAT_RECEIVABLE`; CR `VENDOR_AP`, or a tender account plus `FX_GAIN`/`FX_LOSS` when paid now<br>`VENDOR_PAYMENT` (source id = payment id): DR `VENDOR_AP`; CR a tender account; FX<br>`TRANSFER` (source id = a fresh id): DR/CR two bank-account GL accounts; FX. **Posted even with auto-posting off** (Python).<br>All dated by the document's own date. | `gl_journal_*` | income statement (expenses = EXPENSE accounts, `YEAR_CLOSE` skipped), cash flow (Python's counterpart buckets: `VENDOR_AP` → purchases, EXPENSE → expenses, VAT → tax, a bank account → transfers; a cross-currency transfer's dominant non-cash line is its FX line, so its cash lands in that account's bucket, Python's rule) |
| **The cash set** is `SELECT gl_account_id FROM bank_accounts`, active or not, as Python's `_cash_account_ids`. The dashboard's cash tile reads the active ones. | `bank_accounts` | cash flow, dashboard |
| `type CashPositionRow = { id: string; name: string; account_type: 'CASH' \| 'BANK' \| 'PETTY_CASH'; currency: string; balance_money: string; balance_base: string; last_reconciled_at: string \| null }`<br>`cashPosition(q: DbOrTx): Promise<CashPositionRow[]>`: active accounts by name, one query. Σ `balance_base` equals Python's `cash_bank_balance` exactly, because every base is at 2 places. | `src/core/bank.ts` | not consumed: Phase 13's dashboard sums the same figure in its own statement (Adjustment 13) |
| `type VatReturnOut = { year: number; quarter: number; from: string; until: string; output_vat: string; input_vat: string; net_payable: string; direction: 'PAYABLE' \| 'REFUNDABLE' \| 'NIL'; transactions: { entry_no: string; date: string; source_type: string; kind: 'output' \| 'input'; vat: string }[]; cash_split: { cash_75: string; transfer_25: string; bdl_account: '700361115'; note: string } \| null }`<br>`quarterRange(year: number, quarter: 1\|2\|3\|4): { from: string; until: string }`<br>`vatReturn(q: DbOrTx, year: number, quarter: number): Promise<VatReturnOut>` (G8 applied; 422 when the VAT accounts are not seeded) | `src/core/vat.ts` | the `format=xlsx` export of `/vat-return` (Python's `_vat_sheets` reads these keys); the dashboard's `vat_position` (`vatReturn(db, year, q)` of the Beirut today) |
| `GET /api/accounting/tax/vat-return` (`year`, `quarter`, `format: textField.default('')`): the handler builds `data` in `readSnapshot` first (Python's order), then `if (format === 'xlsx') throw new HttpError(501, 'Excel export is not available yet.')`, then answers `data`. **Phase 13 replaces that one line** with `sendXlsx(reply, vatReturnSheets(data), …)`; the rest of the handler stays. | `src/routes/tax/routes.ts` | the Excel export |
| `expenseByCategory(q: DbOrTx, from: string, until: string)`, `vendorSpend(q: DbOrTx, from: string, until: string)` (the routes' JSON) | `src/core/expenses.ts` | not consumed by Phase 13 (Python has no Excel for these reports) |

**What Phase 12 provides to Phase 14:** only the tables, unchanged: `vendor_bills` and `vendor_bill_lines` (no new column; lines are never updated, so `ctid` order is insertion order). Phase 12 registers **no** bill PDF route and no `billPdfData` (Adjustment 13); Phase 14 owns both.

**What Phase 12 asks of Phases 13 and 14:**
- **Phase 13:** keep Phase 12's VAT figures and the bank-account cash set as above. Read expenses from the GL, not from `vendor_bills`: bills post only with auto-posting on. Replace the `/vat-return` xlsx 501 test and its `NOT_IN_THE_RECORDING` row when it serves the file.
- **Phase 14:** register the bill PDF route; sort the two carries added at close-out (step 9); in the launch notes, adopt the seeded bank accounts once, so the cash position, the cash flow and the dashboard's cash tile see the cash and bank accounts (Node's seed creates no `bank_accounts` row).

---

## Change list (read this first)

**backend-new**, branch `feat/phase-12-expenses-bank-vat`, cut from 49d6d5f (Adjustment 1):

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-09-node-phase-12-expenses-bank-vat.md` | new | A copy of this plan |
| `src/db/schema.ts`, `drizzle/<generated>.sql`, `drizzle/meta/*` | changed / generated | `uq_bank_stmt_lines_matched_gl_line`: unique on `matched_gl_line_id` `WHERE matched_gl_line_id IS NOT NULL` (S4) |
| `src/core/bank.ts` | new | Accounts, adoption, cash position, transfers (S10), `lockBankAccount` |
| `src/core/csv.ts` | changed | `parseCsv` |
| `src/core/bank-statements.ts` | new | `readStatementCsv`, `importStatement` (S7) |
| `src/core/reconciliation.ts` | new | Start, figures, read, suggestions, match, unmatch, auto-match, complete (S4, S6) |
| `src/core/expenses.ts` | new | Expense accounts, bills (S2, G5), list, vendor payments (S1), verify, the two reports |
| `src/core/gl-postings.ts` | changed | `VendorBillDoc`, `vendorBillLines`, `postVendorBill`, `VendorPaymentDoc`, `vendorPaymentLegs`, `postVendorPayment` |
| `src/core/vat.ts` | new | `quarterRange`, `vatReturn` (G8) |
| `src/routes/expenses/schemas.ts`, `routes.ts` | new | The 7 expense routes (the bill PDF is Phase 14's) |
| `src/routes/bank/schemas.ts`, `routes.ts` | new | The 12 JSON bank routes and unmatch |
| `src/routes/bank/import.ts` | new | `bankImportRoutes`: the multipart statement import, in its own scope |
| `src/routes/products/upload.ts` | changed | Exports `parseFailure` and `MISSING_FILE` |
| `src/routes/tax/routes.ts` | changed | `GET /vat-return` |
| `src/app.ts` | changed | Registers `/api/accounting/expenses`, `/api/accounting/bank` (two plugins) |
| `test/helpers/app.ts` | changed | `holdRowLock`'s table list gains `bank_accounts`, `reconciliations`, `vendor_bills`, `bank_statement_lines` |
| `tools/record/upload-fixtures.ts` | changed | Seven CSV fixtures (Task 10) |
| `tools/ref/README.md` | changed | Phase 12: the seed order |
| `test/unit/core/csv-parse.test.ts`, `bank.test.ts`, `expense-gl.test.ts`, `vat.test.ts` | new | `parseCsv`, `readStatementCsv`, `usdBase`/`transferLines`, `vendorBillLines`/`vendorPaymentLegs`, `quarterRange` and the return's arithmetic |
| `test/integration/routes/bank-accounts.test.ts`, `bank-transfers.test.ts`, `bills.test.ts`, `vendor-payments.test.ts`, `expense-reports.test.ts`, `bank-statements.test.ts`, `reconciliations.test.ts`, `vat-return.test.ts` | new | Every route, every fix, the side effects, the races, the postings |
| `test/contract/phase-12/requests.json`, `recording.json`, `expenses-bank.contract.test.ts` | new | The recording and its replay |
| `reports/phase-12.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend**, on branch `node-backend` (Task 9):

| File | New / changed | What goes in it |
|---|---|---|
| `src/app/admin/accounting/expenses/page.tsx` | changed | A "Paid — Cash (LBP)" choice (`CASH_LBP`, S2 and open point 4). The PDF button shows the server's refusal instead of failing silently, as d9fee3e did for receivables (until Phase 14 the route does not exist). |
| `src/i18n/en.ts`, `src/i18n/ar.ts` | changed | `paidCashLbp` (type and both texts) |
| `src/app/admin/accounting/expenses/page.test.tsx` | changed | Two tests |

**Not changed, and why:**
- **No reconciliation screen** (open point 5): no screen calls the import, match or reconciliation routes today. They are fixed and recorded at the API.
- **No void of bills or payments**, and no bank account edit or deactivation, as in Python. `VOID` stays unreachable.
- **No Excel** (Phase 13): the VAT return's `format=xlsx` answers 501 so the screen shows a clear refusal. **No PDF** (Phase 14): the bill PDF route is not registered (Adjustment 13).
- **Phase 6's period readiness** reads statement lines and bills unchanged.
- **Vendors stay free text** (`vendor_name`, exact match), as in Python. `supplier_id` is only checked to exist.
- **`UNIQUE_LIVE_SOURCES` is not widened:** each bill and payment posts once, inside its own creating transaction, as Phase 9's AR documents.
- **No new index beyond S4's** ([SCALE] 11).

## Scalability decisions [SCALE]

1. **The cash position is one query:** active bank accounts left-joined to their GL lines' sums, grouped. Python ran one query per account.
2. **Reconciliation figures are two SQL sums:** the account's money balance up to the statement date, and the matched and unmatched sums and counts of the reconciliation's lines. Python loaded every GL line of the account into memory on every read.
3. **Suggestions are one query of candidate pairs**, then a greedy pick in code:
   - Pairs: unmatched lines of the account × GL lines of its account with the same side and amount, within ±5 days, not matched anywhere.
   - The pick: each statement line takes its first free candidate.
   - "Not matched" is an index probe on the new partial unique index.
   - Python looped over every statement line × every GL line of the account.
4. **A statement import is one grouped read plus one multi-row insert.**
   - At most 5,000 lines per file, 7 parameters each, so under Postgres' 65,535-parameter limit.
   - The duplicate check groups the account's lines in the file's date range (`ix_bank_stmt_lines_acct_status` leads with the account).
   - Python inserted row by row.
5. **A bill resolves all its line accounts in one query** (`id = ANY($1) OR system_key = ANY($2)`), then checks each line in Python's order. Its lines go in one insert. Python ran one query per line.
6. **By-category and vendor spend are one `GROUP BY` each.** Python loaded every line or bill in range.
7. **The VAT return is one query** of the VAT accounts' lines in the quarter, with settlement entries left out in SQL (`EXISTS` a line outside the settlement set). Python loaded the lines and filtered nothing.
8. **The AP check is two aggregate reads in one snapshot,** grouped by rate as Phase 9's `openBalances`, then divided in `Dec`. Python loaded every line, bill and payment.
9. **Adopting the seeded accounts is one statement:** `INSERT … SELECT … ON CONFLICT (gl_account_id) DO NOTHING RETURNING id`. It is race-safe; Python answered 500 on a double click.
10. **A bank account's code is one query:** the lowest free code in its band (`generate_series` with `NOT EXISTS` on the unique code index), under `pg_advisory_xact_lock(BANK_ACCOUNT_CODE_LOCK_KEY)`. Python read every GL code into memory.
11. **Lists stay unpaged, as Python's** (bills, statement lines, accounts):
    - `// shortcut: unpaged; page past ~10k bills`
    - `// shortcut: unpaged; page past ~20k statement lines per account`
    - No extra index on `bank_statement_lines(bank_account_id, stmt_date)` or `(reconciliation_id)`: a small shop has a few thousand lines a year. `// shortcut: add (bank_account_id, stmt_date) past ~100k lines`.
12. **A vendor payment locks its bills in id order**, FIFO or hand-picked, then sorts FIFO in memory (bill date, then number). Two payments on overlapping bills queue instead of deadlocking. There is no vendor row to lock first, as Phase 9 has the customer.

## Global Constraints

Everything in the Global Constraints of the Phase 1–11 plans still holds (verified against 49d6d5f).
- **Stack:** as in the header. Money uses `Dec` (28 digits, ties to even, as Python's context). Numerics, dates and timestamps stay strings.
- **Layout:**
  - `src/` holds code only, `test/` tests only, `tools/` tooling.
  - Core never imports from `src/routes/`; the one exception is `upload.ts`'s two exports, which a route imports.
  - Output shapes live in the route `schemas.ts` files.
- **Code rules:**
  - Complexity ≤ 10 per function, no explicit `any`, one transaction per request, `newId()` for every id.
  - None of Phase 12's tables has `updated_at`.
  - `last_reconciled_at` and `completed_at` are set to `now()`.
- **Nothing new is installed.**
- **Owner's pipeline (design §8 and §11):** inside each task: code → tests → run → commit. The close-out is Task 11:
  1. one combined review
  2. one fix wave
  3. ONE incremental mutation run (`TZ=UTC`); a local Timeout is not a kill
  4. the metrics gate: `src/core` 95/90/85, else 85/80/70, complexity ≤ 10, 0 tsc, ESLint or `any` errors
  5. ZAP
  6. `playwright-cli`
  7. squash merge
  8. `graphify --update`
- **Migration:** one, the S4 index (Adjustment 2).
- **Fields:**
  - **`textField`:** `memo`, `description`, `supplier_id`, `tax_code_id`, `expense_account_id`, `expense_system_key`, `payment_system_key`, `currency`, `name`, `account_type`, `bank_name`, `account_number`, the id fields of transfers, reconciliations, matches and allocations, and the queries `vendor_name`, `format`. Path parameters `:account_id`, `:rec_id`.
  - **`shortTextField`:** `vendor_name` in a bill and a payment (btree, Adjustment 4).
  - **`decimalString`**, one rule per destination column:
    - Bill line `amount`, payment `amount`, allocation `amount`, transfer `amount` and `dest_amount`: `{precision: 18, scale: 2, gt: 0}`. `-0` fails `gt`.
    - `statement_balance`: `{precision: 18, scale: 2}`, any sign (an overdraft).
    - `fx_rate`: `orNull(decimalString({precision: 18, scale: 6, gt: 0}))`.
  - **`dateField`:** `bill_date`, `payment_date`, `entry_date`, `statement_date`, the reports' `from` (alias) and `until`; `due_date` through `orNull`. A missing one gets Pydantic's `missing` at `['body', …]` or `['query', 'from']`.
  - **`requiredQueryInt`:** `year` 1–9999, `quarter` 1–4.
  - **Bodies:** `lines` uses `superRefine(nonEmpty)` (Pydantic's `too_short`). `allocations` is `orNull(z.array({bill_id, amount}))`: null, absent or `[]` means oldest first.
  - **Choices** (`parseChoice`, in the route, before core, as Phase 9):
    - `currency` ∈ {USD, LBP} → `Invalid currency '{v}'`.
    - `payment_system_key` ∈ `TENDER_KEYS` → `Invalid payment_system_key '{v}'`. A bill's null means "on credit".
    - `account_type` ∈ {CASH, BANK, PETTY_CASH} → `Invalid account_type '{v}'`.
- **Rounding** (Python's `quantize`, half-even):
  - **A bill:**
    - `subtotal` = Σ line amounts.
    - `vat_amount` = `fixedHalfEven(subtotal × rate ÷ 100, 2)`; `total` = subtotal + VAT.
    - `base_total` = `fixedHalfEven(total ÷ fx_rate, 2)`.
    - Each line's base is `fixedHalfEven(amount ÷ fx_rate, 2)`, and the VAT base likewise.
    - **G5:** the largest expense line (the first among equals) takes `base_total − Σ other bases − VAT base`.
  - **Rates:** a bill's or payment's rate is stored and used at 6 places (`fixedHalfEven(rate, 6)`). USD documents use exactly 1.
  - **Transfers:** `usdBase` is `fixedHalfEven(amount ÷ rate, 2)` for LBP, the amount itself for USD.
  - **Reports:** money at 2 places.
- **Locks:**
  - **What each lock is and why:**
    - `bank_accounts`: statement lines and reconciliations point at it. Imports and every reconciliation write lock it, so one account's lines and reconciliations change one request at a time.
    - `reconciliations`: statement lines point at it. Locked after its account, then its status is read.
    - `vendor_bills`: allocations point at it. Locked in id order by vendor payments.
    - A bank account's code: `pg_advisory_xact_lock` (key `BANK_ACCOUNT_CODE_LOCK_KEY`, a new constant beside Phase 4's `GOLD_OVERRIDE_LOCK_KEY` value, distinct).
  - **G4:** lock first, then check, then 404, 409 or 422.
- **Auth:**
  - All 22 routes use `requireAccounting`: 403 "Accounting access required" for a cashier; ADMIN and ACCOUNTANT pass.
  - 401 "Not authenticated".
- **Postings:**
  - Bills and vendor payments post only when auto-posting is on (Python). They post on their own date through `postOnDocumentDate`, which opens no period:
    - a missing period → 422 `No accounting period for {YYYY-MM}. Open it first.`
    - a closed month → 422 `Accounting period {label} is CLOSED.`
    - a closed fiscal year → 409 `Fiscal year {Y} is closed.` (G10)
  - **Transfers always post** (Python). They use `postEntry` directly on `entry_date`, with the same refusals.
  - A posting failure rolls back the whole request.
- **Contract:**
  - Record only against the local `jewelry_ref`: `tools/ref/run-ref.sh`, then `reset-ref.sql` and `seed-accounting.sql`. Never Neon, never read any `.env`.
  - Replay against Node with a narrow planned list and a `NOT_IN_THE_RECORDING` register whose `pinnedBy` files exist (`expectPinned`).
  - Recordings carry no token (`grep -c eyJ` = 0).
  - Steps where Python and Node change state differently come last (section H).
- **Dates (G9):** bills, payments, transfers and reconciliations are dated by the user (a calendar date in the body), so no Beirut conversion applies. The VAT return's quarter is calendar dates.
- **Tests must be able to fail:**
  - No test starts from the state it asserts.
  - **Races really race:** a held row (`holdRowLock`), both requests fired, `waitForLockWaiters(url, 2, table)`, then the release. Assert the serial result and exact counts. Each race task's report shows the test failing with the lock removed.
  - **Lock modes:** `heldNoKeyUpdate` while the request is held up on a later row.
  - Money is asserted as exact strings.

### Contract with the frontend (copied from Python)

- **Key sets and order:**
  - **Expenses:**
    - `/expense-accounts`: `{items: [{id, code, name, system_key}]}`, active EXPENSE accounts by code.
    - `POST /bills`: `{id, bill_no, total, status}`.
    - `GET /bills`: `{items: [{id, bill_no, vendor_name, bill_date, total, amount_paid, status}]}`, newest `bill_date` first.
    - `POST /payments`: `{id, payment_no, unapplied_amount}`.
    - `/reports/by-category`: `{from, until, accounts: [{code, name, system_key, amount}], total}`, by code, zero accounts hidden.
    - `/reports/vendor-spend`: `{from, until, vendors: [{vendor_name, total}], total}`, by name in code-point order.
    - `/verify`: `{gl, subledger, matches}`.
  - **Bank:**
    - `/adopt-seeded`: `{created}`.
    - `/accounts` and the create: `BankAccountOut` `{id, name, gl_account_id, account_type, currency, bank_name, account_number, last_reconciled_at, is_active}`. The list is `{items}` by name.
    - `/cash-position`: `{accounts: [{id, name, account_type, currency, balance_money, balance_base, last_reconciled_at}]}`, active accounts only.
    - `/transfers`: `{entry_no, id}`, the entry's.
    - `/statement-import`: `{imported, skipped}` (`skipped` is open point 1's).
    - `/statement-lines`: `{items: [{id, date, description, amount, reference, status, matched_gl_line_id}]}` by date. An unknown account gives `{items: []}` (Python).
    - Start, read, match, unmatch: `{reconciliation_id, statement_balance, gl_balance, cleared_amount, difference, matched_count, unmatched_count}`. Auto-match adds `matched` last.
    - `/suggestions`: `{suggestions: [{statement_line_id, gl_line_id, gl_date, amount}]}`.
    - `/complete`: `{id, status}`.
  - **VAT:** `/vat-return`: `VatReturnOut` (Interfaces block), transactions by (`date`, `entry_no`).
- **Values:**
  - Decimals are strings at 2 places (`"1500.00"`, `"-5.00"`); rates do not appear.
  - Dates are `YYYY-MM-DD`; counts and `year`/`quarter` are integers; `matches` is a boolean; `system_key` is null or text.
  - `last_reconciled_at`: Pydantic's form (`pydanticJsonOrNull`, `…Z`) in `BankAccountOut`; Python's `isoformat()` (`+00:00`) in the cash position, which is a plain dict.
  - `bill_no` is `BILL-YYYYMMDD-NNN` of `bill_date`; `payment_no` is `VP-…` of `payment_date`.
  - `cash_split` (net > 0 only): `cash_75` = net × 0.75 and `transfer_25` = net × 0.25, each rounded on its own, plus `bdl_account: "700361115"` and Python's note, character for character (`Crisis-era 75/25 cash split — verify current MoF instructions; not enforced in GL.`).
- **Statuses:** 200 for every route (Python sets none). The exceptions are the 501 of the VAT xlsx and the 413 of an oversize statement.
- **Query defaults:** `/bills?vendor_name=` (`''` means all; exact match). `/reports/*` need `from` and `until`. `/vat-return` needs `year` and `quarter`; `format` defaults to `''`.
- **Messages, copied character for character:**
  - **Expenses, 422:**
    - `Expense account not found`; `Account {code} is not an EXPENSE account`; `Tax code not found`
    - `GL account {key} not seeded` (the paying account)
    - `A bill needs at least one line` (unreachable after `nonEmpty`)
    - from Phase 9's helpers: `cannot settle a LBP document with USD cash; use a LBP cash account`, and `settlement recorded in {X} cannot be applied to a {Y} document — record it in {Y}`
  - **Vendor payments (S1), Phase 9's texts with the label `bill`:**
    - 422 `Bill not found for allocation {n}.`
    - 422 `Allocation {n} repeats an earlier bill.`
    - 409 `Bill {number} is void.`
    - 409 `Cannot apply {amt} to bill {number}: only {owed} is owed.`
    - 422 `Allocations total {sum} is more than the payment of {amount}.`
  - **Bank:**
    - 404 `Account not found`
    - 422 `Cannot transfer to the same account`
    - 422 `No free {type} code in {lo}-{hi}`
    - 422 `CSV must have 'date' and 'amount' columns`
    - 422 `Bad CSV row {i}: {reason}`; Python's reasons are its exception texts, Node's are its own (planned)
    - 422 `Statement line already matched to a different GL line`
  - **VAT:** none of Python's own is reachable (`quarter must be 1–4` is caught by the query check first).
- **Node-only messages:**
  - **Bills, 422:**
    - `Supplier not found` (Python 500)
    - `fx_rate must be 1 for a USD bill.`
    - `Bill is too large: {field} {value} is above 9999999999999999.99.` (field ∈ `subtotal`, `total`, `base_total`, and `cash` for a paid-now cash leg; Python 500)
  - **Payments, 422:**
    - `fx_rate must be 1 when the payment and the cash account are both in USD.`
    - `Payment is too large: cash {m} is above 9999999999999999.99.`; a leg's base names the leg: `Payment is too large: {cash|KEY} base {v} is above 9999999999999999.99.` (R8)
  - **Bank accounts:**
    - 409 `Account code {c} already exists` (Phase 6's text, when a manual account takes the code at the same instant)
  - **Transfers, 422:**
    - `dest_amount is required when the accounts' currencies differ.`
    - `dest_amount must equal amount when both accounts are in {currency}.` (R1)
    - `Account {name} is in {currency}; only USD and LBP accounts can transfer.` (legacy rows only)
  - **Import:**
    - 422 `The statement file must be UTF-8 text.`
    - 413 `Statement file is larger than 2 MiB.`
    - 422 `A statement file can hold at most 5000 lines.`
    - Node's row reasons:
      - `invalid date '{v}'`
      - `invalid amount '{v}'` (not a plain decimal with at most 2 places, or past the column)
      - `{n} cells where the header has {m}`
      - `text must not contain NUL characters`
      - `a quoted field is not closed`
      - Each `{v}` is the trimmed cell, cut to 40 characters.
  - **Reconciliation:**
    - 404 `Reconciliation not found`, `Statement line not found`, `GL line not found`
    - 409 `Reconciliation is completed and cannot change.`
    - 409 `Reconciliation is already completed.`
    - 409 `Statement line belongs to a completed reconciliation.`
    - 409 `GL line is already matched to another statement line.`
    - 422 `Statement line is on another bank account.`
    - 422 `GL line is not on this bank account.`
    - 422 `GL line does not match: the statement line needs a {debit|credit} of {abs}.`
    - 422 `A 0.00 statement line cannot be matched.`
    - 422 `Cannot complete: the difference is {d}. It must be 0.00.` (owner decision 2)
    - 422 `Statement balance is too large: {field} {value} is above 9999999999999999.99 in absolute value.` (R8; Python 500)
  - **501:** `Excel export is not available yet.` (VAT xlsx)

### Side effects (Python's, with Node's clean payloads per design §7)

| Action | Rows written | `inventory_ledger` rows | Payload |
|---|---|---|---|
| Create a bank account | `gl_accounts` (the band code, ASSET, MONEY, DEBIT, the currency, no system key, active); `bank_accounts` | `GL_ACCOUNT_CREATED` (`bank_account`, its id) | `{name, gl_code, type}` |
| Adopt seeded accounts | `bank_accounts` (name and currency of the GL account) | none | |
| Transfer | one `TRANSFER` entry | `GL_ENTRY_POSTED` (Phase 6) | Phase 6's |
| Bill | `vendor_bills`, `vendor_bill_lines`; with auto-posting, one `VENDOR_BILL` entry and `gl_entry_id` | `GL_ENTRY_POSTED` when posted | |
| Vendor payment | `vendor_payments`; an allocation per applied bill; each bill's `amount_paid` and status; with auto-posting, one `VENDOR_PAYMENT` entry | `GL_ENTRY_POSTED` when posted | |
| Statement import | `bank_statement_lines` (UNMATCHED, no reconciliation) | none | |
| Start a reconciliation | `reconciliations` (OPEN, `started_by_user_id`, the figures); the lines it takes get `reconciliation_id` | none | |
| Match, unmatch, auto-match | the lines' `matched_gl_line_id` and status; the reconciliation's figures | none | |
| Complete | the reconciliation's figures, `COMPLETED`, `completed_at`; the account's `last_reconciled_at` | none | |

Every read writes nothing, including `GET /reconciliations/:id` (S6; Python wrote the figures).

### Planned differences from Python

Each one is recorded or tested, naming its finding.
- **S1, vendor side** (C1): hand-picked allocations go through Phase 9's check with the label `bill`:
  - A bill of another vendor, or of another currency, is refused; so are a repeat, a void bill, more than is owed (409, as Phase 9's owner decision 2) and more than the payment.
  - The bills are locked (id order).
  - Python applied `min(amount, owed)` to any bill id, and answered 500 for an unknown one.
- **S2:**
  - **Allowed accounts:** `payment_system_key` must be one of the five cash and bank keys. Python credited any account, sales revenue included.
  - **The credit:** a bill paid now is credited through Phase 9's settlement helper, in the paying account's own currency:
    - An LBP bill paid from `CASH_LBP` credits LBP money at the bill's rate.
    - A USD bill paid from `CASH_LBP` converts at the settings rate (FX booked if any).
    - An LBP bill paid from USD cash is refused whatever the auto-posting switch (open point 4, R5); vendor payments too.
    - A bill paid now reads its paying account even with posting off (a missing key → 422; Python skips the read) (R5).
  - Python credited USD `CASH` with 8,950,000.
- **S4:** a match is refused when:
  - the GL line is on another account (422),
  - its side or amount differs (422),
  - it is matched elsewhere (409, backed by the new index),
  - or the statement line is 0.00 (422).

  Wrong matches can be undone through the new `POST /reconciliations/:id/unmatch` (Python: 404 Not Found, no route).
- **S6:**
  - **Line takeover:** a new reconciliation takes only lines not in a completed one. Python took them all.
  - **Reads:** `GET /reconciliations/:id` writes nothing; a completed one answers its stored figures. Python recomputed and saved.
  - **Changes:** match, unmatch and auto-match on a completed reconciliation → 409.
  - **Completing:** a second completion → 409; a difference other than 0.00 → 422 (owner decision 2 (combined open point 3)). Python completed twice and with any difference.
  - **Suggestions** leave out lines of completed reconciliations.
- **S7** (open point 1):
  - **Refusals:**
    - An unknown account → 404 (Python 500).
    - A non-UTF-8 file → 422 (Python 500).
    - More than 2 MiB → 413; more than 5,000 lines → 422 (Python had no limit).
    - `NaN`, `Infinity`, exponents and more than 2 decimals → 422 (Python stored NaN and rounded the rest).
  - **Skipped and counted:** 0.00 lines (Python stored them, and they matched any line), and lines already imported (Python doubled them).
  - **The answer** gains `skipped`.
  - **Dates** must be `YYYY-MM-DD` (Python also took other ISO forms).
  - **Reading (R16):** the header is the first non-blank row (Python: a blank first line gave 422 "columns"); CR-only rows are read (Python 500).
  - **Stricter than Python on cells it never read or took loosely** (each → 422): a row missing only an unused column; a NUL in an unused or extra column; `'1.'` (Python stored 1.00); a header with a trailing comma over rows without one; `1_000` and Arabic-Indic digits (Python stored 1000.00 and 12.00).
- **S10:**
  - `dest_amount` must be above 0 (Python accepted −5).
  - Accounts are USD or LBP only: a EUR account is refused at creation, and a legacy one at transfer. Python valued EUR 1:1 with USD.
  - A transfer between currencies needs `dest_amount` (C5). Python booked the same number in the other currency.
  - A transfer within one currency moves one amount: a `dest_amount` other than `amount` → 422 (R1). Python booked the difference as FX.
- **G5:** a multi-line LBP bill posts; the largest line takes the rounding cent. Python answered 422 `money dimension unbalanced…`.
- **G8** (open point 2): entries made only of VAT, cash, bank and FX lines (paying the VAT, offsetting input against output, a refund received, and their reversals) are left out of the return. Python counted the payment as a reduction of output VAT.
- **Source ids:** bills and payments post with their own id as source id (Python `null`), as Phase 9's AR documents.
- **Rates:**
  - A USD bill's `fx_rate` must be 1. A USD payment from a USD account must have rate 1. Python divided by any rate. (Phase 9 R7 and R13.)
  - The currency of a bill or a payment is USD or LBP. Python took any text, `''` included.
- **The AP check** takes a USD payment's unapplied amount as it is, as Phase 9's AR check does. Python divided it by the cash leg's LBP rate when paid from `CASH_LBP`.
  - It can still differ from the subledger by a cent per LBP document (per-line against once rounding): kept as Python; an exact tie is designed for AR and AP after launch with the accountant.
- **Vendor spend** is in USD, each bill at its own rate (C3). Python added LBP totals to USD totals.
- **By category** skips the year-close entry, as the income statement does (C4). Python showed every expense as 0 for a range holding 31 December after a year close.
- **Transfer lines:** an LBP leg stores the rate its base used. Python stored `1.000000`.
- **Python 500s become 404 or 422:**
  - An unknown reconciliation, statement line or GL line → 404.
  - An unknown account at reconciliation start → 404 `Account not found`.
  - An unknown `supplier_id` → 422.
  - An unknown `account_type` → 422.
  - Missing VAT, FX or `VENDOR_AP` system accounts → Phase 6's 422 `GL system account {k} not seeded` (Python: 422 `GL account {k} not seeded` on a bill, 500 elsewhere), or 0.00 in the AP check, as Phase 9's.
  - `tax_code_id: ''` or `supplier_id: ''` on a bill → 422 not found.
  - A bill or payment whose cash leg (or a payment leg's base) passes the column → 422 `… is too large: …` (R8).
  - A reconciliation figure past the column → 422 `Statement balance is too large: …` (R8).
  - `year` outside 1–9999 → 422.
  - An allocation without `bill_id` → 422.
- **501:** the VAT xlsx until Phase 13 (Python rendered it). The bill PDF route is absent until Phase 14 (Fastify's 404; Python rendered it).
- **Stable order:**
  - Every list adds `id` as a tie-break; the bills list adds `bill_no DESC`.
  - The cash position is by name (Python unordered).
  - Suggestions go in statement date, then entry date and number (Python unordered).
- **Strict input:**
  - Amounts take at most 2 decimals (Python rounded half-even).
  - `vendor_name` is at most 255 characters.
  - A NUL → 422 (Python 500).
- **G10, G9:** inherited from Phase 6's engine, as above.
- **Inherited:** 422 redaction, a trailing slash → 404, 414 for a path parameter over 100 characters.
- **Locks (note for the decisions doc):** `lockBankAccount` takes the account `FOR NO KEY UPDATE` (Task 7; it was `FOR UPDATE` in Task 1), as every other row lock.

## Review Focus

1. **An LBP bill paid now lands in LBP cash, and a three-line LBP bill balances (S2, G5).**
   - **S2:** an 8,950,000 LBP electricity bill at 89,500, paid from `CASH_LBP` → DR UTILITIES 100.00 base / 8,950,000.00 money; CR `CASH_LBP` 100.00 / 8,950,000.00 LBP. The same bill from `CASH` → 422 naming an LBP cash account, and nothing written.
   - **G5:** three 10,000 LBP lines → bases 0.12, 0.11, 0.11 against `VENDOR_AP` 0.34. Python could not post it.
   - Tests in Task 3.
2. **One deposit, two bank lines (S4).** Two 500.00 lines on one statement and one 500.00 deposit in the books:
   - The first match succeeds; the second → 409.
   - A match to a line of another account → 422.
   - Unmatch, then match the other line, works.
   - Two matches fired together: one 200, one 409.
   - Tests in Task 7.
3. **A signed-off reconciliation stays signed off (S6, owner decision 2).**
   - Completing with −5.00 left → 422; after booking the 5.00 fee → COMPLETED.
   - A second complete → 409.
   - A new reconciliation for the same date takes none of its lines; reading the old one shows its stored figures.
   - A match on it → 409.
   - Tests in Task 7.
4. **Uploading the same statement twice (S7).** The second upload imports 0 and skips 5. Two identical lines in one file are both kept. A Latin-1 file, `NaN`, and 2 MiB + 1 byte are refused, and nothing is written. Tests in Task 6.
5. **Paying the VAT does not shrink the return (G8).**
   - Q4: output 110.00 from a customer invoice, input 55.00 from a bill, and a 20.00 VAT payment to the Ministry from the bank.
   - Node: output 110.00, net 55.00 PAYABLE, cash 41.25 / transfer 13.75.
   - Python: output 90.00, net 35.00.
   - Tests in Task 8.

---

## Setup (controller, before Task 1)

- [ ] When the owner says "start", cut `feat/phase-12-expenses-bank-vat` in a worktree `backend-new-phase-12` from Phase 11's tip (49d6d5f or newer). Copy this file to `backend-new/docs/plans/`.
- [ ] Run `npm ci && npm run lint && npm run typecheck`, then single test files (CPU rule). Expected: green.
- [ ] Commit with `git commit -m "docs: Phase 12 plan"`.

### Task 1: Bank accounts: list, create, adopt the seeded ones, cash position

**Files:**
- Create: `src/core/bank.ts`, `src/routes/bank/schemas.ts`, `src/routes/bank/routes.ts`
- Modify: `src/app.ts`, `test/helpers/app.ts`
- Test: `test/integration/routes/bank-accounts.test.ts`

**Interfaces:**
- Consumes: `appendInventoryEvent`, `INVENTORY_EVENT.GL_ACCOUNT_CREATED`, `parseChoice`, `pydanticJsonOrNull`, `isoformat`, `HttpError`, `newId`.
- Produces:
  - `BANK_ACCOUNT_CODE_LOCK_KEY`
  - `nextBankAccountCode(tx: Tx, type: 'CASH' | 'BANK' | 'PETTY_CASH'): Promise<string>`
  - `createBankAccount(tx: Tx, b: BankAccountIn, actorId: string): Promise<BankAccountRow>`
  - `adoptSeededAccounts(tx: Tx): Promise<number>`
  - `cashPosition` (Interfaces block)
  - `lockBankAccount(tx: Tx, id: string): Promise<BankAccountRow | undefined>`
  - `bankAccountOut`
  - `bankRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/accounting/bank`

- [ ] **Step 1: Write the code**
  - **Bands** (Python's `_CODE_BANDS`): BANK 512200–512999; CASH and PETTY_CASH 530000–530999.
  - **`nextBankAccountCode`:** `SELECT min(n) FROM generate_series(lo + 1, hi) n WHERE NOT EXISTS (SELECT 1 FROM gl_accounts WHERE code = n::text)`. If none is free → 422 `No free {type} code in {lo}-{hi}`.
  - **`createBankAccount`**, in one transaction:
    1. `pg_advisory_xact_lock(BANK_ACCOUNT_CODE_LOCK_KEY)`, then the code.
    2. Insert the GL account: ASSET, MONEY, DEBIT, the currency, no system key, active, `ON CONFLICT (code) DO NOTHING`. No row → 409 `Account code {c} already exists`.
    3. Insert the bank account.
    4. Append `GL_ACCOUNT_CREATED` (`bank_account`, the bank account id, `{name, gl_code, type}`).
  - **`adoptSeededAccounts`:** one `INSERT INTO bank_accounts … SELECT` over `gl_accounts` with `system_key` in Python's map order (CASH → CASH, CASH_LBP → CASH, BANK → BANK, CASH_PETTY → PETTY_CASH, CREDIT_CARD_CLEARING → BANK). It takes the name and `COALESCE(currency, 'USD')` from the GL account, `ON CONFLICT (gl_account_id) DO NOTHING RETURNING id`. Answer the count.
  - **`cashPosition`:** [SCALE] 1. `balance_money` = Σ(`money_debit − money_credit`) and `balance_base` = Σ(`base_debit − base_credit`), `COALESCE` 0, printed at 2 places. Order by name, then id.
  - **Routes:**
    - `POST /adopt-seeded`.
    - `GET /accounts`: by name, then id.
    - `POST /accounts`: body `{name, account_type, currency = 'USD', bank_name?, account_number?}`; `parseChoice` the type, then the currency (S10).
    - `GET /cash-position`.
  - Register `bankRoutes` at `/api/accounting/bank` in `src/app.ts`.
  - `holdRowLock`'s union gains `bank_accounts`, `reconciliations`, `vendor_bills`, `bank_statement_lines` (key column `id`).
- [ ] **Step 2: Write the tests**
  - `"adopt wraps the five seeded keys: created 5, then 0; currencies {USD, LBP}; CASH_PETTY → PETTY_CASH and CREDIT_CARD_CLEARING → BANK"` (ports of `test_adopt_seeded_accounts_idempotent`, `test_adopt_wraps_petty_and_card_clearing`)
  - `"two adopts at once → 5 rows in all, both 200, no 23505"` (`race` on the advisory-free path: both fired together; the `ON CONFLICT` decides)
  - `"create Vault CASH USD → 200 with Python's keys in order; GL account 530003 ASSET MONEY DEBIT USD with no system key; one GL_ACCOUNT_CREATED {name: 'Vault', gl_code: '530003', type: 'CASH'}"` (port of `test_create_bank_account_makes_gl_account`)
  - `"a BANK account takes 512202 after the seeded 512201; PETTY_CASH shares 530000-530999"`
  - `"a code taken by a manual account is skipped: 530003 manual → Vault gets 530004"`
  - `"a full BANK band → 422 'No free BANK code in 512200-512999', nothing written"`
  - `"two creates at once take 530003 and 530004"`: with the advisory lock held by a test transaction, both wait. With the lock removed, one answers 409 `Account code 530003 already exists` (the report shows it).
  - S10: `"currency 'EUR' → 422 \"Invalid currency 'EUR'\""`, `"account_type 'SAFE' → 422 \"Invalid account_type 'SAFE'\""` (Python 500), both writing nothing
  - `"list: every account by name with last_reconciled_at null"`; `"the API path: adopt, create Vault, cash position lists Vault"` (port of `test_api_adopt_create_and_cash_position`)
  - `"cash position: active only, by name; 0.00/0.00 with no lines; after a 250.00 transfer in: '250.00'/'250.00'; an LBP account holding 9,000,000 at 89,500: '9000000.00'/'100.56'"`
  - `"cash position is one query whatever the number of accounts"` (`countQueries`, 2 and 7 accounts)
  - `"last_reconciled_at prints +00:00 in the cash position and Z in the list"` (set directly)
  - Access: 401; cashier 403 `Accounting access required`; accountant 200; NUL in `name` → 422.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/bank-accounts.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(bank): bank and cash accounts, seeded adoption and cash position (S10 currencies)"`

### Task 2: Transfers (S10)

**Files:**
- Modify: `src/core/bank.ts`, `src/routes/bank/schemas.ts`, `src/routes/bank/routes.ts`
- Test: `test/unit/core/bank.test.ts`, `test/integration/routes/bank-transfers.test.ts`

**Interfaces:**
- Consumes: `postEntry`, `systemAccountIds`, `SOURCE.TRANSFER`, `getSettings`, `fixedHalfEven`.
- Produces:
  - `usdBase(amount: string, currency: string, lbpRate: string): string`
  - `transferLines(p: { from: BankAccountRow & { glAccountId: string }; to: …; amount: string; destAmount: string; memo: string; lbpRate: string }, fxIds: Partial<Record<'FX_GAIN' | 'FX_LOSS', string>>): GlLineIn[]` (pure)
  - `postTransfer(tx: Tx, b: TransferIn, actorId: string): Promise<PostedEntry>`
  - `POST /transfers`

- [ ] **Step 1: Write the code**
  - **Route:** the body rules of Global Constraints (`dest_amount` `gt: 0`, S10).
  - **`postTransfer`**, Python's order:
    1. Read both accounts: either missing → 404 `Account not found`.
    2. Same id → 422 `Cannot transfer to the same account`.
    3. A currency other than USD or LBP on either → 422 `Account {name} is in {currency}; only USD and LBP accounts can transfer.`
    4. Currencies differ and `dest_amount` is null → 422 `dest_amount is required when the accounts' currencies differ.` (C5)
  - **The rate:** `lbpRate` = settings' `lbp_exchange_rate`, else `'89500'` when there is no settings row (Python).
  - **`transferLines`**, Python's lines:
    - DR the destination: base `usdBase(dest)`, money `dest`, its currency, fx `lbpRate` for LBP else 1, memo `transfer in: {memo}`.
    - CR the source likewise, memo `transfer out: {memo}`.
    - Residual = source base − destination base: positive → DR `FX_LOSS`; negative → CR `FX_GAIN`; in USD at 1, memo `transfer FX`. The FX account is resolved only when there is a residual (`systemAccountIds`).
  - **Posting:** `postEntry` on `entry_date`, memo `Transfer: {memo}`, `SOURCE.TRANSFER`, a `newId()` source id. **Whatever the auto-posting switch** (Python). Answer `{entry_no, id}`.
- [ ] **Step 2: Write the tests**
  - Unit (`bank.test.ts`):
    - `"usdBase: 100 USD → '100.00'; 89500 LBP at 89500 → '1.00'"` (port of `test_usd_base`)
    - `"usdBase half-even: 447.5 LBP at 89500 → '0.00'"`
    - `"usdBase refuses EUR"`
    - `"100.00 USD → 9,000,000 LBP: DR LBP 100.56 / 9000000.00 fx 89500.000000; CR USD 100.00; CR FX_GAIN 0.56"` (port of `test_transfer_cross_currency_posts_fx`, the exact lines)
    - `"same currency: two lines, no FX"`
    - `"8,950,000 LBP → 100.00 USD: no FX"`
  - Integration (`accountingHarness`, a period for December 2026):
    - `"500.00 Cash → Vault: one TRANSFER entry, balanced, memo 'Transfer: move'"` (port of `test_transfer_same_currency_balances`)
    - `"card clearing → bank 100.00: exactly one TRANSFER entry"` (port of `test_card_clearing_settles_to_bank_via_transfer`)
    - `"auto-posting off: the transfer still posts"` (Python)
    - `"the same account → 422 'Cannot transfer to the same account'"` (port); `"an unknown account → 404 'Account not found'"`
    - S10: `"dest_amount -5 → 422 greater_than at ['body','dest_amount']"`; `"dest_amount 0 → 422"`; `"USD → LBP without dest_amount → 422, no entry"` (C5); `"a legacy EUR account (inserted directly) → 422 naming it"`
    - `"no period for the date → 422 'No accounting period for 2027-01. Open it first.'"`; G10: `"a date in a closed fiscal year → 409 'Fiscal year 2025 is closed.'"`
    - `"a missing FX_GAIN account → 422 'GL system account FX_GAIN not seeded' only when there is a residual"`
    - `"verifyGlChain and verifyInventoryChain stay ok"`
    - Access: 401, 403 (cashier), NUL in `memo` → 422.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/bank.test.ts test/integration/routes/bank-transfers.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(bank): transfers with realized FX; positive received amount and USD/LBP only (S10)"`

### Task 3: Vendor bills: expense accounts, create, list (S2, G5)

**Files:**
- Create: `src/core/expenses.ts`, `src/routes/expenses/schemas.ts`, `src/routes/expenses/routes.ts`
- Modify: `src/core/gl-postings.ts`, `src/app.ts`
- Test: `test/unit/core/expense-gl.test.ts`, `test/integration/routes/bills.test.ts`

**Interfaces:**
- Consumes: `settlementLegs`, `TenderKey`, `postOnDocumentDate`, `COLUMN_MAX`, `positive`, `nextDocNo`, `getSettings`, `fixedHalfEven`, `parseChoice`, `TENDER_KEYS`.
- Produces:
  - **`VendorBillDoc`:** `{ id: string; billDate: string; vendorName: string; memo: string; currency: string; fxRate: string; lines: { accountId: string; amount: string; description: string }[]; vatAmount: string; total: string; baseTotal: string; paidFrom: TenderKey | null; tenderCurrency: string; tenderFxRate: string }`
  - **`vendorBillLines(d: VendorBillDoc, ids: Record<string, string>): GlLineIn[]`** (pure)
  - **`postVendorBill(tx: Tx, d: VendorBillDoc, actorId: string): Promise<PostedEntry | null>`**
  - **Core:**
    - `BillIn` (the parsed body)
    - `listExpenseAccounts(q)`
    - `createBill(tx: Tx, b: BillIn, actorId: string): Promise<BillRow>`
    - `listBills(q, vendorName: string | null)`
  - **Routes:** `expenseRoutes` at `/api/accounting/expenses`: `GET /expense-accounts`, `POST /bills`, `GET /bills` (no bill PDF route: Adjustment 13)

- [ ] **Step 1: Write the code**
  - **`createBill`**, Python's order with Node's checks where they fall:
    1. **The rate:** USD → given null or 1, else 422 `fx_rate must be 1 for a USD bill.`; `'1.000000'`. LBP → `fixedHalfEven(given ?? settings.lbpExchangeRate ?? '1', 6)`.
    2. **The line accounts** in one query ([SCALE] 5), then per line in order:
       - by `expense_account_id` when truthy, else by `expense_system_key`
       - missing (also when both are null) → 422 `Expense account not found`
       - not EXPENSE → 422 `Account {code} is not an EXPENSE account`
    3. **The tax code**, when given: missing → 422 `Tax code not found`.
    4. **`supplier_id`**, when given: missing → 422 `Supplier not found`.
    5. **The amounts** (Global Constraints, Rounding). Then the fits: `subtotal`, `total`, `base_total` above `COLUMN_MAX` → 422 `Bill is too large: …`.
    6. **Paid now:** read the paying GL account by system key → 422 `GL account {key} not seeded`. `tenderCurrency` = its currency ?? `'USD'`. `tenderFxRate` = the bill's rate when the currencies match, else the settings' LBP rate.
    7. **Post:** `postVendorBill` (auto-posting on only).
    8. **Number and rows:** `nextDocNo(tx, 'BILL', bill_date)`. Insert the bill: `amount_paid` = total and status PAID when paid now, else 0 and OPEN; `payment_system_key`, `gl_entry_id`, `memo`, `fx_rate`, `tax_code_id`, `subtotal`, `vat_amount`, `total`. Then the lines in one insert.
  - **`vendorBillLines`** (S2, G5), Python's order:
    - **The expense debits:** each in the bill's currency and rate, memo `description || 'expense'`. Base = `fixedHalfEven(amount ÷ rate, 2)`, except the largest line (first among equals), whose base is `baseTotal − Σ other line bases − VAT base` (G5). A plug below 0 is refused by Phase 6's engine (422); only a many-line bill worth under a dollar can reach it.
    - **The VAT debit:** DR `VAT_RECEIVABLE`, base `fixedHalfEven(vat ÷ rate, 2)`, money VAT, memo `input VAT`, only when VAT > 0. VAT keeps its own rounding because the return reads it.
    - **The credit:**
      - **On credit:** CR `VENDOR_AP` base `baseTotal`, money `total`, memo `vendor AP`.
      - **Paid now:** call `settlementLegs({kind: 'payment', recordedCurrency: currency, allocations: [{currency, fxRate, amount: total}], controlKey: 'VENDOR_AP', cashKey: paidFrom, tenderCurrency, tenderFxRate})`.
        - Drop its `VENDOR_AP` control leg. It debits `VENDOR_AP` by `baseTotal`, the exact amount the on-credit line would have credited.
        - Keep the cash leg, with memo `paid` (Python's), and any FX leg.
        - The helper's `assertTender` refuses an LBP bill paid from USD cash (open point 4 (a)).
  - **`postVendorBill`:** `postOnDocumentDate` (`SOURCE.VENDOR_BILL`, the bill id, `billDate`, memo `Vendor bill {vendorName} {memo}`). The keys come from the plan's lines: `VENDOR_AP` or the cash key, `VAT_RECEIVABLE` when VAT > 0, and the FX key when there is one. The expense accounts are passed as ids.
  - **Routes:**
    - `GET /expense-accounts`: active EXPENSE accounts by code.
    - `POST /bills`: route `parseChoice` of `currency`, then of `payment_system_key` when not null (S2). One transaction.
    - `GET /bills`: `vendor_name` `''` means all, exact match; order `bill_date DESC, bill_no DESC`.
  - Register `expenseRoutes` at `/api/accounting/expenses`.
- [ ] **Step 2: Write the tests**
  - Unit (`expense-gl.test.ts`), exact strings:
    - `"on credit: RENT 1500.00 → DR RENT 1500.00 'June rent'; CR VENDOR_AP 1500.00 'vendor AP'"` (port of `test_bill_on_credit_posts_vendor_ap`)
    - `"paid now USD 40.00 from CASH → DR OFFICE 40.00; CR CASH 40.00 'paid'"` (port of `test_bill_paid_now_credits_cash`)
    - `"STANDARD 11% on 1000.00 → DR RENT 1000.00, DR VAT_RECEIVABLE 110.00 'input VAT', CR VENDOR_AP 1110.00"` (port of `test_vendor_bill_with_standard_vat_splits_input_vat`)
    - G5: `"three 10,000 LBP lines at 89500 → bases 0.12, 0.11, 0.11; VENDOR_AP 0.34 base / 30000.00 money; balanced"` (Python: 422 unbalanced)
    - G5: `"the largest line takes the cent: 10,000 and 20,000 and 10,000 → the second"`
    - G5: `"VAT keeps its own rounding: 100,000 + 200,000 LBP at 11% → VAT base 0.37"`
    - S2: `"8,950,000 LBP at 89500 paid from CASH_LBP → CR CASH_LBP base 100.00, money 8950000.00, LBP, fx 89500.000000; no FX line"`
    - S2: `"a USD 100.00 bill paid from CASH_LBP at 89500 → CR CASH_LBP money 8950000.00 base 100.00, no FX"`
    - S2: `"an LBP bill paid from CASH (USD) → 422 'cannot settle a LBP document with USD cash; use a LBP cash account'"`
  - Integration (`bills.test.ts`, `accountingHarness`, a December 2026 period):
    - `"POST /bills on credit → {id, bill_no 'BILL-20261201-001', total '1500.00', status 'OPEN'}; one VENDOR_BILL entry with source id = the bill id, dated 2026-12-01, memo 'Vendor bill Landlord rent'"`
    - `"paid now → PAID with amount_paid = total"`; `"auto-posting off → no entry, gl_entry_id null, still PAID"`
    - `"no tax code → vat_amount '0.00', subtotal = total '40.00'"` (port of `test_vendor_bill_no_tax_code_unchanged`)
    - `"the API port: bill 1500 → verify {gl '1500.00', matches true}"` (port of `test_expenses_api_bill_and_verify`; needs Task 4's verify, else read the sums directly)
    - S2:
      - `"payment_system_key 'SALES_REVENUE' → 422 \"Invalid payment_system_key 'SALES_REVENUE'\", nothing written"`
      - `"an LBP bill paid from CASH with auto-posting on → 422 naming an LBP cash account; no bill, no entry, no BILL number used"`
      - `"the same with auto-posting off → 200 PAID"` (Phase 9 parity)
    - G5: `"POST a three-line LBP bill → 200 and a balanced entry"`
    - `it.each` of the refusals with their exact texts, nothing written:
      - an unknown expense account; both account fields null
      - an ASSET account (`Account 900001 is not an EXPENSE account`)
      - an unknown tax code; an unknown supplier
      - `lines: []` (Pydantic `too_short`); amount `0` (`greater_than`); amount `1.005` (`decimal_max_places`)
      - currency `EUR`; a USD bill with `fx_rate` 2; a `vendor_name` of 256 characters; a NUL in `memo`
    - `"Python's error order: an unknown account on line 1 and an unknown tax code → the account text"`
    - `"lines resolve in one query whatever their number"` (`countQueries`, 1 and 5 lines)
    - `"a missing period → 422, nothing written"`; G10: `"a closed fiscal year → 409"`
    - `"list: newest bill_date first, bill_no breaks ties; ?vendor_name=Landlord is exact"`
    - Access on the three routes: 401, 403 (cashier); NUL in `?vendor_name` → 422.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/expense-gl.test.ts test/integration/routes/bills.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(expenses): vendor bills paid now in the right currency (S2), multi-line LBP bills balance (G5)"`

### Task 4: Vendor payments and the AP check (S1, vendor side)

**Files:**
- Modify: `src/core/expenses.ts`, `src/core/gl-postings.ts`, `src/routes/expenses/schemas.ts`, `src/routes/expenses/routes.ts`
- Test: `test/integration/routes/vendor-payments.test.ts`, `test/unit/core/expense-gl.test.ts`

**Interfaces:**
- Consumes: `checkAllocations`, `fifoAllocate`, `applyPayment`, `OpenDoc`, `assertTender`, `settlementLegs`, `arReceiptLines`, `postOnDocumentDate`, `nextDocNo`.
- Produces:
  - **`VendorPaymentDoc`:** `{ id: string; paymentDate: string; vendorName: string; memo: string; currency: string; fxRate: string; cashKey: TenderKey; tenderCurrency: string; applied: readonly SettleAllocation[]; unapplied: string }`
  - **`vendorPaymentLegs(d): Leg[]`** and **`postVendorPayment(tx, d, actorId): Promise<PostedEntry | null>`**
  - **`createVendorPayment(tx: Tx, b: VendorPaymentIn, actorId: string): Promise<VendorPaymentRow>`** and **`verifyVendorAp(q: DbOrTx): Promise<{ gl: string; subledger: string; matches: boolean }>`**
  - **Routes:** `POST /payments`, `GET /verify`

- [ ] **Step 1: Write the code**
  - **`createVendorPayment`**, Phase 9's `createReceipt` shape:
    1. **The cash account:** read by system key → 422 `GL account {key} not seeded`; tender = its currency ?? `'USD'`.
    2. **The rate:** `paymentRate` mirrors Phase 9's private `receiptRate`, with its own text. Both USD with a rate ≠ 1 → 422 `fx_rate must be 1 when the payment and the cash account are both in USD.` Else `fixedHalfEven(given ?? (both USD ? '1' : settings rate), 6)`.
    3. **The bills, locked in id order** ([SCALE] 12):
       - **Hand-picked:** `id = ANY(...) AND vendor_name = $vendor`, then `checkAllocations(picks, locked, {amount, currency}, 'bill', autoPost ? () => assertTender(currency, tender) : undefined)` (S1).
       - **FIFO:** `vendor_name`, `currency`, status OPEN/PARTIAL, then sorted in memory by `bill_date`, `bill_no` (code points), then `fifoAllocate`.
    4. `applyPayment` updates per pick.
    5. `postVendorPayment` (auto-posting on only).
    6. `nextDocNo(tx, 'VP', payment_date)`.
    7. Insert the payment (`fx_rate` = the rate, `unapplied_amount`, `gl_entry_id`), then the allocations in one insert.
  - **`vendorPaymentLegs`:**
    - The applied picks at each bill's own currency and rate.
    - Any unapplied rest as one more allocation, at 1 for USD else the payment's rate (Python's overpayment rule).
    - `settlementLegs({kind: 'payment', controlKey: 'VENDOR_AP', cashKey, tenderCurrency, tenderFxRate: fxRate, …})`.
    - The cash leg above `COLUMN_MAX` → 422 `Payment is too large: …`.
  - **`postVendorPayment`:** `postOnDocumentDate` (`SOURCE.VENDOR_PAYMENT`, the payment id, `paymentDate`, memo `Vendor payment {vendorName} {memo}`), lines through `arReceiptLines` (generic over legs).
  - **`verifyVendorAp`:** one snapshot of two reads ([SCALE] 8):
    - `gl`: Σ(`base_credit − base_debit`) on the `VENDOR_AP` account (joined by system key, so 0 when missing).
    - The bills: OPEN/PARTIAL `total − amount_paid`, grouped by `COALESCE(NULLIF(fx_rate, 0), 1)`.
    - The payments: `unapplied_amount`, grouped by rate and by `currency = 'USD'` (as is).
    - Divide in `Dec`, sum, `fixedHalfEven(…, 2)` once; `matches` = the two strings equal.
- [ ] **Step 2: Write the tests**
  - Unit:
    - `"the FX port: an 89,500,000 LBP bill at 89500 paid with CASH_LBP at 92000 → DR VENDOR_AP 1000.00; CR CASH_LBP 972.83 base; CR FX_GAIN 27.17"` (port of `test_ap_lbp_bill_payment_at_moved_rate_books_fx_gain`)
    - `"an overpayment of 20.00 USD adds a VENDOR_AP debit at rate 1"`
  - Integration (`accountingHarness`):
    - `"FIFO port: 100.00 and 50.00 owed to Landlord, 120.00 paid → b1 PAID, b2 PARTIAL 20.00, unapplied '0.00', verify {gl '30.00', subledger '30.00', matches true}"` (port of `test_vendor_payment_fifo_and_tieout`)
    - `"the FX port end to end: FX_GAIN 27.17, no FX_LOSS line, verify gl '0.00' matches"`
    - `"FIFO only takes the vendor's bills in the payment's currency"`
    - `"a payment with no open bills → all unapplied; verify subtracts it"`
    - `"POST answer {id, payment_no 'VP-20261210-001', unapplied_amount}"`; `"the entry's source id is the payment id"`
    - S1, `it.each`, exact texts, nothing written (no payment, no bill change, no VP number):
      - an unknown bill → `Bill not found for allocation 1.`
      - another vendor's bill → the same text
      - an LBP bill under a USD payment → the settlement text
      - a repeat → `Allocation 2 repeats an earlier bill.`
      - a VOID bill (set directly) → 409 `Bill BILL-… is void.`
      - 60.00 on 50.00 owed → 409 `Cannot apply 60.00 to bill BILL-20261205-001: only 50.00 is owed.`
      - 150.00 of allocations on a 100.00 payment → 422
      - with auto-posting on, an LBP bill hand-picked under an LBP payment from `CASH` → the tender text
    - `"a USD payment from CASH with fx_rate 2 → 422"`; `"payment_system_key 'AR' → 422 \"Invalid payment_system_key 'AR'\""`; `"amount 0 → 422 greater_than"`; `"an allocation without bill_id → 422 missing"`
    - `"verify: a USD payment from CASH_LBP leaves 20.00 unapplied → subledger −20.00, not −0.00 (Python divided by 89500)"`
    - **Races** (each fails with its lock removed, shown in the report):
      - `"two FIFO payments of 80.00 on Landlord's 100.00 + 50.00 at once → serial result: b1 PAID, b2 PAID, 10.00 unapplied in all"` (`race` on `vendor_bills`)
      - `"a FIFO payment and a hand-picked payment on bills [A, B] whose FIFO order is B, A → both 200, no 40P01"` (with A held, both wait; locking in FIFO order deadlocks)
    - Lock mode: `"a payment holds its bills FOR NO KEY UPDATE"` (held up on the GL head, `heldNoKeyUpdate(url, 'vendor_bills', id)`)
    - Access: 401, 403, NUL in `vendor_name` → 422.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/expense-gl.test.ts test/integration/routes/vendor-payments.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(expenses): vendor payments with checked allocations (S1) and the AP control check"`

### Task 5: Expense reports: by category and vendor spend (C3, C4)

**Files:**
- Modify: `src/core/expenses.ts`, `src/routes/expenses/schemas.ts`, `src/routes/expenses/routes.ts`
- Test: `test/integration/routes/expense-reports.test.ts`

**Interfaces:**
- Consumes: `readSnapshot`, `compareCodePoints`, `SOURCE.YEAR_CLOSE`.
- Produces: `expenseByCategory`, `vendorSpend` (Interfaces block); `GET /reports/by-category`, `GET /reports/vendor-spend`.

- [ ] **Step 1: Write the code**
  - **`expenseByCategory`:** one `GROUP BY` ([SCALE] 6):
    - Σ(`base_debit − base_credit`) per EXPENSE account (inactive ones included, as Python) over entries with `entry_date` between `from` and `until` and `source_type <> 'YEAR_CLOSE'` (C4).
    - `HAVING` the sum ≠ 0, `ORDER BY code COLLATE "C"`.
    - `total` = Σ, at 2 places.
  - **`vendorSpend`** (C3): `GROUP BY vendor_name, currency, fx_rate` of Σ `total` over bills with `bill_date` in range. Convert in `Dec` (USD as is, else ÷ rate), sum per vendor, `fixedHalfEven(…, 2)`, sort by `compareCodePoints`. `total` = Σ of the unrounded per-vendor sums, at 2 places.
  - **Routes:** `from` (alias) and `until`, both `dateField`, required.
- [ ] **Step 2: Write the tests**
  - `"by category port: RENT 1500.00 and UTILITIES 300.00 → accounts by code, total '1800.00'"` (port of `test_expense_by_category_and_vendor_spend`)
  - `"vendor spend port: Landlord '1500.00', Electric Co '300.00', sorted 'Electric Co' then 'Landlord'"`
  - C3: `"an 89,500,000 LBP bill at 89500 counts as '1000.00'"`
  - C4: `"after a year close dated 2025-12-31, a range holding that day still shows RENT"`
  - `"an expense netted to 0 is hidden"`
  - `"inactive expense accounts still report"`
  - `"each report is one query"` (`countQueries`)
  - `"from missing → 422 missing at ['query','from']; until '2026-02-30' → Pydantic's date text"`
  - Access: 401, 403.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/expense-reports.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(expenses): expenses by category and vendor spend in USD"`

### Task 6: Statement import and lines (S7, open point 1)

**Files:**
- Create: `src/core/bank-statements.ts`, `src/routes/bank/import.ts`
- Modify: `src/core/csv.ts`, `src/routes/products/upload.ts` (two exports), `src/routes/bank/routes.ts`, `src/app.ts`
- Test: `test/unit/core/csv-parse.test.ts`, `test/integration/routes/bank-statements.test.ts`

**Interfaces:**
- Consumes: `lockBankAccount`, `parseFailure`, `MISSING_FILE`, `isCalendarDate`, `@fastify/multipart`.
- Produces:
  - `parseCsv(text: string): string[][]` (throws `CsvError` with the row index)
  - `type StatementRow = { stmtDate: string; description: string; amount: string; reference: string | null }`
  - `readStatementCsv(bytes: Buffer): { rows: StatementRow[]; zero: number }`
  - `importStatement(tx: Tx, accountId: string, read: { rows: StatementRow[]; zero: number }): Promise<{ imported: number; skipped: number }>`
  - `bankImportRoutes` (`POST /accounts/:account_id/statement-import`) and `GET /accounts/:account_id/statement-lines`

- [ ] **Step 1: Write the code**
  - **`parseCsv`:** Python's `csv` default dialect:
    - comma separator; `"` quotes with `""` as a quote inside
    - `\r\n`, `\n` or `\r` end a row outside quotes
    - a quote inside an unquoted field is literal (Python's non-strict mode)
    - an unclosed quote at the end → `CsvError`
    - an empty physical line yields no row (`DictReader` skips it)
  - **`readStatementCsv`**, Python's order:
    1. `new TextDecoder('utf-8', { fatal: true })` drops a BOM (`utf-8-sig`); a bad byte → 422 `The statement file must be UTF-8 text.`
    2. The header: each name lower-cased and trimmed. No `date` or no `amount` → 422 `CSV must have 'date' and 'amount' columns`.
    3. **Each data row**, numbered from 2 as `DictReader` counts (skipped blank lines not counted):
       - fewer cells than the header → `Bad CSV row {i}: {n} cells where the header has {m}`
       - the trimmed date must pass `isCalendarDate` → `invalid date '{v}'`
       - the trimmed amount must match `^[+-]?(\d+(\.\d{1,2})?|\.\d{1,2})$` and fit numeric(18,2) → else `invalid amount '{v}'`; this refuses `NaN`, `Infinity`, `1e3` and `1.005`
       - description (trimmed, `''` without the column); reference (trimmed, `null` without the column)
       - a NUL in any cell → `text must not contain NUL characters`
       - Extra cells are ignored (Python).
    4. More than 5,000 data rows → 422 `A statement file can hold at most 5000 lines.`
    5. **0.00 rows are dropped and counted** in `zero` (S7).
  - **`importStatement`** (S7, open point 1 (a)), in one transaction:
    1. `lockBankAccount` → 404 `Account not found`.
    2. One grouped read of the account's existing lines in the file's date range: count per (date, amount, description, reference — null equals null).
    3. Per key, in file order, keep only the lines beyond the stored count. Two identical lines in one file stay two.
    4. One insert ([SCALE] 4). Answer `{imported, skipped: duplicates + zero}`.
  - **`bankImportRoutes`** (`src/routes/bank/import.ts`):
    - Its own scope with `@fastify/multipart` and `limits: { fileSize: 2 MiB, files: 1, fields: 10, fieldSize: 1024, parts: 11 }` (Phase 5's shape). Registered with prefix `/api/accounting/bank`.
    - Not multipart, or no `file` part → 422 `MISSING_FILE`.
    - `toBuffer()` past the limit (`FST_REQ_FILE_TOO_LARGE`) → 413 `Statement file is larger than 2 MiB.`
    - Other multipart failures → `parseFailure`.
    - Then `readStatementCsv`, then the transaction. `:account_id` is `textField`.
  - **`GET /accounts/:account_id/statement-lines`:** `ORDER BY stmt_date, id` (Python's keys).
- [ ] **Step 2: Write the tests**
  - Unit (`csv-parse.test.ts`):
    - `"quoted commas, doubled quotes, CRLF, LF and CR rows"`
    - `"a quote inside an unquoted field is literal"`
    - `"an unclosed quote throws with its row"`
    - `"blank lines are skipped and not counted"`
    - `"a BOM is dropped and 'Date ', ' AMOUNT' are found"`
    - `it.each` of the row refusals with their exact texts, including `"2026-13-01"`, `"NaN"`, `"Infinity"`, `"1e3"`, `"1.005"`, `"10000000000000000.00"`
    - `"Latin-1 bytes → 'The statement file must be UTF-8 text.'"`
    - `"0.00 rows are counted in zero, not returned"`
    - `"5001 rows → 422"`
  - Integration (`bank-statements.test.ts`):
    - `"import 250.00 and 999.00 on 2026-06-05 → {imported: 2, skipped: 0}; lines UNMATCHED with no reconciliation"` (port, first half of `test_import_and_automatch`)
    - S7, open point 1:
      - `"the same file again → {imported: 0, skipped: 2}"`
      - `"two identical 500.00 lines in one file → both imported; uploading it again skips both"`
      - `"an overlapping export (days 1-15, then 1-31) imports only the new days"`
    - `"a 0.00 line → skipped 1, nothing stored"`
    - `"an unknown account → 404 'Account not found', nothing written"`
    - `"2 MiB + 1 byte → 413 'Statement file is larger than 2 MiB.', nothing written"`
    - `"no file part → 422 missing at ['body','file']"`
    - `"a JSON body → the same 422"`
    - `"missing amount column → 422 \"CSV must have 'date' and 'amount' columns\""`
    - `"a bad row 3 → 422 'Bad CSV row 3: …', no line of the file stored"`
    - **Race:** `"the same file uploaded twice at once → one {imported: 5}, one {imported: 0, skipped: 5}"` (`race` on `bank_accounts`). Without the account lock, both import 5 (the report shows it).
    - `"statement lines: by date, Python's keys, an unknown account → {items: []}"`
    - Access: 401, 403, NUL in `:account_id` → 422, 414.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/csv-parse.test.ts test/integration/routes/bank-statements.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(bank): safe statement import: UTF-8, limits, real amounts, no doubled lines (S7)"`

### Task 7: Reconciliation (S4, S6, the unique index and the unmatch route)

**Files:**
- Create: `src/core/reconciliation.ts`
- Modify: `src/db/schema.ts`, `src/routes/bank/schemas.ts`, `src/routes/bank/routes.ts`
- Generate: the migration (`npx drizzle-kit generate --name bank_match_unique`)
- Test: `test/integration/routes/reconciliations.test.ts`

**Interfaces:**
- Consumes: `lockBankAccount`, `pgError`, `readSnapshot`, `HttpError`.
- Produces:
  - **Index:** `uq_bank_stmt_lines_matched_gl_line`.
  - **Core:**
    - `ReconciliationOut` (Python's 7 keys)
    - `startReconciliation(tx, b: { bank_account_id; statement_date; statement_balance }, actorId): Promise<ReconciliationOut>`
    - `reconciliationFigures(q: DbOrTx, rec: ReconciliationRow)`
    - `readReconciliation(q, id)`
    - `suggestMatches(q, rec)`
    - `matchLine(tx, recId, b: { statement_line_id; gl_line_id })`
    - `unmatchLine(tx, recId, b: { statement_line_id })`
    - `autoMatch(tx, recId)`
    - `completeReconciliation(tx, recId)`
  - **Routes:** `POST /reconciliations`, `GET /reconciliations/:rec_id`, `GET /reconciliations/:rec_id/suggestions`, `POST /reconciliations/:rec_id/match`, `POST /reconciliations/:rec_id/unmatch` (new), `POST /reconciliations/:rec_id/auto-match`, `POST /reconciliations/:rec_id/complete`.

- [ ] **Step 1: Write the code**
  - **The index** (S4): `uniqueIndex('uq_bank_stmt_lines_matched_gl_line').on(table.matchedGlLineId).where(sql\`matched_gl_line_id IS NOT NULL\`)` in `bankStatementLines`' extras, then generate. Node's databases hold no doubled match; the Python-era import is a carry (close-out step 9).
  - **Write prologue, shared by match, unmatch, auto-match and complete:**
    1. Read the reconciliation's `bank_account_id` (immutable) → 404 `Reconciliation not found`.
    2. `lockBankAccount`, then lock the reconciliation (`FOR NO KEY UPDATE`).
    3. Read its status.
  - **`reconciliationFigures`** ([SCALE] 2):
    - `gl_balance` = Σ(`money_debit − money_credit`) of the account's GL lines with `entry_date ≤ statement_date`.
    - `cleared_amount` = Σ amount of its MATCHED lines.
    - `matched_count`, `unmatched_count` over its lines.
    - `difference` = `statement_balance − gl_balance`. All at 2 places.
  - **`startReconciliation`:**
    1. `lockBankAccount` → 404 `Account not found`.
    2. Insert OPEN, with `statement_balance` and `started_by_user_id`.
    3. **S6:** `UPDATE bank_statement_lines SET reconciliation_id = $new WHERE bank_account_id = $a AND stmt_date ≤ $d AND (reconciliation_id IS NULL OR reconciliation_id IN (SELECT id FROM reconciliations WHERE status = 'OPEN'))`.
    4. Figures, saved on the row; answer.
  - **`readReconciliation`** (S6, writes nothing): 404 if missing. A COMPLETED one answers its stored `gl_balance`, `cleared_amount`, `difference`, plus the counts of its (frozen) lines. An OPEN one is computed live.
  - **`suggestMatches`** ([SCALE] 3):
    - **Statement lines:** the account's UNMATCHED lines, amount ≠ 0, not in a COMPLETED reconciliation, ordered by `stmt_date, id`.
    - **Candidates:** GL lines of the account's GL account with `money_debit = amount` (amount > 0) or `money_credit = −amount` (amount < 0), `|entry_date − stmt_date| ≤ 5`, and `NOT EXISTS` a statement line matched to them, ordered by `entry_date, entry_no, line id`.
    - Each statement line takes its first candidate not already taken.
    - Answer `{statement_line_id, gl_line_id, gl_date, amount}`.
  - **`matchLine`**, after the prologue, in this order:
    1. **The reconciliation:** COMPLETED → 409 `Reconciliation is completed and cannot change.`
    2. **The statement line:**
       - missing → 404 `Statement line not found`
       - on another bank account → 422 `Statement line is on another bank account.`
       - in a COMPLETED reconciliation → 409 `Statement line belongs to a completed reconciliation.`
    3. **Python's check:** already MATCHED to this GL line → no change; to another → 422 `Statement line already matched to a different GL line`.
    4. **The GL line:**
       - missing → 404 `GL line not found`
       - not on the account's GL account → 422 `GL line is not on this bank account.`
       - statement amount 0.00 → 422 `A 0.00 statement line cannot be matched.`
       - side or amount differs → 422 `GL line does not match: the statement line needs a {debit|credit} of {abs}.`
       - matched by another statement line → 409 `GL line is already matched to another statement line.`
    5. **Set** `matched_gl_line_id` and MATCHED. A 23505 on `uq_bank_stmt_lines_matched_gl_line` maps to the same 409 (`pgError`).
    6. **Figures, saved; answer.**
  - **`unmatchLine`:** the prologue; completed → 409 (as above); the line's 404 / other-account 422 / completed-reconciliation 409. Then UNMATCHED and null, a no-op when already unmatched (Python's `unmatch`). Figures saved; answer.
  - **`autoMatch`:** the prologue; completed → 409. `suggestMatches` under the locks, then each through `matchLine`'s write. Figures; answer `{…figures, matched}`.
  - **`completeReconciliation`** (S6, owner decision 2):
    1. The prologue; COMPLETED → 409 `Reconciliation is already completed.`
    2. Figures. A difference other than `0.00` → 422 `Cannot complete: the difference is {d}. It must be 0.00.`, nothing written.
    3. Else save the figures, COMPLETED, `completed_at = now()`, and the account's `last_reconciled_at = now()`. Answer `{id, status}`.
  - **Routes:** body rules of Global Constraints. `GET /reconciliations/:rec_id` and `/suggestions` run in `readSnapshot`. Every write runs in one transaction.
- [ ] **Step 2: Write the tests**
  - **Ports:**
    - `"auto-match port: a 250.00 transfer in on 2026-06-04; lines 250.00 and 999.00 on 06-05 → one suggestion; matching it sets MATCHED; matching again changes nothing; the same line to another GL line → 422 'Statement line already matched to a different GL line'"` (port of `test_import_and_automatch`)
    - `"compute and complete port: statement 250.00 on 06-30 → gl 250.00, difference 0.00; after the match cleared 250.00; complete → COMPLETED and last_reconciled_at set"` (port of `test_reconciliation_compute_and_complete`)
  - **S4:**
    - `"two 500.00 lines and one 500.00 deposit: match line 1 → 200; line 2 to the same GL line → 409 'GL line is already matched to another statement line.'"`
    - `"a GL line of another account → 422 'GL line is not on this bank account.'"`
    - `"a 250.00 deposit line against a 250.00 credit → 422 '… needs a debit of 250.00.'"`
    - `"240.00 against 250.00 → 422"`
    - `"a 0.00 line (inserted directly) → 422"`
    - `"unmatch then match line 2 → 200, cleared stays 500.00"`
    - `"unmatching an unmatched line changes nothing"`
    - `"the index: setting one matched_gl_line_id on two lines → 23505 uq_bank_stmt_lines_matched_gl_line; NULLs are not counted"`
    - `"two matches of one GL line to two lines at once → one 200, one 409"` (`race` on `bank_accounts`). With the account lock removed, the index still answers 409 through the 23505 mapping (the report shows both).
  - **S6:**
    - `"completing with −5.00 left → 422 'Cannot complete: the difference is -5.00. It must be 0.00.', still OPEN, last_reconciled_at null"`
    - `"after booking the 5.00 fee → COMPLETED"`
    - `"a second complete → 409 'Reconciliation is already completed.'"`
    - `"a new reconciliation for the same date takes none of the completed one's lines (matched_count 0)"`
    - `"GET of the completed one returns its stored figures after a later transfer changes the books"`
    - `"GET writes nothing"`: the row's figures are unchanged after a GET of an OPEN reconciliation that would compute differently.
    - `"match, unmatch and auto-match on a completed reconciliation → 409, nothing written"`
    - `"a line of a completed reconciliation, matched through an open one → 409 'Statement line belongs to a completed reconciliation.'"`
    - `"suggestions leave out unmatched lines of a completed reconciliation"`
    - `"complete and match at once"` (`queued` on `reconciliations`, both orders): complete first → the match answers 409; match first → complete sees its figures.
    - `"start a new reconciliation while the old one completes"` (`queued` on `bank_accounts`, both orders): the completed reconciliation keeps all its lines.
  - **The rest:**
    - `"suggestions: within ±5 days only; one GL line is never suggested twice; ordered by statement date"`
    - `"unknown reconciliation, statement line or GL line → 404"` (Python 500)
    - `"start on an unknown account → 404 'Account not found'"`
    - `"statement_balance 1.005 → 422"`
    - `"figures are a fixed number of queries whatever the number of lines"` (`countQueries`, 2 and 40 lines)
    - Lock modes: with the statement line held by a test transaction, a match waits after its locks; `heldNoKeyUpdate` on its bank account and its reconciliation.
    - Access: 401, 403 on all seven routes; NUL in `:rec_id` → 422; 414.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/reconciliations.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(bank): reconciliation with one match per ledger line, unmatch, and sign-off that sticks (S4, S6)"`

### Task 8: The VAT return (G8, open point 2)

**Files:**
- Create: `src/core/vat.ts`
- Modify: `src/routes/tax/routes.ts`
- Test: `test/unit/core/vat.test.ts`, `test/integration/routes/vat-return.test.ts`

**Interfaces:**
- Consumes: `systemAccountIds`, `TENDER_KEYS`, `readSnapshot`, `requiredQueryInt`.
- Produces: `quarterRange`, `vatReturn`, `VatReturnOut` (Interfaces block); `GET /vat-return`.

- [ ] **Step 1: Write the code**
  - **`quarterRange`:** from the 1st of month `3q − 2` to the last day of month `3q` (leap years included).
  - **`vatReturn`:**
    1. `systemAccountIds(q, ['VAT_PAYABLE', 'VAT_RECEIVABLE'])`; missing → Phase 6's 422.
    2. **One query** ([SCALE] 7) of the VAT accounts' lines in the quarter. It keeps a line only when its entry `EXISTS` a line on an account outside the **settlement set**: VAT_PAYABLE, VAT_RECEIVABLE, FX_GAIN, FX_LOSS, the `TENDER_KEYS` accounts and every `bank_accounts.gl_account_id` (G8, open point 2 (a)). Ordered `entry_date, entry_no COLLATE "C"`.
    3. **Amounts:** `VAT_PAYABLE`: `base_credit − base_debit`, kind `output`; `VAT_RECEIVABLE`: `base_debit − base_credit`, kind `input`. Each `vat` at 2 places; the totals summed and then rounded.
    4. **Net and split:** net = output − input; direction `PAYABLE` (> 0), `REFUNDABLE` (< 0), `NIL`. `cash_split` when net > 0 (Contract).
  - **Route:** `GET /vat-return` (`requireAccounting`):
    - `year`, `quarter` (`requiredQueryInt`), `format` (`textField`, default `''`).
    - First `const data = await readSnapshot(db, (tx) => vatReturn(tx, year, quarter))` (Python builds the return before it looks at `format`, so an unseeded VAT account is 422 whatever the format).
    - Then `format === 'xlsx'` → 501 `Excel export is not available yet.` (Phase 13 replaces this line).
    - Else answer `data`.
- [ ] **Step 2: Write the tests**
  - Unit (`vat.test.ts`):
    - `"quarterRange(2026, 1..4) and (2024, 1) ends 2024-03-31"`
    - `"direction and split: net 90.00 → PAYABLE, 67.50 / 22.50"`
    - `"net 0.02 → 0.02 / 0.00, each rounded on its own"`
    - `"net −5.00 → REFUNDABLE, cash_split null"`
  - Integration (`accountingHarness`):
    - `"the return port: input 110.00 from a STANDARD bill on 1000.00 in June; output 200.00 from a manual entry DR CASH 200 / CR VAT_PAYABLE 200 / … → Q2 output '200.00', input '110.00', net '90.00' PAYABLE, 67.50 / 22.50; Q1 all '0.00', NIL"`. Port of `test_vat_return_nets_output_minus_input`, with one change: the manual "sale" carries a 1.00 revenue line (DR CASH 201.00 / CR SALES_REVENUE 1.00 / CR VAT_PAYABLE 200.00), so it is not a settlement (C2).
    - `"the API port: seed codes, a STANDARD bill on 1000.00 → input '110.00', REFUNDABLE"` (port of `test_tax_api_seed_bill_and_return`)
    - **G8:**
      - `"output 110.00 from an AR invoice, input 55.00 from a bill, then a 20.00 VAT payment DR VAT_PAYABLE / CR BANK in the same quarter → output '110.00', net '55.00', 41.25 / 13.75; no transaction row for the payment"`
      - `"an offset entry DR VAT_PAYABLE 55 / CR VAT_RECEIVABLE 55 is left out"`
      - `"a refund received DR BANK / CR VAT_RECEIVABLE is left out"`
      - `"reversing the VAT payment changes nothing"`
      - `"a VAT payment from a bank account created in Task 1 (no system key) is left out"`
      - `"a VAT payment with an FX line is left out"`
    - `"a sale's VAT counts even though the sale has a cash line"` (`postSale` with VAT)
    - `"transactions carry entry_no, date, source_type, kind, vat, by date then entry_no"`
    - `"one query for the lines"` (`countQueries`)
    - `"format=xlsx → 501"`; `"quarter 5 → 422 less_than_equal"`; `"year missing → 422 missing at ['query','year']"`; `"year 0 → 422"` (Python 500)
    - `"VAT accounts not seeded → 422 'GL system account VAT_PAYABLE not seeded'"`
    - Access: 401, 403.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/vat.test.ts test/integration/routes/vat-return.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(tax): quarterly VAT return that leaves out VAT payments and offsets (G8)"`

### Task 9: Frontend: pay an LBP bill from LBP cash; the PDF button shows the refusal

**Files** (`jewelry_frontend`, branch `node-backend`):
- Modify: `src/app/admin/accounting/expenses/page.tsx`, `src/i18n/en.ts`, `src/i18n/ar.ts`
- Test: `src/app/admin/accounting/expenses/page.test.tsx`

**Interfaces:**
- Consumes: `POST /api/accounting/expenses/bills` with `payment_system_key: 'CASH_LBP'` (Task 3); `GET …/bills/:id/pdf` (Phase 14's route; a 404 until then, Adjustment 13).
- Produces: none.

- [ ] **Step 1: Write the code**
  - **The paid-now select:** add `<option value="CASH_LBP">{a.paidCashLbp}</option>` after "Paid — Cash".
  - **Labels:** `paidCashLbp: string` in the type; `"Paid — Cash (LBP)"` in `en.ts`, `"مدفوع — نقداً (ليرة)"` in `ar.ts`.
  - **The PDF button:** calls an `async billPdf(b)` that awaits `downloadFile` in `try`. A failure goes to the page's error line through `errorMessage(e, t.errors.actionFailed)`, as d9fee3e did for the receivables statement.
- [ ] **Step 2: Write the tests**
  - `"choosing 'Paid — Cash (LBP)' sends payment_system_key 'CASH_LBP'"`
  - `"the bill PDF button shows the server's refusal instead of failing silently"` (a mocked refusal with a `detail`; the route arrives in Phase 14)
- [ ] **Step 3: Run:** `npm run lint && npx tsc --noEmit && npx vitest run src/app/admin/accounting/expenses/page.test.tsx`. Lint stays within its warning limit (zero new warnings).
- [ ] **Step 4: Commit** (on `node-backend`): `git commit -m "feat(expenses): pay a bill from LBP cash; show the bill PDF refusal"`

### Task 10: Phase-12 recording and replay

**Files:**
- Create: `test/contract/phase-12/requests.json`, `test/contract/phase-12/expenses-bank.contract.test.ts`
- Generate: `test/contract/phase-12/recording.json`
- Modify: `tools/record/upload-fixtures.ts`, `tools/ref/README.md`

**Interfaces:**
- Consumes: `replayRecording`, `PlannedDifferences`, `nullInputs`, `node422`, `seedReferenceUsers`, `runSqlFile`, `expectPinned`, `ContractUpload`, `capture`/`fillPath`, `createTestDatabase`, `seedDatabase`, `buildApp`.
- Produces: the recording.

- [ ] **Step 1: The CSV fixtures** (`UploadFixture` gains these names; each is sent as `text/csv`, `statement.csv`):

  | Fixture | Bytes |
  |---|---|
  | `stmt-bank` | UTF-8 BOM, then `Date,Description,Amount,Reference` and five rows: `2026-12-03,card settlement,100.00,C1`; `2026-12-05,deposit,250.00,D1`; `2026-12-12,Electric Co,-100.00,E1`; `2026-12-20,VAT,-20.00,V1`; `2026-12-28,bank fee,-5.00,F1` |
  | `stmt-vault-twins` | `date,description,amount,reference`, then `2026-12-15,cash deposit,500.00,T1` twice |
  | `stmt-no-amount` | `date,description` / `2026-12-07,x` |
  | `stmt-bad-date` | `date,amount` / `2026-13-01,1.00` |
  | `stmt-latin1` | `date,description,amount` / `2026-12-07,caf` + byte 0xE9 + `,1.00` |
  | `stmt-nan` | `date,amount` / `2026-12-07,NaN` |
  | `stmt-zero` | `date,amount` / `2026-12-07,0.00` |

- [ ] **Step 2: Write `requests.json`**, in this order.
  - **Seeds:** `reset-ref.sql`, then `seed-accounting.sql`. These give the accountant, open periods 2025-12, 2026-11 and 2026-12, the CUSTOM5 tax code, and the `ref_acct_*` accounts; settings have an LBP rate of 89,500 and auto-posting off. No new seed file.
  - **Amounts and dates** are fixed in every body. Created ids are captured.
  - **A, access:** `bank-without-session` (401), `login-cashier`, `bank-as-cashier`, `expenses-as-cashier`, `vat-as-cashier` (403 `Accounting access required`), `login-admin`.
  - **B, setup:**
    - `seed-coa` (`POST /api/accounting/seed-coa`), `tax-seed-codes`
    - `tax-codes` (capture `std` = `items.2.id`; codes sorted CUSTOM5, EXEMPT, STANDARD, ZERO)
    - `settings-auto-post-on` (`PATCH /api/settings`, as phase-09)
  - **C, bank accounts:**
    - `bank-adopt` (`{created: 5}`), `bank-adopt-again` (`{created: 0}`)
    - `bank-create-vault` (CASH USD "Vault"; capture `vault`), `bank-create-lbp-bank` (BANK LBP "LBP Bank")
    - `bank-accounts`: by name: Bank, Cash (LBP), Cash (USD), Credit Cards (clearing), LBP Bank, Petty Cash, Vault. Capture `bank` = `items.0.id`, `bankGl` = `items.0.gl_account_id`, `cashLbp` = `items.1.id`, `cashUsd` = `items.2.id`, `clearing` = `items.3.id`.
    - `bank-create-bad-type` (`account_type` SAFE), `cash-position-start`
  - **D, transfers:**
    - `transfer-card-to-bank` (clearing → bank 100.00, 2026-12-03)
    - `transfer-cash-to-bank` (cashUsd → bank 250.00, 2026-12-04)
    - `transfer-usd-to-lbp` (cashUsd → cashLbp 100.00, dest 9000000.00, 2026-12-05)
    - `transfer-cash-to-vault` (cashUsd → vault 500.00, 2026-12-14)
    - Refusals: `transfer-same-account`, `transfer-unknown-account`, `transfer-amount-zero`
    - `cash-position-after-transfers`
  - **E, bills:**
    - `expense-accounts`
    - `bill-on-credit` (Landlord, 2026-12-01, `RENT_EXPENSE` 1500.00, memo `rent`; capture `bill1`)
    - `bill-paid-cash` (Corner Shop, 2026-12-02, `OFFICE_EXPENSE` 40.00, CASH)
    - `bill-standard-vat` (Electric Co, 2026-12-03, `UTILITIES_EXPENSE` 500.00, tax `{std}`; capture `bill3`)
    - `bill-lbp-credit` (LBP Landlord, 2026-12-04, `RENT_EXPENSE` 89500000.00, LBP, rate 89500)
    - `bill-second-landlord` (Landlord, 2026-12-05, `RENT_EXPENSE` 50.00)
    - Refusals: `bill-unknown-account`, `bill-not-expense` (`ref_acct_till`), `bill-unknown-tax-code`, `bill-no-lines`, `bill-amount-zero`, `bill-supplier-unknown`
    - Reads: `bills-list`, `bills-landlord` (no bill PDF step: Phase 14 records them, Adjustment 13)
  - **F, payments:**
    - `payment-fifo` (Landlord, 2026-12-10, 1520.00, CASH)
    - `payment-lbp` (LBP Landlord, 2026-12-11, 89500000.00 LBP, CASH_LBP, rate 92000)
    - `payment-hand-picked` (Electric Co, 2026-12-12, 100.00, BANK, `[{bill_id: {bill3}, amount: 100.00}]`)
    - `payment-amount-zero`, `expenses-verify`
  - **G, VAT, reports and reconciliation, still the same state on both sides:**
    - **VAT:**
      - `ar-customer` (USD "VAT Customer"; capture `cust`), `ar-invoice-vat` (2026-11-10, `vat_percent` 11, one line 1000.00)
      - `accounts` (`GET /api/accounting/accounts`; capture `vatPayable` = `items.26.id` (code 442701) and `bankCharges` = `items.60.id` (code 673900). Check both codes in the recorded step.)
      - `journal-vat-payment` (2026-12-20: DR `{vatPayable}` 20.00 / CR `{bankGl}` 20.00, memo "VAT payment Q3")
      - `vat-return-q4`, `vat-return-q3`, `vat-return-quarter-5`, `vat-return-missing-year` (no `vat-return-xlsx`: an Excel answer is binary until Phase 13's recorder reads it as cells, Adjustment 13)
    - **Reports:** `expenses-by-category` (2026-12-01 to 2026-12-31), `expenses-by-category-missing-from`, `expenses-vendor-spend`, `expenses-verify-after`
    - **Statements:**
      - `stmt-import` (`{bank}`, `stmt-bank`)
      - `stmt-import-no-amount`, `stmt-import-bad-date`, `stmt-import-latin1`, `stmt-import-unknown-account`
      - `stmt-lines` (capture `slFee` = `items.4.id`)
      - `stmt-import-vault` (`{vault}`, `stmt-vault-twins`), `vault-stmt-lines` (capture `twin2` = `items.1.id`)
    - **Reconciliation 1:**
      - `rec-start` (`{bank}`, 2026-12-31, 225.00; capture `rec1` = `reconciliation_id`), `rec-get` (difference −5.00)
      - `rec-suggestions` (four; capture `sl1`, `gl1` from `suggestions.0`)
      - `rec-match` (`{sl1}`, `{gl1}`), `rec-match-again`, `rec-auto-match` (`matched: 3`)
      - `rec-unknown`, `rec-match-unknown-line`
      - `journal-bank-fee` (2026-12-28: DR `{bankCharges}` 5.00 / CR `{bankGl}` 5.00)
      - `rec-auto-match-fee` (`matched: 1`), `rec-get-zero` (difference 0.00), `rec-complete`, `rec1-unmatch` (`{sl1}`), `bank-accounts-reconciled`
    - **Reconciliation 3:** `rec3-start` (`{vault}`, 2026-12-31, 1000.00; capture `rec3`), `rec3-suggestions` (one; capture `vaultGl`), `rec3-auto-match`
  - **H, state changes differ:**
    - Reconciliation: `rec-complete-again`, `rec2-start` (`{bank}`, 2026-12-31, 225.00), `rec1-get-after`, `rec3-match-twin` (`{twin2}` to `{vaultGl}`), `rec3-match-wrong-account` (`{twin2}` to `{gl1}`)
    - Statement uploads: `stmt-import-again`, `stmt-import-nan`, `stmt-import-zero`
    - Transfers: `transfer-negative-dest`, `transfer-cross-no-dest` (cashUsd → cashLbp 100.00), `bank-create-eur`
    - Bills: `bill-lbp-paid-cash` (8,950,000 LBP, CASH), `bill-lbp-three-lines`, `bill-usd-rate-2`, `bill-eur`, `bill-paid-from-revenue` (`SALES_REVENUE`)
    - Payments: `payment-other-vendor-bill` (Landlord paying `{bill3}`), `payment-over-owed` (Landlord, 60.00 on `{bill1}`, which `payment-fifo` paid in full), `payment-key-revenue` (`SALES_REVENUE`)
- [ ] **Step 3: Write `expenses-bank.contract.test.ts`**
  - **The replay** loads `seed-accounting.sql` with `runSqlFile`, after `seedReferenceUsers`. It masks `BILL-\d{8}-`, `VP-\d{8}-` and Python's `JE-` numbers only if they differ in form (check on the first run; Phase 10's `mask` hook).
  - **`planned`**, exactly these (drop a row if the recording already shows Node's answer):

    | Step | Finding | Node's answer |
    |---|---|---|
    | `bank-create-bad-type` | 500 → 422 | 422 `Invalid account_type 'SAFE'` |
    | `bill-supplier-unknown` | 500 → 422 | 422 `Supplier not found` |
    | `vat-return-q4` | G8 | output `110.00`, net `55.00`, cash_split 41.25 / 13.75; the `journal-vat-payment` transaction row absent |
    | `expenses-vendor-spend` | C3 | LBP Landlord `1000.00`; `total` in USD |
    | `stmt-import`, `stmt-import-vault` | open point 1 | `{imported: n, skipped: 0}` |
    | `stmt-import-bad-date` | Node's reason | `Bad CSV row 2: invalid date '2026-13-01'` |
    | `stmt-import-latin1` | S7 | 422 `The statement file must be UTF-8 text.` (Python 500) |
    | `stmt-import-unknown-account` | S7 | 404 `Account not found` (Python 500) |
    | `rec-unknown`, `rec-match-unknown-line` | 500 → 404 | 404 `Reconciliation not found` / `Statement line not found` |
    | `rec1-unmatch` | S4, S6 | 409 `Reconciliation is completed and cannot change.` (Python 404 Not Found: no route) |
    | `rec-complete-again` | S6 | 409 `Reconciliation is already completed.` |
    | `rec2-start` | S6 | `matched_count 0`, `unmatched_count 0`, cleared `0.00` (Python took rec1's five lines) |
    | `rec1-get-after` | S6 | rec1's stored figures, `matched_count 5` (Python recomputed: 0) |
    | `rec3-match-twin` | S4 | 409 `GL line is already matched to another statement line.` |
    | `rec3-match-wrong-account` | S4 | 422 `GL line is not on this bank account.` |
    | `stmt-import-again` | S7 | `{imported: 0, skipped: 5}` |
    | `stmt-import-nan` | S7 | 422 `Bad CSV row 2: invalid amount 'NaN'` |
    | `stmt-import-zero` | S7 | `{imported: 0, skipped: 1}` |
    | `transfer-negative-dest` | S10 | 422 `greater_than` at `['body','dest_amount']` |
    | `transfer-cross-no-dest` | C5 | 422 `dest_amount is required when the accounts' currencies differ.` |
    | `bank-create-eur` | S10 | 422 `Invalid currency 'EUR'` |
    | `bill-lbp-paid-cash` | S2 | 422 `cannot settle a LBP document with USD cash; use a LBP cash account` |
    | `bill-lbp-three-lines` | G5 | 200 `{…, total '30000.00', status 'OPEN'}` (Python 422 unbalanced) |
    | `bill-usd-rate-2` | rates | 422 `fx_rate must be 1 for a USD bill.` |
    | `bill-eur` | strict input | 422 `Invalid currency 'EUR'` |
    | `bill-paid-from-revenue`, `payment-key-revenue` | S2 | 422 `Invalid payment_system_key 'SALES_REVENUE'` |
    | `payment-other-vendor-bill` | S1 | 422 `Bill not found for allocation 1.` |
    | `payment-over-owed` | S1 | 409 `Cannot apply 60.00 to bill BILL-20261201-001: only 0.00 is owed.` |

  - **`NOT_IN_THE_RECORDING`**, each with an existing `pinnedBy`:

    | Difference | Pinned by |
    |---|---|
    | Bank codes under a race, a full band, adopt twice at once, cash-position query count and instant forms | `test/integration/routes/bank-accounts.test.ts` |
    | Transfer lines and FX, the LBP leg's rate, G10, posting with auto-posting off | `test/unit/core/bank.test.ts`, `test/integration/routes/bank-transfers.test.ts` |
    | G5 plug rules, S2 conversions (USD bill from LBP cash), auto-posting off parity, the bill's one-query accounts, column limits | `test/unit/core/expense-gl.test.ts`, `test/integration/routes/bills.test.ts` |
    | S1 texts, FX gain 27.17, verify's USD-as-is rule, payment races and lock order | `test/integration/routes/vendor-payments.test.ts` |
    | C4 year close, zero rows hidden, query counts | `test/integration/routes/expense-reports.test.ts` |
    | CSV quoting and refusals, 413, 5,000 lines, the duplicate race, overlapping exports | `test/unit/core/csv-parse.test.ts`, `test/integration/routes/bank-statements.test.ts` |
    | The S4 index, match races, complete/match and start/complete queues, GET writes nothing, lock modes | `test/integration/routes/reconciliations.test.ts` |
    | G8 offsets, refunds, reversals, custom bank accounts and FX lines; quarter edges | `test/unit/core/vat.test.ts`, `test/integration/routes/vat-return.test.ts` |
    | `format=xlsx` → 501 until Phase 13 (Python's file is recorded by Phase 13's `vat-xlsx`; Phase 13's Task 6 replaces this row and its test) | `test/integration/routes/vat-return.test.ts` (`"format=xlsx → 501"`) |
    | Trailing slash → 404, 414, NUL in paths and queries | the route test files above |

  - **Tests:** `"every planned difference names a recorded step"`, `"every NOT_IN_THE_RECORDING entry is pinned by a file that exists"` (`expectPinned`), `"Node matches the FastAPI recording for phase 12, apart from the planned fixes"` (60 s timeout).
- [ ] **Step 4: Record**
  1. Start the feed stub and `tools/ref/run-ref.sh &` fresh, and wait for `/health`.
  2. Run `psql jewelry_ref -f tools/ref/reset-ref.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-accounting.sql && npm run record -- phase-12`.
  3. Stop uvicorn and confirm port 8000 is free. Check `grep -c eyJ test/contract/phase-12/recording.json` → 0.
  4. Check that the recording shows what this plan expects:
     - `accounts` has 442701 at index 26 and 673900 at index 60 (else fix the captures and record again)
     - `vat-return-q4` output `90.00`
     - `bill-lbp-three-lines` 422 `money dimension unbalanced…`
     - `rec2-start` `matched_count` 5
     - `stmt-import-latin1` 500
- [ ] **Step 5: Run and commit**
  - Run: `npx vitest run test/contract/phase-12 && npm run lint && npm run typecheck`, then the earlier phases' replays one file at a time (CPU rule). Expected: all pass.
  - Add Phase 12's line to `tools/ref/README.md` (seeds, captures, the auto-posting step).
  - `git commit -m "test(contract): phase-12 recording, replayed with planned differences (S1, S2, S4, S6, S7, S10, G5, G8)"`

### Task 11: Phase 12 close-out

**Files:**
- Create: `reports/phase-12.md` (generated)
- Modify: `reports/equivalent-mutants.json`, tests where mutants survive

- [ ] **Step 1: One combined whole-branch review** (opus): `superpowers:requesting-code-review` + `ponytail:ponytail-review` + the `security-audit` lens on the branch against its base, plus Task 9's frontend commit. Focus:
  - `requireAccounting` on all 22 routes
  - **The upload:** size, part and field limits; no 500 on a malformed multipart body, a 2 MiB cell, a NUL, a BOM-only file, `\r`-only rows, or a quote at the end
  - **No 500 on any body, query or path input:** huge numbers, `-0`, arrays for objects, year 0, a 256-character vendor
  - **Locks:** the order everywhere (bank account → reconciliation; bills in id order → GL head); every lock `FOR NO KEY UPDATE`; no check before its lock; the advisory key distinct from the gold override's
  - **Money:** every amount exact at 2 places; the G5 plug; S2 legs balanced; no float
  - **SQL** only through Drizzle or parameterised `sql` (the duplicate check and the VAT `EXISTS`)
- [ ] **Step 2: One fix wave.** Small fixes may go in directly; each one gets its test.
- [ ] **Step 3: ONE mutation run**, `TZ=UTC`:
  1. Copy `backend-new/reports/mutation/stryker-incremental.json` (main checkout) into this worktree's `reports/mutation/`. Clear survivors recorded for lines that no longer exist.
  2. `npm run test:coverage && TZ=UTC npm run mutation`.
  3. A local Timeout is not a kill: re-run each with `--mutate "file:L-L"`.
  4. Kill every survivor with a sharper test, or list it in `equivalent-mutants.json` with the reason. Likely candidates: the unreachable `A bill needs at least one line`, the legacy-currency transfer guard, the G5 negative plug. Never lower a target or widen an exclude.
- [ ] **Step 4: Metrics gate.** `npm run metrics -- phase-12`. Expected: exit 0, with `src/core` at 95/90/85, the rest at 85/80/70, complexity ≤ 10, and 0 tsc, ESLint or `any` errors. Commit with `git commit -m "chore: phase 12 metrics report"`.
- [ ] **Step 5: ZAP baseline** (`zap-scan`, native baseline) against `http://localhost:8001` on a throwaway local database, with real admin, accountant and cashier session cookies substituted into the headers. The app is the owner's own.
- [ ] **Step 6: `playwright-cli` click-through.**
  - **Setup:**
    - A throwaway database: `npm run db:migrate && npm run db:seed`, then `seed-accounting.sql`.
    - Node: `npx tsx src/server.ts` on :8001, with the environment passed explicitly (database URL, `JWT_SECRET`, development mode).
    - The frontend: `node-backend` on :3000 with the same `JWT_SECRET`.
  - **Steps:**
    1. **`/admin/accounting/bank`:** adopt; create a USD vault and an LBP bank; transfer USD to LBP with a received amount; the cash position updates.
    2. **`/admin/accounting/expenses`**, with auto-posting on:
       - a USD bill on credit
       - an LBP bill paid from "Cash (LBP)" (Task 9)
       - an LBP bill paid from "Cash": the error names an LBP cash account
       - the PDF button shows an error line instead of nothing (no route until Phase 14)
       - by category; the verify badge stays green
    3. **`/admin/accounting/tax`:** the VAT return for this quarter; after a manual VAT payment in **`/admin/accounting/journal`**, the return is unchanged (G8).
    4. **Reconciliation** (no screen, open point 5): import `stmt-bank` and reconcile through the API with the accountant's cookie. Complete only after the fee is booked.
    5. **`/admin/accounting/periods`:** close readiness counts unreconciled lines and open bills.
  - Take screenshots. Fix what looks wrong, with a test per fix.
- [ ] **Step 7: Chain checks on that database.** `GET /api/ledger/verify` → `intact`; `verifyInventoryChain` and `verifyGlChain` print `ok`.
- [ ] **Step 8:** `superpowers:finishing-a-development-branch`: squash merge after Phase 11, push, then `/graphify . --update` from the project root. The frontend `node-backend` branch stays unmerged until Phase 14.
- [ ] **Step 9: Carries** (controller):
  - **Add to `docs/plans/carries/phase-14-carries.md`** (Phase 14's carry table already sorts both, as rows 17 and 18):
    - **(a) The reconciliation screen,** under open point 5 (combined open point 5).
    - **(b) Python-era bank and expense data,** before the import. Each offender is listed:
      - statement lines matched twice (they break `uq_bank_stmt_lines_matched_gl_line`)
      - `NaN` or 0.00 statement lines
      - bank accounts, bills or payments in a currency other than USD/LBP
      - USD bills with a rate ≠ 1
  - **Add to `carries/accountant-revisit.md`:** open point 2's VAT-payment rule and open point 3's difference.

---

## Self-review

- **Spec coverage:**
  - **Routes:** 21 of Python's 22 routes are recorded and replayed in Task 10; the bill PDF is Phase 14's (Adjustment 13).
    - Expenses: 7 routes in Tasks 3–5.
    - Bank: 13 routes in Tasks 1, 2, 6 and 7, plus unmatch.
    - VAT return in Task 8.
  - **Fixes:**
    - S2 and G5 in Task 3; S1 (vendor side) in Task 4; S10 in Tasks 1–2; S7 in Task 6
    - S4 (index, checks, unmatch) and S6 (owner decision 2) in Task 7; G8 in Task 8
    - Each has a test name above and a planned row or a `NOT_IN_THE_RECORDING` pin.
  - **Oracles:** design §10 asks for none of this phase, so there is no oracle task. The races (imports, matches, complete/match, start/complete, payments, account codes) are in Tasks 1, 4, 6 and 7.
  - **Ported Python tests** are named in each task.
- **Types:** `VendorBillDoc`, `VendorPaymentDoc`, `StatementRow`, `ReconciliationOut`, `CashPositionRow`, `VatReturnOut` are each defined once (`BillPdfData` is Phase 14's). Phase 9's helpers are used as built; `arReceiptLines` is reused for vendor payment legs.
- **Precedence:** Python's refusal order holds where Python answers, with every lock first (G4). Node's new checks sit:
  - where Python would have failed (the supplier at insert time, the account at import time),
  - or before Python's checks only for shape (currency, key).
- **Proportion:** no code blocks. Signatures, values, orders and test names only; `requests.json` is described by section because its order is load-bearing.

## Open points for the owner

Answer "use recommendations", or pick per point. The plan is written with the recommended defaults.

**Combined numbering:** these are points 1–5 of `docs/plans/2026-12-09-phases-12-14-open-points.md`, with the same numbers. Point 5 also settles how Phase 14 sorts the screen carry; point 2's answer also sets the dashboard's VAT tile and the VAT Excel file (Phase 13).

1. **Uploading the same bank statement twice (S7).** Today every line is stored again, so the bank seems to hold twice the money. Banks also often export overlapping periods (1–15, then 1–31).
   - (a) **Store only the lines not already there.** A line counts as already there when it has the same date, amount, description and reference. If the bank shows two identical $5 charges, both are kept. The answer says how many were imported and how many skipped. Cost: none; the import answer gains a "skipped" count.
   - (b) Refuse the whole file when any line is already there. Cost: an overlapping export must be trimmed by hand before upload.
   - (c) Keep the old behaviour. Cost: doubled lines that someone must find and delete, with no screen to do it.
   - **Recommended: (a).**
2. **How the VAT return recognises the VAT you paid to the Ministry (G8).** Today paying the VAT lowers the next quarter's VAT due, so the return under-declares. The ledger has no "VAT payment" mark, so a rule must spot it.
   - (a) **An entry made only of VAT, cash, bank and exchange-difference lines is a VAT settlement and is left out.** This covers a payment to the Ministry, input VAT offset against output VAT, a refund received, and their reversals. Cost: if your accountant ever books VAT collected in cash in a separate entry with no sale line, that VAT is also left out. Sales, refunds, invoices and bills always carry other lines.
   - (b) Count only VAT from sales, refunds, customer invoices and vendor bills. Cost: any manual VAT correction by your accountant is ignored by the return.
   - (c) A "Record VAT payment" button that marks the entry, and the return leaves out only marked entries. Cost: about a day, screen included; a payment booked by hand in the journal still lowers the return.
   - **Recommended: (a).** Confirm it with the accountant (added to the accountant list).
3. **What "difference" means when finishing a bank reconciliation (S6, your decision 2).** You decided a reconciliation cannot be completed while any difference remains. The difference today is the bank statement's balance minus the books' balance on the statement date. Matching lines does not change it; booking the missing items (bank fees, interest) does.
   - (a) **Keep that figure.** A month closes once the books agree with the bank on that date. Cost: a cheque not yet cashed, or a card deposit still on its way, blocks completion until a later statement date where it has cleared.
   - (b) Allow for items in transit: the difference becomes the statement balance minus (the books' balance less book lines no statement line is matched to). Cost: one more figure on every reconciliation answer; a forgotten match can hide a real gap; about half a day.
   - **Recommended: (a).** A cash-based shop rarely has cheques in transit, and the rule stays easy to explain.
4. **Paying a bill in Lebanese pounds "now" (S2).** Today an LBP bill marked paid from the cash drawer takes 8,950,000 out of the dollar cash, so the books show millions of dollars missing.
   - (a) **The bill must be paid from an account in its own currency** (the LBP cash). The bill screen gains a "Paid — Cash (LBP)" choice, and a dollar drawer is refused with a clear message. This is the same rule customer payments already follow (Phase 9). Cost: paying an LBP bill with dollars means booking it on credit and paying it from the dollar drawer later.
   - (b) Also allow the dollar drawer for an LBP bill, converted at the bill's own rate. Cost: an exception to the rule customer payments follow, or changing both together (Phase 9's helper is shared); about half a day.
   - **Recommended: (a).**
5. **A screen for bank statements and reconciliation** (merged with Phase 14's sorting of this carry). Python had none: the import, matching and sign-off are reachable only through the API, and today's bank screen shows balances and transfers only.
   - (a) **Fix and test them at the API in this phase; build the screen after launch, as its own small plan.** Cost: until then the accountant reconciles outside the app (as with Python) or through the API. A month close is not blocked: with no statement imported, no line is unreconciled.
   - (b) API in this phase, and the screen in Phase 14 before launch (the controller writes the task from this answer). Cost: about two days (upload, suggested matches, match and unmatch, complete), and launch moves by that.
   - (c) Build the screen now, in this phase. Cost: about two days here, and it would be the first screen of its kind to design.
   - **Recommended: (a).**

**Contradictions found between the sources, and bugs found while planning** (the plan follows the recommended reading):
- **C1.** Design §9 lists S1 under Phase 9 only, but the audit's S1 also names `expenses.py:142-149` (vendor payments), and Phase 9's plan says Phase 12 reuses the check. **Recommended:** Phase 12 applies it to vendor payments (Task 4).
- **C2.** Python's own VAT test books output VAT as a cash-and-VAT-only manual entry, which open point 2 (a) reads as a settlement. **Recommended:** the port gives that entry a 1.00 revenue line; the figures it checks are unchanged.
- **C3.** Vendor spend adds LBP bill totals to USD totals, so one 89.5 M LBP bill swamps the report (not audited; no screen reads it). **Recommended:** report it in USD, each bill at its own rate, as "expenses by category" already is.
- **C4.** "Expenses by category" counts the year-close entry, which the income statement skips, so a range including 31 December after a year close shows every expense as 0. **Recommended:** skip it, as the income statement does.
- **C5.** A transfer between a USD and an LBP account with no received amount books the same number in the other currency ($100 out, 100 LBP in, a $100.00 FX loss). **Recommended:** refuse it and ask for the amount received; the bank screen already has that box.

## Owner decisions

Owner, 2026-12-09: "Use recommendations" — every point in `2026-12-09-phases-12-14-open-points.md` takes its recommended answer (a), and the 17 decisions already taken stand.
- 1 (a) store only new statement lines, report the skipped count; 2 (a) VAT-settlement entries left out of the return (accountant to confirm); 3 (a) difference = statement balance minus book balance on the statement date; 4 (a) a bill is paid from cash in its own currency, "Paid — Cash (LBP)" added; 5 (a) API now, the reconciliation screen after launch as its own plan.
