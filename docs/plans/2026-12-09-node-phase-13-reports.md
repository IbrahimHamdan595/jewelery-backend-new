# Node Rebuild: Phase 13 (Reports, Dashboard and Excel) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve the accountant's statements and the owner's dashboard from Node with Python's shapes, and turn on every Excel export. Routes: income statement, balance sheet, cash flow, account statement and KPIs under `/api/accounting/statements`, the dashboard at `/api/reports/dashboard`, and Excel for all eight exports (trial balance, general ledger, the three statements, account statement, KPIs, VAT return). The phase fixes G7 (the cash flow adds LBP to USD, gross profit leaves out stone cost, the metal schedule counts the clearing account), P8 (a 3-line void counts as 4 voids; "units sold" counts lines) and P9 (dashboard profit ignores stone cost and the discount). The dashboard's comparison oracle is updated on purpose, in a Node-side copy (Task 9).

**Architecture:**
- **Core (`src/core/`), split by responsibility, all read-only:**
  - `xlsx.ts` (new): the Excel writer. Python's `app/core/xlsx.py` layout (optional bold title row, bold header row, rows, column widths), written with exceljs's streaming `WorkbookWriter` straight into the response.
  - `report-sheets.ts` (new): Python's sheet builders, one pure function per export (`_tb_sheets`, `_acct_sheets`, `_pnl_sheets`, `_bs_sheets`, `_cf_sheets`, `_kpis_sheets`, `_vat_sheets`).
  - `statements.ts` (new): `incomeStatement`, `balanceSheet`, `cashFlow` (G7). Phase 14 renders its PDFs from these.
  - `kpis.ts` (new): `computeKpis`.
  - `dashboard.ts` (new): `dashboardWindows` and `buildDashboard` (P8, P9, open point 1), one snapshot, a fixed number of statements.
  - `ap.ts` (changed): `apAging` takes `DbOrTx`, so the dashboard reads it inside its own snapshot.
