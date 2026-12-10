# Node Rebuild: Phase 9 (Customers Who Owe the Shop, AR) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve Python's 8 JSON AR routes from Node with Python's shapes and messages: credit customers (list, create), invoices (list, create), customer payments (receipts), aging, the customer statement and the AR check against the books. The two PDFs (statement and invoice) come in Phase 14. The phase fixes S1 (hand-picked payment allocations are checked, in one shared function that Phase 12 reuses), S3 (statements start from the balance before their first day) and S8 (aging is really "as of" its date, and LBP is converted to USD). It also gives Phase 10 the four functions a credit sale and its void need (P5).

**Architecture:**
- **Core (`src/core/`), split by responsibility:**
  - `ar.ts`: customers, open balances, the credit limit, standalone invoices, receipts, aging, statement, verify, and the four Phase 10 functions (credit-sale invoice, the locked read and the void).
  - `allocations.ts` (pure): S1's shared check of hand-picked allocations, oldest-first (FIFO) allocation, and the paid/partial rule. Phase 12's vendor payments reuse it.
  - `gl-fx.ts` (pure): Python's `settlement_legs` (control legs at the invoice's rate, the cash leg at the tender's rate, the FX gain or loss plug) and `TENDER_KEYS`. Phase 12 reuses both.
  - `subledger.ts` (pure): the aging buckets and the running statement, shared with Phase 11's AP side of S3 and S8.
  - `gl.ts`: exports `nextDocNo`, Python's `_next_doc_no` on the existing `gl_entry_sequence` upsert.
  - `gl-postings.ts`: `arInvoiceLines` + `postArInvoice`, `arReceiptLines` + `postArReceipt`, in Phase 6's builder-plus-poster style.
- **Routes:** `src/routes/ar/`, registered at `/api/accounting/ar`. They follow Phases 2–8: `preValidation` auth hooks, Zod schemas with Pydantic-shaped 422s, one transaction per write, the house lock order.
- **Every lock is taken first, then checked (G4).** A write locks the customer row `FOR NO KEY UPDATE`, then the invoices it touches `FOR NO KEY UPDATE`, then (auto-posting on) Phase 6's inventory head and GL head inside `postEntry`, then the `gl_entry_sequence` rows (the JE number, then the AR or RC number).
- **Contract:** Python's answers are recorded as phase-09 against `jewelry_ref` (`seed-accounting.sql` plus a new `seed-ar.sql`) and replayed against Node. The recording reuses Phase 7's id capture.
- Choices made for scalability rather than copied from Python are marked **[SCALE]**.

**Tech Stack:** Fastify 5.12.8, TypeScript 6 strict ESM with `.js` import suffixes, Zod 4.6.7, Drizzle 0.45.4 / drizzle-kit 0.31.11 on Postgres 17, decimal.js 10.6.0 (through `src/core/money.ts`), Vitest 5.1.2, StrykerJS 10.1.1. **No new dependencies and no migration.** Every Drizzle call this plan pins is already used in the code (`.for('no key update')`, `.returning()`, `onConflictDoUpdate`, `sql` templates, `inArray`). Check Context7 before using any other library API.

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 9 (and Phase 10's P5), §5, §7, §8, §10, §11 (G9: Beirut day), §11a, §12 (an index change, if any, is a migration in the fix's phase).
- `backend-new/docs/feature-guide.md`: "Phase 9 — Customers who owe the shop".
- `backend-new/docs/audit-2026-11-29.md`: S1 (`app/core/ar.py:209-216`, `app/core/expenses.py:142-149`), S3 (`app/core/ar.py:307`), S8 (`core/ar.py:268-282`), P5 (`orders.py:523-867`, the needs Phase 10 has of this phase), G9.
- Carries: none is addressed to Phase 9 (grep of `docs/plans/carries/` for AR, receivable, customer, invoice, statement, aging, allocation). `accountant-revisit.md`'s last line (a void with auto-posting off leaves the sale posted) touches credit sales; see "Side effects".
- Python reference (read-only), in `jewelry_backend/`:
  - API: `app/api/ar.py` (router `/accounting/ar`, every route `require_accounting`); the credit path of `app/api/orders.py` (checkout lines 368–430, void 523–655)
  - Core: `app/core/ar.py` (`_next_doc_no`, `customer_open_balance`, `check_credit_limit`, `create_invoice_from_order`, `verify_ar_control`, `post_standalone_invoice`, `post_receipt`, `_apply_to_invoice`, `_bucket`, `compute_aging`, `customer_statement`), `app/core/gl_fx.py` (`settlement_legs`), `app/core/gl_postings.py` (`post_sale` with `cash_key "AR"` for CREDIT), `app/core/gl_replay.py` (AR documents are "not replayed": they post from their create functions), `app/core/dashboard.py:250` (receivables tile calls `compute_aging`; Phase 13)
  - Schemas and models: `app/schemas/ar.py`; `customers`, `ar_invoices`, `ar_invoice_lines`, `ar_receipts`, `ar_receipt_allocations`, `gl_entry_sequence`
  - Tests ported below: `test_ar_api`, `test_ar_core`, `test_ar_receipts`, `test_fx`, the AR case of `test_gl_lock_order`. `tests/gl_replay_oracle.py` has no AR documents (AR posts outside the mappers), and no write-off exists anywhere in Python.
- Frontend callers, in `jewelry_frontend/src/` (branch `node-backend`):
  - `lib/accounting.ts` `ar`: `listCustomers` (reads `items[].id, name, currency, credit_limit, open_balance`), `createCustomer({name, credit_limit?})`, `createReceipt({customer_id, receipt_date, amount, payment_system_key: "CASH", currency, fx_rate})` (reads `receipt_no`, `unapplied_amount`), `aging(asOf)` (reads `totals["0_30" … "90_plus"]`, `grand_total`), `verify()`. `listInvoices` and `createInvoice` are defined but unused.
  - `app/admin/accounting/receivables/page.tsx` (+ `page.test.tsx`): the statement PDF only (`format=pdf&lang`), Phase 14. The dashboard's receivables tiles are Phase 13's.

**Prerequisite:** Phases 7 and 8 are built. Branch `feat/phase-9-receivables` is cut from Phase 8's tip (merge order 7 → 8 → 9 → 10 → 11).

---

## Adjustments for parallel phases

These override the tasks below where they differ.

1. **Base and rebases.** Phase 9 starts in its own worktree `backend-new-phase-9`, cut from Phase 8's tip (`feat/phase-8-melt-buyback`, e8115a9 or later: Phases 0–8). After Phase 7 and Phase 8 squash-merge into `main`, the controller rebases this branch onto `main` (`git rebase --onto main <phase-8 tip>`). Phase 9 merges before Phase 10, so Phase 10 rebases onto Phase 9's merge, and Phase 11 onto Phase 10's.
2. **Nothing here waits for Phases 10 or 11.** Phase 9 calls no name planned in another of Phases 9–11. It provides names to them ("Interfaces with Phases 9–11"). Phase 10's credit checkout and void call Phase 9's four functions, so Phase 10's tasks that call them wait for Phase 9's Task 9 and a rebase.
3. **Migrations.** Phase 9 adds none ([SCALE] 7). If an owner decision adds one, generate it with drizzle-kit after the newest migration on the base (`0010_stock_take_count_time` today). Never hard-code its number or hand-merge `drizzle/meta/_journal.json`. On a journal conflict during a rebase, drop Phase 9's SQL, snapshot and journal entry, rebase, and generate again.
4. **Files other phases also edit:** `src/core/gl.ts`, `src/core/gl-postings.ts`, `src/core/fields.ts`, `src/routes/accounting/schemas.ts` (one line), `src/app.ts`, `test/helpers/app.ts` (`holdRowLock`'s table list), `tools/ref/README.md`. A rebase conflict there is a union: keep both sides.
5. **Shared fields** (`src/core/fields.ts`): every free-text input and every string path or query parameter uses `textField`, or a NUL becomes a Postgres 22021 500. No AR text input lands in a btree index that a request writes (ids are looked up before any insert), so no `shortTextField` is needed.
6. **Locks** (Phase 3 Ruling 8): `customers` and `ar_invoices` rows are locked `FOR NO KEY UPDATE` (FKs point at both). Phase 9 has no hard delete, so it takes no `FOR UPDATE` lock. Order: customer → its invoices → inventory head → GL head → `gl_entry_sequence` rows.
7. **Routes:** no Phase 9 route is a `/` path, so `prefixTrailingSlash` is not added.
8. **Contract registers:** a narrow `planned` list plus a `NOT_IN_THE_RECORDING` register whose `pinnedBy` tests exist (`expectPinned`). The recording runs the Python reference on port 8000 against `jewelry_ref` only. The controller serialises it with other phases' recordings (one reference at a time).
9. **Frontend:** no frontend task. The screen already reads Python's keys; the statement PDF button answers 501 until Phase 14 (see "Contract with the frontend").
10. **Leaner close-out:** Task 11 is the lean close-out. The controller may make small review fixes directly.
11. **CPU:** while another phase's mutation run is going, run only single test files. The first full `npm test` waits until that run ends.

## Shared names with earlier phases (built or planned)

The rule for names that are planned but not built: **if the name is on the base when the task starts, use it. Otherwise add it in the same file with exactly the planned signature and wording**, so whichever phase merges second gets a no-op or a trivial union.

| Name | File | Status | Used here for |
|---|---|---|---|
| `postEntry(tx, e: EntryIn)`, `EntryIn`, `PostedEntry`, `lockGlChain`, `systemAccountIds(q, keys)`, `SOURCE` (has `AR_INVOICE`, `AR_RECEIPT`), `RESERVED_SOURCE_TYPES` | `src/core/gl.ts` | built (Phase 6, main 857a8cd) | AR postings; a manual entry already may not claim `AR_*` |
| private `nextSequence(tx, dayKey)` | `src/core/gl.ts` | built (Phase 6), not exported | Task 1 wraps it as `nextDocNo` |
| `autoPostEnabled(tx)` (private), `autoPost` (private), `saleLines`, `postSale`, `postSaleVoid`, `SaleDoc`, `PaymentMethod`, `CASH_KEY` (`CREDIT: 'AR'`) | `src/core/gl-postings.ts` | built (Phase 6, main 857a8cd) | the AR postings sit beside them; `postSale` already debits AR for a credit sale |
| `GlLineIn`, `normaliseLine` | `src/core/gl-lines.ts` | built (Phase 6) | AR posting lines |
| `assertReadyForAutoPost`, `unusableSystemAccounts` | `src/core/auto-post.ts` | built (Phase 6) | not changed (C1) |
| `SYSTEM_ACCOUNTS` (`AR` 411111 USD, `SALES_REVENUE`, `VAT_PAYABLE`, `CASH`, `CASH_LBP`, `BANK`, `CASH_PETTY`, `CREDIT_CARD_CLEARING`, `FX_GAIN` 775100, `FX_LOSS` 675100) | `src/core/coa.ts` | built (Phase 6) | posting keys, tender keys |
| `Dec`, `roundHalfEven`, `toScale`, `money`, `fixedHalfEven` | `src/core/money.ts` | built (Phases 1–6) | every amount |
| `beirutDate(at)` | `src/core/daterange.ts` | built (Phase 6, 8513dc7) | the credit-sale invoice's day (G9) |
| `getSettings(q)`, `SettingsRow` (`lbpExchangeRate`) | `src/core/settings.ts` | built (Phase 3) | default LBP rate |
| `textField`, `decimalString(DecimalRule)`, `intField`, `INT4_MAX`, `dateField`, `parseChoice` | `src/core/fields.ts` | built (Phases 3–8) | every schema; dates in queries use `dateField` (C3) |
| `HttpError`, `pydanticParams` | `src/core/http-errors.ts` | built | errors, `too_short` |
| `newId` | `src/core/ids.ts` | built | every id |
| `readSnapshot`, `Db`, `Tx`, `DbOrTx` | `src/db/client.ts` | built (Phase 6, e9397fb) | reads |
| `customers`, `arInvoices`, `arInvoiceLines`, `arReceipts`, `arReceiptAllocations`, `arInvoiceStatusEnum`, `glEntrySequence`, `glAccounts`, `glJournalLines` | `src/db/schema.ts` | built (Phase 1 introspection) | tables; no column change |
| `AuthHooks.requireAccounting` | `src/plugins/auth.ts` | built (Phase 6) | every route |
| `harness`, `addUser`, `adminCookie`, `roleCookie`, `cashierCookie`, `holdRowLock`, `heldNoKeyUpdate`, `race`, `queued`, `waitForLockWaiters` | `test/helpers/app.ts` | built (Phases 2–8; lock helpers 0a5c62c, 52d815b) | every integration test; Task 1 adds three tables |
| `accountingHarness`, `systemAccountId`, `openPeriodRow`, `glState`, `countQueries`, `tbOracle` | `test/helpers/gl.ts` | built (Phase 6) | posting tests, query counts, "no number burned" |
| `addOrder` (`paymentMethod`, `customerId` overridable), `addOrderLine` | `test/helpers/stock.ts` | built (Phase 7, 0316c65) | the credit-sale invoice tests |
| `replayRecording`, `PlannedDifferences`, `nullInputs`, `node422`, `seedReferenceUsers`, `runSqlFile`, `expectPinned` | `test/helpers/contract.ts` | built (Phases 2–6) | the phase-09 replay |
| `ContractRequest.capture`, `fillPath`, `captureVars` | `tools/record/contract-types.ts` | built (Phase 7 Task 10, on Phase 8's base) | the created invoices' ids |
| `seed-accounting.sql` (ACCOUNTANT user, periods 2025-12, 2026-11, 2026-12 OPEN) | `tools/ref/` | built (Phase 6) | the recording's periods and accountant |
| `noExcel(format)` → 501 `Excel export is not available yet.` | `src/routes/accounting/reports.ts` | built (Phase 6) | precedent for the statement's `format=pdf` → 501 |

## Interfaces with Phases 9–11

Every name below is *planned (Phase 9)* unless marked otherwise. The main thread reconciles names with the Phase 10 and 11 plans.

**Provided to Phase 10** (`src/core/ar.ts`), for the credit checkout and P5:

1. `lockCreditCustomer(tx: Tx, customerId: string, additionalUsd: string): Promise<CustomerRow>`, with `type CustomerRow = typeof customers.$inferSelect`.
   - Locks the `customers` row `FOR NO KEY UPDATE`. Missing → 404 `Customer not found`.
   - Then, under the lock, Python's credit-limit check: no limit → passes; else if open balance (USD) + `additionalUsd` > `credit_limit` → 422 `Credit limit exceeded for {name}: balance {bal} + {additional} > limit {limit}` (each at 2 places).
   - Call it after the cart's stock-row locks and before anything that takes the inventory head (`appendInventoryEvent`, `postSale`). Phase 10 keeps Python's 422 `Credit sale requires a customer_id` before calling it.
2. `createSaleInvoice(tx: Tx, s: SaleInvoiceIn, actorId: string): Promise<ArInvoiceRow>`, with
   `type SaleInvoiceIn = { order: { id: string; orderNumber: string; createdAt: string; customerId: string; subtotal: string; vatAmount: string; totalUsd: string }; items: { productName: string; quantity: number; finalPrice: string }[]; glEntryId: string | null }` and `type ArInvoiceRow = typeof arInvoices.$inferSelect`.
   - Call it after `postSale`, in the checkout transaction, passing `postSale`'s entry id (null when auto-posting is off).
   - Writes one `ar_invoices` row: `invoice_no` `AR-{YYYYMMDD}-{nnn}` and `invoice_date` from the **Beirut day** of `createdAt` (G9), `customer_id`, `order_id`, USD, `fx_rate` 1, `subtotal`/`vat_amount`/`total` = the order's subtotal, VAT and `totalUsd`, `amount_paid` 0, `OPEN`, `gl_entry_id`, memo `Credit sale {orderNumber}`.
   - Writes one `ar_invoice_lines` row per item: description = product name, quantity, `unit_price` = finalPrice ÷ quantity (half-even, 2 places), `line_total` = finalPrice.
   - Takes only the `gl_entry_sequence` row `AR{YYYYMMDD}`, after the GL head. Posts nothing (postSale's CREDIT line already debits AR). Writes no ledger row.
3. `lockSaleInvoice(tx: Tx, orderId: string): Promise<SaleInvoiceLock | undefined>`, with `type SaleInvoiceLock = { id: string; invoiceNo: string; status: 'OPEN' | 'PARTIAL' | 'PAID' | 'VOID'; amountPaid: string; paymentApplied: boolean }`.
   - `SELECT … FROM ar_invoices WHERE order_id = $1 FOR NO KEY UPDATE`. `undefined` when the order has no invoice. `paymentApplied` is `amount_paid > 0`.
   - Call it in the void after the order and stock locks, before the inventory head.
4. `voidSaleInvoice(tx: Tx, invoiceId: string): Promise<void>`.
   - `UPDATE ar_invoices SET status = 'VOID' WHERE id = $1 AND amount_paid = 0 AND status <> 'VOID'`. Zero rows → throws an `Error` (a caller bug: it must lock and check first).
   - Posts nothing (Phase 10's `postSaleVoid` reverses the sale, AR line included). Writes no ledger row.

**Provided to Phase 11** (only if AP uses them; nothing in Phase 11 must wait for Phase 9):
- `src/core/subledger.ts`: `AGING_BUCKETS = ['0_30', '31_60', '61_90', '90_plus'] as const`, `type AgingBucket`, `agingBucket(days: number): AgingBucket` (Python's `_bucket`: ≤ 30, ≤ 60, ≤ 90, else 90_plus); `daysBetween(fromDate: string, toDate: string): number` (Python's `(as_of - d).days`); `emptyBuckets(): Record<AgingBucket, Dec>`; `bucketsOut(b: Record<AgingBucket, Dec>): Record<AgingBucket, string>` (2 places, half-even, keys in `AGING_BUCKETS` order); `runningStatement<E extends { debit: string; credit: string }>(opening: string, events: readonly E[]): { events: (E & { balance: string })[]; closing: string }` (the running sum starts from `opening`; debit, credit and balance printed at 2 places).
- `src/core/allocations.ts`, if AP allocates payments to bills: the S1 names listed for Phase 12 below.

**Provided to later phases** (listed so the names are fixed): Phase 12 uses `checkAllocations`, `fifoAllocate`, `applyPayment`, `OpenDoc`, `Pick` (`src/core/allocations.ts`), `settlementLegs`, `Leg`, `SettleAllocation`, `TENDER_KEYS`, `TenderKey` (`src/core/gl-fx.ts`) and `nextDocNo` (`src/core/gl.ts`). Phase 13's dashboard uses `arAging(q: DbOrTx, asOf: string, customerId?: string): Promise<AgingOut>` (`src/core/ar.ts`).

**Asked of Phase 10** (*planned (Phase 10)*):
- One lock order: order row → product, coin or bar rows → the customer (checkout, through `lockCreditCustomer`) or the AR invoice (void, through `lockSaleInvoice`) → inventory head → GL head → sequence rows. Never take the customer or the invoice after `appendInventoryEvent` or `postSale`.
  - *Reconciled with the Phase 10 plan (2026-12-09):* Phase 10 takes its `ORD` counter after the customer and before the inventory head, because the sale's ledger rows carry the order number. Only checkout locks `ORD` rows, so it cannot deadlock; the `JE`, `AR` and `RC` counters stay after the GL head.
  - Phase 10's migration adds `ix_ar_invoices_order_id`, used by `lockSaleInvoice`. Phase 9 adds no index (decision 7 stands).
  - `nextDocNo` is planned in both Task 1s with the same file, signature and body. Phase 9 merges first; Phase 10 keeps Phase 9's at its rebase (its Adjustment 11).
- P5: the void answers its own 409 when `paymentApplied` is true, otherwise calls `voidSaleInvoice` in the same transaction. Item refunds on a CREDIT order answer their own 409.
- Keep Python's checks before the order is written: 422 `Credit sale requires a customer_id`, then `lockCreditCustomer`.
- Phase 10's recording covers a credit checkout and its invoice; Phase 9 cannot run a checkout and seeds no order.

**Asked of Phase 11:** nothing.

---

## Change list (read this first)

**backend-new**, branch `feat/phase-9-receivables`, cut from Phase 8's tip and rebased onto `main` after Phases 7 and 8 merge:

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-08-node-phase-9-receivables.md` | new | A copy of this plan |
| `src/core/gl.ts` | changed | Export `nextDocNo(tx, prefix, date)` on the existing private upsert |
| `src/core/fields.ts` | changed | `nonEmpty`: the journal's "at least 1 item" refine, moved here |
| `src/routes/accounting/schemas.ts` | changed | `journalEntryBody.lines` uses `nonEmpty` (no behaviour change) |
| `src/core/gl-fx.ts` | new | `settlementLegs`, `Leg`, `SettleAllocation`, `TENDER_KEYS` (pure) |
| `src/core/allocations.ts` | new | `checkAllocations` (S1), `fifoAllocate`, `applyPayment`, `OpenDoc`, `Pick` (pure) |
| `src/core/subledger.ts` | new | `AGING_BUCKETS`, `agingBucket`, `daysBetween`, `emptyBuckets`, `bucketsOut`, `runningStatement` (pure; Phase 11's AP side reuses all of them) |
| `src/core/gl-postings.ts` | changed | `ArInvoiceDoc`, `arInvoiceLines`, `postArInvoice`; `ArReceiptDoc`, `arReceiptLines`, `postArReceipt`; private `postOnDocumentDate` |
| `src/core/ar.ts` | new | Customers, `openBalances`, the credit limit, invoices, receipts, `arAging`, `customerStatement`, `verifyArControl`, and the four Phase 10 functions |
| `src/routes/ar/schemas.ts`, `routes.ts` | new | The 8 routes under `/api/accounting/ar` |
| `src/app.ts` | changed | Registers `arRoutes` at `/api/accounting/ar` |
| `test/helpers/app.ts` | changed | `holdRowLock`'s tables gain `customers`, `ar_invoices` and `gl_entry_sequence` (keyed by `day_key`) |
| `test/helpers/ar.ts` | new | `addCustomer`, `addArInvoice`, `addArReceipt` fixtures (Phases 10 and 12 reuse them) |
| `tools/ref/seed-ar.sql` | new | Guarded DO block: three customers, three invoices, one receipt with its allocation, their sequence rows |
| `tools/ref/README.md` | changed | Phase 09: reset, `seed-accounting.sql`, `seed-ar.sql`, record |
| `test/unit/core/gl-fx.test.ts`, `allocations.test.ts`, `subledger.test.ts`, `ar.test.ts` | new | Ports of `test_fx`'s leg tests; S1; buckets and statements; invoice amounts |
| `test/integration/core/gl-doc-no.test.ts` | new | `test_ar_core`'s numbering, and the numbering race |
| `test/integration/routes/ar-customers.test.ts`, `ar-invoices.test.ts`, `ar-receipts.test.ts`, `ar-reads.test.ts`, `ar-gl.test.ts` | new | Every route, every fix, the side effects, the races and the postings |
| `test/integration/core/ar-sale-invoice.test.ts` | new | The four Phase 10 functions and their races |
| `test/contract/phase-09/requests.json`, `recording.json`, `ar.contract.test.ts` | new | The recording and its replay |
| `reports/phase-09.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend:** no change (see "Contract with the frontend").

**Not changed, and why:**
- **No migration and no index** ([SCALE] 7). AR tables stay small in one shop.
- **No invoice or statement PDF** (Phase 14). The statement route answers `format=pdf` with 501 until then. The invoice PDF route is not registered.
- **No Excel variant:** Python's AR routes have none, so Phase 13 has nothing to take from here.
- **No write-off** (open point 4, C2): Python has none.
- **No customer edit, deactivation or delete route:** Python has none. `is_active` is shown, never changed.
- **`auto-post.ts` is not changed** (C1): it holds the readiness checks; the posting flow lives in `gl-postings.ts`.
- **`postSale`, `postSaleVoid` and `autoPost` are not changed.** The credit sale's AR debit is `postSale`'s CREDIT line; the void's reversal is `postSaleVoid`'s.
- **No stripping of text.** Python strips nothing in these routes, so the `.strip()`/`.trim()` difference does not arise.

## Scalability decisions [SCALE]

Each decision is justified here once. The tasks refer back to it by number.

1. **The customer list is two queries in one `readSnapshot`**: the customers `ORDER BY name, id`, and `openBalances` for all of them. Python runs 1 + 2N queries (two per customer). No paging, as in Python; the screen reads `items`. `// shortcut: no paging; add page/page_size if customers pass ~5k`.
2. **Open balances are one grouped query.** Open invoices (`total − amount_paid`) and receipts with money left (`unapplied_amount ≠ 0`) are summed per `(customer_id, currency, fx_rate)` in SQL (exact numeric sums). JS divides each group by its rate with `Dec` and rounds each customer's total once, half-even (Python's rule). The customer list, verify and the credit limit share it.
3. **The invoice list is one query**, `ORDER BY invoice_date DESC, invoice_no DESC`, no paging (as in Python; nothing calls it today). `// shortcut: no paging; add it when a screen lists invoices`.
4. **Aging is one statement**: invoices left-joined to their allocations and those allocations' receipts, `GROUP BY` invoice, with the owed amount as of the date computed in SQL and the day count as `($as_of::date − invoice_date)`. JS converts and buckets with `Dec`.
5. **A statement is three queries in one `readSnapshot`**: the opening sums, the invoices in the range, the receipts in the range.
6. **Verify is two queries in one `readSnapshot`**: one `SUM(base_debit − base_credit)` over the AR account's lines (Python loads every line), and `openBalances`.
7. **No new index and no migration.** `ar_receipts.customer_id`, `ar_receipt_allocations.invoice_id` and `ar_invoices.order_id` have no index, as in Python. One shop's credit customers make these tables small, so the scans in aging, statements and Phase 10's `lockSaleInvoice` are cheap. `// shortcut: no index on ar_invoices.order_id / ar_receipt_allocations.invoice_id / ar_receipts.customer_id; add them in a migration if AR passes ~100k rows`.
8. **Writes never re-read.** Answers come from `RETURNING` rows. Invoice lines and allocations are each one multi-row `INSERT`.

## Global Constraints

Everything in the Global Constraints of the Phase 1–8 plans still holds. Verified against the Phase 8 worktree (HEAD e8115a9):
- **Stack:** as in the header. Money uses `Dec` (28 digits, ties to even, as Python's context). Numerics and dates stay strings.
- **Layout:** `src/` holds code only, `test/` tests only, `tools/` tooling. Core never imports from `src/routes/`. Output shapes (`customerOut`, `invoiceListItem`, …) live in `src/routes/ar/schemas.ts`.
- **Code rules:** complexity ≤ 10 per function, no explicit `any`, one transaction per request, `newId()` for every id. No AR table has `updated_at`.
- **Nothing new is installed.**
- **Owner's pipeline (design §8 and §11):** inside each task, write the code, then the tests, then run them, then commit. The close-out is Task 11:
  1. one combined whole-branch review (code + `security-audit` + ponytail, opus)
  2. one fix wave
  3. ONE incremental mutation run (`TZ=UTC`), after seeding `reports/mutation/stryker-incremental.json` from the main checkout and clearing stale survivors
  4. the metrics gate: `src/core` 95/90/85, everything else 85/80/70, complexity ≤ 10, 0 tsc, ESLint or `any` errors
  5. a native ZAP baseline with real substituted session cookies
  6. a `playwright-cli` click-through on a throwaway database
  7. squash merge and push
  8. `graphify --update`
- **Migrations:** none (Adjustment 3).
- **Fields:**
  - **`textField`:** every free-text field and string path or query parameter:
    - customer body: `name` (empty allowed, as Python), `phone`, `email`, `notes` (each nullable), `currency`
    - invoice body: `customer_id`, `memo`, each line's `description`
    - receipt body: `customer_id`, `payment_system_key`, `memo`, `currency`, each allocation's `invoice_id`
    - queries: `customer_id` (invoices, aging), `format`, `lang`, `currency` (statement)
    - path parameter: `:customer_id`
  - **Choices** (`parseChoice`, plain-string 422s like Phase 8's `Invalid kind`): `currency` ∈ USD, LBP → `Invalid currency '{v}'`; `payment_system_key` ∈ `TENDER_KEYS` → `Invalid payment_system_key '{v}'` (open point 3). The statement's `currency` query: `''` means the customer's currency.
  - **`decimalString`**, one rule per column:
    - `credit_limit`, each line's `unit_price`: `{precision: 18, scale: 2, ge: 0, minusZero: 'refuse'}`
    - receipt `amount`, each allocation's `amount`: `{precision: 18, scale: 2, gt: 0}`
    - `vat_percent`: `{precision: 5, scale: 2, ge: 0, le: 100}`, default `'0'`
    - `fx_rate`: `{precision: 18, scale: 6, gt: 0}`, nullable (the column's scale)
  - **`intField({ ge: 1, le: INT4_MAX })`** for a line's `quantity` (default 1): strict JSON integers.
  - **`dateField`** for `invoice_date`, `due_date` (nullable), `receipt_date`, and the queries `as_of`, `from`, `until` (C3).
  - **`nonEmpty`** for `lines`: Pydantic's `too_short`, "List should have at least 1 item after validation, not 0", ctx `{field_type: 'List', min_length: 1, actual_length: 0}` (checked by running).
  - `allocations`: `null`, absent or `[]` means oldest-first; each item is `{invoice_id, amount}`, unknown keys dropped.
- **Rounding (half-even everywhere, Python's Decimal default):**
  - Standalone invoice: `subtotal = Σ unit_price × quantity` (exact); `vat = q2(subtotal × vat_percent / 100)`; `total = subtotal + vat`; `base_subtotal = q2(subtotal / rate)`, `base_vat = q2(vat / rate)`, `base_total = base_subtotal + base_vat`; `line_total = unit_price × quantity`.
  - Credit-sale invoice: `unit_price = q2(final_price / quantity)`.
  - Settlement legs: Python's per-leg `q2` (Task 2).
  - Balances: each document's USD value unrounded, summed per customer, rounded once. Verify sums the per-customer rounded balances, then rounds.
  - Aging: each bucket rounded from its unrounded sum; `grand_total = q2(Σ unrounded)`, as Python.
  - **A document's USD value:** `currency = 'USD' ? amount : amount / fx_rate`. Python always divided by `fx_rate`, which is wrong for a USD receipt paid into LBP cash (its `fx_rate` is the cash rate) (planned difference).
- **Locks:**
  - **What each lock is and why:**
    - `customers`: invoices, receipts and orders from other requests point at it by FK, so `FOR NO KEY UPDATE`. Every write for a customer takes it first: that is what makes the credit-limit check and oldest-first allocation serial.
    - `ar_invoices`: allocations and lines point at it, so `FOR NO KEY UPDATE`. Oldest-first locks `WHERE customer_id AND currency AND status IN ('OPEN','PARTIAL') ORDER BY invoice_date, invoice_no`; hand-picked locks `WHERE id = ANY($ids) AND customer_id = $customer ORDER BY id`, so another customer's invoice is never locked (no deadlock with that customer's own payment).
    - `gl_entry_sequence`: the upsert's row lock, taken last (after the GL head), so the JE number comes before the AR or RC number.
  - **Order:** customer → invoices → inventory head → GL head (both inside `postEntry`) → `gl_entry_sequence` (JE row, then the AR/RC row). Phase 10's void enters at the invoice step (no customer lock), which keeps the order.
  - G4: lock first, then check, then 409 or 422.
- **Auth:** all 8 routes use `requireAccounting` (ADMIN or ACCOUNTANT), with Phase 2/6's texts: 401 "Not authenticated", 403 "Accounting access required".
- **Routes:** a path parameter over 100 characters gets Fastify's 414 (inherited register). No `/` path, so no trailing-slash rule.
- **Contract:**
  - Record only against the local `jewelry_ref`: `tools/ref/run-ref.sh`, then `reset-ref.sql`, `seed-accounting.sql` and `seed-ar.sql`. Never Neon, never read any `.env`.
  - `seed-ar.sql` is one DO block that refuses any database but `jewelry_ref` or `jewelry_test_%`.
  - Replay against Node with a narrow planned list and a `NOT_IN_THE_RECORDING` register whose `pinnedBy` files exist and pin the claim (`expectPinned`).
  - `VOLATILE` masks values of `id`/`*_id` keys but not dict keys, so aging's `by_customer` keys are the seeded fixed customer ids: every recorded invoice or receipt belongs to a seeded customer.
  - Recordings carry no token (`grep -c eyJ` = 0). Steps where Python and Node change state differently come last (section H).
- **Dates (G9):** the credit-sale invoice's date and number use `beirutDate(order.createdAt)`; Python used the UTC day. Every other AR date is typed by the user and used as typed: the entry date of an AR posting is the document's date (Python's), not the Beirut day of the request.
- **Tests must be able to fail:**
  - No test starts from the state it asserts.
  - **Races really race.** A test transaction holds the target row (`holdRowLock`). Both requests are fired, `waitForLockWaiters` sees them waiting (scoped by `current_database()`), then the holder commits. The assertions are exact counts and amounts, and the final state equals the serial result. Each race task's report shows the race test failing with the named lock removed.
  - A lock-mode test holds the next lock in the chain (the sequence row) so the request stops while holding the customer and invoices, then `heldNoKeyUpdate` shows `FOR UPDATE NOWAIT` fails and `FOR KEY SHARE NOWAIT` succeeds.
  - Money is asserted as exact strings.

### Contract with the frontend (copied from Python)

- **Key sets and order:**
  - Customer list item: `id, name, phone, email, currency, credit_limit, is_active, open_balance`; the list is `{items}`, ordered by name.
  - `CustomerOut` (POST, 200): `id, name, phone, email, currency, credit_limit, is_active`.
  - Invoice list item: `id, invoice_no, customer_id, invoice_date, total, amount_paid, status`; `{items}`, newest `invoice_date` first.
  - POST invoices (200): `{id, invoice_no, total, status}`. POST receipts (200): `{id, receipt_no, unapplied_amount}`.
  - Aging: `{as_of, totals: {0_30, 31_60, 61_90, 90_plus}, by_customer: {<customer id>: {same four}}, grand_total}`.
  - Statement: `{customer_id, from, until, currency, opening_balance, events: [{date, kind, ref, debit, credit, balance}], closing_balance}`. `currency` and `opening_balance` are new (S3, open point 1). `kind` is `invoice` or `receipt`, `ref` the document number.
  - Verify: `{gl_ar_balance, subledger_balance, matches}`.
- **Values:** money is a string at 2 places (`credit_limit` `null` when none, `open_balance` `"0.00"` when nothing is open). Dates are `YYYY-MM-DD`. `status` is the enum text.
- **Statuses:** 200 for every route, the POSTs included (Python declares no 201). The statement with `format=pdf` answers 501 `PDF export is not available yet.` until Phase 14; any other `format` returns JSON, as Python.
- **Query rules:** `customer_id=''` means all. `as_of`, `from` and `until` are required (missing → Pydantic's `missing`). An unknown customer's statement is an empty 200, as Python.
- **Messages, copied character for character** (plain-string details):
  - 404 `Customer not found` (invoice; receipt in Node).
  - 422 `Credit limit exceeded for {name}: balance {bal} + {additional} > limit {limit}`.
  - 422 `GL account {key} not seeded` (the receipt's cash account, even with auto-posting off).
  - 422 `settlement recorded in {rec} cannot be applied to a {inv} document — record it in {inv}` (em dash is Python's) and `cannot settle a {rec} document with {tender} cash; use a {rec} cash account` (auto-posting on).
  - Phase 6's period texts: `No accounting period for {YYYY-MM}. Open it first.`, `Accounting period {YYYY-MM} is CLOSED.`
- **Node-only messages:**
  - 422 `Invalid currency '{v}'`, `Invalid payment_system_key '{v}'`.
  - 422 `fx_rate must be 1 for a USD invoice.`; `fx_rate must be 1 when the receipt and the cash account are both in USD.`
  - 422 `Invoice is too large: {field} {value} is above 9999999999999999.99.` (`line_total`, `total` or `base_total`).
  - S1: 422 `Invoice not found for allocation {n}.`; 422 `Allocation {n} repeats an earlier invoice.`; 409 `Invoice {invoice_no} is void.`; 409 `Cannot apply {amount} to invoice {invoice_no}: only {owed} is owed.`; 422 `Allocations total {sum} is more than the payment of {amount}.` (`n` counts from 1; no id is printed, so a caller learns nothing about other customers' invoices).
  - 501 `PDF export is not available yet.`
- **Known screen gap, not changed:** the receivables screen always sends `payment_system_key: "CASH"`, so an LBP payment entered there answers Python's `cannot settle a LBP document with USD cash…` 422 once auto-posting is on. Phase 14's frontend pass offers the LBP till (carry to Phase 14).

### Side effects (Python's, with Node's fixes)

AR documents write no inventory-ledger row of their own. With auto-posting on, `postEntry` appends `GL_ENTRY_POSTED` (Phase 6) after the entry.

| Action | Rows written | GL entry (auto-posting on) |
|---|---|---|
| Create a customer | `customers` | none |
| Standalone invoice | `ar_invoices` (OPEN, customer's currency, rate), `ar_invoice_lines`, `gl_entry_sequence` `AR{date}` | `AR_INVOICE`, source id = invoice id, dated the invoice date, memo `AR invoice {memo}`: AR DR (`base_total` / money `total`, "AR invoice"), SALES_REVENUE CR (`base_subtotal` / `subtotal`, "revenue"), VAT_PAYABLE CR (`base_vat` / `vat`, "VAT", only when VAT > 0); every line in the invoice's currency and rate. `gl_entry_id` set |
| Receipt | `ar_invoices.amount_paid` and status (PARTIAL or PAID) per allocation, `ar_receipts` (with `unapplied_amount`), `ar_receipt_allocations`, `gl_entry_sequence` `RC{date}` | `AR_RECEIPT`, source id = receipt id, dated the receipt date, memo `AR receipt {memo}`: one AR CR per allocation at the invoice's rate ("relieve AR"), one AR CR for money left over (at 1 for USD, else the receipt's rate), the cash DR ("receipt") in the cash account's currency and rate, and an FX_LOSS DR or FX_GAIN CR plug ("realized FX loss/gain", USD). `gl_entry_id` set |
| Credit-sale invoice (Phase 10 calls it) | `ar_invoices` (USD, OPEN, `order_id`), lines, `gl_entry_sequence` `AR{Beirut day}` | none: `postSale` CREDIT already debits AR with `totalUsd`, and `gl_entry_id` = the sale's entry |
| Void a credit sale (Phase 10 calls it) | `ar_invoices.status` VOID (only while `amount_paid` = 0) | none here: `postSaleVoid` reverses the sale, AR line included |

Reads write nothing. **Which document posts what, so nothing posts twice:** the credit sale's AR debit is the ORDER entry only; a standalone invoice is the only `AR_INVOICE`; every payment is an `AR_RECEIPT`; a voided credit sale is the ORDER reversal only. A test counts AR lines per flow (Task 4).

**Known (accountant-revisit, Phase 6 Task 8 review):** if auto-posting is off when a credit sale is voided, the posted sale stays in the books while its invoice reads VOID, so verify then reports a mismatch. Phase 9 changes nothing there.

### Planned differences from Python

Each one is recorded or tested, naming its finding.
- **S1, hand-picked allocations** (`checkAllocations`, Task 3): each amount > 0, no invoice twice, the invoice belongs to the paying customer, is in the receipt's currency, is not VOID, and the amount is no more than it still owes (open point 2); their total is no more than the payment. Python checked nothing: a 10.00 payment could mark 1,790,000 of invoices paid, pay another customer's invoice, or lower `amount_paid` with a negative amount. An unknown invoice id or a missing key answered 500.
- **S3, statements:** the running balance starts from `opening_balance`, the balance of every non-void invoice and every receipt dated before `from`, in the statement's currency (open point 1). Python started from zero, so a customer who owed 1,000 in May and paid 200 in June got a June statement ending at −200. The PDF (Phase 14) prints `opening_balance` as the opening line.
- **S8, aging:** only invoices dated on or before `as_of` count; what is owed is the total less allocations from receipts dated on or before `as_of`; VOID invoices never count; LBP invoices are converted to USD at their own rate. Python read today's balances (later invoices fell into `0_30` with negative days, later payments were already deducted) and added LBP to USD.
- **A USD receipt paid into LBP cash** counts at its USD amount in open balances, the credit limit and verify. Python divided it by the cash rate.
- **The statement** takes one currency (`currency` query, default the customer's) and drops VOID invoices; events with the same date and kind are ordered by document number.
- **Locks:** standalone invoices and receipts lock the customer first, so two invoices cannot both pass the credit limit, and two payments cannot both apply to the same balance. Python checked the limit with no lock.
- **Numbers:** the AR or RC number is taken after the posting (Python took the RC number first). A refused request burns no number in either, since both roll back.
- **Strict input:** `currency` is USD or LBP; `payment_system_key` is one of the five cash, bank and card accounts (open point 3; Python took any seeded account, even SALES_REVENUE); `credit_limit` ≥ 0; `quantity` is a JSON integer ≥ 1 and `unit_price` ≥ 0 (open point 5); `vat_percent` 0–100; `fx_rate` > 0 and 1 when everything is USD; `amount` takes 2 places (`0.001` → `decimal_max_places`, where Python answered `amount must be positive` after rounding); amounts past the columns → 422. A NUL anywhere → 422 (Python 500).
- **Python 500s become 4xx:** a receipt for an unknown customer → 404 `Customer not found`; an unknown or malformed allocation → 422; verify with no AR account → `gl_ar_balance` `"0.00"`.
- **Echoed inputs print at column scale:** `CustomerOut.credit_limit` `"500.00"` (Python echoed `"500"`).
- **Posting texts:** a missing system account inside a posting answers Phase 6's `GL system account {key} not seeded` (Python's AR said `GL account {key} not seeded`). The receipt's cash-account lookup keeps Python's text.
- **Source ids:** AR entries carry the document id as `source_id` (Python `null`), so the journal links back.
- **G9:** the credit-sale invoice's date and number use the Beirut day of the sale.
- **Stable order:** customers by `name, id`; invoices by `invoice_date DESC, invoice_no DESC`.
- **Inherited:** 422 redaction, 414 for a path parameter over 100 characters.

## Review Focus

1. **A payment can only pay what it brings, to its own customer (S1).** A 10.00 LBP payment naming an invoice that owes 1,790,000 → 409 naming what is owed; naming another customer's invoice → 422 "not found"; a −5.00 line → 422; one invoice twice → 422; a total above the payment → 422. Nothing written in each case. Tests in Tasks 3 and 7.
2. **The June statement (S3).** A customer owed 300 before November, was invoiced 200 and 222, and paid 50, 400 and 50. The November–December statement opens at 300.00 and closes at 222.00, the same as the customer list. Python closes at −78.00. Tests in Task 8.
3. **Aging on a past date, and LBP (S8).** As of 3 November, the November invoice paid on 5 November still shows 200.00 owed, and invoices dated later do not appear. An 8,950,000 LBP invoice at 89,500 shows as 100.00 USD. Tests in Task 8.
4. **Two staff at once.** Two invoices of 60 against a limit of 100 → one passes, one 422 naming balance 60.00. Two 60 payments on a 100 invoice → PAID with 20.00 left over, never 120 applied. A payment and the till's void on one credit sale → either the void wins and the payment skips the invoice, or the payment wins and the void sees `paymentApplied`. Two invoices on one day → two numbers. Tests in Tasks 6, 7 and 9.
5. **The books and the customer list agree.** After a standalone invoice, a credit sale, an LBP payment at a moved rate (FX loss 2.72) and a USD payment into LBP cash, verify answers `matches: true`, and the credit sale's AR is debited exactly once. Tests in Tasks 4 and 8.

---

## Setup (controller, before Task 1)

- [ ] Cut `feat/phase-9-receivables` in a worktree `backend-new-phase-9` from Phase 8's tip (Adjustment 1). Copy this file to `backend-new/docs/plans/`.
- [ ] Note which shared names (table above) are on the base. All are built on Phase 8's tip today.
- [ ] Run `npm ci && npm run lint && npm run typecheck`, then single test files (CPU rule). Expected: green.
- [ ] Commit with `git commit -m "docs: Phase 9 plan"`.

### Task 1: Document numbers, `nonEmpty`, the subledger helpers, test fixtures

**Files:**
- Create: `src/core/subledger.ts`, `test/helpers/ar.ts`
- Modify: `src/core/gl.ts`, `src/core/fields.ts`, `src/routes/accounting/schemas.ts`, `test/helpers/app.ts`
- Test: `test/integration/core/gl-doc-no.test.ts`, `test/unit/core/subledger.test.ts`

**Interfaces:**
- Consumes: the private `nextSequence`, `glEntrySequence`, `pydanticParams`, `Dec`, `money`.
- Produces:
  - `nextDocNo(tx: Tx, prefix: string, date: string): Promise<string>` in `gl.ts`: day key `${prefix}${YYYYMMDD}` on the existing upsert; returns `${prefix}-${YYYYMMDD}-${seq}` with `seq` padded to 3 (more digits past 999, as Python's `:03d`). The JE day key (no prefix) is untouched.
  - `nonEmpty` in `fields.ts`: the journal's refine (`too_short`, message and ctx as in Global Constraints), applied as `z.array(x).superRefine(nonEmpty)` or the equivalent the journal uses today. `journalEntryBody.lines` switches to it; its tests stay green unchanged.
  - `AGING_BUCKETS`, `AgingBucket`, `agingBucket(days)`, `daysBetween(from, to)`, `emptyBuckets()`, `bucketsOut(b)`, `runningStatement(opening, events)` in `subledger.ts` (signatures in "Interfaces with Phases 9–11").
  - `holdRowLock`'s table union gains `'customers' | 'ar_invoices' | 'gl_entry_sequence'`; the key column is `day_key` for `gl_entry_sequence`, else `id` (one line).
  - `test/helpers/ar.ts`: `addCustomer(db, over?)`, `addArInvoice(db, over?)` (with one line), `addArReceipt(db, over?, allocations?)`, with fixed defaults (USD, rate 1, `created_at` fixed). Each returns the row.

- [ ] **Step 1: Write the code** as listed. `runningStatement` adds `debit − credit` to a running `Dec` that starts at `opening`, and prints `debit`, `credit` and `balance` with `money()`.
- [ ] **Step 2: Write the tests**
  - `gl-doc-no.test.ts` (port of `test_ar_core`'s numbering):
    - `"AR-20260603-001, then -002; RC-20260603-001 has its own count"`
    - `"a new day starts at 001; a JE number on the same day is unaffected"`
    - **Race:** `"two numbers taken at once on one day are distinct"`. Insert `('AR20260603', 0)`, hold it (`holdRowLock(url, 'gl_entry_sequence', 'AR20260603')`), run `nextDocNo` in two transactions, `waitForLockWaiters(url, 2, 'gl_entry_sequence')`, release → `{AR-20260603-001, AR-20260603-002}` and `last_seq` 2. The report shows it failing when `nextDocNo` is rewritten as read-then-insert (same number twice).
  - `subledger.test.ts`: `"agingBucket: 0, 30 → 0_30; 31, 60 → 31_60; 61, 90 → 61_90; 91 → 90_plus; −7 → 0_30 (Python's)"`; `"runningStatement from '300.00': +200, −50 → balances '500.00', '450.00', closing '450.00'; no events → closing = opening"`; `"daysBetween('2026-05-31', '2026-06-30') → 30, and −1 the other way"`; `"bucketsOut keeps AGING_BUCKETS order at 2 places half-even"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/core/gl-doc-no.test.ts test/unit/core/subledger.test.ts test/integration/routes/accounting-journal.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(core): document numbers, nonEmpty, aging buckets and running statements for AR"`

### Task 2: Settlement legs and the cash accounts a payment may use

**Files:**
- Create: `src/core/gl-fx.ts`
- Test: `test/unit/core/gl-fx.test.ts`

**Interfaces:**
- Consumes: `Dec`, `roundHalfEven`, `money`, `HttpError`.
- Produces:
  - `type SettleAllocation = { currency: string; fxRate: string; amount: string }`
  - `type Leg = { key: string; debit: boolean; money: string; base: string; currency: string; fxRate: string; memo: string }`
  - `settlementLegs(p: { kind: 'receipt' | 'payment'; recordedCurrency: string; allocations: readonly SettleAllocation[]; controlKey: string; cashKey: string; tenderCurrency: string; tenderFxRate: string }): Leg[]`
  - `TENDER_KEYS = ['CASH', 'CASH_LBP', 'BANK', 'CASH_PETTY', 'CREDIT_CARD_CLEARING'] as const`, `type TenderKey`

- [ ] **Step 1: Write the code**, a line-for-line port of `gl_fx.settlement_legs`:
  1. No allocation → throw `Error('settlement requires at least one allocation')` (a caller bug, not a 422).
  2. Any allocation whose currency ≠ `recordedCurrency` → `HttpError(422, 'settlement recorded in {rec} cannot be applied to a {inv} document — record it in {inv}')`.
  3. One control leg per allocation, in order: money `q2(amount)`, base `q2(money / fxRate)`, the allocation's currency and rate, debit for `payment`, credit for `receipt`, memo `relieve AR` / `relieve AP`.
  4. The cash leg: tender = recorded → money = Σ control money; recorded USD → `q2(Σ × tenderFxRate)`; otherwise `HttpError(422, 'cannot settle a {rec} document with {tender} cash; use a {rec} cash account')`. Base = `q2(money / tenderFxRate)` unless the rate is 1. Debit for `receipt`, memo `receipt` / `cash out`, in the tender's currency and rate.
  5. The plug: `q2(credit base − debit base)`. Positive → `FX_LOSS` debit `realized FX loss`; negative → `FX_GAIN` credit `realized FX gain`; zero → no leg. USD, rate 1, base = money.
  - Rates print at 6 places, money at 2 (the column scales), so lines compare as strings.
- [ ] **Step 2: Write the tests** (port of `test_fx`'s leg tests, same values):
  - `"LBP invoice 89,500,000 at 89,500 paid at 92,000 → AR CR 1000.00, CASH_LBP DR money 89500000.00 base 972.83, FX_LOSS DR 27.17"`
  - `"paid at 87,000 → FX_GAIN CR 28.74"`
  - `"USD invoice 1000 paid with LBP cash at 92,000 → cash money 92000000.00, base 1000.00, no FX leg"`
  - `"cross-currency allocation → 422 with Python's text"`; `"LBP document with USD cash → 422 with Python's text"`; `"no allocation → Error"`
  - `"AP mirror (payment, VENDOR_AP) → FX_GAIN 27.17"`
  - `"awkward rates 89,537 → 91,123 → one FX_LOSS leg of 17.40"` (999.59 − 982.19, checked by running)
  - `"two allocations at different rates → two control legs, each at its own rate"`
  - `"legs balance on base for every case above"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/gl-fx.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(core): settlement legs with realized FX, ported from gl_fx"`

### Task 3: The shared allocation check (S1)

**Files:**
- Create: `src/core/allocations.ts`
- Test: `test/unit/core/allocations.test.ts`

**Interfaces:**
- Consumes: `Dec`, `money`, `HttpError`.
- Produces:
  - `type DocStatus = 'OPEN' | 'PARTIAL' | 'PAID' | 'VOID'`
  - `type OpenDoc = { id: string; number: string; currency: string; total: string; amountPaid: string; status: DocStatus }`
  - `type Pick = { docId: string; amount: string }`
  - `checkAllocations(picks: readonly Pick[], locked: ReadonlyMap<string, OpenDoc>, payment: { amount: string; currency: string }, label: 'invoice' | 'bill'): void`
  - `fifoAllocate(docs: readonly OpenDoc[], amount: string): { picks: Pick[]; remaining: string }`
  - `applyPayment(doc: OpenDoc, amount: string): { amountPaid: string; status: 'PARTIAL' | 'PAID' }`

- [ ] **Step 1: Write the code**
  - **`checkAllocations`** runs after the caller has locked the documents of the paying party (`locked` holds only those, so another party's document is "not found"). Amounts > 0 are already enforced by the schema. Per pick, in list order, `n` counting from 1:
    1. its document appeared in an earlier pick → 422 `Allocation {n} repeats an earlier {label}.`
    2. not in `locked` → 422 `{Label} not found for allocation {n}.`
    3. currency ≠ the payment's → 422, Python's settlement text (`settlement recorded in {pay} cannot be applied to a {doc} document — record it in {doc}`)
    4. VOID → 409 `{Label} {number} is void.`
    5. amount > owed (`total − amountPaid`) → 409 `Cannot apply {amount} to {label} {number}: only {owed} is owed.` (open point 2; a PAID document owes 0.00)
    
    Then Σ amounts > the payment → 422 `Allocations total {sum} is more than the payment of {amount}.` Every number prints with `money()`.
  - **`fifoAllocate`:** walk `docs` in the order given; each takes `min(remaining, owed)` when owed > 0; stop at 0. `remaining` is what is left.
  - **`applyPayment`:** `amountPaid + amount`; PAID when it reaches `total`, else PARTIAL (Python's `_apply_to_invoice`).
- [ ] **Step 2: Write the tests**
  - one test per refusal above, each with its exact text and status, and one showing the order (a repeated, unknown pick is reported as repeated)
  - `"label 'bill' → 'Bill not found for allocation 1.'"`
  - `"a pick equal to what is owed passes; one cent more → 409"`; `"picks totalling the payment pass; one cent more → 422"`; `"picks below the payment pass (the rest is left unapplied)"`
  - `fifoAllocate`: `"100 and 50 owed, 120 paid → picks 100 and 20, remaining 0.00"`; `"30 owed, 100 paid → pick 30, remaining 70.00"`; `"an owed of 0 is skipped"`
  - `applyPayment`: `"partial → PARTIAL; exact → PAID"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/allocations.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(core): one shared check for hand-picked payment allocations (S1)"`

### Task 4: AR postings (invoice and receipt), dated by the document

**Files:**
- Modify: `src/core/gl-postings.ts`
- Test: `test/integration/routes/ar-gl.test.ts` (posting functions called directly; the route-level cases join in Tasks 6–9)

**Interfaces:**
- Consumes: Task 2's names; `postEntry`, `lockGlChain`, `systemAccountIds`, `SOURCE`, `GlLineIn`, the private `autoPostEnabled`; `addCustomer`, `addArInvoice`, `accountingHarness`, `openPeriodRow`, `glState`, `holdRowLock`, `waitForLockWaiters`.
- Produces:
  - `type ArInvoiceDoc = { id: string; invoiceDate: string; memo: string; currency: string; fxRate: string; subtotal: string; vatAmount: string; total: string; baseSubtotal: string; baseVat: string; baseTotal: string }`
  - `arInvoiceLines(d: ArInvoiceDoc, ids: Record<'AR' | 'SALES_REVENUE' | 'VAT_PAYABLE', string>): GlLineIn[]`
  - `postArInvoice(tx: Tx, d: ArInvoiceDoc, actorId: string): Promise<PostedEntry | null>`
  - `type ArReceiptDoc = { id: string; receiptDate: string; memo: string; currency: string; fxRate: string; cashKey: TenderKey; tenderCurrency: string; applied: readonly SettleAllocation[]; unapplied: string }`
  - `arReceiptLegs(d: ArReceiptDoc): Leg[]`, `arReceiptLines(legs: readonly Leg[], ids: Record<string, string>): GlLineIn[]`
  - `postArReceipt(tx: Tx, d: ArReceiptDoc, actorId: string): Promise<PostedEntry | null>`

- [ ] **Step 1: Write the code**
  - **Private `postOnDocumentDate(tx, {sourceType, sourceId, entryDate, memo, keys, build, actorId})`:** if auto-posting is off → `null`; `lockGlChain`; `systemAccountIds(tx, keys)`; `postEntry` with `entryDate` = the document's date and **no `openPeriod`**, so a missing or closed period gives Phase 6's (and Python's) 422 texts. `autoPost` is not used: AR dates are typed by the user, and Python's AR never opened a period (C1). It mirrors `postSaleVoid`, which also bypasses `autoPost`.
  - **`arInvoiceLines`**, in Python's order, each in the invoice's currency and rate: AR DR (`baseTotal` / `total`, `AR invoice`), SALES_REVENUE CR (`baseSubtotal` / `subtotal`, `revenue`), VAT_PAYABLE CR (`baseVat` / `vatAmount`, `VAT`) only when VAT > 0.
  - **`postArInvoice`:** keys `['AR', 'SALES_REVENUE', 'VAT_PAYABLE']` (Python resolves all three), source `AR_INVOICE`, source id `d.id`, memo `AR invoice {memo}`.
  - **`arReceiptLegs`:** `settlementLegs({kind: 'receipt', recordedCurrency: d.currency, allocations: [...d.applied, …(unapplied > 0 ? [{currency: d.currency, fxRate: d.currency === 'USD' ? '1' : d.fxRate, amount: d.unapplied}] : [])], controlKey: 'AR', cashKey: d.cashKey, tenderCurrency: d.tenderCurrency, tenderFxRate: d.fxRate})`, Python's overpayment rule.
  - **`postArReceipt`:** read the flag first (off → `null`), then `arReceiptLegs` (so its 422s happen only when posting, as Python), then `postOnDocumentDate` with the legs' keys in leg order (an FX account is resolved only when a plug exists, as Python), source `AR_RECEIPT`, source id `d.id`, memo `AR receipt {memo}`.
- [ ] **Step 2: Write the tests** (seeded chart, auto-posting on unless stated; ports of `test_ar_receipts`' first case, `test_fx`'s DB cases and `test_gl_lock_order`'s AR case):
  - `"invoice 200 + 11% VAT → AR DR 222.00, SALES_REVENUE CR 200.00, VAT_PAYABLE CR 22.00; source AR_INVOICE with the invoice id; entry_date = invoice date"`
  - `"no VAT → two lines"`; `"LBP invoice 1,790,000 at 89,500 → money in LBP, base 20.00 on each line"`
  - `"auto-posting off → null, no entry"`
  - `"invoice dated in a month with no period → 422 'No accounting period for 2026-10. Open it first.', no entry, no sequence row (glState)"`; `"closed period → 'Accounting period 2026-12 is CLOSED.'"`
  - `"FX_LOSS not seeded and no plug needed → the receipt posts"`; `"SALES_REVENUE missing → 422 'GL system account SALES_REVENUE not seeded'"`
  - receipt DB cases: `"LBP invoice at 89,500, paid at 92,000 → FX_LOSS 27.17"`; `"USD invoice paid with LBP cash → no FX line"`; `"89,537 → 91,123 → exactly one FX_LOSS line of 17.40"`; `"an overpayment of 5.00 adds an AR CR of 5.00"`; `"LBP receipt into USD cash → 422 Python's text, nothing posted"`
  - `"an AR posting takes the inventory head before the GL head"`: hold the inventory head (`holdRowLock`), call `postArInvoice`, `waitForLockWaiters(url, 1, 'inventory_ledger_chain_head')`, while the GL head is still free.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/ar-gl.test.ts test/integration/core/gl-postings.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(gl): AR invoice and receipt postings, dated by the document, with realized FX"`

### Task 5: Customers, open balances and the credit limit

**Files:**
- Create: `src/core/ar.ts`, `src/routes/ar/schemas.ts`, `src/routes/ar/routes.ts`
- Modify: `src/app.ts`
- Test: `test/integration/routes/ar-customers.test.ts`

**Interfaces:**
- Consumes: `customers`, `arInvoices`, `arReceipts`, `textField`, `decimalString`, `parseChoice`, `newId`, `readSnapshot`, `Dec`, `roundHalfEven`, `money`, `HttpError`, `requireAccounting`.
- Produces:
  - `type CustomerRow`; `createCustomer(q: DbOrTx, b: CustomerIn): Promise<CustomerRow>`; `listCustomers(db: Db): Promise<Array<CustomerRow & { openBalance: string }>>`
  - `openBalances(q: DbOrTx, customerId?: string): Promise<Map<string, string>>` ([SCALE] 2; a customer with nothing open is absent)
  - private `lockCustomer(tx, id): Promise<CustomerRow>` (`FOR NO KEY UPDATE`, 404 `Customer not found`)
  - `lockCreditCustomer(tx, customerId, additionalUsd)` (Phase 10, "Interfaces")
  - `arRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/accounting/ar`; `customerCreateBody`, `customerOut` in `schemas.ts`

- [ ] **Step 1: Write the code**
  - **`openBalances`:** one statement (`UNION ALL` of open invoices' `total − amount_paid` and receipts' `unapplied_amount ≠ 0`, the receipts negative), summed per `(customer_id, currency, fx_rate)`. In JS each group is converted (`USD` as is, else `÷ fx_rate`) and added with `Dec`; each customer's total is rounded once, half-even.
  - **`lockCreditCustomer`:** `lockCustomer`, then if `credit_limit` is set, `balance = openBalances(tx, id)` (0.00 when absent); `balance + additional > limit` → 422 with Python's text. Exported core helper `assertCreditLimit(c, balance, additional)` holds the comparison, so the standalone invoice shares it.
  - **`GET /customers`** → `{items: [...customerOut, open_balance]}` from `listCustomers` (two queries in one `readSnapshot`, [SCALE] 1).
  - **`POST /customers`** → `customerOut` (200). Body: `name: textField`; `phone`, `email`, `notes`: `textField.nullable().default(null)`; `currency: textField.default('USD')` checked with `parseChoice(['USD', 'LBP'], v, "Invalid currency '{v}'")`; `credit_limit` as in Global Constraints, nullable.
  - Register `arRoutes` in `app.ts` with `{ db, auth }`.
- [ ] **Step 2: Write the tests** (port of `test_ar_core`'s balance and limit cases):
  - Access, for every route this phase adds (written here, extended per task): no session → 401 "Not authenticated"; a cashier → 403 "Accounting access required"; an accountant and an admin → 200.
  - `"open balance: one OPEN 100.00 invoice → '100.00'"`; `"credit limit 150: +40 passes; +60 → 422 'Credit limit exceeded for Acme: balance 100.00 + 60.00 > limit 150.00'"`; `"no limit → anything passes"`
  - `"an LBP invoice of 8,950,000 at 89,500 counts 100.00"`; `"a USD receipt of 10.00 into LBP cash with 10.00 unapplied counts −10.00 (Python −0.00)"`; `"PAID and VOID invoices count nothing"`
  - `"list: keys in order, ordered by name then id, credit_limit null or '150.00', open_balance '0.00' for none"`; `"list of three customers runs 2 queries"` (`countQueries`)
  - `"create echoes credit_limit '500.00' for '500'; currency defaults to USD; name '' accepted"`
  - `"currency 'EUR' → 422 Invalid currency 'EUR'"`; `"credit_limit -5 → greater_than_equal; 1.001 → decimal_max_places; missing name → missing"`; `"a NUL in name → 422"`
  - `"lockCreditCustomer holds the customer FOR NO KEY UPDATE"`: inside an open transaction, `heldNoKeyUpdate(url, 'customers', id)`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/ar-customers.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(ar): credit customers, open balances in one query, the credit limit under a lock"`

### Task 6: Standalone invoices (create and list), the credit-limit race

**Files:**
- Modify: `src/core/ar.ts`, `src/routes/ar/schemas.ts`, `src/routes/ar/routes.ts`
- Test: `test/unit/core/ar.test.ts`, `test/integration/routes/ar-invoices.test.ts`, `test/integration/routes/ar-gl.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 4 and 5; `getSettings`, `nonEmpty`, `intField`, `dateField`, `INT4_MAX`.
- Produces:
  - `invoiceAmounts(lines: readonly { quantity: number; unitPrice: string }[], vatPercent: string, rate: string): { lineTotals: string[]; subtotal: string; vat: string; total: string; baseSubtotal: string; baseVat: string; baseTotal: string }` (pure; rounding in Global Constraints)
  - `createStandaloneInvoice(tx: Tx, b: InvoiceIn, actorId: string): Promise<ArInvoiceRow>`; `listInvoices(db: Db, customerId: string | null)`
  - `invoiceBody`, `invoiceListQuery`, `invoiceListItem` in `schemas.ts`

- [ ] **Step 1: Write the code**
  - **`createStandaloneInvoice`**, in Python's order where Python had one, each step after the locks (G4):
    1. `lockCustomer` (404 `Customer not found`).
    2. Currency = the customer's. Rate = `fx_rate` if given, else the settings' LBP rate when the currency is not USD, else `1`. A USD customer with `fx_rate` ≠ 1 → 422 `fx_rate must be 1 for a USD invoice.`
    3. `invoiceAmounts`. Any line total, the total or the base total past 9999999999999999.99 → 422 `Invoice is too large: …`.
    4. `assertCreditLimit(customer, openBalances(tx, id), baseTotal)`.
    5. `id = newId()`; `postArInvoice` (auto-posting on).
    6. `nextDocNo(tx, 'AR', invoice_date)`, then one insert of the invoice (OPEN, `amount_paid` 0, `gl_entry_id`, `due_date`, memo) and one multi-row insert of its lines.
  - **`POST /invoices`** → `{id, invoice_no, total, status}` (200). Body as in Global Constraints.
  - **`GET /invoices?customer_id=`** → `{items}` ([SCALE] 3).
- [ ] **Step 2: Write the tests**
  - **Unit** (`ar.test.ts`): `"2 × 100.00 at 11% → subtotal 200.00, vat 22.00, total 222.00, base equal"`; `"VAT rounds half-even: 0.05 × 10% → 0.00 vat on 0.05, 0.15 × 10% → 0.02"` (check by running a Decimal one-liner when writing it); `"LBP 1,790,000 at 89,500 → base 20.00"`; `"base_vat and base_subtotal round separately, base_total is their sum"`.
  - **Route** (port of `test_ar_api` and `test_ar_receipts`' first case):
    - `"customer → invoice 222.00 → {id, invoice_no 'AR-20260603-001', total '222.00', status 'OPEN'}; its line 2 × 100.00 = 200.00"`
    - `"an LBP customer with no fx_rate gets the settings rate (89,500) on the invoice"`; `"a USD customer with fx_rate 89500 → 422"`
    - `"unknown customer → 404 'Customer not found'"`; `"lines [] → too_short with Python's message and ctx"`; `"quantity 0 → greater_than_equal; '2' → int_type; unit_price -5 → greater_than_equal; vat_percent 101 → less_than_equal"`; `"invoice_date 2026-02-30 → Pydantic's date text"`; `"unit_price 9999999999999999.99 × 2 → 422 Invoice is too large: line_total …"`
    - `"over the limit → 422 with Python's text; no invoice, no number taken (glState)"`
    - `"list: newest invoice_date first, then invoice_no; ?customer_id filters; ?customer_id= lists all; keys in order"`
    - **Race:** `"two invoices of 60 against a limit of 100 at once → one 200, one 422 'balance 60.00 + 60.00 > limit 100.00'"`: `race(hd, 'customers', customerId, …)`. Exactly one invoice. The report shows both passing with `lockCustomer`'s `.for('no key update')` removed.
    - **Lock mode:** hold the `AR20261203` sequence row; the request waits there (`waitForLockWaiters(…, 'gl_entry_sequence')`); `heldNoKeyUpdate(url, 'customers', id)`.
    - `"two customers' invoices on one day at once → AR-…-001 and -002"`.
  - **GL** (`ar-gl.test.ts`, route level): `"with auto-posting on, the invoice's gl_entry_id is the AR_INVOICE entry whose source_id is the invoice id"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/ar.test.ts test/integration/routes/ar-invoices.test.ts test/integration/routes/ar-gl.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(ar): standalone invoices with the credit limit checked under the customer lock"`

### Task 7: Customer payments (receipts): oldest first or hand-picked (S1)

**Files:**
- Modify: `src/core/ar.ts`, `src/routes/ar/schemas.ts`, `src/routes/ar/routes.ts`
- Test: `test/integration/routes/ar-receipts.test.ts`, `test/integration/routes/ar-gl.test.ts`

**Interfaces:**
- Consumes: Tasks 1–5; `glAccounts`, `arReceiptAllocations`, `inArray`.
- Produces: `createReceipt(tx: Tx, b: ReceiptIn, actorId: string): Promise<ArReceiptRow>`; `receiptBody` in `schemas.ts`.

- [ ] **Step 1: Write the code.** `createReceipt`:
  1. `lockCustomer` (404 `Customer not found`; Python answered 500).
  2. `payment_system_key` was checked against `TENDER_KEYS` by the schema. Read the account's currency by `system_key` → none → 422 `GL account {key} not seeded` (Python's, also with auto-posting off).
  3. Rate = `fx_rate` if given, else the settings' LBP rate when the cash account is not USD, else `1`. Receipt and cash account both USD with `fx_rate` ≠ 1 → 422.
  4. Allocations:
     - **hand-picked** (a non-empty list): lock `ar_invoices WHERE id = ANY($ids) AND customer_id = $customer ORDER BY id FOR NO KEY UPDATE`, then `checkAllocations(picks, locked, {amount, currency}, 'invoice')`.
     - **oldest first** (`null`, absent or `[]`): lock `WHERE customer_id AND currency = $currency AND status IN ('OPEN', 'PARTIAL') ORDER BY invoice_date, invoice_no FOR NO KEY UPDATE`, then `fifoAllocate`. An invoice voided while this request waited drops out (Postgres re-checks the `WHERE` on the new row version).
  5. For each pick, `applyPayment` and one `UPDATE` of `amount_paid` and `status`.
  6. `unapplied = amount − Σ picks`. `id = newId()`; `postArReceipt` with `applied` = each pick's invoice currency, invoice rate and amount.
  7. `nextDocNo(tx, 'RC', receipt_date)`; insert the receipt (`currency`, rate, `payment_system_key`, `unapplied_amount`, `gl_entry_id`, memo), then one multi-row insert of the allocations.
  - **`POST /receipts`** → `{id, receipt_no, unapplied_amount}` (200).
- [ ] **Step 2: Write the tests**
  - **FIFO** (port of `test_ar_receipts`): `"invoices of 100 and 50, receipt 120 → first PAID, second PARTIAL 20.00, unapplied '0.00'; then 100 → second PAID, unapplied '70.00', open balance '-70.00'"`; `"oldest first is by invoice_date then invoice_no, and only in the receipt's currency"`; `"a receipt with no open invoice → all unapplied"`
  - **Hand-picked (S1)**, each refusal writing nothing (no receipt, no allocation, `amount_paid` unchanged, no number):
    - `"pick 2,000,000.00 of an invoice owing 1,790,000.00 → 409 'Cannot apply 2000000.00 to invoice AR-…: only 1790000.00 is owed.'"`
    - `"another customer's invoice → 422 'Invoice not found for allocation 1.'"`, and the same text for an unknown id; `"a pick without invoice_id → missing"`
    - `"amount -5.00 → greater_than"`; `"the same invoice twice → 422 'Allocation 2 repeats an earlier invoice.'"`; `"a USD receipt picking an LBP invoice → 422 Python's settlement text (auto-posting off too)"`; `"picks of 150 on a payment of 100 → 422 'Allocations total 150.00 is more than the payment of 100.00.'"`; `"a VOID invoice → 409 'Invoice AR-… is void.'"`
    - `"picks of 60 on a payment of 100 → 40.00 unapplied"`
  - **Input:** `"amount 0 → greater_than; 0.001 → decimal_max_places"`; `"payment_system_key 'SALES_REVENUE' → 422 Invalid payment_system_key 'SALES_REVENUE'"`; `"CASH_LBP with no account seeded → 422 'GL account CASH_LBP not seeded'"`; `"currency 'EUR' → 422"`; `"unknown customer → 404"`; `"a USD receipt into USD cash with fx_rate 2 → 422"`
  - **Races:**
    - `"two oldest-first payments of 60 on one invoice of 100 at once → PAID, allocations 60 and 40, unapplied 0.00 and 20.00"`: `race(hd, 'customers', …)`. The report shows the invoice lock alone still serialising them with the customer lock removed, and a lost update (`amount_paid` 60.00) with both removed.
    - `"two hand-picked payments of 60 on one invoice of 100 → one 200, one 409 'only 40.00 is owed'"`.
    - **Lock mode:** hold the `RC…` sequence row; `heldNoKeyUpdate` on the customer and on each allocated invoice.
    - `"a hand-picked id of another customer is not locked"`: while the request waits on the sequence row, `SELECT … FOR UPDATE NOWAIT` on that invoice succeeds (and the request then answers 422).
  - **GL** (`ar-gl.test.ts`, route level): `"receipt 400 over two invoices → one AR_RECEIPT entry: AR CR 300.00, AR CR 100.00, CASH DR 400.00; gl_entry_id set"`; `"LBP 8,950,000 at 92,000 on an invoice at 89,500 → FX_LOSS 2.72"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/ar-receipts.test.ts test/integration/routes/ar-gl.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(ar): customer payments, oldest first or hand-picked with the shared check (S1)"`

### Task 8: Aging (S8), the statement (S3) and verify

**Files:**
- Modify: `src/core/ar.ts`, `src/routes/ar/schemas.ts`, `src/routes/ar/routes.ts`
- Test: `test/integration/routes/ar-reads.test.ts`

**Interfaces:**
- Consumes: Task 1's `agingBucket`, `AGING_BUCKETS`, `runningStatement`; `openBalances`; `readSnapshot`.
- Produces:
  - `type AgingOut = { as_of: string; totals: Record<AgingBucket, string>; by_customer: Record<string, Record<AgingBucket, string>>; grand_total: string }`; `arAging(q: DbOrTx, asOf: string, customerId?: string): Promise<AgingOut>` (Phase 13's dashboard calls it)
  - `customerStatement(db: Db, customerId: string, from: string, until: string, currency: string | null): Promise<StatementOut>`
  - `verifyArControl(db: Db): Promise<{ gl_ar_balance: string; subledger_balance: string; matches: boolean }>`

- [ ] **Step 1: Write the code**
  - **`arAging`** ([SCALE] 4): rows are non-VOID invoices with `invoice_date ≤ as_of` (and the customer, if given), each with `owed = total − Σ allocations whose receipt_date ≤ as_of` and `days = as_of − invoice_date`; only `owed > 0` count. USD value = owed (USD) or owed ÷ `fx_rate`. Bucket with `agingBucket`, sum unrounded per bucket and per customer, round each half-even; `grand_total = q2(Σ unrounded)`.
  - **`customerStatement`** ([SCALE] 5): currency = the query's (USD or LBP), else the customer's, else `USD` for an unknown customer. `opening_balance = Σ non-VOID invoice totals − Σ receipt amounts` dated before `from`, in that currency. Events: those invoices (`kind 'invoice'`, `ref` invoice_no, debit total) and receipts (`kind 'receipt'`, `ref` receipt_no, credit amount) dated `from`–`until`, sorted by date, kind, ref; then `runningStatement(opening, events)`. Out: `{customer_id, from, until, currency, opening_balance, events, closing_balance}`.
  - **`verifyArControl`** ([SCALE] 6): `gl_ar_balance` = `money(SUM(base_debit − base_credit))` over the lines of the account whose `system_key` is `AR` (`"0.00"` when there is none); `subledger_balance` = the sum of the per-customer rounded balances, rounded; `matches` = equal strings.
  - **Routes:** `GET /aging` (`as_of: dateField`, `customer_id` `''` = all); `GET /customers/:customer_id/statement` (`from`, `until`: `dateField`; `format`, `lang` (default `en`), `currency` (`''` = default): `textField`; `format === 'pdf'` → 501 `PDF export is not available yet.` before any read); `GET /verify`.
- [ ] **Step 2: Write the tests**
  - **Aging** (port of `test_ar_receipts`' aging case): `"invoice 2026-04-26 of 100.00, as of 2026-06-05 → 31_60 100.00, grand 100.00"`; `"30 → 0_30, 31 → 31_60, 90 → 61_90, 91 → 90_plus"`
  - **S8:** `"an invoice dated after as_of is not counted"`; `"a payment dated after as_of is not deducted: invoice 200 on 11-01, 50 paid on 11-05 → as of 11-03 owed 200.00, as of 11-05 150.00"`; `"an invoice PAID today but open on as_of counts"`; `"VOID never counts"`; `"LBP 8,950,000 at 89,500 → 100.00 in its bucket and in by_customer"`; `"three buckets with half cents round each bucket and the grand total from the unrounded sums"`; `"?customer_id= filters; as_of missing → missing; 2026-13-01 → Pydantic's text"`; `"aging runs 1 query"`
  - **S3:** `"owed 300 before November; November–December statement → opening_balance '300.00', balances 500.00, 450.00, 672.00, 272.00, 222.00, closing '222.00' = the customer list's open balance"`; `"the LBP customer's statement is in LBP by default and ?currency=USD shows its USD invoices only"`; `"same-day invoice and receipt: invoice first; same-day invoices by number"`; `"VOID invoices are left out"`; `"unknown customer → 200 {opening_balance '0.00', currency 'USD', events [], closing_balance '0.00'}"`; `"format=pdf → 501, format=xlsx → JSON"`; `"until missing → missing"`; `"a NUL in :customer_id → 422; 101 characters → 414"`
  - **Verify** (port of `test_ar_api`): `"customer → invoice 222.00 → receipt 222.00 → verify {gl_ar_balance '0.00', subledger_balance '0.00', matches true}"`; `"after an LBP receipt at a moved rate and a USD overpayment into LBP cash → matches true"`; `"no AR account → gl_ar_balance '0.00'"`; `"verify runs 2 queries"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/ar-reads.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(ar): aging as of its date in USD (S8), statements with an opening balance (S3), verify"`

### Task 9: What Phase 10 calls: the credit-sale invoice, the locked read and the void (P5)

**Files:**
- Modify: `src/core/ar.ts`
- Test: `test/integration/core/ar-sale-invoice.test.ts`

**Interfaces:**
- Consumes: `beirutDate`, `nextDocNo`, `lockCustomer`, `assertCreditLimit`; in tests `addOrder`, `addOrderLine`, `postSale`, `postSaleVoid`, `queued`.
- Produces: `lockCreditCustomer` (Task 5), `createSaleInvoice`, `lockSaleInvoice`, `voidSaleInvoice`, `SaleInvoiceIn`, `SaleInvoiceLock`, exactly as in "Interfaces with Phases 9–11".

- [ ] **Step 1: Write the code** as specified there. `createSaleInvoice` takes no lock of its own besides the sequence row: the customer is already locked by `lockCreditCustomer` in the same transaction.
- [ ] **Step 2: Write the tests.** Each test stands in for Phase 10's handler with one transaction: `lockCreditCustomer` → `addOrder({paymentMethod: 'CREDIT', customerId})` and its lines → `postSale` → `createSaleInvoice`.
  - Port of `test_ar_core`: `"a credit order of 111.00 debits AR 111.00 and creates the invoice; CASH is untouched"`.
  - Port of `test_ar_api`: `"a credit order creates an invoice and verify matches"`.
  - `"nothing posts twice: one AR line for the credit sale, from the ORDER entry; gl_entry_id is that entry"`
  - `"auto-posting off → gl_entry_id null, no AR line"`
  - `"G9: created 2026-06-02T22:30:00Z → invoice_date 2026-06-03, AR-20260603-001"`
  - `"a line of 1000.00 for 3 → unit_price 333.33, line_total 1000.00"`
  - `"over the limit → 422 before anything is written"`; `"unknown customer → 404"`
  - `lockSaleInvoice`: `"a cash order → undefined"`; `"unpaid → paymentApplied false; after a receipt of 1.00 → true"`; lock mode: `heldNoKeyUpdate(url, 'ar_invoices', id)` while the transaction is open.
  - `voidSaleInvoice`: `"OPEN → VOID"`; `"paid → throws, nothing changes"`; `"twice → throws"`; `"void with postSaleVoid → verify matches; the VOID invoice is out of the open balance, aging and the statement"`.
  - **Races** (`queued(hd, 'ar_invoices', invoiceId, first, second)`):
    - `"void first, payment second → the invoice is VOID with 0.00 paid; the payment skips it and is all unapplied"`.
    - `"payment first, void second → the void's lockSaleInvoice sees paymentApplied true"` (Phase 10 then refuses). The report shows a VOID invoice holding a payment once `lockSaleInvoice`'s lock and `voidSaleInvoice`'s `amount_paid = 0` guard are both removed.
    - `"a payment and a credit checkout for one customer at once"` (`queued(hd, 'customers', …)`): limit 100, owed 100, a payment of 60 first → the checkout's `lockCreditCustomer(+50)` passes (40 + 50); with the checkout first it is refused with `balance 100.00 + 50.00`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/core/ar-sale-invoice.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(ar): the credit-sale invoice and the P5 void hooks Phase 10 calls"`

### Task 10: Phase-09 recording and replay

**Files:**
- Create: `tools/ref/seed-ar.sql`, `test/contract/phase-09/requests.json`, `test/contract/phase-09/ar.contract.test.ts`
- Generate: `test/contract/phase-09/recording.json`
- Modify: `tools/ref/README.md`

**Interfaces:**
- Consumes: `replayRecording`, `PlannedDifferences`, `nullInputs`, `node422`, `seedReferenceUsers`, `runSqlFile`, `expectPinned`, `createTestDatabase`, `seedDatabase`, `buildApp`.
- Produces: the recording.

- [ ] **Step 1: Write `seed-ar.sql`.** One DO block, run after `reset-ref.sql` and `seed-accounting.sql` (its periods 2026-11 and 2026-12 are OPEN, 2026-10 is not). It refuses any database but `jewelry_ref` or `jewelry_test_%`. Every `created_at` is fixed; every NOT NULL column is filled from `schema.ts`; every row has `gl_entry_id` NULL and `order_id` NULL (Phase 9 seeds no order).
  - **Customers:** `ref_cust_a` 'Contract Customer A' (USD, limit 1000.00, phone and email), `ref_cust_b` 'Contract Customer B' (LBP, no limit), `ref_cust_c` 'Contract Customer C' (USD, no limit).
  - **Invoices** (one line each, memo `Contract seed`):

    | id | No. | Customer | Date | Currency, rate | Total | Paid | Status |
    |---|---|---|---|---|---|---|---|
    | `ref_inv_a_old` | AR-20260801-001 | a | 2026-08-01 | USD, 1 | 300.00 | 0.00 | OPEN |
    | `ref_inv_a_part` | AR-20261101-001 | a | 2026-11-01 | USD, 1 | 200.00 | 50.00 | PARTIAL |
    | `ref_inv_b_lbp` | AR-20261110-001 | b | 2026-11-10 | LBP, 89500 | 8950000.00 | 0.00 | OPEN |
    | `ref_inv_b_pick` | AR-20261120-001 | b | 2026-11-20 | LBP, 89500 | 1790000.00 | 0.00 | OPEN |
  - **Receipt** `ref_rc_a_1` RC-20261105-001, a, 2026-11-05, USD, 50.00, CASH, unapplied 0.00, with allocation `ref_alloc_a_1` of 50.00 to `ref_inv_a_part`.
  - **`gl_entry_sequence`:** `AR20260801`, `AR20261101`, `AR20261110`, `AR20261120`, `RC20261105`, each at 1.
- [ ] **Step 2: Write `requests.json`**, exactly these steps in this order. Sections A–G change state the same way on both sides; section H holds the steps where they differ. Every created document belongs to a seeded customer, so aging's `by_customer` keys match; hand-picked steps name seeded invoices only (capture fills paths, not bodies).

```json
[
  { "name": "ar-customers-without-session", "method": "GET", "path": "/api/accounting/ar/customers", "cookies": "none" },
  { "name": "login-cashier", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.60" }, "body": { "email": "cashier@example.com", "password": "Reference-Pass-2026" } },
  { "name": "ar-customers-as-cashier", "method": "GET", "path": "/api/accounting/ar/customers" },
  { "name": "ar-receipt-as-cashier", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_a", "receipt_date": "2026-12-05", "amount": "1.00" } },

  { "name": "login-admin", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.61" }, "body": { "email": "owner@example.com", "password": "Reference-Pass-2026" } },
  { "name": "seed-coa", "method": "POST", "path": "/api/accounting/seed-coa" },
  { "name": "login-accountant", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.62" }, "body": { "email": "accountant@example.com", "password": "Reference-Pass-2026" } },
  { "name": "customers-list", "method": "GET", "path": "/api/accounting/ar/customers" },

  { "name": "customer-create", "method": "POST", "path": "/api/accounting/ar/customers", "body": { "name": "Contract Customer D", "phone": "+961 70 100004", "email": "d@example.com", "currency": "USD", "credit_limit": "500", "notes": "Contract" } },
  { "name": "customer-create-minimal", "method": "POST", "path": "/api/accounting/ar/customers", "body": { "name": "Contract Customer E" } },
  { "name": "customer-create-lbp", "method": "POST", "path": "/api/accounting/ar/customers", "body": { "name": "Contract Customer F", "currency": "LBP", "credit_limit": null } },
  { "name": "customer-create-missing-name", "method": "POST", "path": "/api/accounting/ar/customers", "body": { "phone": "1" } },
  { "name": "customers-list-after-create", "method": "GET", "path": "/api/accounting/ar/customers" },

  { "name": "invoices-list", "method": "GET", "path": "/api/accounting/ar/invoices" },
  { "name": "invoices-list-customer", "method": "GET", "path": "/api/accounting/ar/invoices?customer_id=ref_cust_a" },
  { "name": "invoices-list-empty-filter", "method": "GET", "path": "/api/accounting/ar/invoices?customer_id=" },
  { "name": "invoice-create", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_a", "invoice_date": "2026-12-03", "vat_percent": "11", "memo": "Repair", "lines": [ { "description": "Ring repair", "quantity": 2, "unit_price": "100.00" } ] } },
  { "name": "invoice-create-same-day", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_c", "invoice_date": "2026-12-03", "lines": [ { "unit_price": "40.00" } ] } },
  { "name": "invoice-lbp", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_b", "invoice_date": "2026-12-03", "due_date": "2027-01-03", "lines": [ { "description": "Chain", "unit_price": "895000.00" } ] } },
  { "name": "invoice-over-limit", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_a", "invoice_date": "2026-12-03", "lines": [ { "unit_price": "400.00" } ] } },
  { "name": "invoice-unknown-customer", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "no-such-customer", "invoice_date": "2026-12-03", "lines": [ { "unit_price": "1.00" } ] } },
  { "name": "invoice-no-lines", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_a", "invoice_date": "2026-12-03", "lines": [] } },
  { "name": "invoice-missing-date", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_a", "lines": [ { "unit_price": "1.00" } ] } },
  { "name": "invoice-bad-date", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_a", "invoice_date": "2026-02-30", "lines": [ { "unit_price": "1.00" } ] } },
  { "name": "invoice-missing-price", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_a", "invoice_date": "2026-12-03", "lines": [ { "description": "x" } ] } },

  { "name": "login-admin-again", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.63" }, "body": { "email": "owner@example.com", "password": "Reference-Pass-2026" } },
  { "name": "settings-auto-post-on", "method": "PATCH", "path": "/api/settings", "body": { "accounting_auto_post_enabled": true } },
  { "name": "invoice-posted", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_c", "invoice_date": "2026-12-04", "vat_percent": "11", "memo": "Posted", "lines": [ { "description": "Bracelet", "quantity": 1, "unit_price": "500.00" } ] } },
  { "name": "invoice-lbp-posted", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_b", "invoice_date": "2026-12-04", "fx_rate": "89500", "lines": [ { "unit_price": "1790000.00" } ] } },
  { "name": "invoice-no-period", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_c", "invoice_date": "2026-10-01", "lines": [ { "unit_price": "10.00" } ] } },

  { "name": "receipt-fifo", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_a", "receipt_date": "2026-12-05", "amount": "400.00", "payment_system_key": "CASH", "memo": "FIFO" } },
  { "name": "receipt-overpay", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_c", "receipt_date": "2026-12-05", "amount": "600.00" } },
  { "name": "receipt-lbp-fx", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_b", "receipt_date": "2026-12-05", "amount": "8950000.00", "currency": "LBP", "payment_system_key": "CASH_LBP", "fx_rate": "92000" } },
  { "name": "receipt-lbp-into-usd-cash", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_b", "receipt_date": "2026-12-05", "amount": "895000.00", "currency": "LBP", "payment_system_key": "CASH" } },
  { "name": "receipt-usd-into-lbp-cash", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_a", "receipt_date": "2026-12-05", "amount": "50.00", "payment_system_key": "CASH_LBP" } },
  { "name": "receipt-usd-lbp-cash-overpay", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_c", "receipt_date": "2026-12-05", "amount": "10.00", "payment_system_key": "CASH_LBP" } },
  { "name": "receipt-picked", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_b", "receipt_date": "2026-12-06", "amount": "895000.00", "currency": "LBP", "payment_system_key": "CASH_LBP", "allocations": [ { "invoice_id": "ref_inv_b_pick", "amount": "895000.00" } ] } },
  { "name": "receipt-zero", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_a", "receipt_date": "2026-12-06", "amount": "0" } },
  { "name": "receipt-sub-cent", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_a", "receipt_date": "2026-12-06", "amount": "0.001" } },
  { "name": "receipt-unknown-key", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_a", "receipt_date": "2026-12-06", "amount": "1.00", "payment_system_key": "NOPE" } },
  { "name": "receipt-unknown-customer", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "no-such-customer", "receipt_date": "2026-12-06", "amount": "1.00" } },
  { "name": "receipt-pick-missing-key", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_b", "receipt_date": "2026-12-06", "amount": "1.00", "currency": "LBP", "payment_system_key": "CASH_LBP", "allocations": [ { "x": 1 } ] } },
  { "name": "receipt-pick-unknown-invoice", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_b", "receipt_date": "2026-12-06", "amount": "1.00", "currency": "LBP", "payment_system_key": "CASH_LBP", "allocations": [ { "invoice_id": "no-such-invoice", "amount": "1.00" } ] } },
  { "name": "receipt-missing-date", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_a", "amount": "1.00" } },

  { "name": "customers-list-reads", "method": "GET", "path": "/api/accounting/ar/customers" },
  { "name": "aging-end-of-year", "method": "GET", "path": "/api/accounting/ar/aging?as_of=2026-12-31" },
  { "name": "aging-before-payment", "method": "GET", "path": "/api/accounting/ar/aging?as_of=2026-11-03" },
  { "name": "aging-customer-b", "method": "GET", "path": "/api/accounting/ar/aging?as_of=2026-12-31&customer_id=ref_cust_b" },
  { "name": "aging-missing-as-of", "method": "GET", "path": "/api/accounting/ar/aging" },
  { "name": "aging-bad-date", "method": "GET", "path": "/api/accounting/ar/aging?as_of=2026-13-01" },
  { "name": "statement-a", "method": "GET", "path": "/api/accounting/ar/customers/ref_cust_a/statement?from=2026-11-01&until=2026-12-31" },
  { "name": "statement-b", "method": "GET", "path": "/api/accounting/ar/customers/ref_cust_b/statement?from=2026-12-01&until=2026-12-31&lang=ar" },
  { "name": "statement-unknown", "method": "GET", "path": "/api/accounting/ar/customers/no-such-customer/statement?from=2026-01-01&until=2026-12-31" },
  { "name": "statement-missing-until", "method": "GET", "path": "/api/accounting/ar/customers/ref_cust_a/statement?from=2026-11-01" },
  { "name": "journal-list", "method": "GET", "path": "/api/accounting/journal-entries?page_size=200" },
  { "name": "ar-verify", "method": "GET", "path": "/api/accounting/ar/verify" },

  { "name": "customer-bad-currency", "method": "POST", "path": "/api/accounting/ar/customers", "body": { "name": "x", "currency": "EUR" } },
  { "name": "customer-negative-limit", "method": "POST", "path": "/api/accounting/ar/customers", "body": { "name": "x", "credit_limit": "-5" } },
  { "name": "invoice-zero-qty", "method": "POST", "path": "/api/accounting/ar/invoices", "body": { "customer_id": "ref_cust_c", "invoice_date": "2026-12-07", "lines": [ { "unit_price": "10.00", "quantity": 0 } ] } },
  { "name": "receipt-into-revenue", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_a", "receipt_date": "2026-12-07", "amount": "1.00", "payment_system_key": "SALES_REVENUE" } },
  { "name": "receipt-pick-over", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_b", "receipt_date": "2026-12-07", "amount": "100.00", "currency": "LBP", "payment_system_key": "CASH_LBP", "allocations": [ { "invoice_id": "ref_inv_b_pick", "amount": "2000000.00" } ] } },
  { "name": "receipt-pick-other-customer", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_c", "receipt_date": "2026-12-07", "amount": "100.00", "currency": "LBP", "payment_system_key": "CASH_LBP", "allocations": [ { "invoice_id": "ref_inv_b_pick", "amount": "100.00" } ] } },
  { "name": "receipt-pick-negative", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_b", "receipt_date": "2026-12-07", "amount": "100.00", "currency": "LBP", "payment_system_key": "CASH_LBP", "allocations": [ { "invoice_id": "ref_inv_b_pick", "amount": "-5.00" } ] } },
  { "name": "receipt-pick-twice", "method": "POST", "path": "/api/accounting/ar/receipts", "body": { "customer_id": "ref_cust_b", "receipt_date": "2026-12-07", "amount": "200.00", "currency": "LBP", "payment_system_key": "CASH_LBP", "allocations": [ { "invoice_id": "ref_inv_b_pick", "amount": "100.00" }, { "invoice_id": "ref_inv_b_pick", "amount": "100.00" } ] } },
  { "name": "customers-list-end", "method": "GET", "path": "/api/accounting/ar/customers" },
  { "name": "ar-verify-end", "method": "GET", "path": "/api/accounting/ar/verify" }
]
```

- [ ] **Step 3: Write `ar.contract.test.ts`**
  - **Set-up:** as phase-06's contract test (`createTestDatabase`, `seedReferenceUsers`, `seedDatabase`), then `runSqlFile(url, 'tools/ref/seed-accounting.sql')` and `runSqlFile(url, 'tools/ref/seed-ar.sql')`, then `buildApp` with the contract config (auto-posting off until the recorded PATCH).
  - **Planned differences** (`node422` for body and query 422s). Node's values below follow from the serial state (balances A 222.00, B 40.00, C −15.00 after section F):

    | Step | Why | Node's answer |
    |---|---|---|
    | `customer-create` | column scale | `credit_limit: "500.00"` (Python `"500"`) |
    | `settings-auto-post-on` | Phase 3's settings differences | reuse phase-03's planned entry for a settings PATCH, if the recording differs at all |
    | `receipt-sub-cent` | strict input | 422 `decimal_max_places` at `amount` (Python `amount must be positive`) |
    | `receipt-unknown-key` | open point 3 | 422 `Invalid payment_system_key 'NOPE'` (Python `GL account NOPE not seeded`) |
    | `receipt-unknown-customer` | Python 500 | 404 `Customer not found` |
    | `receipt-pick-missing-key` | S1, Python 500 | 422 `missing` at `allocations.0.invoice_id` and `allocations.0.amount` |
    | `receipt-pick-unknown-invoice` | S1, Python 500 | 422 `Invoice not found for allocation 1.` |
    | `customers-list-reads` | USD into LBP cash | `ref_cust_c.open_balance: "-15.00"` (Python `"-5.00"`) |
    | `aging-end-of-year` | S8 | totals `0_30 "252.00"`, `31_60 "10.00"`, others `"0.00"`, grand `"262.00"`; `ref_cust_a {0_30 "222.00"}`, `ref_cust_b {0_30 "30.00", 31_60 "10.00"}` |
    | `aging-before-payment` | S8 | totals `0_30 "200.00"`, `90_plus "300.00"`, grand `"500.00"`; only `ref_cust_a` |
    | `aging-customer-b` | S8 | `ref_cust_b {0_30 "30.00", 31_60 "10.00"}`, grand `"40.00"` |
    | `statement-a` | S3 | `currency "USD"`, `opening_balance "300.00"`, balances 500.00, 450.00, 672.00, 272.00, 222.00, `closing_balance "222.00"` (Python ends at `"-78.00"`) |
    | `statement-b` | S3, currency | `currency "LBP"`, `opening_balance "10740000.00"`, balances 11635000.00, 13425000.00, 4475000.00, `closing_balance "3580000.00"` |
    | `statement-unknown` | S3 keys | adds `currency "USD"`, `opening_balance "0.00"` |
    | `journal-list` | source ids | each `AR_INVOICE`/`AR_RECEIPT` entry's `source_id` is `<masked>` (Python `null`) |
    | `ar-verify` | USD into LBP cash | `subledger_balance "247.00"` (Python `"257.00"`); `gl_ar_balance` and `matches` as recorded |
    | `customer-bad-currency` | strict input | 422 `Invalid currency 'EUR'` |
    | `customer-negative-limit` | strict input | 422 `greater_than_equal` at `credit_limit` |
    | `invoice-zero-qty` | open point 5 | 422 `greater_than_equal` at `lines.0.quantity` |
    | `receipt-into-revenue` | open point 3 | 422 `Invalid payment_system_key 'SALES_REVENUE'` |
    | `receipt-pick-over` | S1, open point 2 | 409 `Cannot apply 2000000.00 to invoice AR-20261120-001: only 895000.00 is owed.` |
    | `receipt-pick-other-customer` | S1 | 422 `Invoice not found for allocation 1.` |
    | `receipt-pick-negative` | S1 | 422 `greater_than` at `allocations.0.amount` |
    | `receipt-pick-twice` | S1 | 422 `Allocation 2 repeats an earlier invoice.` |
    | `customers-list-end`, `ar-verify-end` | H is all refusals in Node | Node's own `customers-list-reads` and `ar-verify` answers (the test reads them from the recording object and applies the two rows above) |

    If the recording shows Python's answer already equal to Node's for a row, drop that row. If a Pydantic wording differs on a step expected to match (`invoice-bad-date`, `aging-bad-date`, `invoice-no-lines`), fix Node's wording, not the recording.
  - **`NOT_IN_THE_RECORDING`**, each with an existing `pinnedBy`:

    | Difference | Pinned by |
    |---|---|
    | Credit-limit race, invoice numbering race, lock modes, too-large 422, fx_rate rules, VAT rounding | `test/integration/routes/ar-invoices.test.ts`, `test/unit/core/ar.test.ts`, `test/integration/core/gl-doc-no.test.ts` |
    | S1 sum above the payment, VOID refusal, currency refusal with auto-posting off; payment races; another customer's invoice not locked | `test/integration/routes/ar-receipts.test.ts`, `test/unit/core/allocations.test.ts` |
    | Settlement legs, FX values, posting dates, missing and closed periods, one AR line per credit sale | `test/unit/core/gl-fx.test.ts`, `test/integration/routes/ar-gl.test.ts` |
    | S8 edges (paid after as_of, VOID, rounding), S3 ordering and VOID, `format=pdf` → 501, statement `currency` query, query counts, verify with no AR account | `test/integration/routes/ar-reads.test.ts` |
    | The Phase 10 functions, G9 day, P5 races | `test/integration/core/ar-sale-invoice.test.ts` |
    | NUL in text, path or query → 422; 414; 401 and 403 on every route | `ar-customers.test.ts`, `ar-invoices.test.ts`, `ar-receipts.test.ts`, `ar-reads.test.ts` |
  - **Tests:**
    - `"every planned difference names a recorded step"`
    - `"every NOT_IN_THE_RECORDING entry is pinned by a file that exists"` (`expectPinned`)
    - `"Node matches the FastAPI recording for phase 09, apart from the planned fixes"` (60 s timeout)
- [ ] **Step 4: Record**
  1. Start `tools/ref/run-ref.sh &` fresh and wait for `/health`.
  2. Run `psql jewelry_ref -f tools/ref/reset-ref.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-accounting.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-ar.sql && npm run record -- phase-09`.
  3. Stop uvicorn and confirm port 8000 is free. Check `grep -c eyJ test/contract/phase-09/recording.json` → 0.
  4. Check that the recording shows what this plan expects:
     - `invoice-create`: `AR-20261203-001`, total `"222.00"`; `invoice-lbp`: `AR-20261203-003`
     - `invoice-over-limit`: `Credit limit exceeded for Contract Customer A: balance 672.00 + 400.00 > limit 1000.00`
     - `invoice-no-period`: `No accounting period for 2026-10. Open it first.`
     - `receipt-overpay`: `unapplied_amount "5.00"`; `receipt-lbp-into-usd-cash`: `cannot settle a LBP document with USD cash; use a LBP cash account`
     - `journal-list`: the `receipt-lbp-fx` entry has an FX_LOSS line of `2.72` (100.00 − 97.28)
     - `customers-list-reads`: C at `"-5.00"` (Python's division bug); `aging-before-payment`: an LBP total in `0_30` (S8); `statement-a`: closing `"-78.00"` (S3)
     - `receipt-unknown-customer`, `receipt-pick-missing-key`, `receipt-pick-unknown-invoice`: 500
  5. Add the Phase 09 step to `tools/ref/README.md` in Phase 8's wording (reset, `seed-accounting.sql`, `seed-ar.sql`, record; the seed's guard; auto-posting turned on by the recorded PATCH; `grep -c eyJ` 0).
- [ ] **Step 5: Run and commit**
  - Run: `npx vitest run test/contract/phase-09 && npm run lint && npm run typecheck`. Then the earlier phases' replays, one file at a time (CPU rule). Expected: all pass.
  - `git commit -m "test(contract): phase-09 recording, replayed with planned differences (S1, S3, S8, strict input)"`

### Task 11: Phase 9 close-out

**Files:**
- Create: `reports/phase-09.md` (generated)
- Modify: `reports/equivalent-mutants.json`, tests where mutants survive

- [ ] **Step 1: One combined whole-branch review** (opus): `superpowers:requesting-code-review` + `ponytail:ponytail-review` + the `security-audit` lens on the branch against its base. Focus:
  - `requireAccounting` on all 8 routes; a cashier reaches none
  - no 500 on any body, query or path input: NUL, huge amounts, arrays, nested objects, year 0, an allocation without keys
  - every lock taken first and `FOR NO KEY UPDATE`: customer, then invoices (hand-picked filtered by customer), then the inventory head, then the GL head, then the sequence rows
  - S1: a payment can never apply more than it brings, to another customer, in another currency, to a VOID invoice, or above what is owed
  - mass assignment through extra keys (`status`, `amount_paid`, `unapplied_amount`, `gl_entry_id`, `invoice_no` in a body)
  - an error text never prints another customer's invoice id or number
  - SQL built only through Drizzle or parameterised `sql`
- [ ] **Step 2: One fix wave.** Small fixes may go in directly; each one gets its test.
- [ ] **Step 3: ONE mutation run** (`TZ=UTC`).
  1. Copy `backend-new/reports/mutation/stryker-incremental.json` (main checkout) into this worktree's `reports/mutation/`. Clear survivors recorded for lines that no longer exist.
  2. `npm run test:coverage && npm run mutation`.
  3. A local Timeout is not a kill: re-run timeouts with `--mutate "file:L-L"`. Kill every survivor with a sharper test, or list it in `equivalent-mutants.json` with the reason, keyed file:line:mutator: re-check those line numbers after every rebase. Likely candidates: the rate-is-1 branch of the cash leg, and the zero-plug branch. Never lower a target or widen an exclude.
- [ ] **Step 4: Metrics gate.** `npm run metrics -- phase-09`. Expected: exit 0, `src/core` at 95/90/85, the rest at 85/80/70, complexity ≤ 10, 0 tsc, ESLint or `any` errors. Commit with `git commit -m "chore: phase 09 metrics report"`.
- [ ] **Step 5: ZAP baseline** (`zap-scan`, the native baseline) against `http://localhost:8001` on a throwaway local database, with real admin and accountant session cookies substituted into the headers (ZAP's `${ENV}` does not substitute there). The app is the owner's own.
- [ ] **Step 6: `playwright-cli` click-through.**
  - **Setup:** a throwaway database with `npm run db:migrate && npm run db:seed`, the chart seeded, the current month's period open; Node started with `npx tsx src/server.ts` on :8001 with the environment passed explicitly (database URL, `JWT_SECRET`, port); the frontend `node-backend` on :3000 with the same `JWT_SECRET`.
  - **Steps** (`/admin/accounting/receivables`):
    1. Create a customer with a credit limit; it lists with `0.00` open.
    2. Create an invoice for it through the API (no screen calls it), then record a payment on the screen; the list shows the new balance and the receipt number.
    3. Record an LBP payment for an LBP customer with auto-posting off (the screen sends CASH; with it on, the 422 of "Known screen gap" shows).
    4. The aging card shows the four buckets in USD for a chosen date; the verify card says the books match after turning auto-posting on before the documents.
    5. The statement PDF button shows the 501 message cleanly (Phase 14 builds it).
    6. With auto-posting on, `/admin/accounting/journal` shows the AR invoice and receipt entries on their document dates.
  - Take screenshots. Fix what looks wrong, with a test per fix.
- [ ] **Step 7: Chain checks on that database.** `GET /api/ledger/verify` → `intact`; `verifyInventoryChain` and `verifyGlChain` print `ok`.
- [ ] **Step 8:** `superpowers:finishing-a-development-branch`: squash merge (after Phase 8), push, then `/graphify . --update` from the project root.

---

## Self-review

- **Spec coverage:**
  - The 8 routes: customers list and create (Task 5), invoices create and list (Task 6), receipts (Task 7), aging, statement and verify (Task 8); all recorded and replayed in Task 10. The two PDFs are Phase 14's: the statement answers `format=pdf` with 501, the invoice PDF route is not registered.
  - Fixes: S1 in Task 3 (the shared check) and Task 7 (its use); S3 and S8 (AR side) in Task 8, with the shared helpers in Task 1 for Phase 11.
  - Credit sales and P5: Task 9 builds and races the four functions Phase 10 calls, with the exact names, signatures, locks and rows in "Interfaces with Phases 9–11".
  - GL: Task 4, Phase 6's builder-plus-poster style; "which document posts what" is stated in "Side effects" and pinned by a count of AR lines (Tasks 4 and 9).
  - Excel: none in Python's AR, so nothing for Phase 13. Carries: none addressed to Phase 9.
  - Design §10 race tests: two appends to the same sequence (Task 1), two writes on one customer and on one invoice (Tasks 6, 7 and 9).
  - The ported Python tests are named in each task: `test_ar_api` (Tasks 6, 8, 9), `test_ar_core` (Tasks 1, 5, 9), `test_ar_receipts` (Tasks 4, 7, 8), `test_fx` (Tasks 2, 4), `test_gl_lock_order`'s AR case (Task 4).
- **Types:** `CustomerRow`, `ArInvoiceRow`, `SaleInvoiceIn`, `SaleInvoiceLock`, `OpenDoc`, `Pick`, `Leg`, `SettleAllocation`, `ArInvoiceDoc`, `ArReceiptDoc`, `AgingOut` are each defined once. `lockCreditCustomer` and the standalone invoice share `assertCreditLimit`; aging, statements and balances share the one "USD value of a document" rule.
- **Precedence:** Python's order is kept where Python had one (customer, rate, amounts, credit limit, posting, number). Locks come first (G4); the S1 checks run in list order, then the total.
- **Proportion:** the only code block is `requests.json` (its order is load-bearing). Everything else is signatures, values and test names.
- **Facts checked by running** (`jewelry_backend/.venv`, `-I`, schemas and `decimal` only, never `app.config`):
  - `CustomerOut` echoes `credit_limit` `Decimal("1000")` as `"1000"`.
  - `lines: []` → `too_short`, "List should have at least 1 item after validation, not 0", ctx `{field_type: 'List', min_length: 1, actual_length: 0}`.
  - Pydantic accepts `unit_price "-5"`, `quantity 0`, `quantity "2"`, `vat_percent "-11"`, `CustomerCreate(name='', currency='eur', credit_limit='-5')` and allocations `[{'x': 1}]`; refuses `amount "0"` (`greater_than`) and accepts `"0.001"`.
  - Half-even quantize: 89,500,000/92,000 → 972.83; /89,537 → 999.59; /91,123 → 982.19; 8,950,000/92,000 → 97.28; 1,000/3 → 333.33; 0.05 × 10% → 0.00; 0.15 × 10% → 0.02; −10/89,500 → −0.00.

## Open points for the owner

Answer "use recommendations", or pick per point. The plan is written with the recommended defaults.

1. **Which currency a customer's statement and the aging report use (S3, S8; C4).** A customer set up in LBP gets LBP invoices from the office, but a credit sale at the till is always invoiced in USD. Today the statement and the aging report add LBP and USD numbers together.
   - (a) **The statement shows one currency at a time, the customer's own by default, with a choice to see the other. The aging report converts everything to USD at each invoice's own rate.** Cost: an LBP customer with a till credit sale needs two statements, one per currency.
   - (b) Both in USD at each document's own rate. Cost: an LBP customer receives a USD statement, and an LBP payment made after the rate moved leaves a few dollars that the customer does not really owe (the gain or loss sits in the books, not on the customer).
   - (c) Keep adding them together, as now. Cost: an 8,950,000 LBP invoice reads as 8.95 million dollars in aging.
   - **Recommended: (a).**
2. **A hand-picked payment line bigger than what the invoice still owes (S1).**
   - (a) **Refuse it, naming what is still owed**, so the accountant fixes the amount. Cost: one more message to read.
   - (b) Quietly pay what is owed and leave the rest as unapplied credit, as the old system did. Cost: the number the accountant typed changes without notice; the old system also let the cash leg exceed what came in.
   - **Recommended: (a).**
3. **Which accounts a customer payment can land in.** Today a payment can be booked into any account the chart has, even sales revenue.
   - (a) **Only cash (USD), cash (LBP), bank, petty cash and card clearing.** Cost: a new kind of till account later needs a one-line addition.
   - (b) Any account, as now. Cost: a typo books customer money as revenue, and the AR check against the books stops matching.
   - **Recommended: (a).**
4. **Writing off a debt that will never be paid (C2).** The old system has no write-off.
   - (a) **No write-off in this phase.** The unpaid invoice stays open in the customer's balance and in aging; the accountant can record the loss with a manual journal entry, but the invoice still shows as owed. Revisit with the accountant before launch (the controller adds it to `accountant-revisit.md`). Cost: old bad debts stay visible in aging.
   - (b) Add a "write off" action now: it closes the invoice and books the loss to a bad-debts expense account. Cost: about a day, a new account in the chart, and a decision from the accountant on which account and who may use it.
   - **Recommended: (a).**
5. **Negative prices and zero quantities on an invoice.** The old system accepted them, so an invoice could total zero or less.
   - (a) **Refuse them: quantity at least 1, price at least 0.** A discount is typed as a lower price. Cost: no separate discount line on an office invoice.
   - (b) Allow negative lines as long as the invoice total stays above zero. Cost: more checks, and the VAT on a discount line needs the accountant's rule.
   - **Recommended: (a).**

**Contradictions found between the sources** (the plan follows the recommended reading):
- **C1.** The Phase 9 brief asks for the AR postings "using `auto-post.ts`". In the code, `auto-post.ts` holds only the readiness checks (`assertReadyForAutoPost`, `unusableSystemAccounts`); the posting flow `autoPost` is private in `gl-postings.ts`, and it dates entries by the Beirut day of an instant and opens missing periods. Python's AR posts on the document's date and never opens a period. **Recommended:** the AR postings live in `gl-postings.ts` beside Phase 6's, through a small private `postOnDocumentDate` (as `postSaleVoid` also bypasses `autoPost`); `auto-post.ts` is unchanged.
- **C2.** The brief asks how "write-offs" post. Python has no AR write-off anywhere (`app/`, `tests/gl_replay_oracle.py`, `app/core/gl_replay.py`). **Recommended:** open point 4 (a).
- **C3.** Phase 7's plan lists `queryDate` as built in `src/routes/query.ts`; it does not exist there. Date queries use `dateField` (as trial balance's `as_of` does). **Recommended:** Phase 9 uses `dateField`; nothing is added to `query.ts`.
- **C4.** The feature guide says "Invoices are in the customer's currency". Python's credit-sale invoice is always USD (`create_invoice_from_order`), whatever the customer's currency; only office invoices follow the customer. **Recommended:** keep Python's (the till charges in USD) and let open point 1 (a) keep the two currencies apart on statements.

## Owner decisions


Owner answered "Use recommendations" (2026-12-09):
1. One currency per statement, the customer's own by default (the other on request); aging converted to USD at each invoice's own rate.
2. A hand-picked payment line bigger than what the invoice still owes is refused (409) and names what is owed.
3. A customer payment can land only in CASH, CASH_LBP, BANK, CASH_PETTY or CREDIT_CARD_CLEARING.
4. No bad-debt write-off in this phase; added to `carries/accountant-revisit.md`.
5. Invoice lines: quantity at least 1, unit price at least 0; a discount is typed as a lower price.

Contradictions: C1 a private `postOnDocumentDate` in `gl-postings.ts`, `auto-post.ts` unchanged; C2 settled by 4; C3 `dateField` (no `queryDate`); C4 the credit-sale invoice stays USD (Python), statements keep the currencies apart by 1.
Reconciled with Phases 10 and 11 on 2026-12-09 (see "Interfaces with Phases 9–11"): Phase 9's names win; lock order stock → customer → AR invoice → `ORD` → inventory head → GL head → `JE`/`AR`/`RC` counters; `subledger.ts` carries `daysBetween`, `emptyBuckets` and `bucketsOut` for the AP side; statements carry the opening figure only (the Phase 14 PDFs print it as a first row).