- **Routes:** `src/routes/accounting/statements.ts` (`/api/accounting/statements`), `src/routes/dashboard/routes.ts` (`/api/reports`), `src/routes/download.ts` (the attachment headers and `sendXlsx`, shared with Phase 14's PDFs). Phase 6's `reports.ts` and Phase 12's tax routes lose their 501 for `format=xlsx`.
- **Every route reads in one `readSnapshot`** (repeatable read, read only), builds its data, releases the connection, then streams the Excel file or returns JSON.
- **Contract:** Python's answers are recorded as phase-13 against `jewelry_ref` (seed-accounting plus a new `seed-reports.sql`) and replayed against Node. Excel answers are recorded as their cells (sheet names, rows, bold rows, filename), read back with exceljs on both sides. The dashboard comparison oracle of design §10 runs Python's frozen `legacy_dashboard` and an updated copy over Python's own test shop on an in-memory SQLite database, and Node's dashboard is compared with the updated copy.
- Choices made for scalability rather than copied from Python are marked **[SCALE]**.

**Tech Stack:** Fastify 5.12.8, TypeScript 6 strict ESM with `.js` import suffixes, Zod 4.6.7, Drizzle 0.45.4 on Postgres 17, decimal.js 10.6.0 (through `src/core/money.ts`), Vitest 5.1.2, StrykerJS 10.1.1. **One new dependency: `exceljs` 4.4.0, pinned exact** (design §6). Checked with Context7 (`/exceljs/exceljs`, 2026-12-09): v4.4.0, MIT, ships its own `index.d.ts`; streaming writer `stream.xlsx.WorkbookWriter({ stream, useStyles, useSharedStrings })`, `addWorksheet(name)`, `ws.columns = [{ width }]`, `ws.addRow(values)`, `row.commit()`, `await workbook.commit()`; reader `new Workbook().xlsx.load(buffer)`, `eachRow({ includeEmpty: true }, …)`; worksheet names refuse `* ? : \ / [ ]` and are cut at 31 characters; `views: [{ rightToLeft: true }]` exists for right-to-left sheets (not used, open point 3). Re-check the version with `npm view exceljs version` at install. **No migration.**

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 13 (and Phase 6's "Excel output for the trial balance waits until Phase 13", Phase 14's PDFs), §6 (exceljs), §10 (the dashboard comparison oracle), §11a, §12.
- `backend-new/docs/feature-guide.md`: "Phase 13 — Reports and dashboard".
- `backend-new/docs/audit-2026-11-29.md`: G7 (`statements.py:24,124,236`), P8 (`core/dashboard.py:298`, `api/reports.py:133,139`), P9 (`core/dashboard.py:316-327`).
- Carries: no `phase-13-carries.md` exists. `accountant-revisit.md` (Phase 6 Task 6): "Phase 13 statements read base" — every figure here reads `base_debit`/`base_credit`, the cash flow included (G7).
- Python reference (read-only), in `jewelry_backend/`:
  - API: `app/api/statements.py` (routes, `_S`, sheet builders, `_KPI_ROWS`), `app/api/reports.py` (`_PAYLOAD_KEYS`, sections), `app/api/accounting.py` (`_tb_sheets`, `/trial-balance`, `/general-ledger`), `app/api/tax.py` (`_vat_sheets`, `/vat-return`)
  - Core: `app/core/statements.py`, `kpis.py`, `dashboard.py`, `xlsx.py`, `gl.py` (`compute_trial_balance`, `_q_money`), `tax.py` (`compute_vat_return`), `bank.py` (`_SEEDED_MAP`), `gold_api.py` (`get_current_gold_rate`), `money.py`
  - Tests ported below: `test_statements`, `test_kpis`, `test_exports`, `test_gl_trial_balance` (numeric cells), `test_money_boundary`, `test_dashboard`, `test_dashboard_concurrent` (the shop, the Beirut windows, the money-leaf classification). `tests/dashboard_oracle.py` is the comparison oracle.
- Frontend callers, in `jewelry_frontend/src/` (branch `node-backend`, 9775d1c), none of which changes:
  - `app/admin/accounting/statements/page.tsx`: the three statements as JSON, Excel and PDF (`&format=pdf&lang=${lang}`); `lib/accounting.ts` types.
  - `app/admin/accounting/kpis/page.tsx`, `general-ledger/page.tsx`, `trial-balance/page.tsx`, `tax/page.tsx`: `downloadFile(path, "<name>.xlsx")` (`lib/api-client.ts`, a blob of whatever comes back; a JSON `detail` on error).
  - `app/admin/dashboard/page.tsx` and `types/api.ts` (`DashboardData`): `GET /reports/dashboard` every 60 s. P8 and P9 change numbers, not shapes.
  - Nothing calls `/accounting/statements/account-statement`.

**Prerequisite and base:** stacked on Phase 12. The worktree `backend-new-phase-13` on branch `feat/phase-13-reports` is cut from the newest tip of `feat/phase-12-expenses-bank-vat` (itself built on Phase 11's tip `49d6d5f`). Merge order 8 → 9 → 10 → 11 → 12 → 13.

---

## Adjustments for parallel phases

These override the tasks below where they differ.

1. **Order of work.** Phase 12 is planned and built alongside this phase.
   - Tasks 1–5 and Task 8's route shell call only built names and run on whatever tip the branch was cut from.
   - **Task 6 (VAT Excel), Task 7 (the dashboard's VAT tile), Task 9 and Task 10 wait** until Phase 12's VAT return task (`vatReturn` and `GET /api/accounting/tax/vat-return`) is committed and reviewed, and the controller has rebased this branch onto it. An implementer who finds them missing reports NEEDS_CONTEXT instead of inventing them.
   - After Phase 12 merges, the controller rebases onto `main`. Phase 13 merges after Phase 12.
2. **No migration.** No new index or column is needed ([SCALE] 10). If review asks for one, generate it with drizzle-kit after the newest migration on the base; never hard-code its number, never hand-merge `drizzle/meta/_journal.json`.
3. **Files other phases also edit:** `package.json` and `package-lock.json` (Phase 13 adds `exceljs`, Phase 14 `playwright-core`; Phase 12 adds no dependency: take both sides of `package.json`, then `npm install` to regenerate the lockfile), `src/app.ts`, `src/routes/tax/routes.ts` (Phase 12's VAT route), `src/core/ap.ts`, `tools/record/contract-types.ts`, `tools/record/record.ts`, `test/helpers/contract.ts`, `tools/ref/README.md`. A rebase conflict there is a union: keep both sides.
4. **Shared fields** (`src/core/fields.ts`): every string query parameter (`account_id`, `format`, `lang`) uses `textField`, or a NUL becomes a Postgres 22021 500. Dates use Phase 6's `dateField`.
5. **Routes:** no route sits at a prefix root, so `prefixTrailingSlash` is not needed. Each route file has a trailing-slash → 404 test.
6. **Contract registers:** a narrow `planned` list plus a `NOT_IN_THE_RECORDING` register whose `pinnedBy` tests exist (`expectPinned`). The recording runs the Python reference on port 8000 against `jewelry_ref` only. The controller serialises it with other phases' recordings (one reference at a time).
7. **Frontend:** no task. No screen must change (the shapes are Python's; P8 and P9 change numbers only).
8. **Leaner close-out:** Task 11 is the lean close-out. The controller may make small review fixes directly.
9. **CPU:** while another phase's mutation run is going, run only single test files. The first full `npm test` waits until that run ends.
10. **Equivalent mutants:** `reports/equivalent-mutants.json` is keyed `file:line:mutator`. After every rebase, re-check the line numbers of every entry in a file this phase touched (`ap.ts`, `src/routes/accounting/reports.ts`, `src/routes/tax/routes.ts`, `app.ts`).
11. **Dependency hygiene:** `npm install --save-exact exceljs@4.4.0`, then `npm audit --omit=dev`. A high advisory in an exceljs dependency is fixed with an `overrides` entry for that transitive package (each with a one-line reason in the commit), never `npm audit fix --force`. If no fix exists, the controller reports it to the owner before Task 1 is committed.
12. **Phase 6's register.** Phase 6's `NOT_IN_THE_RECORDING` row "format=xlsx → 501 … until Phase 13 (open point 7)" in `test/contract/phase-06/accounting.contract.test.ts` and the two tests it names are replaced in Task 2 (Excel is now served).
13. **The Python tree stays read-only.** The "updated" dashboard oracle is a copy in `tools/ref/`, not an edit of `jewelry_backend/tests/dashboard_oracle.py` (C1).
14. **Reconciled with Phases 12 and 14 (2026-12-09).** These override the tasks below:
    - **Names from Phase 12:** the type is `VatReturnOut` (Phase 12's name; this plan had `VatReturn`). Phase 12's `/vat-return` builds `data` in `readSnapshot` first, then answers 501 for `format === 'xlsx'`; `format` is `textField.default('')`. Phase 12 adds no seed file, so `seed-reports.sql` stays as planned.
    - **Phase 12's VAT 501 test and register row.** Phase 12 records no `vat-return-xlsx` step; its 501 is pinned by `test/integration/routes/vat-return.test.ts` (`"format=xlsx → 501"`) in `test/contract/phase-12/expenses-bank.contract.test.ts`'s `NOT_IN_THE_RECORDING`. Task 6 renames that test to `"format=xlsx → an Excel file"` (asserting the media type and the attachment name) and drops the register row, as Adjustment 12 does for Phase 6.
    - **This phase owns `src/routes/download.ts`** (`safeFilename`, `attachment`, `sendXlsx`). Phase 14 adds only `sendPdf(reply, body, name)` on top of `attachment`; it builds no `sendDownload` and no second `safeFilename`. `safeFilename` works per code point (the `u` flag) and turns every other character into `-`.
    - **This phase owns the recording-format change** (it lands first): `RecordedResponse.contentDisposition?: string`, recorded when the header is present and compared only when the recorded step has it (earlier recordings, Phase 10's CSV included, compare as before); an Excel answer is recorded as cells. The filename lives in `contentDisposition`, so `XlsxBody` has no `filename` and `readXlsx` takes only the bytes. Phase 14 adds only the `'<pdf>'` body marker.
    - **Statement routes:** `src/routes/accounting/statements.ts` (Phase 14 had assumed `src/routes/statements/routes.ts`); `lang` is `textField.default('en')`, as Phase 9's built `statementQuery`, so Phase 14 adds nothing to the schemas. Phase 14 renders from the route's data and calls none of the core functions itself.
    - **Not consumed:** Phase 12's `cashPosition`, `expenseByCategory` and `vendorSpend`. The dashboard keeps its own cash sum ([SCALE] 6); Python has no Excel for the expense reports.
    - **The KPI and VAT pages' Excel buttons** (no `catch`) are fixed in Phase 14's Task 10, not here.
    - **Open points** are numbered 6–8 in `docs/plans/2026-12-09-phases-12-14-open-points.md`.

## Shared names with earlier phases (built or planned)

The rule for names that are planned but not built: **if the name is on the base when the task starts, use it. Otherwise the task waits** (Adjustment 1). Phase 13 changes one built signature (`apAging`, Task 7); everything else is used as built.

| Name | File | Status | Used here for |
|---|---|---|---|
| `trialBalance(q: DbOrTx, asOf: string, from?: string): Promise<TrialBalance>`, `TrialBalance`, `TrialBalanceAccount` | `src/core/gl-reports.ts` | built (Phase 6) | balance sheet, KPIs, the trial balance sheet |
| `accountLedger(q, { accountId, start, end }): Promise<AccountLedger \| null>`, `AccountLedger`, `LedgerRow` | `src/core/gl-reports.ts` | built (Phase 6) | account statement (JSON and Excel), the general-ledger sheet |
| `reportRoutes` (`/trial-balance`, `/general-ledger`, `noExcel`) | `src/routes/accounting/reports.ts` | built (Phase 6) | Task 2 removes `noExcel` |
| `accountingRoutes` | `src/routes/accounting/routes.ts` | built (Phase 6) | registers `statementRoutes` |
| `SOURCE.YEAR_CLOSE`, `systemAccountIds` | `src/core/gl.ts` | built (Phase 6) | the income statement leaves year closes out |
| `Dec`, `money`, `fixedHalfEven`, `roundHalfEven`, `toScale` | `src/core/money.ts` | built | every figure |
| `readSnapshot`, `Db`, `Tx`, `DbOrTx` | `src/db/client.ts` | built | one snapshot per request |
| `dateField`, `textField` | `src/core/fields.ts` | built (Phases 3–6) | query parameters |
| `HttpError` | `src/core/http-errors.ts` | built | 404, 501, 503 |
| `AuthHooks.requireAccounting`, `requireAdmin` | `src/plugins/auth.ts` | built (Phases 2, 6) | auth |
| `beirutDate`, `localMidnightUtc`, `BEIRUT_TZ` | `src/core/daterange.ts` | built (Phases 4, 6) | dashboard windows |
| `isoformat` | `src/core/datetime-out.ts` | built | dashboard instants (Python's `.isoformat()`) |
| `KARAT_PURITY` | `src/core/karat.ts` | built (Phase 4) | market valuation |
| `readRateRow`, `currentRate`, `NO_RATE_DETAIL`, `StalenessConfig` | `src/core/gold-rate.ts` | built (Phase 4) | the rate tile, staleness, valuation |
| `INVENTORY_EVENT.ORDER_VOID`, `INVENTORY_EVENT.GOLD_RATE_OVERRIDE_SET` | `src/core/inventory-ledger.ts` | built | loss prevention |
| `arAging(q: DbOrTx, asOf, customerId?)`, its `AgingOut` | `src/core/ar.ts` | built (Phase 9) | receivables tile |
| `apAging(db: Db, asOf)`, its `AgingOut` | `src/core/ap.ts` | built (Phase 11); **changed here** to `(q: DbOrTx, asOf)` | payables tile |
| Phase 10's void (one umbrella `ORDER_VOID` row with `ref_type 'order'`, one per restored line) and refund (`refunded_qty`, `refunded_amount`, status `PARTIALLY_REFUNDED`/`REFUNDED`, `total_usd` recomputed net) | `src/core/orders.ts` | built (Phase 10) | P8 and open point 1 |
| `harness`, `addUser`, `adminCookie`, `roleCookie`, `cashierCookie`, `seedRate`, `seedSystemAccounts` | `test/helpers/app.ts` | built | route tests |
| `accountingHarness`, `systemAccountId`, `openPeriodRow`, `postManual`, `countQueries`, `adminId`, `issues` | `test/helpers/gl.ts` | built (Phase 6) | statement tests, [SCALE] counts |
| `addOrder`, `addOrderLine`, `addSupplier`, `addPurchase`, `addSupplierPayment`, `addSupplierBalance`; `addLot`, `addProduct`, `addUnitType`; `addCustomer`, `addArInvoice` | `test/helpers/stock.ts`, `catalog.ts`, `ar.ts` | built | dashboard fixtures (no new builder) |
| `replayRecording`, `PlannedDifferences`, `expectPinned`, `runSqlFile`, `seedReferenceUsers`, `node422`; `readBody`, `captureVars` | `test/helpers/contract.ts`, `tools/record/contract-types.ts` | built | Task 10 |
| `createTestDatabase`; `seedDatabase` | `test/helpers/db.ts`; `src/db/seed.ts` | built | Task 9's replay |
| `tools/ref/ap-oracle.sh`, `ap_oracle.py` (the isolated in-memory pattern, R31) | `tools/ref/` | built (Phase 11) | Task 9 copies the pattern |
| `vatReturn`, `VatReturnOut`, `GET /api/accounting/tax/vat-return`, `bank_accounts` rows | `src/core/vat.ts`, `src/routes/tax/routes.ts` | **planned (Phase 12)**: Tasks 6, 7, 9, 10 wait | VAT Excel, VAT tile, cash accounts |

## Interfaces with Phases 12–14

**What Phase 13 provides** (all *planned (Phase 13)*):

| Name and signature | File | For |
|---|---|---|
| `type Cell = string \| number \| null`; `type Sheet = { name: string; headers: string[]; rows: Cell[][]; title?: string }`; `XLSX_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'`; `decimalCell(x: string \| null): number \| null` (Python's `float(Decimal)`); `columnWidths(s: Sheet): number[]`; `writeXlsx(sheets: readonly Sheet[], out: Writable): Promise<void>` | `src/core/xlsx.ts` | any Excel export |
| `safeFilename(name: string): string` (keeps `[A-Za-z0-9._-]`, every other character, per code point, becomes `-`); `attachment(reply: FastifyReply, filename: string, mediaType: string): FastifyReply` (sets `Content-Type` and `Content-Disposition: attachment; filename="{safe}"`); `sendXlsx(reply: FastifyReply, sheets: readonly Sheet[], baseName: string): FastifyReply` (`{baseName}.xlsx`) | `src/routes/download.ts` | Phase 14 adds `sendPdf(reply, body, name)` here: `attachment(reply, \`${name}.pdf\`, 'application/pdf').send(body)` |
| `trialBalanceSheets(tb: TrialBalance)`, `accountSheets(l: AccountLedger)`, `incomeSheets(d: IncomeStatement)`, `balanceSheets(d: BalanceSheet)`, `cashFlowSheets(d: CashFlow)`, `kpiSheets(d: KpiReport)`, `vatReturnSheets(d: VatReturnOut)`, each `→ Sheet[]` | `src/core/report-sheets.ts` | the routes |
| `type StatementLine = { code: string; name: string; system_key: string \| null; amount: string }`; `IncomeStatement`, `BalanceSheet`, `CashFlow` (the contract's key sets); `incomeStatement(q: DbOrTx, start: string, end: string): Promise<IncomeStatement>`; `balanceSheet(q: DbOrTx, asOf: string): Promise<BalanceSheet>`; `cashFlow(q: DbOrTx, start: string, end: string): Promise<CashFlow>`; `COGS_KEYS`, `OTHER_KEYS`, `INVENTORY_KEYS`, `MONEY_AP_KEYS`, `CASH_FLOW_CATEGORIES` | `src/core/statements.ts` | **Phase 14 renders the three statement PDFs from these**, called inside `readSnapshot` |
| `type KpiReport`; `computeKpis(q: DbOrTx, start: string, end: string): Promise<KpiReport>` | `src/core/kpis.ts` | KPI route |
| `dashboardWindows(nowMs: number)`; `type DashboardOut`; `buildDashboard(tx: Tx, nowMs: number, gold: StalenessConfig): Promise<DashboardOut>` | `src/core/dashboard.ts` | dashboard route, the oracle replay |
| `statementRoutes` at `/api/accounting/statements`: `format=pdf` on the three statements → 501 `PDF export is not available yet.` after the data is built; `format: textField.optional()`; `lang: textField.default('en')` parsed and unused | `src/routes/accounting/statements.ts` | Phase 14 replaces the 501 |
| `apAging(q: DbOrTx, asOf: string): Promise<AgingOut>` (no snapshot of its own; the AP route wraps it) | `src/core/ap.ts` | dashboard; Phase 11's route |
| `type XlsxBody = { sheets: { name: string; rows: Cell[][]; bold: number[] }[] }`; `readXlsx(bytes: Uint8Array): Promise<XlsxBody>`; `RecordedResponse.contentDisposition?: string` (recorded when the header is present; compared only when the recorded step has it) | `tools/record/contract-types.ts` | any later recording of an Excel answer; Phase 14's PDF steps use `contentDisposition` and add only the `'<pdf>'` marker |

**What Phase 13 assumes from Phase 12** (*planned (Phase 12)*; Tasks 6, 7, 9, 10 wait for it). Python's `app/core/tax.py`, `app/api/tax.py`, `app/core/bank.py`, `app/core/expenses.py` and the models `BankAccount`, `VendorBill`, `VendorBillLine`, `VendorPayment` are the source of these shapes:
- **`src/core/vat.ts`:**
  - `type VatReturnOut = { year: number; quarter: number; from: string; until: string; output_vat: string; input_vat: string; net_payable: string; direction: 'PAYABLE' | 'REFUNDABLE' | 'NIL'; transactions: { entry_no: string; date: string; source_type: string; kind: 'output' | 'input'; vat: string }[]; cash_split: { cash_75: string; transfer_25: string; bdl_account: '700361115'; note: string } | null }` (Phase 12's name and literal). Money at 2 places, dates `YYYY-MM-DD`, key order as listed (Python's).
  - `vatReturn(q: DbOrTx, year: number, quarter: number): Promise<VatReturnOut>`, reading in the caller's transaction (no `readSnapshot` of its own), so the dashboard reads it inside its snapshot.
  - G8 is Phase 12's: the VAT settlement entry is left out; a **reversal** of a sale still reduces output VAT (Python's `_seed_shop` reverses a sale in June and expects net 67.34).
  - With VAT_PAYABLE or VAT_RECEIVABLE missing, `vatReturn` throws Phase 6's 422 `GL system account {k} not seeded`. The dashboard lets it through when the GL is live (Python answered 500 there, `scalar_one`); dashboard fixtures that post entries seed both VAT accounts.
- **`src/routes/tax/routes.ts`:** `GET /vat-return` (`year`, `quarter` 1–4, `format: textField.default('')`), `requireAccounting`, data built in `readSnapshot`, then `format === 'xlsx'` → 501 `Excel export is not available yet.` (Phase 6's pattern). Task 6 replaces that one line with `sendXlsx(reply, vatReturnSheets(data), \`vat-return-${year}-Q${quarter}\`)`.
- **`bank_accounts` rows** (the table is in the baseline schema; no new column): Phase 12 writes them, Python's way: `POST /api/accounting/bank/adopt-seeded` makes one per seeded CASH, CASH_LBP, BANK, CASH_PETTY, CREDIT_CARD_CLEARING account; a created bank account gets its own MONEY GL account. Phase 13 reads `gl_account_id` (every row: the cash flow's cash accounts, Python's `_cash_account_ids`) and `is_active` (the dashboard's cash tile) straight from the table.
- **Postings Phase 13 reads through the GL, by account type and system key only:** vendor bills post to EXPENSE-type accounts against VENDOR_AP or a cash account; vendor payments debit VENDOR_AP; bank transfers have only cash lines (source `TRANSFER`). VENDOR_AP stays in `MONEY_AP_KEYS` (KPIs' DPO) and maps to "purchases" in the cash flow.
- **Seeds:** Phase 13's `seed-reports.sql` gives the system accounts it posts to fixed ids (`ref_sys_*`) and adds three `bank_accounts` rows (`ref_bank_*`). *Reconciled:* Phase 12 adds no seed file (its recording adopts the seeded accounts through requests) and `seed-accounting.sql` holds no system account, so nothing clashes and the file stays as planned. Phase 14 does not run it (its PDF steps are compared as `'<pdf>'`).

**What Phase 13 asks of Phase 14** (*planned (Phase 14)*):
- Render the three statement PDFs from `incomeStatement(tx, start, end)`, `balanceSheet(tx, asOf)` and `cashFlow(tx, start, end)` (`src/core/statements.ts`), called inside `readSnapshot(db, …)`, so a PDF shows exactly the JSON's figures (G7 included).
- Replace only the `format === 'pdf'` 501 in `statementRoutes`, using the route's parsed `start`/`end`/`as_of` and `lang` (`'en'` when absent; an unknown value falls back to English, Python's `_PNL_L.get(lang, _PNL_L["en"])`). Port Python's label packs `_PNL_L`, `_BS_L`, `_CF_L` and `_two_col` (Phase 13 does not).
- Send with `sendPdf(reply, body, name)`, which Phase 14 adds to this phase's `src/routes/download.ts` over `attachment(reply, …, 'application/pdf')`, and Python's names: `income-statement-{start}-{end}.pdf`, `balance-sheet-{as_of}.pdf`, `cash-flow-{start}-{end}.pdf`. Account statement and KPIs have no PDF (Python): `format=pdf` there stays JSON.
- Rename this phase's `"format=pdf → 501 'PDF export is not available yet.' on the three statements; on the account statement → JSON"` (`statements.test.ts`) to `"format=pdf → a PDF download on the three statements; on the account statement → JSON"` and update the `NOT_IN_THE_RECORDING` row that pins it (Task 10's register), as Phase 14's Adjustment 11 does for Phase 9.
- Add a `catch` to the KPI and VAT pages' Excel buttons (Phase 14's Task 10).

---

## Change list (read this first)

**backend-new**, branch `feat/phase-13-reports`, cut from Phase 12's tip (Adjustment 1), rebased onto Phase 12's VAT task before Task 6, then onto `main` after Phase 12 merges:

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-09-node-phase-13-reports.md` | new | A copy of this plan |
| `package.json`, `package-lock.json` | changed | `exceljs` 4.4.0, exact (Adjustment 11) |
| `src/core/xlsx.ts` | new | `Cell`, `Sheet`, `XLSX_MEDIA_TYPE`, `decimalCell`, `columnWidths`, `writeXlsx` |
| `src/routes/download.ts` | new | `safeFilename`, `attachment`, `sendXlsx` |
| `src/core/report-sheets.ts` | new | The seven sheet builders, Python's rows and texts |
| `src/core/statements.ts` | new | `incomeStatement`, `balanceSheet`, `cashFlow` (G7, open point 2) |
| `src/core/kpis.ts` | new | `computeKpis` |
| `src/core/dashboard.ts` | new | `dashboardWindows`, `buildDashboard` and its sections (P8, P9, open point 1) |
| `src/core/ap.ts` | changed | `apAging(q: DbOrTx, asOf)` |
| `src/routes/ap/routes.ts` | changed | `/aging` wraps `apAging` in `readSnapshot` |
| `src/routes/accounting/reports.ts` | changed | `noExcel` removed; `format=xlsx` → `sendXlsx` |
| `src/routes/accounting/statements.ts` | new | `GET /income-statement`, `/balance-sheet`, `/cash-flow`, `/account-statement`, `/kpis` |
| `src/routes/accounting/routes.ts` | changed | registers `statementRoutes` with prefix `/statements` |
| `src/routes/dashboard/routes.ts` | new | `dashboardRoutes`: `GET /dashboard` |
| `src/routes/tax/routes.ts` | changed (Phase 12's file) | the VAT return's `format=xlsx` |
| `src/app.ts` | changed | `dashboardRoutes` at `/api/reports` with `{ db, auth, gold: config.gold }` |
| `tools/record/contract-types.ts`, `tools/record/record.ts`, `test/helpers/contract.ts` | changed | `XlsxBody`, `readXlsx`; `RecordedResponse.contentDisposition?`; the recorder and the replay read an Excel answer as its cells (Adjustment 14) |
| `test/unit/helpers/contract.test.ts` | changed | The two `contentDisposition` tests (Task 10) |
| `test/integration/routes/vat-return.test.ts`, `test/contract/phase-12/expenses-bank.contract.test.ts` | changed (Phase 12's) | `"format=xlsx → 501"` becomes `"format=xlsx → an Excel file"`; the register row pinning it is dropped (Adjustment 14) |
| `tools/ref/seed-reports.sql` | new | Guarded DO block: system accounts with fixed ids, three bank accounts, the Q1 2026 periods |
| `tools/ref/dash_oracle.py`, `tools/ref/dash-oracle.sh` | new | Python's `legacy_dashboard` and the updated copy over Python's test shop and the audit cases (R31) |
| `tools/ref/README.md` | changed | Phase 13: the seed order and the oracle command |
| `test/unit/core/xlsx.test.ts`, `test/unit/core/report-sheets.test.ts`, `test/unit/routes/download.test.ts` | new | The writer, the builders, the headers |
| `test/integration/core/statements.test.ts`, `kpis.test.ts`, `dashboard.test.ts` | new | Ports, G7, P8, P9, open points, [SCALE] counts |
| `test/integration/routes/accounting-reports.test.ts` | changed | Two Excel tests replace the two 501 tests |
| `test/integration/routes/statements.test.ts`, `dashboard.test.ts`, `vat-excel.test.ts` | new | Routes, access, Excel answers, PDF 501 |
| `test/contract/phase-06/accounting.contract.test.ts` | changed | The Excel 501 register row is dropped (Adjustment 12) |
| `test/contract/phase-13/requests.json`, `recording.json`, `reports.contract.test.ts`, `dashboard-oracle.json`, `dashboard-oracle.contract.test.ts` | new | The recording and its replay; the dashboard comparison oracle |
| `reports/phase-13.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend:** nothing. The KPI and VAT pages' Excel buttons have no `catch` (a refused download fails silently); Phase 14's Task 10 adds it (reconciled).

**Not changed, and why:**
- **Python's dashboard lanes** (`run_sections`, `lane_gate`, `DASHBOARD_MAX_CONCURRENCY`, `DASHBOARD_MAX_SESSIONS`): one load uses one pooled connection in Node ([SCALE] 6), so there is nothing to cap. No new setting.
- **Sheet-name cleaning** (Python's `_sanitize`): every sheet name is a constant in `report-sheets.ts`, none needs it.
- **`lang` on Excel:** Python ignores it; the sheets stay English (open point 3).
- **No Excel for customer statements:** Python has none; Phase 9's `format=xlsx` → JSON stays.
- **Inventory value of a piece** counts its cost basis without its stone cost (Python's `inventory_valuation`); not in the audit, left as is.
- **Python's `tests/dashboard_oracle.py`** stays as it is (read-only reference). Its updated copy lives in `tools/ref/dash_oracle.py` (C1).
- **The trial balance, general ledger and AR/AP figures:** Phases 6, 9 and 11 built them; Phase 13 only adds their Excel.
- **No new index, no migration** ([SCALE] 10).

## Scalability decisions [SCALE]

1. **Excel files stream.** `writeXlsx` feeds exceljs's `WorkbookWriter` into a `PassThrough` that Fastify sends as the body: each row is committed as it is written, so no whole workbook sits in memory, and `useSharedStrings: false` keeps no string table. The data is read first, in its own `readSnapshot`, so the database connection goes back to the pool before the first byte.
2. **The income statement is one statement:** one `GROUP BY` account over the window's INCOME and EXPENSE lines (Python loaded every line of the window). `// shortcut: sums the window's lines per request; add period balances past ~1M lines a year`.
3. **The cash flow is two statements:** opening and closing cash in one `SUM … FILTER` over the cash accounts (Python ran two full trial balances), and the categories in one statement that picks each cash entry's dominant counterpart with `DISTINCT ON (entry_id) … ORDER BY entry_id, abs(base_debit − base_credit) DESC, line_no` and groups the cash lines by that counterpart's type and system key (Python loaded every line of the window).
4. **The balance sheet is one statement** (`trialBalance`, Phase 6's single `GROUP BY`), as Python.
5. **KPIs are four statements** whatever the data: two `trialBalance` calls, the income statement, and one flows statement (credit sales and metal COGS grams as two `FILTER` sums). Python ran five and loaded every line of the window.
6. **The dashboard is one snapshot on one connection, with a fixed number of statements** (about twenty, pinned by a test with a small and a large shop): sales by Beirut day for 14 days in one `GROUP BY` (Python: 11 statements); the line figures (grams and making, today and week) in one statement with `FILTER`; stock counts, aging buckets, dead stock and the market valuation summed in SQL in one statement of scalar subqueries (Python loaded every lot, coin, bar and product row); loss prevention in one. A load cannot drain the pool from under the till, which is why Python needed its lane gate.
7. **"Is the GL live?" is `EXISTS`**, not `count(*)` over every entry.
8. **Writes: none.** Every Phase 13 route is read-only; no ledger row, no lock.
9. **Dashboard aging boundaries are computed in TypeScript** (now − 91, 181, 366 and 365 × 24 h) and passed as instants, so Postgres's calendar-day interval arithmetic never shifts a boundary across a DST change.
10. **No new index:** the windows use `ix_orders_created_at`, `ix_gl_entries_entry_date`, `ix_gl_lines_account`, `ix_gl_lines_entry`, `ix_inventory_ledger_event_type` and `ix_inventory_ledger_occurred_at`; order lines join on `ix_order_items_order_line`.

## Global Constraints

Everything in the Global Constraints of the Phase 1–11 plans still holds. Verified against the Phase 11 worktree (`49d6d5f`):
- **Stack:** as in the header. Money and grams use `Dec` (28 digits, ties to even, as Python's context). Numerics and timestamps stay strings until a JSON number is Python's (grams, `gross_margin_pct`, `metal_owed_by_karat`, counts).
- **Layout:** `src/` holds code only, `test/` tests only, `tools/` tooling. Core never imports from `src/routes/`. `report-sheets.ts` is pure (no database).
- **Code rules:** complexity ≤ 10 per function, no explicit `any`, one `readSnapshot` per request, nothing written.
- **Owner's pipeline (design §8 and §11):** inside each task, write the code, then the tests, then run them, then commit. The close-out is Task 11: one combined review, one fix wave, ONE mutation run (`TZ=UTC`), the metrics gate, a ZAP baseline, a `playwright-cli` click-through, squash merge, `graphify --update`.
- **Fields:** `start`, `end`, `as_of` are `dateField` (required; a missing one → Pydantic's `missing` at `['query', '<name>']`); `account_id`, `format`, `lang` are `textField` (`format` optional; `lang` defaults to `'en'`, as Phase 9's `statementQuery`). `format` is matched exactly: `'xlsx'` → Excel, `'pdf'` → 501 on the three statements, anything else (`'XLSX'` included) → JSON, as Python.
- **Rounding:**
  - Statements and KPIs: Python's `_q_money` and `quantize` → `fixedHalfEven(x, 2)`, grams `fixedHalfEven(x, 3)`. decimal.js never prints `-0.00`.
  - KPI ratios: computed unrounded in `Dec`, rounded half-even to 2 at the end; `null` on a zero denominator.
  - Dashboard: where Python quantizes (valuation, making, cash, avg invoice, profitability) round half-even first, then `money()` (half-up, `'0.00'` for zero), as Python's `money(q(x))`. The valuation total is the rounded sum of the **unrounded** parts (Python's `q(pure + coins + ounces + products)`).
- **Excel (Python's `app/core/xlsx.py`):**
  - Per sheet: when `title` is set, row 1 is `[title]` with cell A1 bold; then the header row, every header cell bold; then the rows.
  - A decimal string becomes a number cell (`decimalCell`, Python's `float(Decimal)`); text stays text; `null` and `''` leave the cell empty. Dates are text (`YYYY-MM-DD`), as Python's `str(date)`.
  - Column width: `min(longest printed value + 2, 48)`, title and header included, 10 for a column with no value (Python's `default=8`).
  - `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`; `Content-Disposition: attachment; filename="{name}.xlsx"`, the name through `safeFilename`.
- **Auth:**
  - The five statement routes, the trial balance and general ledger, and the VAT return use `requireAccounting` (403 `Accounting access required`).
  - The dashboard uses `requireAdmin` (403 `Admin access required`; an accountant gets it too).
  - 401 `Not authenticated` (Phase 2).
- **Dates:** statements filter on `entry_date` (a calendar date, as Python). The dashboard's days are Beirut days (`beirutDate`, `localMidnightUtc`); its aging compares instants. The profitability `since` stays the UTC date of the first sale, as Python.
- **Contract:**
  - Record only against the local `jewelry_ref`: `tools/ref/run-ref.sh`, then `reset-ref.sql`, `seed-accounting.sql`, `seed-reports.sql`. Never Neon, never read any `.env`.
  - `seed-reports.sql` is one DO block that refuses any database but `jewelry_ref` or `jewelry_test_%`.
  - The dashboard oracle script touches no database and no network, and never imports the real `app.config` (R31): it installs a stub module with only the two settings it reads before any app import.
  - Recordings carry no token (`grep -c eyJ` = 0) and no binary (every Excel step is recorded as cells).
- **Tests must be able to fail:**
  - No test starts from the state it asserts. Money and grams are exact strings; Excel cells are exact numbers and texts.
  - Each fix's test fails on Python's rule (G7, P8, P9) and is shown failing in the task report with the fix reverted.
  - Every [SCALE] statement count is pinned with `countQueries` on a small and a large data set.

### Contract with the frontend (copied from Python)

- **Key sets and order:**
  - Income statement: `start, end, revenue_lines, cogs_lines, opex_lines, other_lines, revenue, cogs, gross_profit, operating_expenses, operating_profit, other_income_expense, net_profit`. Each line `{code, name, system_key, amount}`, by code in code-point order.
  - Balance sheet: `as_of, all_current, asset_lines, liability_lines, equity_lines, total_assets, total_liabilities, total_equity, balanced, metal_position`. `all_current` is always `true`. The last equity line is `{code: "—", name: "Current-period earnings", system_key: "CURRENT_EARNINGS", amount}`. `metal_position`: `[{karat, net_grams}]`, non-zero only, by karat.
  - Cash flow: `start, end, opening_cash, closing_cash, categories, net_change, reconciles`. `categories`: `[{key, label, amount}]`, non-zero only, in the order `sales` "Sales & receipts", `purchases` "Supplier & purchase payments", `expenses` "Operating expenses paid", `tax` "Tax", `owner` "Owner / equity", `transfers` "Transfers", `other` "Other".
  - Account statement: Phase 6's `AccountLedger` (`account_id, code, name, type, system_key, start, end, opening_balance, closing_balance, opening_grams, closing_grams, rows`).
  - KPIs: `start, end, days, dsi {value, avg_inventory, cogs}, inventory_turnover {value, avg_inventory, cogs}, dpo {value, avg_ap, cogs}, gross_margin {value, gross_profit, revenue}, net_margin {value, net_profit, revenue}, metal_turnover {value, avg_metal_grams, metal_cogs_grams}, dso {value, avg_ar, credit_sales}, ccc {value, dso, dsi, dpo}, current_ratio {value, current_assets, current_liabilities}, quick_ratio {value, current_assets, inventory, current_liabilities}`.
  - Dashboard, in Python's `_PAYLOAD_KEYS` order: `today_orders, today_revenue, week_revenue, prev_week_revenue, gold_rate_24k, gold_rate_is_stale, gold_rate_fetched_at, chart_data, top_sellers, gold_weight_sold_today_by_karat, gold_weight_sold_week_by_karat, avg_invoice_value_today, making_charges_today, making_charges_week, recent_orders, inventory, inventory_value, inventory_aging, dead_stock_count, recent_purchases, receivables, payables_aging, cash_bank_balance, vat_position, loss_prevention, profitability`. Nested:
    - `chart_data`: 7 × `{date, revenue, is_today}`, oldest first. `top_sellers`: ≤ 5 × `{code, name, karat, units, revenue}`. Weight lists: `[{karat, grams}]`. `recent_orders`: 5 × `{id, order_number, status, total_usd, cashier, created_at}`.
    - `inventory`: `{pure_gold_by_karat: [{karat, grams_remaining, lot_count}], coins: {on_hand_total, distinct_types}, ounces: {on_hand_total, distinct_types}, low_stock_alerts}`. `inventory_value`: `{total_usd, pure_gold_usd, coins_usd, ounces_usd, products_usd, rate_24k, method: "market"}`. `inventory_aging`: `{d0_90, d90_180, d180_365, d365_plus}`.
    - `recent_purchases`: 5 × `{id, supplier, occurred_at, total_cash_due, item_count}` (`supplier` `"—"` when unknown). `receivables`: `{total, b0_30, b31_60, b61_90, b90_plus}`. `payables_aging`: `{cash_total, b0_30, b31_60, b61_90, b90_plus, metal_owed_by_karat}`.
    - `cash_bank_balance`: a string, or `null` while the GL has no entry. `vat_position`: `{net_payable, direction, period_label: "Q{q} {year}"}` or `null` likewise. `loss_prevention`: `{order_voids, rate_overrides, excess_discount_orders}`. `profitability`: `{gross_profit, gross_margin_pct, profit_per_gram, since}` or `null` when no sale in the week has a cost.
- **Values:**
  - Statements and KPIs: money strings at 2 places, grams at 3, KPI values at 2 or `null`, `days` an integer, dates `YYYY-MM-DD`, booleans.
  - Dashboard money leaves are strings `^-?\d+\.\d{2}$` (Python's `_MONEY_PATHS`); grams, `gross_margin_pct`, `metal_owed_by_karat` values, counts and `units` are JSON numbers; instants are Python's `.isoformat()` (`2026-06-15T22:20:00+00:00`); `gold_rate_24k` is the newest **history** row's rate (an override does not change it), while `inventory_value.rate_24k` is the rate in force (override first).
- **Statuses:** 200 for every JSON and Excel answer; 404 `Account not found` (account statement, general ledger); 501 `PDF export is not available yet.` (`format=pdf` on the three statements, until Phase 14); 503 `No gold rate available yet. Refresh the rate or set an override.` (dashboard with no rate at all).
- **Excel files the frontend saves** (sheets in this order; numbers are number cells):
  - `trial-balance-{as_of}.xlsx`: "Trial Balance", title `Trial Balance as of {as_of}`, headers `Code, Account, Debit (USD), Credit (USD), Metal (g/karat)`; a row per account with the metal column `"K21: 4.000, K18: 1.000"` (the TB's karat order, net grams); last row `["", "Total", total debit, total credit, ""]`.
  - `general-ledger-{code}-{start}-{end}.xlsx` and `account-{code}-{start}-{end}.xlsx`: "Account", title `{code} {name} — {start} → {end}`, headers `Entry, Date, Memo, Debit/Open, Credit, Balance`; first row `["Opening balance", "", "", opening]`, a row per line `[entry_no, date, memo, debit, credit, running_balance]`, last row `["Closing balance", "", "", closing]`.
  - `income-statement-{start}-{end}.xlsx`: "P&L", title `Income Statement {start} → {end}`, headers `Account, Code, Amount`; for each section (`Revenue`, `COGS`, `Operating expenses`, `Other income/(expense)`) a row `[label, "", ""]` then `[name, code, amount]` per line; then `Revenue`, `COGS`, `Gross profit`, `Operating expenses`, `Operating profit`, `Other income/(expense)`, `Net profit` as `[label, "", value]`.
  - `balance-sheet-{as_of}.xlsx`: "Balance Sheet", title `Balance Sheet as of {as_of}`, headers `Account, Amount`; `ASSETS`, lines, `Total assets`, `LIABILITIES`, lines, `Total liabilities`, `EQUITY`, lines, `Total equity`. Then "Metal Position" (`Karat, Net grams`, title `Metal position (grams per karat)`) only when the position is not empty.
  - `cash-flow-{start}-{end}.xlsx`: "Cash Flow", title `Cash Flow {start} → {end}`, headers `Item, Amount`; `Opening cash`, a row per category label, `Net change`, `Closing cash`.
  - `kpis-{start}-{end}.xlsx`: "KPIs", title `Financial KPIs {start} → {end} ({days} days)`, headers `KPI, Value, Inputs`; ten rows in `_KPI_ROWS` order with the value or `"n/a"` and Python's inputs text (`avg inv 1650.00 / COGS 700.00`, …; a missing figure prints `None`, as Python's f-string).
  - `vat-return-{year}-Q{quarter}.xlsx`: "VAT Return" (`Item, Amount`; `Output VAT`, `Input VAT`, `Net payable`, `Direction`; title `VAT Return {year} Q{quarter} ({from} → {until})`) and "Transactions" (`Entry, Date, Source, Kind, VAT`; title `VAT transactions`).
- **Query defaults:** `format` absent → JSON; `lang` absent → `'en'` (unused until Phase 14).

### Side effects (Python's, with Node's clean payloads per design §7)

None. Every route in this phase reads only: no row, no `inventory_ledger` entry, no GL entry is written, and no lock is taken. The recording's own state changes are journal entries posted through Phase 6's route.

### Planned differences from Python

Each one is recorded or tested, naming its finding.
- **G7, the cash flow in dollars:** each cash line counts at its `base` (USD) amount, so an LBP cash sale of 4,475,000 LBP at 89,500 counts as 50.00, and `reconciles` holds. Python added the LBP amount as if it were dollars.
- **G7, stone in gross profit:** STONE_COGS is cost of goods: it moves from `opex_lines` to `cogs_lines`, `cogs` rises and `gross_profit` and `operating_expenses` fall by the same amount; net profit is unchanged. The KPIs that read COGS (`dsi`, `inventory_turnover`, `dpo`, `gross_margin`) follow.
- **G7, the metal schedule:** `metal_position` leaves out METAL_CLEARING's grams. Python netted them in, so a ring bought for cash under Phase 11's G2 entry showed no gold.
- **P8, voids:** one per voided order (the umbrella `ORDER_VOID` row, `ref_type = 'order'`). Python counted every line's row too (a 3-line void counted 4).
- **P8, units sold:** `top_sellers.units` is the quantity sold (less what was refunded, open point 1), ordered by units, then revenue, then code, name, karat. Python counted lines.
- **P9, profit:** each line's revenue is its price less what was refunded, less its share of the order's discount (`× (100 − discount_percent) / 100`); its cost is its cost basis for the kept units plus `stone_cost_at_sale × kept units`. The audit ring shows 139.50, not 405.00. `gross_margin_pct` and `profit_per_gram` follow.
- **Open point 1, partly refunded sales** (recommended (a)): orders with status `PARTIALLY_REFUNDED` count everywhere the dashboard counts sales, with what was kept (their net `total_usd`, kept units, grams, making and profit). Python left them out entirely.
- **Open point 2, stone stock** (recommended (a)): STONE_INVENTORY is stock: it counts in the KPIs' inventory (average inventory, quick ratio) and a cash payment for stones is "Supplier & purchase payments" in the cash flow. Python put it under "Other" and left it out of inventory.
- **An unknown account** on the account statement → 404 `Account not found`. Python answered 500 (`scalar_one`).
- **No gold rate at all** on the dashboard → 503 with Phase 4's text. Python answered 500 (`RuntimeError`).
- **PDF before Phase 14:** `format=pdf` on the three statements → 501 `PDF export is not available yet.` (the Phase 9 precedent). Python rendered a PDF.
- **Stable order:** the dashboard's top sellers (above), recent orders (`created_at DESC, id DESC`), recent purchases (`occurred_at DESC NULLS LAST, id DESC`), the per-karat lists by karat; the cash flow's dominant counterpart on a tie is the lowest `line_no`. Python read without a tie-break.
- **A supplier purchase with no `occurred_at`** shows `occurred_at: null` in `recent_purchases`. Python answered 500 (`None.isoformat()`).
- **Never `-0.00`:** Python could print `-0.00` for an FX line that nets to zero.
- **Excel filename** keeps only `[A-Za-z0-9._-]` (an account code with a quote or an Arabic letter would break the header). Python put the code in raw.
- **Excel column widths** are measured on Node's printed number (`1000`), Python's on its float (`1000.0`): up to two characters narrower; not recorded.
- **Inherited:** 422 redaction, a trailing slash → 404, 414 for a parameter over 100 characters, NUL → 422.

## Review Focus

1. **The accountant's Q1 (G7, by hand).** Opening 5000.00 cash, 2000.00 bank and 8,950,000 LBP (100.00); 10.000 g K21 bought for 850.00 cash (METAL_CLEARING takes the grams); stones bought for 400.00; a sale of 1200.00 + 132.00 VAT with 600.00 and 6.000 g of metal COGS and 150.00 of stone COGS; an LBP sale of 4,475,000 (50.00); rent 300.00 from the bank; 1000.00 moved from cash to bank. Expect: income Q1 cogs 750.00, gross 500.00, opex 300.00, net 200.00; balance sheet as of 2026-03-31 total assets 7432.00, balanced, metal K21 4.000; cash flow sales 1382.00, purchases −1250.00, expenses −300.00, owner 7100.00, opening 0.00, closing 6932.00, reconciles. Tests in Tasks 3 and 10.
2. **The audit ring and the 3-line void (P8, P9).** A ring at 855.00 (300.00 of it stone, costing 180.00), cost basis 450.00, sold at 10% off: gross profit 139.50. A 3-line order voided through Phase 10's route writes 4 `ORDER_VOID` rows and counts 1. Two chains on one line count 2 units. Tests in Task 7, compared with the updated oracle in Task 9.
3. **Excel is Python's, cell for cell.** Every export recorded from Python is replayed as cells: same sheet names, titles, headers, row texts, number cells where Python had numbers, bold rows, filename. Tests in Tasks 1, 2, 4, 5, 6 and 10.
4. **The dashboard does not hurt the till.** One snapshot, one connection, a fixed statement count for a small and a large shop; Beirut days at 20:59:59Z / 21:00:00Z in summer and 21:59:59Z / 22:00:00Z in winter. Tests in Task 7.
5. **A partly refunded sale stays on the dashboard (open point 1).** Three coins sold, one refunded: today's revenue shows the net total, 2 units, 16.000 g, the profit of 2. A fully refunded or voided order counts nowhere. Tests in Task 7.

---

## Setup (controller, before Task 1)

- [ ] When the owner says "start", cut `feat/phase-13-reports` in a worktree `backend-new-phase-13` from the newest tip of `feat/phase-12-expenses-bank-vat` (Adjustment 1). Copy this file to `backend-new/docs/plans/`.
- [ ] Note whether Phase 12's `vatReturn` and VAT route are on the base. If absent, Tasks 6, 7, 9 and 10 are queued behind Phase 12's VAT task.
- [ ] Run `npm ci && npm run lint && npm run typecheck`, then single test files (CPU rule). Expected: green.

### Task 1: The Excel writer, the download headers and the Excel reader

**Files:**
- Create: `src/core/xlsx.ts`, `src/routes/download.ts`
- Modify: `package.json`, `package-lock.json`, `tools/record/contract-types.ts`
- Test: `test/unit/core/xlsx.test.ts`, `test/unit/routes/download.test.ts`

**Interfaces:**
- Consumes: exceljs 4.4.0 (`stream.xlsx.WorkbookWriter`, `Workbook().xlsx.load`), Node's `stream.PassThrough`.
- Produces: `Cell`, `Sheet`, `XLSX_MEDIA_TYPE`, `decimalCell`, `columnWidths`, `writeXlsx` (`src/core/xlsx.ts`); `safeFilename`, `attachment`, `sendXlsx` (`src/routes/download.ts`); `XlsxBody`, `readXlsx` (`tools/record/contract-types.ts`).

- [ ] **Step 1: Install** `npm install --save-exact exceljs@4.4.0`, then `npm audit --omit=dev` (Adjustment 11). Import it as `import ExcelJS from 'exceljs'` (CommonJS default export); if the typecheck refuses, use `import * as ExcelJS`.
- [ ] **Step 2: Write the code**
  - **`writeXlsx(sheets, out)`:** a `WorkbookWriter` with `{ stream: out, useStyles: true, useSharedStrings: false }`. Per sheet: `addWorksheet(name)`; `ws.columns = columnWidths(sheet).map((width) => ({ width }))` before any row (the streaming writer writes the column block first); the title row (A1 bold), the header row (each header cell bold), then each row, `commit()` after each; `await workbook.commit()`. A number stays a number; `null` and `''` are skipped (empty cell).
  - **`columnWidths`:** per column, the longest `String(value)` over title, header and rows (empty cells ignored), `min(len + 2, 48)`, 10 when the column has none.
  - **`decimalCell(x)`:** `null` → `null`; else `Number(x)` (Python's `float(Decimal)`, the same double).
  - **`sendXlsx(reply, sheets, baseName)`:** `attachment(reply, \`${baseName}.xlsx\`, XLSX_MEDIA_TYPE)`, a `PassThrough`, `writeXlsx(sheets, pass).catch((e) => pass.destroy(e))`, `return reply.send(pass)`.
  - **`readXlsx(bytes)`:** loads with exceljs; per sheet, every row from 1 to the last as an array of its cells from column 1 to the sheet's last used column: a number stays a number, a string stays a string, empty and `''` become `null`; `bold` lists the row numbers whose first cell is bold. The filename is not in the body: Task 10 records the `Content-Disposition` header as `contentDisposition` (Adjustment 14).
  - **`safeFilename`:** `name.replace(/[^A-Za-z0-9._-]/gu, '-')`, per code point (Adjustment 14).
- [ ] **Step 3: Write the tests**
  - Port of `test_build_xlsx_response_roundtrip`: `"title in row 1, bold headers in row 2, data from row 3; 1000.00 reads back as the number 1000"`
  - `"text stays text, null and '' read back empty, the sheets keep their order and names"`
  - `"Arabic text ('الذهب عيار ٢١') reads back unchanged"`
  - `"column width: min(longest + 2, 48); a 60-character title caps column A at 48; a column of 'Amount' and 1000 is 8"`
  - `"50,000 rows stream and all arrive"` (round trip through a `PassThrough`)
  - `"decimalCell: '1234.56' → 1234.56, '-0.10' → -0.1, null → null"`
  - Download: `"safeFilename keeps letters, digits, dot, dash and underscore: 'account-53\"0/1 ذ' → 'account-53-0-1--'"`; `"sendXlsx sets the media type and attachment; filename=\"kpis-2026-06-01-2026-06-30.xlsx\""`
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/xlsx.test.ts test/unit/routes/download.test.ts`
- [ ] **Step 5: Commit:** `git commit -m "feat(xlsx): streamed Excel writer in Python's layout, attachment headers, Excel reader for recordings"`

### Task 2: Trial balance and general ledger in Excel (Phase 6's routes)

**Files:**
- Create: `src/core/report-sheets.ts` (first two builders)
- Modify: `src/routes/accounting/reports.ts`, `test/integration/routes/accounting-reports.test.ts`, `test/contract/phase-06/accounting.contract.test.ts`
- Test: `test/unit/core/report-sheets.test.ts`, `test/integration/routes/accounting-reports.test.ts`

**Interfaces:**
- Consumes: `trialBalance`, `accountLedger`, `TrialBalance`, `AccountLedger` (Phase 6); `Sheet`, `decimalCell`, `sendXlsx` (Task 1).
- Produces: `trialBalanceSheets(tb: TrialBalance): Sheet[]`, `accountSheets(l: AccountLedger): Sheet[]`.

- [ ] **Step 1: Write the code**
  - `trialBalanceSheets`: Python's `_tb_sheets` (contract list); the metal column joins `${karat}: ${net_grams}` with `", "` in the TB's karat order.
  - `accountSheets`: Python's `_acct_sheets` (contract list), used by both the general ledger and the account statement; the opening and closing figures sit in the fourth column, as Python.
  - `reports.ts`: delete `noExcel`; after the data is built, `if (format === 'xlsx') return sendXlsx(reply, trialBalanceSheets(tb), \`trial-balance-${as_of}\`)`, and `general-ledger-${code}-${start}-${end}` with `accountSheets`. The unknown-account 404 stays before it.
- [ ] **Step 2: Write the tests**
  - Port of `test_exports`: `"trial balance xlsx: title 'Trial Balance as of 2026-06-30', headers row 2, last row ['', 'Total', 1000, 1000, null]"`
  - Port of `test_gl_trial_balance` / `test_money_boundary`: `"debit and credit cells are number cells"`
  - `"the metal column reads 'K21: 4.000, K18: 1.000'"`
  - Replacing Phase 6's two tests: `"format=xlsx → an Excel file; any other format is plain JSON"` and `"format=xlsx on the ledger → an Excel file named general-ledger-{code}-{start}-{end}.xlsx; an unknown account with xlsx is still 404"`
  - In `accounting.contract.test.ts`, drop the register row naming the two old tests (Adjustment 12).
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/report-sheets.test.ts test/integration/routes/accounting-reports.test.ts test/contract/phase-06/accounting.contract.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(accounting): trial balance and general ledger in Excel (Phase 6's 501 lifted)"`

### Task 3: The statements: income statement, balance sheet, cash flow (G7, open point 2)

**Files:**
- Create: `src/core/statements.ts`
- Test: `test/integration/core/statements.test.ts`

**Interfaces:**
- Consumes: `trialBalance`, `SOURCE.YEAR_CLOSE`, `fixedHalfEven`, `Dec`; the `bank_accounts` table (all rows' `gl_account_id`).
- Produces: `StatementLine`, `IncomeStatement`, `BalanceSheet`, `CashFlow`, `incomeStatement`, `balanceSheet`, `cashFlow`, `COGS_KEYS = ['METAL_COGS', 'MAKING_COGS', 'STONE_COGS']` (G7), `OTHER_KEYS = ['FX_GAIN', 'FX_LOSS']`, `INVENTORY_KEYS = ['METAL_INVENTORY', 'PRODUCT_INVENTORY', 'STONE_INVENTORY']` (open point 2), `MONEY_AP_KEYS = ['AP', 'VENDOR_AP']`, `CASH_FLOW_CATEGORIES` (the seven keys and labels).

- [ ] **Step 1: Write the code**
  - **`incomeStatement`** ([SCALE] 2): one statement, base sums per INCOME/EXPENSE account with `entry_date` in the window and `source_type <> 'YEAR_CLOSE'`, ordered by `code COLLATE "C"`. Each account, in that order: an `OTHER_KEYS` account → `other_lines`, signed (income `credit − debit`, expense `−(debit − credit)`); else INCOME → `revenue_lines` (`credit − debit`); else `COGS_KEYS` → `cogs_lines`; else `opex_lines` (`debit − credit`). Each amount and total half-even to 2; gross = revenue − cogs, operating = gross − opex, net = operating + other.
  - **`balanceSheet`** ([SCALE] 4): `trialBalance(q, asOf)`. ASSET `debit − credit`, LIABILITY and EQUITY `credit − debit`; INCOME and EXPENSE add `credit − debit` to the current-period earnings line; totals as Python; `balanced` compares at 2 places. `metal_position`: per karat, the net grams of every ASSET account **except METAL_CLEARING** (G7), non-zero only, by karat, at 3 places.
  - **`cashFlow`** ([SCALE] 3): cash accounts are every `bank_accounts.gl_account_id`. Opening (`entry_date < start`) and closing (`≤ end`) base cash in one statement. Categories in one statement: for each entry in the window with a cash line, its dominant non-cash line (largest `|base_debit − base_credit|`, then lowest `line_no`); the cash lines' `base_debit − base_credit` (G7) summed per (dominant account's type, system key), `null` when the entry has no non-cash line. In TypeScript, Python's `_counterpart_category`: no counterpart → `transfers`; INCOME or `AR` → `sales`; `AP`, `VENDOR_AP`, `METAL_AP` or an `INVENTORY_KEYS` account → `purchases` (stones included, open point 2); `VAT_PAYABLE`, `VAT_RECEIVABLE` → `tax`; EXPENSE → `expenses`; EQUITY → `owner`; else `other`. Non-zero categories in `CASH_FLOW_CATEGORIES` order; `net_change` the sum; `reconciles` = `opening + net == closing` at 2 places.
- [ ] **Step 2: Write the tests** (ports of `test_statements`, then the fixes, worked by hand on the Review Focus 1 set)
  - `"income statement port: revenue 1000.00, cogs 600.00, gross 400.00, opex 150.00, net 250.00; cogs_lines [MAKING_COGS], opex_lines [RENT_EXPENSE]"`
  - `"balance sheet port: assets = liabilities + equity, CURRENT_EARNINGS 400.00, metal K21 100.000, all_current true"`
  - `"cash flow port: opening 5000.00, closing 6350.00, net 1350.00; sales 1000.00, expenses -150.00, owner 500.00; reconciles"`
  - `"July entries stay out of a June statement"`
  - G7: `"STONE_COGS is cost of goods: Q1 cogs 750.00 (METAL_COGS 600.00, STONE_COGS 150.00), gross 500.00, opex 300.00, net 200.00 (Python: cogs 600.00, gross 650.00, opex 450.00, net 200.00)"`
  - G7: `"the Q1 cash flow counts the LBP sale as 50.00: sales 1382.00, purchases -1250.00, expenses -300.00, owner 7100.00, opening 0.00, closing 6932.00, reconciles true (Python: sales 4476332.00, owner 8957000.00, reconciles false)"`
  - G7: `"METAL_CLEARING stays out of the metal position: K21 4.000 (Python -6.000)"`
  - Open point 2: `"stones bought for 400.00 cash count under purchases (Python: other)"`
  - `"the Q1 balance sheet: total assets 7432.00, liabilities 132.00, equity 7300.00 with CURRENT_EARNINGS 200.00, balanced"`
  - `"FX: FX_LOSS 4.00 and FX_GAIN 10.00 → other_lines [-4.00, 10.00], other 6.00; an FX line netting to zero prints 0.00, never -0.00"`
  - `"a YEAR_CLOSE entry stays out of the income statement"`
  - `"a cash-to-bank move has no other line: it nets to zero under transfers, which is then dropped"`
  - `"two counterparts of equal size: the lower line_no decides"`
  - `"codes sort in code-point order: '10' before '9'"`
  - [SCALE]: `"income statement 1 statement, balance sheet 1, cash flow 2, for 5 entries and for 60"` (`countQueries`)
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/core/statements.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(statements): income statement, balance sheet and cash flow in base dollars with stone cost and no clearing grams (G7)"`

### Task 4: Statement routes and their Excel (income, balance, cash flow, account statement)

**Files:**
- Create: `src/routes/accounting/statements.ts`
- Modify: `src/core/report-sheets.ts`, `src/routes/accounting/routes.ts`
- Test: `test/integration/routes/statements.test.ts`, `test/unit/core/report-sheets.test.ts`

**Interfaces:**
- Consumes: Task 3's functions, `accountLedger`, `accountSheets`, `sendXlsx`, `readSnapshot`, `dateField`, `textField`, `requireAccounting`.
- Produces: `incomeSheets`, `balanceSheets`, `cashFlowSheets`; `statementRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>`.

- [ ] **Step 1: Write the code**
  - The three builders: Python's `_pnl_sheets`, `_bs_sheets`, `_cf_sheets`, rows and texts as in the contract list (numbers through `decimalCell`).
  - Routes, each `requireAccounting`, data built in `readSnapshot`, then by `format`:
    - `GET /income-statement?start&end&format&lang`, `GET /balance-sheet?as_of&format&lang`, `GET /cash-flow?start&end&format&lang`: `'xlsx'` → `sendXlsx` with Python's names; `'pdf'` → `throw new HttpError(501, 'PDF export is not available yet.')` (Phase 14 replaces it); else JSON.
    - `GET /account-statement?account_id&start&end&format`: `accountLedger`; `null` → 404 `Account not found`; `'xlsx'` → `accountSheets`, `account-{code}-{start}-{end}`; else JSON (`pdf` included, as Python).
  - Register in `accountingRoutes` with `{ prefix: '/statements', db, auth }`.
- [ ] **Step 2: Write the tests**
  - Access: `"401 without a session; a cashier → 403 'Accounting access required'; an accountant and an admin → 200, on all five routes"`
  - `"start missing → 422 missing at ['query','start']; as_of '2026-02-30' → Pydantic's date text; NUL in account_id → 422; trailing slash → 404"`
  - `"account statement: Q1 cash runs 5000.00, 4150.00, 3750.00, 5082.00, 4082.00"`; port of `test_account_statement_running_balance`: `"running [6000.00, 5850.00]"`; `"an unknown account → 404 'Account not found' (Python 500)"`
  - Excel: `"income statement xlsx: sheet 'P&L', title 'Income Statement 2026-01-01 → 2026-03-31', section rows then the seven summary rows; STONE_COGS under COGS"`; `"balance sheet xlsx: 'Metal Position' sheet only when there is metal; K21 4.000 as a number"`; `"cash flow xlsx: Opening cash, Sales & receipts, Supplier & purchase payments, Operating expenses paid, Owner / equity, Net change, Closing cash"`; `"account statement xlsx: opening in the fourth column, dates as text, file account-530001-2026-01-01-2026-03-31.xlsx"`; port of `test_sheet_builders_shape`
  - `"format=pdf → 501 'PDF export is not available yet.' on the three statements; on the account statement → JSON"`
  - `"format=XLSX (any other value) → JSON"`
  - `"an account named in Arabic keeps its name in the Excel file"`
  - `"a 20,000-line account statement streams to the end"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/statements.test.ts test/unit/core/report-sheets.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(statements): statement routes with Python's Excel sheets; PDF answers 501 until Phase 14"`

### Task 5: KPIs (core, route, Excel)

**Files:**
- Create: `src/core/kpis.ts`
- Modify: `src/core/report-sheets.ts`, `src/routes/accounting/statements.ts`
- Test: `test/integration/core/kpis.test.ts`, `test/unit/core/report-sheets.test.ts`, `test/integration/routes/statements.test.ts`

**Interfaces:**
- Consumes: `trialBalance`, `incomeStatement`, `INVENTORY_KEYS`, `MONEY_AP_KEYS` (Task 3).
- Produces: `KpiReport`, `computeKpis(q, start, end)`, `kpiSheets(d)`; `GET /kpis?start&end&format`.

- [ ] **Step 1: Write the code**
  - **`computeKpis`** ([SCALE] 5), Python's `compute_kpis`: `days = end − start + 1`; snapshots from `trialBalance(q, start − 1 day)` and `trialBalance(q, end)` (current assets = ASSET net; inventory and its grams over `INVENTORY_KEYS`, all karats summed; AR; current liabilities = LIABILITY net; AP over `MONEY_AP_KEYS`); flows in one statement (credit sales = Σ AR `base_debit`; metal COGS grams = Σ METAL_COGS `metal_debit − metal_credit`, window by `entry_date`, Python's rule); the income statement. Averages `(open + close) / 2`; the ten ratios as Python with `null` on a zero denominator; `ccc = dso + dsi − dpo` from the unrounded parts; inputs at Python's places (`avg_*` and money 2, grams 3).
  - **`kpiSheets`:** Python's `_kpis_sheets` with `_KPI_ROWS`'s labels and inputs texts; a missing value prints `"n/a"` in the value column and `None` inside an inputs text.
  - Route `GET /kpis` (`requireAccounting`): `'xlsx'` → `kpis-{start}-{end}`; else JSON.
- [ ] **Step 2: Write the tests**
  - Port of `test_money_kpis_on_known_fixture`: `"days 30, dsi 70.71, turnover 0.42, dpo 12.86, gross margin 56.25, net margin 50.00, dso 52.50, ccc 110.36, current 11.00, quick 6.67"`
  - Port of `test_metal_turnover_uses_grams`: `"metal turnover 0.50; metal_cogs_grams 40.000"`
  - Port of `test_kpi_guards_return_none_on_zero_denominators`: `"every value is null with no activity"`
  - Port of `test_kpis_sheet_builder_shape`: `"ten rows, 'n/a' for a null value"`; `"ccc inputs print 'DSO None + DSI 70.71 − DPO 12.86' when DSO is missing"`
  - G7 and open point 2 on the Q1 set: `"cogs 750.00, avg_inventory 250.00 (open 0.00, close 500.00: metal 250.00 + stones 250.00), dsi 30.00, turnover 3.00, gross margin 40.00, quick 52.52, current 56.30, metal turnover 3.00 (Python: 600.00, 125.00, 18.75, 4.80, 52.00, 54.41)"`
  - [SCALE]: `"4 statements for 5 entries and for 60"`
  - Route: `"KPIs xlsx: title 'Financial KPIs 2026-06-01 → 2026-06-30 (30 days)', file kpis-2026-06-01-2026-06-30.xlsx"`; `"format=pdf → JSON"`; access as Task 4.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/core/kpis.test.ts test/unit/core/report-sheets.test.ts test/integration/routes/statements.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(kpis): financial KPIs with stone in COGS and stone stock, JSON and Excel"`

### Task 6: VAT return in Excel (waits for Phase 12's VAT return)

**Files:**
- Modify: `src/core/report-sheets.ts`, `src/routes/tax/routes.ts` (Phase 12's)
- Test: `test/unit/core/report-sheets.test.ts`, `test/integration/routes/vat-excel.test.ts`

**Interfaces:**
- Consumes: Phase 12's `VatReturnOut`, `vatReturn`, `GET /vat-return` (**waits**: Adjustment 1); `sendXlsx`.
- Produces: `vatReturnSheets(d: VatReturnOut): Sheet[]`.
- Also modifies (Phase 12's, Adjustment 14): `test/integration/routes/vat-return.test.ts`, `test/contract/phase-12/expenses-bank.contract.test.ts`.

- [ ] **Step 1: Write the code.** `vatReturnSheets`: Python's `_vat_sheets` (contract list; the transaction date as text). In Phase 12's route, replace the `format === 'xlsx'` 501 with `sendXlsx(reply, vatReturnSheets(data), \`vat-return-${year}-Q${quarter}\`)`. In Phase 12's `vat-return.test.ts`, rename `"format=xlsx → 501"` to `"format=xlsx → an Excel file"` (200, `XLSX_MEDIA_TYPE`, `filename="vat-return-{year}-Q{quarter}.xlsx"`), and drop the Phase 12 `NOT_IN_THE_RECORDING` row that pinned the 501.
- [ ] **Step 2: Write the tests**
  - Port of `test_exports`: `"VAT return sheets ['VAT Return', 'Transactions']"`
  - `"summary rows Output VAT 132, Input VAT 0, Net payable 132, Direction 'PAYABLE'; title 'VAT Return 2026 Q1 (2026-01-01 → 2026-03-31)'; file vat-return-2026-Q1.xlsx"`
  - `"a quarter with no VAT: NIL, an empty Transactions sheet with its title and headers"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/report-sheets.test.ts test/integration/routes/vat-excel.test.ts test/integration/routes/vat-return.test.ts test/contract/phase-12/expenses-bank.contract.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(tax): VAT return in Excel"`

### Task 7: The dashboard core (P8, P9, open point 1; waits for Phase 12's `vatReturn`)

**Files:**
- Create: `src/core/dashboard.ts`
- Modify: `src/core/ap.ts`, `src/routes/ap/routes.ts`
- Test: `test/integration/core/dashboard.test.ts`

**Interfaces:**
- Consumes: `beirutDate`, `localMidnightUtc`, `readRateRow`, `currentRate`, `StalenessConfig`, `KARAT_PURITY`, `isoformat`, `money`, `fixedHalfEven`, `arAging`, `apAging`, Phase 12's `vatReturn` (**waits**), `INVENTORY_EVENT`.
- Produces: `dashboardWindows(nowMs)`, `DashboardOut`, `buildDashboard(tx, nowMs, gold)`; `apAging(q: DbOrTx, asOf)`.

- [ ] **Step 1: Write the code**
  - **`apAging`:** take `q: DbOrTx` and drop its inner `readSnapshot`; Phase 11's `/aging` route wraps it in `readSnapshot`. Phase 11's tests that pass a `Db` still compile.
  - **`dashboardWindows(nowMs)`:** Python's `windows`: `today` = Beirut date of now; today, the week (7 Beirut days ending today) and the previous week as UTC `[start, end)` from `localMidnightUtc`.
  - **Which sales count** (open point 1 (a)): `status IN ('COMPLETED', 'PARTIALLY_REFUNDED')`; a line's kept units are `quantity − refunded_qty`.
  - **The sections**, all on `tx`, statements as [SCALE] 6:
    - Sales by Beirut day over the 14 days: `today_orders`, `today_revenue`, `week_revenue`, `prev_week_revenue`, the 7-day `chart_data`, `avg_invoice_value_today` (revenue ÷ orders, half-even, `'0.00'` with no order). Revenue sums `total_usd` (net after a partial refund).
    - Line figures today and this week in one statement: grams per karat `Σ weight_grams × kept` (3 places, JSON numbers), making `Σ making_charge × kept`.
    - Top sellers this week (`created_at ≥ week start`, no upper bound, as Python) (P8): grouped by code, name, karat; `units = Σ kept` (a JSON number), `revenue = Σ (final_price − refunded_amount)`; ordered by units, revenue desc, then code, name, karat; 5.
    - Profitability this week, lines with a cost basis (P9): revenue `Σ (final_price − refunded_amount) × (100 − discount_percent) / 100`; cost `Σ cost_basis_usd × kept / quantity + stone_cost_at_sale × kept`; grams `Σ weight_grams × kept`; gross half-even, `gross_margin_pct` and `profit_per_gram` half-even then JSON number / money, `null` on zero; `since` the UTC date of the earliest such sale; the whole block `null` with no such line.
    - Recent orders (any status), with the cashier's name; `created_at` through `isoformat`.
    - The rate: `readRateRow(tx)` and `currentRate(row, gold, nowMs)` (503 when none); `gold_rate_24k` = money of the newest history row's `rate_24k` or `null`; `gold_rate_is_stale`; `gold_rate_fetched_at` = `isoformat(fetchedAt)`.
    - Stock: non-depleted lots by karat (`grams_remaining` number, `lot_count`); one statement of scalar subqueries for coin and bar totals and type counts (active), low-stock count (Python's three rules), aging buckets and dead stock (boundaries from [SCALE] 9; lots by `acquired_at`, products active, not MELTED/INACTIVE, on hand > 0, by `created_at`), and the market valuation sums (`Σ remaining × purity`, `Σ on_hand × weight × purity`, products `Σ on_hand × COALESCE(cost_basis_usd, weight × purity × rate)` with the rate as a parameter; purity from `KARAT_PURITY` as a `CASE`).
    - Recent purchases: 5 by `occurred_at DESC NULLS LAST, id DESC`, supplier name or `"—"`, `item_count`, `occurred_at` through `isoformat` or `null`.
    - Receivables from `arAging(tx, today)`, payables from `apAging(tx, today)`, mapped to Python's keys (`metal_owed_by_karat` values as JSON numbers).
    - GL live = `EXISTS (SELECT 1 FROM gl_journal_entries)`; when live, `cash_bank_balance` = base sum over active bank accounts' lines, and `vat_position` from `vatReturn(tx, year, quarter of today)` with `period_label` `Q{q} {year}`; else both `null`.
    - Loss prevention this week, one statement: voids = `ORDER_VOID` rows with `ref_type = 'order'` (P8); rate overrides = `GOLD_RATE_OVERRIDE_SET` rows; excess-discount orders = counted sales with `discount_percent > settings.max_discount_percent` (0 with no settings row).
  - Assemble in `_PAYLOAD_KEYS` order.
- [ ] **Step 2: Write the tests** (ports of `test_dashboard`, then the fixes)
  - `"windows: seven Beirut days ending today; 2026-06-15T20:59:59Z is the 15th, 21:00:00Z the 16th; in January the day turns at 22:00:00Z"`
  - `"weight by karat K21 10.000, K18 3.000; making 50.00; avg invoice 300.00, and 0.00 with no orders"`
  - `"valuation: pure gold 799.20, products 500.00"`; `"a rate stored as 84.31 values the stock at 126.46"`
  - `"aging, dead stock and low stock: a 365-day product is not dead, a 366-day one is"`
  - `"cash balance 1188.99 over active accounts only; 0.00 with no accounts or lines"`; `"a dormant GL → cash_bank_balance and vat_position null"`
  - `"loss prevention 1 void, 1 override, 1 order over the 10% limit"`; `"profitability 70.00, 28.00, 14.00 leaving out a line with no cost; null when no line has a cost"`
  - P8: `"a 3-line order voided through POST /api/orders/{id}/void writes 4 ORDER_VOID rows and counts 1 (Python 4)"`; `"two chains on one line count 2 units (Python 1); equal units → the higher revenue first"`
  - P9: `"the audit ring: 855.00 with a 300.00 stone costing 180.00, cost basis 450.00, 5.000 g, 10% off → gross_profit '139.50', gross_margin_pct 18.13, profit_per_gram '27.90' (Python 405.00)"`
  - Open point 1: `"3 coins at 100.00 (line cost basis 240.00; 8.000 g and making 10.00 each), one refunded through Phase 10's refund route → today_revenue 200.00, units 2, grams 16.000, making 20.00, gross profit 40.00 (Python: the order is left out)"`; `"a fully refunded order and a voided order count nowhere"`; `"a partly refunded order over the discount limit counts as an excess-discount order"`
  - `"an override sets inventory_value.rate_24k (81.17) but not gold_rate_24k (78.43), and is never stale"`
  - `"no rate at all → 503 with Phase 4's text"`
  - [SCALE]: `"the same number of statements for a small shop and for one with 200 more orders, lots and products"` (`countQueries`, GL live in both)
  - `"apAging(tx) inside a snapshot sees the same rows as the route's"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/core/dashboard.test.ts test/integration/routes/ap-reports.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(dashboard): one-snapshot dashboard; voids per order, units by quantity (P8), profit with stone and discount (P9), partly refunded sales kept"`

### Task 8: The dashboard route

**Files:**
- Create: `src/routes/dashboard/routes.ts`
- Modify: `src/app.ts`
- Test: `test/integration/routes/dashboard.test.ts`

**Interfaces:**
- Consumes: `buildDashboard`, `readSnapshot`, `requireAdmin`, `config.gold`.
- Produces: `dashboardRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; gold: StalenessConfig; clock?: () => number }>` (`clock` defaults to `Date.now`; tests pass a fixed one).

- [ ] **Step 1: Write the code.** `GET /dashboard` with `requireAdmin`: `readSnapshot(db, (tx) => buildDashboard(tx, clock(), gold))`. Register at `/api/reports` in `app.ts`.
- [ ] **Step 2: Write the tests**
  - `"401 without a session; a cashier and an accountant → 403 'Admin access required'; an admin → 200"`
  - `"the payload's keys are Python's _PAYLOAD_KEYS, in order"`
  - Port of the money-leaf test: `"every money leaf is a string ^-?\\d+\\.\\d{2}$; grams, units and gross_margin_pct are numbers"` (Python's `_MONEY_PATHS`, `_NUMBER_PATHS`, `_OTHER_PATHS`)
  - `"the dormant shop: no money leaf is a number; cash, VAT and profitability are null"`
  - `"no rate → 503"`; `"trailing slash → 404"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/dashboard.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(dashboard): GET /api/reports/dashboard for admins"`

### Task 9: The dashboard comparison oracle, updated on purpose (design §10)

**How and why the oracle is updated.** `jewelry_backend/tests/dashboard_oracle.py` holds `legacy_dashboard`, a frozen copy of Python's dashboard that every query runs through in sequence; Python's own test asserts its live dashboard is byte-identical to it. It encodes P8 and P9 (it counts lines as units, counts every `ORDER_VOID` row, and computes profit without stone or discount) and leaves partly refunded sales out, so Node cannot match it. The Python tree stays read-only (C1), so the update is a copy: `tools/ref/dash_oracle.py` defines `updated_dashboard`, `legacy_dashboard`'s body copied unchanged except for edits each marked with its finding in a comment:
1. **P8, units:** top sellers select and order by `sum(quantity − refunded_qty)` instead of `count(OrderItem.id)`, revenue `sum(final_price − refunded_amount)`, tie-break revenue desc, code, name, karat.
2. **P8, voids:** loss prevention is inlined from `dash.loss_prevention`, with `InventoryLedger.ref_type == "order"` added to the void count.
3. **P9, profit:** profitability is inlined from `dash.profitability`: it loads the lines (as Python does) and sums in `Decimal`: revenue `(final_price − refunded_amount) × (100 − discount_percent) / 100`, cost `cost_basis_usd × kept / quantity + stone_cost_at_sale × kept`, grams `weight_grams × kept`, same quantize.
4. **Open point 1:** every `Order.status == COMPLETED` becomes `status in (COMPLETED, PARTIALLY_REFUNDED)`, and the inlined weight and making sums (from `dash.gold_weight_sold_by_karat` and `dash.making_charges`) use kept units. With open point 1 (b), this edit is dropped and edits 1 and 3 use `quantity` and `final_price`.
5. **Output only, not behaviour:** naive SQLite datetimes print with `+00:00`, as Python prints them on Postgres.

Everything else (sales totals, chart, rate, valuation, stock, purchases, AR, AP, cash, VAT) is Python's code, called unchanged. The script records both oracles' answers, so the recording also shows Python's "before" for each planned difference.

**Files:**
- Create: `tools/ref/dash_oracle.py`, `tools/ref/dash-oracle.sh`, `test/contract/phase-13/dashboard-oracle.contract.test.ts`
- Generate: `test/contract/phase-13/dashboard-oracle.json`
- Modify: `tools/ref/README.md`

**Interfaces:**
- Consumes: Python's `tests.dashboard_oracle.legacy_dashboard`, `app.core.dashboard`, `app.core.gold_api.get_current_gold_rate`, `app.core.gl`, `app.core.bank.adopt_seeded_accounts`, `app.core.coa_seed`; Node's `buildDashboard`, `createTestDatabase`.
- Produces: the oracle recording.

- [ ] **Step 1: Write the script** (`dash_oracle.py`, built as `ap_oracle.py`, run with `python -I` and the backend directory as an argument):
  - Before any app import: `sys.modules['app.config']` = a stub module whose `settings` holds only `gold_refresh_minutes = 15` and `gold_alert_failure_threshold = 3` (Node's defaults); `sys.modules['app.db.session'] = None`. Checked during planning: `app.models`, `app.db.base`, `app.core.dashboard`, `gold_api`, `gl`, `bank`, `coa_seed`, `tax`, `ar`, `ap` and `tests.dashboard_oracle` import with this stub and read no setting at import.
  - Pin `get_current_gold_rate`'s clock: replace `app.core.gold_api.datetime` with a `datetime` subclass whose `now(tz)` returns the case's `now`.
  - The shop: `_seed_shop`, `_seed_gold_rate` and their helpers copied unchanged from `tests/test_dashboard_concurrent.py` (that module imports `app.api.reports`, which needs `app.db.session`), with `_make_shop`'s three chain heads, on an in-memory SQLite engine (`StaticPool`).
  - Four cases, each its own database:
    - `live`: `_seed_shop` at `NOW = 2026-06-15T22:30:00Z`.
    - `override`: `live` plus Python's 81.17 override set two hours earlier.
    - `dormant`: `_seed_gold_rate` only.
    - `audit`: the gold rates, two users, settings (10% limit), the audit ring (P9), a voided 3-line order with its umbrella row and three line rows (`ref_type 'product'`) (P8), a 2-unit chain line (P8), a 3-coin order with one refunded and a 20% discount (open point 1).
  - For each case it writes `{ name, now, tables, legacy, updated }`: `tables` is every non-empty table except the chain heads, in `Base.metadata.sorted_tables` order, rows as JSON (Decimal → string, datetime → ISO with `+00:00`, date → ISO, enum → value).
  - `dash-oracle.sh`, as `ap-oracle.sh`: sources `ref-env.sh`, runs from the backend directory, writes `test/contract/phase-13/dashboard-oracle.json`.
- [ ] **Step 2: Write the replay** (`dashboard-oracle.contract.test.ts`). Per case: a fresh migrated database (no seed), load each table with `INSERT INTO t (cols) SELECT cols FROM json_populate_recordset(NULL::t, $1)` over the columns both sides have, filling `order_items.line_no` by position within its order (Node's only extra NOT NULL column); then `readSnapshot(db, (tx) => buildDashboard(tx, Date.parse(now), { refreshMinutes: 15, alertFailureThreshold: 3 }))`.
  - `"Node's dashboard equals the updated oracle on every case"`
  - `"the legacy and updated oracles differ only where planned"`: the differing leaf paths are exactly `top_sellers` (P8), `loss_prevention.order_voids` (P8), `profitability` (P9) and, in `audit`, the open point 1 paths (`today_orders`, `today_revenue`, `week_revenue`, `chart_data`, `avg_invoice_value_today`, the weight lists, `making_charges_*`, `loss_prevention.excess_discount_orders`); each names its finding.
  - `"the live case keeps Python's figures: today_orders 3, today_revenue 1234.86, avg 411.62, week 2065.34, previous week 1010.01, making 56.08, aging {2, 2, 3, 3}, dead stock 2, VAT 67.34 PAYABLE Q2 2026, cash 17891.06"`
  - `"P9 on the live case: gross profit 400.71, margin 23.38, per gram 11.59 (legacy 409.07, 23.76, 11.83)"`; `"P8 on the live case: units RNG-21 4, CHN-18 4, COIN-24 4, BRC-22 1 (legacy 4, 3, 2, 1)"` (hand-worked; the run confirms them)
  - If `receivables` or `vat_position` differ, the cause is Phase 9's R8/S8 rules or Phase 12's G8: name it and list it as planned, never change the oracle to hide it.
- [ ] **Step 3: Run:** `tools/ref/dash-oracle.sh && npx vitest run test/contract/phase-13/dashboard-oracle.contract.test.ts && npm run lint && npm run typecheck`
- [ ] **Step 4: Commit:** `git commit -m "test(contract): dashboard comparison oracle, updated on purpose for P8, P9 and partly refunded sales"`

### Task 10: Phase-13 recording and replay

**Files:**
- Create: `tools/ref/seed-reports.sql`, `test/contract/phase-13/requests.json`, `test/contract/phase-13/reports.contract.test.ts`
- Generate: `test/contract/phase-13/recording.json`
- Modify: `tools/record/record.ts`, `tools/record/contract-types.ts` (`contentDisposition`), `test/helpers/contract.ts`, `test/unit/helpers/contract.test.ts`, `tools/ref/README.md`

**Interfaces:**
- Consumes: `readXlsx` (Task 1); `replayRecording`, `PlannedDifferences`, `node422`, `seedReferenceUsers`, `runSqlFile`, `expectPinned`, `createTestDatabase`, `seedDatabase`, `buildApp`.
- Produces: the recording.

- [ ] **Step 1: Read Excel answers as cells; record the attachment header** (Adjustment 14; Phase 14 builds on both).
  - In `recordStep`, when the media type is `XLSX_MEDIA_TYPE`, read `arrayBuffer()` and record `readXlsx(bytes)` as the body; in `replayRecording`, read `res.rawPayload` the same way. Every other answer is read as today.
  - `RecordedResponse.contentDisposition?: string`: the recorder and the replay fill it when the header is present. It is compared only when the recorded step has it, so earlier recordings (Phase 10's CSV included) compare as before.
  - Tests, in the existing `test/unit/helpers/contract.test.ts`: `"a recorded step without contentDisposition ignores Node's header"`, `"a recorded contentDisposition must match"`.
- [ ] **Step 2: Write `seed-reports.sql`**, one DO block run after `seed-accounting.sql`; it refuses any database but `jewelry_ref` or `jewelry_test_%`; every `created_at` fixed.

  | Rows | Values |
  |---|---|
  | System accounts, the chart's codes and names (`coa.ts`) | `ref_sys_cash` CASH 530001, `ref_sys_cash_lbp` CASH_LBP 530011 (LBP), `ref_sys_bank` BANK 512201, `ref_sys_metal_inv` METAL_INVENTORY 370011 (DUAL), `ref_sys_stone_inv` STONE_INVENTORY 370013, `ref_sys_clearing` METAL_CLEARING 370019 (DUAL), `ref_sys_vat_out` VAT_PAYABLE 442701, `ref_sys_obe` OPENING_BALANCE_EQUITY 101901 (DUAL), `ref_sys_sales` SALES_REVENUE 701000, `ref_sys_metal_cogs` METAL_COGS 611701 (DUAL), `ref_sys_stone_cogs` STONE_COGS 611703, `ref_sys_rent` RENT_EXPENSE 626310 |
  | Bank accounts | `ref_bank_cash` (CASH, type CASH, USD), `ref_bank_lbp` (CASH_LBP, CASH, LBP), `ref_bank_bank` (BANK, BANK, USD), active |
  | Periods | 2026 months 1, 2, 3 OPEN (`ref_period_202601`…`03`) |

- [ ] **Step 3: Write `requests.json`**, in this order:
  - **A, access:** `dashboard-without-session` (401), `statements-without-session` (401), `login-cashier`, `income-as-cashier` (403), `dashboard-as-cashier` (403), `login-accountant`, `dashboard-as-accountant` (403 `Admin access required`), `login-admin`.
  - **B, the books** (admin): `seed-coa`; the seven Review Focus 1 entries through `POST /api/accounting/journal-entries`, on the `ref_sys_*` ids, dated 2026-01-02, 01-05, 01-08, 01-15, 01-20, 02-01, 02-10 (the LBP lines with `currency 'LBP'`, `fx_rate '89500'`; the gold lines with grams and `K21`).
  - **C, JSON:** `income-q1` (2026-01-01 to 03-31), `income-2025-jan` (empty), `balance-mar` (`as_of=2026-03-31`), `balance-2025` (`2025-12-31`, empty), `cashflow-q1`, `account-cash-q1` (`ref_sys_cash`), `account-lbp-q1`, `account-unknown`, `kpis-q1`, `kpis-2025-jan` (every value null), `income-missing-start`, `balance-bad-date` (`2026-02-30`), `kpis-missing-end`.
  - **D, Excel:** `tb-xlsx` (`as_of=2026-03-31`), `gl-xlsx` (`ref_sys_cash`, Q1), `income-xlsx`, `balance-xlsx`, `cashflow-xlsx`, `account-xlsx`, `kpis-xlsx`, `kpis-empty-xlsx`, `vat-xlsx` (`year=2026&quarter=1`).
  - The dashboard's own figures are not recorded (they depend on the day the recording runs); Task 9's oracle covers them.
- [ ] **Step 4: Write `reports.contract.test.ts`**
  - **`planned`**, exactly these (drop a row if the recording already shows Node's answer):

    | Step | Finding | Node's answer |
    |---|---|---|
    | `income-q1`, `income-xlsx` | G7 | STONE_COGS 150.00 in `cogs_lines`; cogs 750.00, gross 500.00, opex 300.00 (Python 600.00, 650.00, 450.00); the sheet's section and summary rows likewise |
    | `balance-mar`, `balance-xlsx` | G7 | `metal_position` `[K21 4.000]` (Python `-6.000`); the Metal Position sheet likewise |
    | `cashflow-q1`, `cashflow-xlsx` | G7, open point 2 | sales 1382.00, purchases −1250.00, expenses −300.00, owner 7100.00, net 6932.00, `reconciles` true (Python: sales 4476332.00, purchases −850.00, expenses −300.00, owner 8957000.00, other −400.00, net 13431782.00, false) |
    | `kpis-q1`, `kpis-xlsx` | G7, open point 2 | cogs 750.00, gross profit 500.00, avg inventory 250.00, dsi 30.00, dpo.cogs 750.00, ccc.dsi 30.00, turnover 3.00, gross margin 40.00, quick ratio 52.52 with inventory 500.00 (Python 600.00, 650.00, 125.00, 18.75, 600.00, 18.75, 4.80, 52.00, 54.41, 250.00) |
    | `account-unknown` | Python 500 | 404 `Account not found` |

  - **`NOT_IN_THE_RECORDING`**, each with an existing `pinnedBy`:

    | Difference | Pinned by |
    |---|---|
    | Dashboard figures (P8, P9, open point 1), stable orders, `occurred_at` null, the override rate | `test/contract/phase-13/dashboard-oracle.contract.test.ts`, `test/integration/core/dashboard.test.ts` |
    | Beirut windows, fixed statement count, 503 with no rate, key order, money leaves as strings | `test/integration/core/dashboard.test.ts`, `test/integration/routes/dashboard.test.ts` |
    | `format=pdf` → 501 until Phase 14 (Phase 14's Task 5 renames the test and rewrites this row) | `test/integration/routes/statements.test.ts` |
    | Never `-0.00`, FX other lines, year close left out, tie → lowest `line_no`, code-point order | `test/integration/core/statements.test.ts` |
    | Column widths, bold cells, Arabic text, streaming, safe filenames | `test/unit/core/xlsx.test.ts`, `test/unit/routes/download.test.ts`, `test/integration/routes/statements.test.ts` |
    | [SCALE] statement counts | the core test files above |
    | Trailing slash → 404, 414, NUL | the route test files above |
  - **Tests:** `"every planned difference names a recorded step"`, `"every NOT_IN_THE_RECORDING entry is pinned by a file that exists"` (`expectPinned`), `"Node matches the FastAPI recording for phase 13, apart from the planned fixes"` (60 s timeout).
- [ ] **Step 5: Record**
  1. Start the feed stub and `tools/ref/run-ref.sh &` fresh; wait for `/health`.
  2. Run `psql jewelry_ref -f tools/ref/reset-ref.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-accounting.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-reports.sql && npm run record -- phase-13`. Auto-posting stays off.
  3. Stop uvicorn and the stub; confirm ports 8000 and 8099 are free. Check `grep -c eyJ test/contract/phase-13/recording.json` → 0, and that every `*-xlsx` step's body has `sheets`.
  4. Check the recording shows what this plan expects: `cashflow-q1` with sales `4476332.00` and `reconciles` false; `balance-mar` with K21 `-6.000`; `income-q1` with cogs `600.00`; `account-unknown` 500; `tb-xlsx` with number cells.
- [ ] **Step 6: Run and commit**
  - `npx vitest run test/contract/phase-13 && npm run lint && npm run typecheck`, then the earlier phases' replays one file at a time (CPU rule). Expected: all pass.
  - `git commit -m "test(contract): phase-13 recording with Excel answers as cells, replayed with planned differences (G7)"`

### Task 11: Phase 13 close-out

**Files:**
- Create: `reports/phase-13.md` (generated)
- Modify: `reports/equivalent-mutants.json`, tests where mutants survive

- [ ] **Step 1: One combined whole-branch review** (opus): `superpowers:requesting-code-review` + `ponytail:ponytail-review` + the `security-audit` lens on the branch against its base. Focus:
  - `requireAccounting` on every statement, trial balance, general ledger and VAT route; `requireAdmin` on the dashboard
  - no 500 on any query input: NUL, a 10,000-character `account_id`, year 0, `start` after `end`, `format` and `lang` of every shape
  - the `Content-Disposition` filename (header injection through an account code), and exceljs's dependency advisories (Adjustment 11)
  - SQL only through Drizzle or parameterised `sql`; the purity `CASE` built from constants
  - money: every figure exact at its scale, half-even where Python quantizes, no float until a JSON number Python also printed
  - the dashboard holds one connection and no lock; no write anywhere in the phase
- [ ] **Step 2: One fix wave.** Small fixes may go in directly; each one gets its test.
- [ ] **Step 3: ONE mutation run**, `TZ=UTC`.
  1. Copy `backend-new/reports/mutation/stryker-incremental.json` (main checkout) into this worktree's `reports/mutation/`. Clear survivors recorded for lines that no longer exist.
  2. `npm run test:coverage && TZ=UTC npm run mutation`.
  3. A local Timeout is not a kill: re-run each with `--mutate "file:L-L"`.
  4. Kill every survivor with a sharper test, or list it in `equivalent-mutants.json` (keyed `file:line:mutator`) with the reason. Likely candidates: the column width floor, the `"—"` supplier, the unreachable "no counterpart and cash id" branch. Never lower a target or widen an exclude.
- [ ] **Step 4: Metrics gate.** `npm run metrics -- phase-13`. Expected: exit 0, with `src/core` at 95/90/85, the rest at 85/80/70, complexity ≤ 10, and 0 tsc, ESLint or `any` errors. Commit with `git commit -m "chore: phase 13 metrics report"`.
- [ ] **Step 5: ZAP baseline** (`zap-scan`, the native baseline) against `http://localhost:8001` on a throwaway local database, with real admin and accountant session cookies substituted into the headers (ZAP's `${ENV}` does not substitute there). The app is the owner's own.
- [ ] **Step 6: `playwright-cli` click-through.**
  - **Setup:** a throwaway database with `npm run db:migrate && npm run db:seed`, `seed-accounting.sql` and `seed-reports.sql`, the Review Focus 1 entries posted through the journal screen or API; Node started with `npx tsx src/server.ts` on :8001 with the environment passed explicitly (database URL, `JWT_SECRET`, development mode); the frontend `node-backend` on :3000 with the same `JWT_SECRET`.
  - **Steps:**
    1. **`/admin/accounting/statements`:** the three tabs for Q1 2026 show Review Focus 1's figures; each Excel button saves a file that opens with Python's sheets; the PDF button shows the server's refusal text.
    2. **`/admin/accounting/kpis`:** Q1 figures; the Excel file.
    3. **`/admin/accounting/trial-balance`** and **`general-ledger`:** the Excel files (no more refusal).
    4. **`/admin/accounting/tax`:** Q1 2026 VAT return and its Excel file.
    5. **`/admin/dashboard`:** after a sale, a 3-line void and a partial refund through the till, the tiles show 1 void, units by quantity, the net revenue and a profit that counts the discount.
  - Take screenshots. Fix what looks wrong, with a test per fix.
- [ ] **Step 7: Chain checks on that database.** `GET /api/ledger/verify` → `intact`; `verifyInventoryChain` and `verifyGlChain` print `ok` (Phase 13 writes nothing; the checks prove it).
- [ ] **Step 8:** `superpowers:finishing-a-development-branch`: squash merge (after Phase 12), push, then `/graphify . --update` from the project root. The frontend `node-backend` branch is untouched.

---

## Self-review

- **Spec coverage:**
  - Routes: income statement, balance sheet, cash flow, account statement (Tasks 3–4), KPIs (Task 5), the dashboard (Tasks 7–8). Excel: trial balance and general ledger (Task 2), the three statements and the account statement (Task 4), KPIs (Task 5), VAT return (Task 6): all eight Python exports. Recorded and replayed in Task 10.
  - Fixes: G7 in Task 3 (all three parts), carried into KPIs in Task 5 and recorded in Task 10; P8 and P9 in Task 7, compared with the updated oracle in Task 9.
  - Design §10's dashboard oracle: Task 9, with how and why it is updated stated at the top of the task.
  - Phase 14's PDFs: named functions and the 501 they replace (Interfaces block).
  - The ported Python tests are named in each task.
- **Types:** `Cell`, `Sheet`, `XlsxBody`, `StatementLine`, `IncomeStatement`, `BalanceSheet`, `CashFlow`, `KpiReport`, `DashboardOut` are each defined once. Phase 6's `TrialBalance` and `AccountLedger`, Phase 9's and Phase 11's `AgingOut` are used as built. Phase 12's `VatReturnOut` is used exactly as the Interfaces block assumes.
- **Precedence:** each route builds its data before choosing JSON, Excel or PDF, as Python, so an unknown account is 404 whatever the format.
- **Proportion:** no code blocks. Signatures, rows, values and test names only; the SQL is described by what each statement returns.

## Open points for the owner

Answer "use recommendations", or pick per point. The plan is written with the recommended defaults.

**Combined numbering:** these are points 6–8 of `docs/plans/2026-12-09-phases-12-14-open-points.md` (1 here = 6, 2 = 7, 3 = 8). The dashboard's VAT tile and the VAT Excel file follow the answer to combined point 2 (Phase 12's VAT-payment rule).

1. **Sales with one item returned, on the dashboard.** Today, when a customer returns one ring from a three-ring sale, the whole sale disappears from the dashboard: today's sales, the week's chart, grams sold, units, making charges and profit all drop the two rings that were kept.
   - (a) **Count what was kept: the sale's total after the return, the units, grams and profit of the items kept.** A sale returned in full, or voided, still counts nowhere. Cost: about half a day more, inside this phase; the dashboard no longer matches the old app's numbers on those days.
   - (b) Keep today's rule: a sale with any return leaves the dashboard. Cost: on a day with a partial return, sales, units and profit are understated by the items kept.
   - **Recommended: (a).**
2. **Stones as stock in the accountant's reports.** Gold and finished pieces count as stock in the KPIs (days of stock, quick ratio), and paying a supplier for them is "Supplier & purchase payments" in the cash flow. Stones bought for stock are left out: the KPIs ignore them and the cash flow lists the payment under "Other". (G7 already moves the stone's cost into the cost of goods sold.)
   - (a) **Treat stone stock like the rest of the stock** in the KPIs and the cash flow. Cost: the KPI figures differ from the old app's for a shop holding stones.
   - (b) Keep today's rule. Cost: a stone-heavy month shows its stone payments as "Other", and days of stock leave the stones out.
   - **Recommended: (a).**
3. **The language of the Excel files.** The old app's Excel files are in English whatever the screen's language; names typed in Arabic (accounts, products) appear in Arabic as typed.
   - (a) **Keep English files, as today.** Cost: none.
   - (b) Arabic headings and right-to-left sheets when the screen is in Arabic. Cost: about half a day plus a small screen change (the screens do not send the language with an Excel request today).
   - **Recommended: (a).**

**Contradictions found between the sources** (the plan follows the recommended reading):
- **C1.** Design §9 says the dashboard's comparison file `tests/dashboard_oracle.py` "is updated on purpose", but the Python tree is a read-only reference (`tools/ref/README.md`; the planner rules), and Python's own test needs the frozen file as it is. **Recommended:** keep Python's file unchanged and make the updated oracle a marked copy in `tools/ref/dash_oracle.py` that also records the frozen "before" (Task 9).
- **C2.** The feature guide lists the statements "as JSON, Excel, or PDF" under Phase 13; design §9 puts the financial statement PDFs in Phase 14. **Recommended:** design wins: `format=pdf` answers 501 until Phase 14, as Phase 9 did for customer statements.
- **C3.** Python's `cash_flow` docstring says it "asserts reconciliation", but the code only reports `reconciles`. **Recommended:** report it, as the code does; with G7 fixed it holds.

## Owner decisions

Owner, 2026-12-09: "Use recommendations" — every point in `2026-12-09-phases-12-14-open-points.md` takes its recommended answer (a), and the 17 decisions already taken stand.
- 6 (a) a partly returned sale counts what was kept; 7 (a) stone stock counts as stock in the KPIs and the cash flow; 8 (a) Excel files stay in English.
