# Node Rebuild: Phase 10 (Point of Sale, the Tills) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve the 7 Phase 10 routes from Node with Python's shapes and messages: checkout, list, detail, receipt, CSV export, void and item refund. Drop the whole-order refund (P4). Fix P2 (order numbers from the locked counter), P3/G1 (the refund entry equals the cash handed back), P5 (credit sales and their invoice) and P6 (the receipt carries its status and refunded quantities, and the frontend receipt shows a banner).

**Architecture:**
- **Core (`src/core/`):**
  - `orders.ts`: `lockStockRows` (products, then coin types, then bars, each sorted by id, `FOR NO KEY UPDATE`), `checkout`, `voidOrder`, `refundItem`, `lineCost` (Python's `_cogs_cost_for_item`), the totals recompute, `loadOrder` (the order, its cashier and its lines in two statements).
  - `gl.ts`: `nextDocNo(tx, prefix, day)`, the transactional day counter on `gl_entry_sequence` that the JE numbers already use (P2). Shared with Phase 9 (AR) and Phase 12 (bills).
  - `receipt.ts`: adds `saleReceipt` (P6) beside Phase 8's buyback receipt.
  - `csv.ts`: one `csvRow` writing Python's `csv.writer` (QUOTE_MINIMAL, `\r\n`).
- **Routes:** `src/routes/orders/` (`schemas.ts`, `routes.ts`), as Phases 7–8: `preValidation` auth hooks, Zod schemas with Pydantic-shaped 422s, one transaction per write.
- **Lock order, every write (G4: lock, then check, then refuse):**
  - Checkout: stock rows → (credit) the customer → the `ORD` counter row → inventory head → GL head → JE counter → (credit) the `AR` counter.
  - Void: the order → (credit) its invoice → stock rows → inventory head → GL head → JE counter.
  - Item refund: the order → its line's stock row → inventory head → GL head → JE counter.
- **The rate** is read uncached inside the checkout transaction (`readRateRow(tx)` + `currentRate`), so the total charged is the total shown (Phase 5 carry). The stale-rate guard runs before any lock.
- **Postings** are Phase 6's: `postSale`, `postItemRefund` (fed the handler's drops in the stored totals, P3), `postSaleVoid`.
- **Contract:** Python's answers are recorded as phase-10 on `jewelry_ref` (seed-catalog plus a new `seed-pos.sql`) and replayed against Node, with Phase 7's id capture.
- Choices made for scalability rather than copied from Python are marked **[SCALE]**.

**Tech Stack:** Fastify 5.12.8, TypeScript 6 strict ESM with `.js` import suffixes, Zod 4.6.7, Drizzle 0.45.4 / drizzle-kit 0.31.11 on Postgres 17, decimal.js 10.6.0 (through `src/core/money.ts`), Vitest 5.1.2, StrykerJS 10.1.1. **No new dependency** (no CSV library: one 10-line writer). **One generated migration** (two indexes and one nullable column, Task 1). Every Drizzle call pinned here is already used in the code (`.for('no key update')`, `onConflictDoUpdate(...).returning()`, `sql` templates). Check Context7 before using any other library API.

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 10, §§5–8, §10 (race tests: two checkouts at once), §11 and §11a (frontend edits on `node-backend`, P6).
- `backend-new/docs/feature-guide.md`: "Phase 10 — Point of sale".
- `backend-new/docs/audit-2026-11-29.md`: P2, P3/G1, P4, P5, P6; P10 (each place keeps its rounding); P8 (dashboard counts, Phase 13: the void's ledger rows keep Python's shape); G9 (the Beirut day of postings and of the number).
- Carries: `docs/plans/carries/phase-10-carries.md` (8 items, Adjustment 12); `accountant-revisit.md` (auto-post off at void time).
- Python reference (read-only), in `jewelry_backend/`:
  - API: `app/api/orders.py` (all of it; 523–867 for void and refunds)
  - Core: `app/core/pricing.py` (`calculate_price`, `calculate_unit_price`, `generate_order_number` 135–143; item codes 146–188), `receipt.py` (`build_sale_receipt`, `_store_header`), `gl_postings.py` (`post_sale`, `post_order_refund`, `_cogs_cost_for_item`), `ar.py` (`_next_doc_no`, `check_credit_limit`, `customer_open_balance`, `create_invoice_from_order`), `ledger.py` (event names), `money.py`, `daterange.py`, `gold_guard.py`
  - Schemas: `app/schemas/order.py`, `receipt.py`, `gold_rate.py` (`StaleRateAck`)
  - Tests ported below: `test_item_refund` (1_1–1_6), `test_order_discount` (2_1–2_5b, 2_3), `test_order_void_refund_guard`, `test_orders_list_revenue`, `test_calendar_filter_orders`, `test_checkout_stone`, `test_product_quantity` (3_2, 3_6, sold), `test_receipt_endpoints` (4_1), `test_receipt_stone`, `test_money_boundary` (order list and CSV), `test_gold_guard_endpoints` (sale half), `test_gl_postings_wiring`, `test_ar_api::test_credit_order_creates_invoice_and_ar`. `tests/gl_replay_oracle.py`: a sale posts under `ORDER`/order id, a line refund under `ORDER_REFUND`/`{item_id}:{seq}`, a void reverses the sale.
- Frontend callers, in `jewelry_frontend/src/` (branch `node-backend`, 007d091):
  - `app/pos/page.tsx`: `POST /orders` with `items[{item_kind, product_id|coin_type_id|ounce_type_id, quantity}]`, `payment_method`, `customer_name` (or null), `discount_percent` **as a JSON number** (`discountPercent || 0`), `stale_rate_ack` (or null); reads `id`. Scanning one product twice gives two cart lines.
  - `app/pos/confirmation/[orderId]/page.tsx` and `app/admin/orders/[id]/page.tsx`: `GET /orders/{id}` (`Order`); void `{reason}` (shown only for COMPLETED), refund `{quantity}`.
  - `app/pos/receipt/[orderId]/page.tsx` → `components/shared/Receipt.tsx` (`Receipt`, `ReceiptScreen`): `GET /orders/{id}/receipt`.
  - `app/admin/orders/page.tsx`: `GET /orders?status=&page=&granularity=&date=` (`status` is sent empty for "all"); the export link `/orders/export` with no dates.
  - `types/api.ts`: `Order`, `OrderItem`, `OrderSummary`, `OrderListResponse`, `Receipt*` (comment: the till never offers CREDIT).

**Prerequisite:** Phases 7 and 8 merged into `main` (merge order 7 → 8 → 9 → 10 → 11), or the newest tip available (Adjustment 1).

---

## Adjustments for parallel phases

These override the tasks below where they differ.

1. **Order of work (Phase 9 dependency).** Phase 10 starts in its own worktree `backend-new-phase-10` on the newest tip available: Phase 9's branch if it exists, else Phase 8's `feat/phase-8-melt-buyback` (e8115a9 or later).
   - **Task 8** (credit sales and P5's invoice) calls Phase 9's credit-limit check, invoice-from-order, locked invoice read and invoice void (see "Interfaces with Phases 9–11"). It waits until Phase 9's task that builds them is committed and reviewed, and the controller has rebased this branch onto Phase 9's branch.
   - **Task 10** (the recording) waits for Task 8, so the credit steps record once.
   - Every other task builds on Phase 8's tip. Until Task 8, a CREDIT checkout answers 422 `Credit sales are not enabled yet` (removed in Task 8), so no credit order can exist before Phase 9's code does.
   - An implementer that finds a Phase 9 name missing reports NEEDS_CONTEXT instead of inventing it.
2. **Migrations.** One migration, generated by drizzle-kit after the newest one (`0010_stock_take_count_time`, or Phase 9's). Never hard-code its number, never hand-merge `drizzle/meta/_journal.json`. On a journal conflict at a rebase: drop Phase 10's SQL, snapshot and journal entry, rebase, generate again.
3. **Files other phases also edit:** `src/core/inventory-ledger.ts` (`INVENTORY_EVENT`), `src/core/gl.ts` (`nextDocNo`), `src/core/fields.ts` (`decimalText`), `src/core/receipt.ts`, `src/db/schema.ts`, `src/app.ts`, `test/helpers/app.ts` (`holdRowLock`'s table list), `test/helpers/stock.ts`, `tools/ref/README.md`, `reports/equivalent-mutants.json`. A rebase conflict there is a union: keep both sides.
4. **Shared fields** (`src/core/fields.ts`): every free-text input and every string path or query parameter uses `textField` (NUL → 422, never a 22021 500). Phase 10 writes no text into a btree index (`order_number` is generated), so it needs no `shortTextField`.
5. **Locks:** a row that FKs from other requests can point at is locked `FOR NO KEY UPDATE`; `FOR UPDATE` only for hard deletes (Phase 10 has none). Global order: existing lot < product/buyback/business row < inventory head < GL head; inside the business rows, Phase 10's order is the one in the header.
6. **Routes:** `prefixTrailingSlash: 'no-slash'` on `GET /api/orders` and `POST /api/orders` only, each with a trailing-slash → 404 test.
7. **Contract registers:** a narrow `planned` list plus a `NOT_IN_THE_RECORDING` register checked by `expectPinned`. The Python reference runs on port 8000 against `jewelry_ref` only; the controller serialises recordings (one reference at a time).
8. **Frontend:** Task 9 edits `jewelry_frontend` on the shared `node-backend` branch; the controller serialises frontend edits with other phases.
9. **Leaner close-out:** Task 11. The controller may make small review fixes directly.
10. **CPU:** while another phase's mutation run is going, run only single test files.
11. **`nextDocNo` is shared with Phase 9.** Phase 10 builds it in Task 1 on Phase 8's tip. If Phase 9's branch already holds a doc-number helper when Task 1 starts (or at the rebase), keep one: Phase 9's merges first, so its name wins and Phase 10's call sites move to it (the `countQueries` precedent).
12. **Carries addressed to Phase 10** (`phase-10-carries.md`):
    - (a) Phase 6 R37: keep Python's 400 on voiding a PARTIALLY_REFUNDED or REFUNDED order → Task 6, with a test that refund + void posts once.
    - (b) `postItemRefund` inputs: `costBasisUsd` is the whole line's cost, `seq` the cumulative refunded quantity, `value/discount/vat/cash` the handler's drops → Task 7.
    - (c) Phase 7 R25: a VOIDED order restores exactly `quantity − refunded_qty` → Task 6 (`unitDrifts` stays clean).
    - (d) Phase 5: the till lookup reads the cached rate, checkout reads uncached, and the response shows what was charged → Task 2.
    - (e) The whole-order refund through `postSaleVoid` with its COMPLETED guard → **contradicts design §9 (P4 dropped): C1.** The plan drops the route (recommended default).
    - (f) Old lines with a NULL `cost_basis_usd` get Python's whole-line fallback → `lineCost`, Tasks 2 and 7.
    - (g) `cash = value − discount + vat` exactly: the four amounts are differences of the order's stored totals → Task 7.
    - (h) An accountant-reversed sale: the later void posts nothing and completes (Python parity) → Task 6; the refund likewise → Task 7.
13. **Carry this phase writes for Phase 14** (at close-out, into `phase-14-carries.md`): imported Python orders numbered on the cut-over day collide with Node's counter; seed each day's `ORD{YYYYMMDD}` row from the imported maximum.

## Shared names with Phases 5–9 (built or planned)

The rule for names that are planned but not built: **if the name is on the base when the task starts, use it. Otherwise add it in the same file with exactly the planned signature and wording**, so whichever phase merges second gets a no-op or a trivial union. Phase 9's AR functions are the exception: they wait (Adjustment 1). Every *built* row was checked in `backend-new-phase-8` at e8115a9.

| Name | File | Status | Used here for |
|---|---|---|---|
| `postSale(tx, SaleDoc, actorId)`, `postItemRefund(tx, ItemRefundDoc, actorId)`, `postSaleVoid(tx, SaleVoidDoc, actorId)`, `SaleDoc`, `SaleItem`, `ItemRefundDoc`, `SaleVoidDoc`, `PaymentMethod` | `src/core/gl-postings.ts` | built (Phase 6, main 857a8cd) | the three postings |
| `lockGlChain`, `findLiveEntry`, `findReversal`, `SOURCE` (`ORDER`, `ORDER_REFUND`), `PostedEntry`; `nextSequence` (private today) | `src/core/gl.ts` | built (Phase 6) | Task 1 exports the counter as `nextDocNo` |
| `verifyGlChain(db)` | `src/core/gl-chain.ts` | built (Phase 6) | chain checks in the races |
| `priceProduct(p, rate24k, markups)`, `priceUnit(u, rate24k)`, `KaratMarkups` | `src/core/pricing.ts` | built (Phase 5; P1: stone value included) | line prices |
| `readRateRow(tx)`, `currentRate(row, cfg, nowMs?)`, `CurrentRate`, `NO_RATE_DETAIL` | `src/core/gold-rate.ts` | built (Phase 4) | the uncached checkout rate |
| `assertRateAcceptable(rate, ack, nowMs?)`, `recordStaleRateAck(tx, {…, context: 'ORDER'})`, `staleRateAckField` | `src/core/gold-guard.ts` | built (Phases 4, 8) | the stale-rate guard |
| `INVENTORY_EVENT`, `appendInventoryEvent(tx, e)`, `verifyInventoryChain(db)` | `src/core/inventory-ledger.ts` | built (Phases 3–8) | ledger rows; Task 1 adds five names |
| `productStatusAfter(qty)`, `UNIT` | `src/core/adjustments.ts` | built (Phase 7) | product status after a sale or return; the coin/bar table map |
| `unitDrifts(q)` | `src/core/reconcile.ts` | built (Phase 7) | carry (c) |
| `storeHeader(s)`, `ReceiptOut` (BUYBACK), `buybackReceipt` | `src/core/receipt.ts` | built (Phase 8) | the sale receipt beside it |
| `textField`, `decimalString`, `intField`, `INT4_MAX`, `parseChoice`, `DECIMAL_TEXT`, `orNull` | `src/core/fields.ts` | built (Phases 3–8) | schemas; Task 1 adds `decimalText` |
| `queryInt`, `queryDatetime`, `pageOffset` | `src/routes/query.ts` | built | list and export queries |
| `readSnapshot(db, fn)` | `src/db/client.ts` | built (Phase 6) | list, detail, receipt |
| `parseCalendarFilter`, `beirutDate`, `BEIRUT_TZ` | `src/core/daterange.ts` | built (Phases 4, 6) | list filter; the number's day (G9) |
| `isoformat`, `pydanticJson`, `pydanticJsonOrNull` | `src/core/datetime-out.ts` | built | CSV dates; JSON instants |
| `Dec`, `money`, `roundHalfEven`, `fixedHalfEven`, `toScale` | `src/core/money.ts` | built | P10 roundings |
| `KARAT_PURITY`, `KARAT_LABEL` | `src/core/karat.ts` | built | cost fallback; receipt label |
| `getSettings(db)`, `SettingsRow`; `HttpError`; `newId` | `src/core/settings.ts`, `http-errors.ts`, `ids.ts` | built | everywhere |
| `nextItemCode`, `ITEM_CODE_SEQUENCE` | `src/core/item-code.ts` | built (Phase 5: Postgres sequences) | P2's item-code half is already fixed: no change |
| `harness`, `addUser`, `adminCookie`, `cashierCookie`, `roleCookie`, `ledgerRows`, `seedRate`, `seedSystemAccounts`, `holdRowLock`, `heldNoKeyUpdate`, `race`, `queued`, `childInsert`, `orderLineSql`, `waitForLockWaiters` | `test/helpers/app.ts` | built (Phases 2–8) | every integration test; Task 1 widens `holdRowLock` |
| `addProduct`, `addUnitType`, `addLot`, `firstUserId`; `addOrder`, `addOrderLine` | `test/helpers/catalog.ts`, `test/helpers/stock.ts` | built (Phases 5, 7) | fixtures |
| `accountingHarness`, `systemAccountId`, `glState`, `countQueries`, `issues` | `test/helpers/gl.ts` | built (Phase 6) | postings tests, [SCALE] counts |
| `expectPinned`, `replayRecording`, `PlannedDifferences`, `node422`, `nullInputs`, `runSqlFile`, `seedReferenceUsers`; `capture`/`fillPath`/`captureVars` | `test/helpers/contract.ts`, `tools/record/contract-types.ts` | built (Phases 2–7) | the phase-10 replay |
| `lockCreditCustomer`, `createSaleInvoice`/`SaleInvoiceIn`, `lockSaleInvoice`/`SaleInvoiceLock`, `voidSaleInvoice`, `addCustomer`, `addArReceipt` | Phase 9 files (`src/core/ar.ts`, `test/helpers/ar.ts`; names reconciled with the Phase 9 plan on 2026-12-09) | **planned (Phase 9): waits** | Task 8 only |

## Interfaces with Phases 9–11

**Phase 10 provides:**
- `nextDocNo(tx: Tx, prefix: string, day: string): Promise<string>` in `src/core/gl.ts`. `day` is `YYYY-MM-DD`. One statement: `INSERT INTO gl_entry_sequence (day_key, last_seq) VALUES ('{prefix}{YYYYMMDD}', 1) ON CONFLICT (day_key) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq`, returned as `{prefix}-{YYYYMMDD}-{seq padded to 3}` (Python's `_next_doc_no` format). Transactional, so a refused request burns no number. Phase 9 uses it for `AR` invoice and receipt numbers, Phase 12 for `BILL` and `VP`. If Phase 9 lands its own first, Phase 10 switches to it (Adjustment 11).
- `lockStockRows(tx: Tx, ids: { products: string[]; coins: string[]; ounces: string[] }): Promise<{ products: Map<string, ProductRow>; coins: Map<string, UnitRow>; ounces: Map<string, UnitRow> }>` in `src/core/orders.ts`: `FOR NO KEY UPDATE`, one statement per table, in the order products → coin_types → ounce_types, ids de-duplicated and sorted. Phase 11's purchases, if they lock more than one stock row, use it (or the same order), so a purchase and a checkout cannot deadlock.
- `INVENTORY_EVENT.SALE_PRODUCT | SALE_COIN | SALE_OUNCE | ORDER_VOID | ORDER_ITEM_REFUND` (Python's names). For Phase 13's P8: a void writes one umbrella `ORDER_VOID` row with `ref_type 'order'` plus one per restored line; count voids by the umbrella row.
- Migration: index `ix_ar_invoices_order_id` on `ar_invoices(order_id)` (Phase 9 should not add a second one), `ix_order_items_order_line` on `order_items(order_id, line_no)`, and the nullable `order_items.line_no`.
- `holdRowLock`'s table union gains `'orders' | 'ar_invoices' | 'customers' | 'gl_entry_sequence'` (the last keyed by `day_key`).

**Phase 10 asks of Phase 9** (all *planned (Phase 9)*; Task 8 waits for them and a rebase):
*Reconciled with the Phase 9 plan (2026-12-09): Phase 9's names, types and lock order win; the global order is order row → stock rows → customer → AR invoice → `ORD` counter → inventory head → GL head (JE counter) → `AR`/`RC` counters. With the earlier "invoice before stock" order, a void (invoice → coin), a checkout (coin → customer) and a payment (customer → invoice) could deadlock in a cycle.*

1. **Credit check under a lock.** `lockCreditCustomer(tx: Tx, customerId: string, additionalUsd: string): Promise<CustomerRow>` (`CustomerRow = typeof customers.$inferSelect`; checkout reads `id` and `name`).
   - It locks the customer `FOR NO KEY UPDATE` (orders, invoices and receipts point at it by FK), then answers 404 `Customer not found`, then runs Python's `check_credit_limit` on the open balance read under that lock: 422 `Credit limit exceeded for {name}: balance {bal} + {additional} > limit {limit}`.
   - Checkout gives it `orders.customer_id` and the order's `total_usd` (2 places).
   - **Where:** after every stock row is locked and the line, discount and payment checks have passed; before the `ORD` counter and the inventory head.
   - Phase 9's own writers lock a customer before any of its invoices, never an invoice then its customer.
2. **Invoice from the order.** `createSaleInvoice(tx: Tx, s: SaleInvoiceIn, actorId: string): Promise<ArInvoiceRow>`, with `type SaleInvoiceIn = { order: { id: string; orderNumber: string; createdAt: string; customerId: string; subtotal: string; vatAmount: string; totalUsd: string }; items: { productName: string; quantity: number; finalPrice: string }[]; glEntryId: string | null }`.
   - Checkout gives: the order as stored (`createdAt` = `orders.created_at`; Phase 9 takes its Beirut day for `invoice_date` and the `AR` number, G9; Python used the UTC day); `items` in cart order (`product_name`, `quantity`, `final_price`); `glEntryId` = `postSale`'s entry id, or null when auto-posting is off.
   - It writes Python's invoice: OPEN, USD, fx 1, memo `Credit sale {orderNumber}`, unit price `finalPrice ÷ quantity` at 2 places half-even, number `nextDocNo(tx, 'AR', invoiceDate)`. No GL posting of its own (the sale's entry already debits AR). No ledger row.
   - **Where:** last in checkout, after `postSale` (GL head held, JE number taken), so the `AR` counter is the last lock (design §6). Phase 9's standalone invoice also takes the `AR` counter after the GL head.
3. **The invoice, locked, for a void.** `lockSaleInvoice(tx: Tx, orderId: string): Promise<SaleInvoiceLock | undefined>`, with `type SaleInvoiceLock = { id: string; invoiceNo: string; status: 'OPEN' | 'PARTIAL' | 'PAID' | 'VOID'; amountPaid: string; paymentApplied: boolean }`: `FOR NO KEY UPDATE` (allocations point at it by FK), through `ix_ar_invoices_order_id` (this phase's migration). "A payment is applied" means `paymentApplied` (`amount_paid > 0`) read under this lock.
   - **Where:** in the void, after the order row and the stock rows, before the inventory head (order → stock → invoice).
   - Phase 9's receipt locks the customer, then its invoices `FOR NO KEY UPDATE`, and refuses a hand-picked VOID invoice (409 `Invoice AR-… is void.`); oldest-first drops a VOID invoice (Postgres re-checks its `WHERE`). So a void and a payment on one invoice serialise.
4. **Invoice void.** `voidSaleInvoice(tx: Tx, invoiceId: string): Promise<void>`: `UPDATE … SET status = 'VOID' WHERE id = $1 AND amount_paid = 0 AND status <> 'VOID'`; zero rows throws (a caller bug). No GL posting (the sale's reversal carries AR). **Where:** in the void after the order update, before the inventory head.
5. **Test pieces:** `addCustomer(db, over?)` (with `credit_limit`), `addArReceipt(db, over?, allocations?)` (`test/helpers/ar.ts`), and the AR receipt route (`POST /api/accounting/ar/receipts`), for the void-versus-payment race.

**Phase 10 asks of Phase 11:** none beyond `lockStockRows`' table order. Phase 11 must not lock a product, coin or bar type after the inventory head.

---

## Change list (read this first)

**backend-new**, branch `feat/phase-10-point-of-sale`, cut from the newest tip (Adjustment 1), rebased onto Phase 9's branch for Task 8, then onto `main`:

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-08-node-phase-10-point-of-sale.md` | new | A copy of this plan |
| `drizzle/00NN_*.sql` + snapshot + journal | generated | `order_items.line_no integer NULL`; `ix_order_items_order_line (order_id, line_no)`; `ix_ar_invoices_order_id` |
| `src/db/schema.ts` | changed | The column and the two indexes |
| `src/core/inventory-ledger.ts` | changed | `SALE_PRODUCT`, `SALE_COIN`, `SALE_OUNCE`, `ORDER_VOID`, `ORDER_ITEM_REFUND` |
| `src/core/gl.ts` | changed | `nextDocNo` (wraps the existing `nextSequence`) |
| `src/core/fields.ts` | changed | `decimalText`: `decimalString`'s type checks, no bound or scale, keeping the text for Python's message |
| `src/core/csv.ts` | new | `csvRow(cells)`: Python's QUOTE_MINIMAL with `\r\n` |
| `src/core/orders.ts` | new | `lockStockRows`, `checkout`, `voidOrder`, `refundItem`, `lineCost`, `recomputeTotals`, `loadOrder`, `OrderRow`/`LineRow` types |
| `src/core/receipt.ts` | changed | `SaleReceiptOut`, `saleReceipt` (P6: `status`, per-line `refunded_qty`) |
| `src/routes/orders/schemas.ts`, `routes.ts` | new | `POST /` (201), `GET /`, `GET /export`, `GET /:id`, `GET /:id/receipt`, `POST /:id/void`, `POST /:id/items/:itemId/refund`; `orderOut`, `orderSummaryOut` |
| `src/app.ts` | changed | Registers `orderRoutes` at `/api/orders` with `db`, `auth`, `gold` |
| `tools/ref/seed-pos.sql` | new | Guarded DO block: settings for VAT and discount, a multi-piece product with a cost, a customer, seeded orders for void, refund, receipt and P5 |
| `tools/ref/README.md` | changed | Phase 10: reset, `seed-catalog.sql`, `seed-pos.sql`, record |
| `test/helpers/app.ts` | changed | `holdRowLock` tables `orders`, `ar_invoices`, `customers`, `gl_entry_sequence` (key column `day_key`) |
| `test/helpers/stock.ts` | changed | `addOrderLine` takes `lineNo`; `orderWithLines(db, …)` for void/refund fixtures |
| `test/helpers/contract.ts` | changed | `replayRecording` takes an optional `mask(body)` for both sides (the order number's day, Task 10) |
| `test/unit/core/csv.test.ts`, `orders.test.ts`, `receipt.test.ts`, `fields.test.ts` | new / changed | `csvRow` vs Python; `lineCost`, `recomputeTotals`; the sale receipt; `decimalText` |
| `test/integration/core/doc-no.test.ts` | new | `nextDocNo`: per day, per prefix, rollback burns nothing |
| `test/integration/routes/orders-checkout.test.ts`, `orders-races.test.ts`, `orders-reads.test.ts`, `orders-void.test.ts`, `orders-refund.test.ts`, `orders-credit.test.ts`, `orders-gl.test.ts` | new | Every route, fix, side effect, race and posting |
| `test/contract/phase-10/requests.json`, `recording.json`, `pos.contract.test.ts` | new | The recording and its replay |
| `reports/phase-10.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend**, branch `node-backend` (P6, open point 3):

| File | New / changed | What goes in it |
|---|---|---|
| `src/types/api.ts` | changed | `Receipt.status?: OrderStatus \| null`; `ReceiptLine.refunded_qty?: number` |
| `src/components/shared/Receipt.tsx` | changed | A banner under the title when `status` is VOIDED, REFUNDED or PARTIALLY_REFUNDED (printed too); "Refunded n of m" under a line with `refunded_qty > 0` |
| `src/i18n/en.ts`, `src/i18n/ar.ts` | changed | `receipt.statusBanner.{VOIDED, REFUNDED, PARTIALLY_REFUNDED}`, `receipt.refundedQty(n, m)` |
| `src/components/shared/Receipt.test.tsx` | changed | Banner per status, none for COMPLETED and for buyback receipts, the line note, Arabic |

**Not changed, and why:**
- **No whole-order refund route** (P4, C1): `POST /api/orders/:id/refund` answers Fastify's 404.
- **No item-code change:** P2's item-code half was fixed in Phase 5 (Postgres sequences in `item-code.ts`, numeric, no string sort).
- **No PDF:** the receipt is JSON printed by the frontend (PDFs are Phase 14).
- **No new GL mapper:** Phase 6's `postSale`, `postItemRefund` and `postSaleVoid` are used as built.
- **No AR code:** invoices, credit limits and payments are Phase 9's (Task 8 only calls them).
- **No change to the till screen:** it already sends what Node accepts; the confirmation page already shows the server's totals.
- **No `.strip()`:** Python strips nothing in these routes.

## Scalability decisions [SCALE]

Each decision is justified here once. The tasks refer back to it by number.

1. **Order numbers come from one counter row per day** (`ORD{YYYYMMDD}` in `gl_entry_sequence`), taken by an upsert after every check, so a refusal burns no number and two tills never share one (P2). Every checkout already serialises on the inventory head, so the counter adds no new queue. Python counted today's orders with no lock.
2. **Stock is locked in three statements at most**, `WHERE id = ANY($ids) ORDER BY id FOR NO KEY UPDATE` per table, whatever the cart's length. Python locked line by line in cart order, which can deadlock two opposite carts (Task 3 proves Node does not).
3. **The list is three statements in one `readSnapshot`:** `count(*)`; the COMPLETED revenue `sum` and `count` under the same filters; the page with its cashier joined and `item_count` as a correlated count on `ix_order_items_order_line`. `ORDER BY created_at DESC, id DESC` scans `ix_orders_created_at` backwards. `// shortcut: OFFSET paging; switch to keyset if orders pass ~1M rows`.
4. **Detail, receipt, and every write's answer read the order in two statements** (`loadOrder`): the order joined to its cashier, then its lines by `ix_order_items_order_line`. Python's `selectinload` did the same; Node adds the index Python lacked (a sequential scan of every line ever sold).
5. **The export builds the file in memory** from one statement (orders, cashier name, line count). `// shortcut: holds the whole range in memory; fine to ~100k orders, stream with a cursor beyond`. Python streamed row by row but loaded every order and line first.
6. **The void finds a credit sale's invoice through `ix_ar_invoices_order_id`.** Without it, each void of a credit sale scans every invoice.

## Global Constraints

Everything in the Global Constraints of the Phase 1–8 plans still holds. Verified against `backend-new-phase-8` (e8115a9), with read-only SQL on `jewelry_ref` (FKs, indexes, checks: see "Checked by running").
- **Stack:** as in the header. Money and grams use `Dec` (28 digits, ties to even, as Python's context). Numerics and timestamps stay strings.
- **Layout:** `src/` code only, `test/` tests only, `tools/` tooling. Core never imports from `src/routes/`. `orderOut`, `orderSummaryOut` live in the route schemas; `SaleReceiptOut` in `receipt.ts`, as Phase 8's.
- **Code rules:** complexity ≤ 10 per function, no explicit `any`, one transaction per request, `newId()` for every id, `updated_at = now()` on every update of a row that has it (products, coin and bar types; orders and order lines have none).
- **Owner's pipeline (design §8, §11):** inside each task: code, then tests, then run, then commit. The close-out is Task 11 (lean, eight steps).
- **Migration:** one, generated (Adjustment 2).
- **Fields:**
  - **`textField`:** `items[].item_kind` (default `'PRODUCT'`), `product_id`, `coin_type_id`, `ounce_type_id`, `customer_name`, `customer_id` (each nullable, optional); void `reason` (required, `""` allowed); queries `from_date`/`to_date` are `queryDatetime`; `granularity`, `date`, `cashier`, `payment`, `status` are `textField` with `''` meaning no filter; path `:id`, `:itemId`.
  - **`payment_method`:** `z.enum(['CASH','CARD','MIXED','CREDIT'])` with Pydantic's `enum` wording ("Input should be 'CASH', 'CARD', 'MIXED' or 'CREDIT'").
  - **`discount_percent`:** `decimalText`, default `"0"`: a JSON number (the till sends one) or a decimal string, refused with Pydantic's `decimal_parsing`/`decimal_type` text otherwise (null → `decimal_type`, checked by running). No bound in the schema: Python's handler texts decide (< 0 and > the cap, both 422). The message prints the value as sent: a string as written, a number as JS prints it.
  - **`quantity`** (cart line and refund): `intField({ le: INT4_MAX })` with no lower bound, so Python's handler texts decide (`quantity must be >= 1`, 400 on checkout, 422 on refund). Refund's is `orNull(intField(...))`, null or absent = the rest of the line.
  - **`stale_rate_ack`:** `staleRateAckField` (Phase 8's calendar-checked parser).
  - **Dates:** the list's `granularity`/`date` through `parseCalendarFilter` (Beirut day); the number's and the invoice's day through `beirutDate` of the transaction's `now()` (G9), the same instant that stamps `orders.created_at`.
- **Rounding (P10 kept per place):**
  - Prices: Phase 5's `priceProduct`/`priceUnit` (half-up through `money()`); a line total is the unit price × quantity, exact.
  - VAT and discount at checkout and at the refund recompute: **half-even** to 2 places (Python's `quantize`), on the pre-discount subtotal; `total = subtotal + vat − discount`; `total_lbp = total × rate`, half-even 2.
  - A refund's value: `(final_price ÷ quantity × qty)` half-even 2.
  - `cost_basis_usd`: half-even 2 (Python's `_Q_MONEY` quantize).
  - List `total_revenue`, `avg_order_value` and the CSV amounts: `money()` (half-up), as Python's `Money` and `money()`.
  - Receipt `unit_price`: `money(final_price ÷ quantity)` (planned difference, as Phase 8).
- **Locks** (decided from the schema, checked on `jewelry_ref`):
  - `products`, `coin_types`, `ounce_types`: order lines, purchase items and buybacks from other requests point at them → `FOR NO KEY UPDATE`.
  - `orders`: `order_items` and `ar_invoices` point at it → `FOR NO KEY UPDATE`.
  - `customers`: `orders`, `ar_invoices`, `ar_receipts` point at it → `FOR NO KEY UPDATE` (Phase 9's function).
  - `ar_invoices`: `ar_invoice_lines`, `ar_receipt_allocations` point at it → `FOR NO KEY UPDATE` (Phase 9's function).
  - `gl_entry_sequence`: the upsert's row lock (no FK points at it).
  - The orders in the header's "Lock order". No path locks a stock row after an order or invoice it then waits on, and no path locks an order after a stock row: no cycle with Phases 7–9.
  - No check constraint keeps `on_hand_qty ≥ 0` (checked on `jewelry_ref`), so the locks are the only guard.
  - G4: lock, then check, then 400/409/422.
- **Auth:**
  - Checkout, list, detail, receipt: `requireUser` (Python's `get_current_user`).
  - Export, void, item refund: `requireAdmin`.
  - Texts: Phase 2's 401 `Not authenticated`, 403 `Admin access required`. Every route gets a 401 test; the three admin routes a 403 test (cashier); the four user routes a "cashier gets in" test.
- **Routes:**
  - `prefixTrailingSlash: 'no-slash'` on `GET /` and `POST /`, each with a trailing-slash → 404 test. `GET /api/orders/` may reach `/:id` with an empty id → 404 `Order not found`; the test asserts the 404 only (Phase 7's note).
  - Static `/export` is registered before `/:id`.
  - A path parameter over 100 characters → 414 (inherited).
- **Contract:** record only against `jewelry_ref` through `tools/ref/run-ref.sh`, then `reset-ref.sql`, `seed-catalog.sql`, `seed-pos.sql`. Never Neon, never any `.env`. `seed-pos.sql` is one DO block refusing any database but `jewelry_ref` or `jewelry_test_%`. Recordings carry no token (`grep -c eyJ` = 0).
- **Tests must be able to fail:**
  - No test starts from the state it asserts.
  - **Races really race:** a test connection holds the target row (`holdRowLock`), both requests are fired, `waitForLockWaiters(url, 2, table)` sees both waiting from its own autocommit connection (scoped by `current_database()`), then the holder commits. Assertions are exact counts, the serial final state and intact chains. Each race task's report shows the race failing with the lock removed.
  - **Lock mode:** an FK insert from another connection (`childInsert`, `lock_timeout 1s`) succeeds while the row is held by the request; under `FOR UPDATE` it would time out.
  - Money and grams are asserted as exact strings.

### Checked by running (for this plan)

- Pydantic (in `jewelry_backend/.venv`, `app` not imported), the way FastAPI parses (`json.loads`, then lax validation): `discount_percent` 25 → `25`, 25.5 → `25.5`, `"25.50"` → `25.50`, `1e2` → `100.0`, `-0.0` → `-0.0` (passes the `< 0` check), null → `decimal_type`; cart `quantity` `"2"` → 2, `2.0` → 2, `true` → 1; refund `quantity` absent or null → None, `"3"` → 3; void `reason` `""` accepted, `5` → `string_type`; `item_kind` null → `string_type`.
- Decimal half-even: `2.675 → 2.68`, `1000.005 → 1000.00`.
- `csv.writer`: `'Ali, "Jr"'` → `"Ali, ""Jr"""`; `"a\nb"` quoted; `=1+1` and `" sp "` unquoted; rows end `\r\n`; `datetime(…, tz=utc).isoformat()` → `2026-01-15T00:00:00+00:00`. Starlette adds `; charset=utf-8` to `text/csv`.
- `jewelry_ref` (read-only transaction, rolled back): FKs into `orders` (order_items, ar_invoices), `customers` (orders, ar_invoices, ar_receipts), `ar_invoices` (ar_invoice_lines, ar_receipt_allocations); no index on `order_items.order_id` or `ar_invoices.order_id`; `gl_entry_sequence` keyed by `day_key`; no CHECK on stock quantities.

### Contract with the frontend (copied from Python)

- **Key sets and order:**
  - `OrderOut` (checkout, detail, void, item refund): `id, order_number, status, payment_method, customer_name, cashier_id, cashier: {id, name, email}, subtotal, vat_percent, vat_amount, discount_percent, discount_amount, total_usd, total_lbp, lbp_exchange_rate, voided_at, voided_by, void_reason, created_at, items`.
  - `OrderItemOut`: `id, item_kind, product_id, coin_type_id, ounce_type_id, quantity, product_code, product_name, karat, weight_grams, gold_rate_at_sale, margin_percent, making_charge, final_price, stone_value_at_sale, stone_cost_at_sale, refunded_qty, refunded_amount, refunded_at`. Lines in cart order (planned difference).
  - `OrderListOut`: `{items, total, total_revenue, avg_order_value}`; `OrderSummaryOut`: `id, order_number, status, payment_method, customer_name, cashier: {id, name, email}, total_usd, total_lbp, item_count, created_at`.
  - `ReceiptOut` (SALE): `type: 'SALE', reference (order_number), issued_at (created_at), store, cashier_name, party: {role: 'customer', name: customer_name, phone: null}, lines, totals, payment_method, notes: null`, then **`status`** (P6). A line: `description (product_name), description_ar: null, code (product_code), karat (label "21K"), weight_grams, quantity ("1"), unit_price, stone_value (stone_value_at_sale), line_total (final_price)`, then **`refunded_qty`** (P6). `totals`: `subtotal, discount_percent, discount_amount` (each `null` when zero, Python's `or None`), `vat_percent, vat_amount, total_usd, total_lbp, lbp_exchange_rate`. The buyback receipt is unchanged.
  - CSV: header `Order #,Date,Cashier,Items,Subtotal USD,VAT,Total USD,Total LBP,Payment,Status`; one row per order, newest first; Date is Python's `isoformat()` (`2026-01-15T00:00:00+00:00`); amounts `money()`; `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment; filename=orders.csv`.
- **Values:** decimals at column scale (USD 2, percent 2, grams 3, rate 2, LBP 2); `quantity`, `refunded_qty`, `item_count`, `total` integers; instants through `pydanticJson` (`…Z`); `status` one of `COMPLETED, PARTIALLY_REFUNDED, REFUNDED, VOIDED`.
- **Statuses:** 201 for checkout; 200 for everything else.
- **Query defaults:** list `page ≥ 1` (default 1), `page_size` 1–100 (default 20); `''` means no filter for `status`, `payment`, `cashier`, `granularity`, `date`, `from_date`, `to_date`; the calendar filter wins over `from_date`/`to_date` (`from` inclusive `>=`, `to` inclusive `<=`). Export takes only `from_date`, `to_date`.
- **Messages, copied character for character** (plain-string `detail`):
  - Checkout 400: `Order must have at least one item`, `PRODUCT line requires product_id`, `COIN line requires coin_type_id`, `OUNCE line requires ounce_type_id`, `quantity must be >= 1`, `Invalid product {id}`, `Invalid coin_type {id}`, `Invalid ounce_type {id}`, `Unknown item_kind '{v}'`.
  - Checkout 409: `Product {code} is not available (status={S})`, `Insufficient stock for {code}: requested {q}, on hand {n}`; Phase 4's `STALE_RATE_ACK_REQUIRED`/`STALE_RATE_ACK_MISMATCH` objects.
  - Checkout 422: `quantity must be <= 100 per line`, `discount_percent must be >= 0`, `Discount {d}% exceeds the maximum allowed {max}%`, `Credit sale requires a customer_id`, Phase 9's credit-limit text; 404 `Customer not found`; 500 `Settings not configured`; 503 `NO_RATE_DETAIL`.
  - Detail, receipt, void, refund: 404 `Order not found`; refund 404 `Order item not found on this order`.
  - Void 400: `Order already voided`, `Cannot void a refunded or partially-refunded order; refund the remaining items instead`.
  - Refund: 400 `Only completed or partially-refunded orders can have items refunded`, 400 `This line item is already fully refunded`, 422 `quantity must be >= 1`, 409 `Cannot refund {q}; only {n} unit(s) remaining on this line`.
- **Node-only messages:**
  - P5, 409: `Cannot void a credit sale after a payment has been applied to its invoice` (void); `Credit sales cannot be refunded by item; void the sale instead` (item refund).
  - List filters, 422: `Invalid status '{v}'`, `Invalid payment '{v}'` (Python 500).
  - Until Task 8 only: 422 `Credit sales are not enabled yet`.

### Side effects (Python's, with Node's clean payloads per design §7)

Decimals in payloads are strings at column scale; quantities are integers. With auto-posting on, each posting adds `GL_ENTRY_POSTED` after the rows below.

| Action | Rows written | `inventory_ledger` rows, in order (ref) | Payload |
|---|---|---|---|
| Checkout | the order (`COMPLETED`, number, totals at the order's VAT/discount/LBP, `customer_id` when given); one line per cart line (`line_no` 1…n, the item's code/name/karat/weight, rate, margin, making, `final_price` = unit × qty, stone value/cost, `cost_basis_usd`); stock `−q` per line (a product's status by `productStatusAfter`) | per line in cart order: `SALE_PRODUCT` (`product`), `SALE_COIN` (`coin_type`), `SALE_OUNCE` (`ounce_type`); then `SALE_ON_STALE_RATE_ACK` (`order`, context `ORDER`) when an ack was required and given | product `{product_code, karat, weight_grams, quantity, unit_price, line_total, gold_rate_at_sale, stone_value, qty_after, status_after, order_id, order_number}`; coin/bar `{code, quantity, unit_price, line_total, gold_rate_at_sale, qty_after, order_id, order_number}` |
| Credit checkout (Task 8) | the above + Phase 9's invoice and lines | as above | as above |
| Void | stock `+ (quantity − refunded_qty)` per line (a product's status by the count, open point 2); order `VOIDED`, `voided_at` now, `voided_by`, `void_reason`; (credit) the invoice VOID | `ORDER_VOID` (`order`), then one `ORDER_VOID` per restored line (`product`/`coin_type`/`ounce_type`) | umbrella `{order_number, reason, items_reversed}`; line `{product_code \| code, reversal_of: 'SALE_PRODUCT' \| 'SALE_COIN' \| 'SALE_OUNCE', quantity_returned, qty_after, status_after (products), voided_order_id, voided_order_number}` |
| Item refund | stock `+q`; the line's `refunded_qty += q`, `refunded_amount += value`, `refunded_at` now; the order's totals recomputed at its own VAT %, discount % and LBP rate; status PARTIALLY_REFUNDED, or REFUNDED when every line is | `ORDER_ITEM_REFUND` (`order_item`) | `{order_id, order_number, item_kind, code, refunded_qty, refunded_qty_total, line_quantity, refund_amount, cash_refunded_usd, order_status_after, order_total_usd_after, …stock part}`, stock part `{product_code, quantity_returned, qty_after, status_after}` or `{code, quantity_returned, qty_after}` |

Postings (auto-posting on): checkout → `postSale` (`ORDER`/order id, memo `Sale {number}`, dated the Beirut day of `created_at`); void → `postSaleVoid` (reversal memo `Void {number}`, Beirut day of `voided_at`; nothing when the sale was never posted or is already reversed); item refund → `postItemRefund` (`ORDER_REFUND`/`{item_id}:{seq}`, memo `Refund {number} line`, Beirut day of `refunded_at`; nothing unless the sale entry stands). List, detail, receipt and export write nothing.

### Planned differences from Python

Each one is recorded or tested, naming its finding.
- **P2:** order numbers come from the locked day counter, on the **Beirut day** (G9); Python counted the UTC day's orders with no lock (two tills could share a number, the second got a 500).
- **P3/G1:** the refund entry's cash line equals the cash handed back (the drop in the order total), at the order's own VAT and discount, through the sale's own cash account (card → card clearing). Python used today's VAT, re-derived the discount after zeroing it (a $1,000 sale at 10% off and 11% VAT credited $1,110 cash for $1,010 handed back), and always credited CASH.
- **P4:** `POST /orders/{id}/refund` is gone (404). Python's marked the order REFUNDED, reversed the books and left the stock out.
- **P5:** a credit sale can be voided only while no payment is applied to its invoice (409 otherwise), and its void sets the invoice VOID; an item refund on a credit sale → 409. Python left the invoice open.
- **P6:** the sale receipt carries `status` and each line's `refunded_qty`.
- **Locks:** stock rows `FOR NO KEY UPDATE`, all taken before any check, sorted by id per table (Python: `FOR UPDATE`, line by line in cart order, which deadlocks opposite carts); the order row `FOR NO KEY UPDATE`.
- **A returned piece whose design was fully melted** goes back on the count (open point 2, recommended); Python skipped MELTED products on void and refund.
- **Lines in cart order** (`line_no`); Python returned them in table order, which moves a line after it is refunded.
- **Strict input:** `quantity` takes only a JSON integer (Python: `"2"`, `2.0`, `true`); a quantity above 2147483647 → 422; a bad `payment_method` → 422 at validation (Python 500, after the stock checks); bad `status`/`payment` filters → 422 (Python 500); a bad `from_date`/`to_date` → 422 (Python 500); a NUL anywhere → 422 (Python 500).
- **Python 500s become 4xx:** a non-credit sale naming an unknown `customer_id` → 404 `Customer not found` (Python: FK violation, 500).
- **Discount message text:** a JSON number prints as JS prints it (`1e2` and `100.0` print `100`; Python `100.0`). The till sends plain numbers, so its messages match.
- **Payload decimals at column scale** (design §7): `gold_rate_at_sale` `"100.00"` (Python printed the rate's own text).
- **Receipt `unit_price`** is `money(final_price ÷ quantity)` (Phase 8's rule; Python printed 28 digits).
- **Stable order:** the list adds `id DESC` after `created_at DESC`.
- **CSV cells** that start with `=`, `+`, `-` or `@` get a leading `'` (open point 4, recommended). Python wrote them as is.
- **Inherited:** 422 redaction, trailing slash → 404, 414 for a long path parameter.

## Review Focus

1. **Two tills at once (design §10, P2).** Two checkouts of different items at the same moment → `ORD-{day}-001` and `-002`, both 201. Two checkouts of the last ring → one 201, one 409 `… requested 1, on hand 0`, stock 0, one order, one `SALE_PRODUCT`. Two opposite carts (ring + chain, chain + ring) → both 201, no deadlock. Chains verify. Tests in Task 3.
2. **The same product twice in one cart.** One piece on hand, scanned twice → 409 `Insufficient stock for {code}: requested 1, on hand 0`, nothing written, no number used. Two on hand → 201, 0 left, SOLD, two lines and two `SALE_PRODUCT` rows (`qty_after` 1 then 0). Task 3.
3. **The refund's books equal the drawer (P3).** Two coins at 500.00, 10% off, 11% VAT (total 1010.00): refund one → cash 505.00, the entry credits 505.00; refund the other → 505.00 again; the two refund entries' cash lines add to the sale's 1010.00 and every account nets to zero. Three lines of 333.33: three refunds add to the sale's cash exactly. A card sale refunds through card clearing. Task 7.
4. **Void and refund cannot double-return stock.** A void racing an item refund, two voids, two refunds of the last unit: one wins, the other gets Python's 400, stock comes back once, one reversal, `unitDrifts` clean. A void after a partial refund → 400, the books hold one refund entry and no reversal (carry a). Tasks 6 and 7.
5. **Credit sales (P5).** A credit sale over the limit → 422, nothing written; within it → an OPEN invoice numbered after the JE. Void before payment → order VOIDED, invoice VOID, AR nets to zero; after a payment → 409, nothing changed; a payment racing the void → serial result. Item refund on a credit sale → 409. Task 8.
6. **The till's own body works.** `discount_percent` as a JSON number (`10`, `12.5`, `0`), `customer_name: null`, `stale_rate_ack: null` → 201. Task 2.

---

## Setup (controller, before Task 1)

- [ ] When the owner says "start", cut `feat/phase-10-point-of-sale` in a worktree `backend-new-phase-10` from the newest tip (Adjustment 1). Copy this file to `backend-new/docs/plans/`, with a "Started" note naming the base commit.
- [ ] Note which shared names are on the base (table above), and whether Phase 9's AR functions or a doc-number helper exist yet (Adjustments 1 and 11). Each implementer is told which to add or wait for.
- [ ] Run `npm ci && npm run lint && npm run typecheck`, then single test files (CPU rule). Expected: green.
- [ ] Commit with `git commit -m "docs: Phase 10 plan"`.

### Task 1: Event names, the day counter, the migration, order reads and the detail route

**Files:**
- Modify: `src/db/schema.ts`, `src/core/inventory-ledger.ts`, `src/core/gl.ts`, `src/core/fields.ts`, `src/app.ts`, `test/helpers/app.ts`, `test/helpers/stock.ts`
- Create: `src/core/orders.ts` (reads only, for now), `src/routes/orders/schemas.ts`, `src/routes/orders/routes.ts`
- Generate: the migration (`npm run db:generate`; name it `order_lines_and_invoice_order_index`)
- Test: `test/unit/core/fields.test.ts`, `test/integration/core/doc-no.test.ts`, `test/integration/routes/orders-reads.test.ts`

**Interfaces:**
- Produces:
  - `INVENTORY_EVENT.SALE_PRODUCT | SALE_COIN | SALE_OUNCE | ORDER_VOID | ORDER_ITEM_REFUND`
  - `nextDocNo(tx: Tx, prefix: string, day: string): Promise<string>` (see "Interfaces"); `nextSequence` stays as the JE counter it wraps
  - `decimalText: z.ZodType<{ value: string; text: string }>`: `readDecimal`'s accepts and refusals; `value` is the exact decimal, `text` the input as sent (`String(n)` for a number)
  - `loadOrder(q: DbOrTx, id: string): Promise<LoadedOrder | undefined>`, `LoadedOrder = OrderRow & { cashier: { id; name; email }; items: LineRow[] }`, lines `ORDER BY line_no NULLS LAST, created_at, id`
  - `orderOut(o: LoadedOrder)` (key order above), `GET /api/orders/:id`
  - `holdRowLock(url, table, id, before?)` accepts `'orders' | 'ar_invoices' | 'customers' | 'gl_entry_sequence'`; the key column comes from a fixed map (`day_key` for `gl_entry_sequence`, else `id`)
  - `addOrderLine` accepts `lineNo`

- [ ] **Step 1: Write the code**
  - Schema: `orderItems.lineNo: integer('line_no')` (nullable: Python-era rows have none); `index('ix_order_items_order_line').on(orderId, lineNo)`; `index('ix_ar_invoices_order_id').on(orderId)`. Generate the migration; a second `db:generate` must report no change.
  - `nextDocNo`: format `${prefix}-${day without dashes}-${String(seq).padStart(3, '0')}`; `day` must match `DATE_SHAPE` (throw `RangeError` otherwise: internal callers only).
  - `GET /:id`: `requireUser`, `:id` is `textField`, answers from `readSnapshot(db, (tx) => loadOrder(tx, id))`, 404 `Order not found`. Register `orderRoutes` at `/api/orders` with `{ db, auth, gold: config.gold }`.
- [ ] **Step 2: Write the tests**
  - `fields.test.ts`: `"decimalText: 25 → {value '25', text '25'}; 25.5 → '25.5'; '25.50' keeps its text; null → decimal_type; 'abc' → decimal_parsing; NaN text refused"`.
  - `doc-no.test.ts`: `"two calls on one day → ORD-20261208-001 then -002"`, `"AR and ORD count apart"`, `"a rolled-back call burns no number"`, `"the 1000th is ORD-20261208-1000"`, `"a JE posted between two orders does not move the ORD count"`.
  - `orders-reads.test.ts` (detail): every key in order, exact strings (`addOrder` + three `addOrderLine` with `lineNo` 3, 1, 2 → returned 1, 2, 3); lines without `line_no` follow; 404; 401; a cashier gets in; NUL id → 422; 101-character id → 414; `"holdRowLock holds a gl_entry_sequence row by day_key"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/fields.test.ts test/integration/core/doc-no.test.ts test/integration/routes/orders-reads.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(orders): event names, nextDocNo day counter (P2), line order and invoice indexes, order detail"`

### Task 2: Checkout (cash, card, mixed)

**Files:**
- Modify: `src/core/orders.ts`, `src/routes/orders/schemas.ts`, `src/routes/orders/routes.ts`
- Test: `test/unit/core/orders.test.ts`, `test/integration/routes/orders-checkout.test.ts`, `test/integration/routes/orders-gl.test.ts`

**Interfaces:**
- Consumes: `lockStockRows`, `priceProduct`, `priceUnit`, `readRateRow`, `currentRate`, `assertRateAcceptable`, `recordStaleRateAck`, `appendInventoryEvent`, `productStatusAfter`, `UNIT`, `nextDocNo`, `beirutDate`, `postSale`, `getSettings`.
- Produces:
  - `checkoutBody` (schema); `CheckoutIn`
  - `lockStockRows(tx, ids)` (see "Interfaces")
  - `lineCost(line: { itemKind; karat; weightGrams; goldRateAtSale; quantity }, productCost: string | null): string`: Python's `_cogs_cost_for_item`: a product with a cost → `cost × quantity`, else `rate × weight × purity × quantity`; half-even 2
  - `checkout(tx, b: CheckoutIn, ctx: { actorId: string; gold: Config['gold'] }): Promise<string>` (the new order's id)

- [ ] **Step 1: Write the code.** One transaction, in Python's check order:
  1. Settings missing → 500 `Settings not configured`. No items → 400 `Order must have at least one item`.
  2. The rate, uncached: `currentRate(await readRateRow(tx), gold)` (503 when none), then `assertRateAcceptable(rate, b.stale_rate_ack)`. Nothing is locked yet.
  3. `lockStockRows` with every id named by a line of a known kind.
  4. Walk the lines in cart order with a running count per stock row, applying Python's checks per line exactly (first failure wins):
     - unknown kind → 400 `Unknown item_kind '{v}'`; missing id → 400; `quantity < 1` → 400; coin/bar `quantity > 100` → 422;
     - row missing or `is_active` false → 400 `Invalid …`; a product MELTED or INACTIVE → 409 `… is not available (status=…)`; running count below the quantity → 409 `Insufficient stock …` (the running count, so the same product twice sees the first line's sale).
     - Price: `priceProduct(row, rate24k, settings)` or `priceUnit(row, rate24k)`; `final_price = unit × quantity`. A coin/bar line's `margin_percent` is its `margin_value` when PERCENT, else 0; `making_charge` 0. Stone value and cost from the product. `cost_basis_usd = lineCost(…)`.
  5. Discount: `< 0` → 422 `discount_percent must be >= 0`; `> settings.max_discount_percent` → 422 `Discount {text}% exceeds the maximum allowed {max}%` (`max` at column scale, `"10.00"`).
  6. Totals (P10 rounding in Global Constraints), at the settings' VAT % and LBP rate.
  7. CREDIT → 422 `Credit sales are not enabled yet` (Task 8 replaces it). A `customer_id` on another payment must name a customer, else 404 `Customer not found` (no lock: the insert's FK share is enough).
  8. `order_number = nextDocNo(tx, 'ORD', beirutDate(now))`, where `now` is `SELECT now()` in this transaction (the instant that will stamp `created_at`).
  9. Insert the order (`discount_percent` stored as Postgres rounds the text, as Python) and its lines (`line_no` 1…n); one stock `UPDATE` per row to its final count (`updated_at = now()`; a product's status `productStatusAfter`).
  10. Ledger: one `SALE_*` row per line in cart order (payloads in "Side effects", `qty_after` from the running count), then `recordStaleRateAck(tx, {refType: 'order', context: 'ORDER', …})`.
  11. `postSale(tx, saleDoc(order, lines), actorId)`.
  - The route: `POST /` (`prefixTrailingSlash: 'no-slash'`, `requireUser`) → 201 `orderOut(await loadOrder(tx, id))` inside the same transaction.
- [ ] **Step 2: Write the tests**
  - `orders.test.ts` (unit): `lineCost` with a cost (`120.00 × 2 = 240.00`), without (`100.00 × 8.000 × 0.917 × 3 = 2200.80`), the half-even tie; Python's `_cogs_cost_for_item` values checked in the venv.
  - `orders-checkout.test.ts`:
    - Ports: `test_2_1_exact_pre_discount_vat_math` (coin 500.00 × 2, 10% → 1000.00/110.00/100.00/1010.00, LBP `90395000.00`), `test_2_4` (15% over a 10% cap → 422 with the exact text), `test_2_zero_discount_is_unaffected`, `test_checkout_diamond_product_includes_stone_value`, `test_3_2` (3 of a product → stock −3), `test_3_6_overselling_is_409`, `test_3_selling_all_sets_status_sold`, the stale-rate trio of `test_gold_guard_endpoints` (no ack → 409 and nothing written; mismatched → 409; matching → 201 and one ack row right after the sale rows).
    - The till's own body (Review Focus 6): `discount_percent` 10, 12.5 and 0 as numbers; `customer_name: null`; `stale_rate_ack: null`.
    - Every 400/409/422 text above, each with "nothing written" (orders, lines, stock, ledger, `gl_entry_sequence`); the first failing line wins (a bad line 2 after a good line 1 → line 2's error, line 1's stock untouched).
    - The rate: warm the till lookup's cache at 100, insert a live rate of 105, check out at once → `gold_rate_at_sale "105.00"` (carry d).
    - Strict input: `quantity "2"`, `2.5`, `true` → 422 `int_type`/`int_from_float`; `payment_method "CHEQUE"` → 422 `enum`; NUL in `customer_name` → 422; unknown `customer_id` on CASH → 404; MELTED product → 409; inactive coin → 400.
    - Ledger payloads exact; `line_no` 1…n; the number on the Beirut day at 21:59:59 UTC in winter (next day's date); 401; trailing slash → 404.
  - `orders-gl.test.ts` (sale half): flag off → no entry (`test_sale_with_flag_off_posts_no_gl_entry`); flag on → one `ORDER` entry, memo `Sale ORD-…`, dated the Beirut day, balanced (`test_sale_with_flag_on_posts_balanced_entry`); a missing account → the whole checkout rolled back with Phase 6's 422, stock untouched, no number used (`test_posting_failure_propagates`); a card sale debits card clearing.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/orders.test.ts test/integration/routes/orders-checkout.test.ts test/integration/routes/orders-gl.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(orders): checkout with sorted stock locks, the uncached rate and locked order numbers (P2)"`

### Task 3: Checkout races (design §10)

**Files:**
- Test: `test/integration/routes/orders-races.test.ts`

**Interfaces:**
- Consumes: `race`, `queued`, `holdRowLock`, `waitForLockWaiters`, `heldNoKeyUpdate`, `childInsert`, `orderLineSql`, `verifyInventoryChain`, `verifyGlChain`.

- [ ] **Step 1: Write the tests** (no code expected; a failure here is a Task 2 bug, fixed in `orders.ts` with this test red first):
  - **Two tills, different items** (hold the day's `ORD` row, pre-created): both 201, numbers `-001` and `-002` (either order), both chains verify. Evidence: with Python's count-of-today numbering both get `-001` and one fails.
  - **Two tills, the last ring** (hold the product): one 201, one 409 `Insufficient stock for REF-…: requested 1, on hand 0`; stock 0, SOLD; one order, one `SALE_PRODUCT`. Evidence: without the lock both 201 and stock −1.
  - **Two tills, coins** (5 on hand, 3 each; hold the coin type): one 201, one 409 `… requested 3, on hand 2`; 2 left.
  - **Opposite carts** (ring + chain vs chain + ring; `queued` with the ring held): both 201, stock −1 each, no 40P01. Evidence: locking in cart order deadlocks (one 500).
  - **The same product twice** (Review Focus 2): on hand 1 → 409, nothing written, the day's counter unchanged; on hand 2 → 201, two lines, `qty_after` 1 then 0, SOLD. Evidence: checking each line against the stored count lets the first case through.
  - **Lock mode:** hold the inventory head so a checkout pauses with its product locked; `heldNoKeyUpdate(url, 'products', id)` passes and `childInsert(orderLineSql('product_id'), …)` succeeds within 1 s.
  - **A checkout racing a −1 adjustment on the last coin** (Phase 7's route; hold the coin type): one wins, the other gets its own 409/422; stock 0; `unitDrifts` clean.
- [ ] **Step 2: Run:** `npx vitest run test/integration/routes/orders-races.test.ts` three times in a row; all pass each time.
- [ ] **Step 3: Commit:** `git commit -m "test(orders): two tills at once, the same product twice, opposite carts, lock mode"`

### Task 4: List and CSV export

**Files:**
- Create: `src/core/csv.ts`
- Modify: `src/routes/orders/schemas.ts`, `src/routes/orders/routes.ts`
- Test: `test/unit/core/csv.test.ts`, `test/integration/routes/orders-reads.test.ts`

**Interfaces:**
- Produces: `csvRow(cells: (string | number)[]): string` (QUOTE_MINIMAL: quote a cell holding `,`, `"`, `\r` or `\n`, doubling `"`; `\r\n` at the end; open point 4's leading `'` for `= + - @`); `orderListQuery`, `orderExportQuery`; `GET /`, `GET /export`.

- [ ] **Step 1: Write the code**
  - `GET /` (`requireUser`, `prefixTrailingSlash: 'no-slash'`): `parseCalendarFilter(granularity, date)` wins; else `from_date` (`>=`) and `to_date` (`<=`); `cashier` equality; `payment` and `status` through `parseChoice` (`Invalid payment '{v}'`, `Invalid status '{v}'`) when not `''`. Three statements in one `readSnapshot` ([SCALE] 3). `total_revenue` = `money(sum)` over COMPLETED under the same filters; `avg_order_value` = `money(sum ÷ count)`, `"0.00"` when none.
  - `GET /export` (`requireAdmin`): `from_date`/`to_date` only; newest first; one statement ([SCALE] 5); `reply.type('text/csv; charset=utf-8').header('content-disposition', 'attachment; filename=orders.csv')`; rows per the contract.
- [ ] **Step 2: Write the tests**
  - `csv.test.ts`: the cases in "Checked by running", byte for byte; open point 4's cases.
  - `orders-reads.test.ts`: the `test_orders_list_revenue` set (completed only; respects the calendar filter, the legacy range, cashier, payment; COMPLETED filter = unfiltered revenue; VOIDED filter lists with revenue `"0.00"`; no completed orders → `"0.00"`, not an error; no doubled sum); `test_5_1`–`test_5_bad_date_is_422` (Beirut day at the midnight edge); `test_order_list_totals_are_two_decimal_strings`, `test_order_average_rounds_a_half_cent_up` (`money()` half-up), `test_empty_order_list_totals_are_zero_strings`, `test_orders_csv_export_writes_exact_amounts`; `status=` empty = all (the screen's request); `item_count` counts lines; `id DESC` tie-break; page bounds 422; bad `status`/`payment`/`from_date` → 422; export 403 for a cashier, 401, headers, a cashier name with a comma and a quote; the list's [SCALE] statement count via `countQueries`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/csv.test.ts test/integration/routes/orders-reads.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(orders): list with revenue and the CSV export"`

### Task 5: The sale receipt (P6)

**Files:**
- Modify: `src/core/receipt.ts`, `src/routes/orders/routes.ts`
- Test: `test/unit/core/receipt.test.ts`, `test/integration/routes/orders-reads.test.ts`

**Interfaces:**
- Consumes: `storeHeader`, `KARAT_LABEL`, `money`, `pydanticJson`, `loadOrder`.
- Produces: `SaleReceiptOut` (Phase 8's `ReceiptOut` keys with `type: 'SALE'`, `party.role: 'customer'`, then `status`; each line then `refunded_qty`); `saleReceipt(o: LoadedOrder, s: SettingsRow): SaleReceiptOut` (pure); `GET /:id/receipt`.

- [ ] **Step 1: Write the code.** `saleReceipt` follows `build_sale_receipt` key by key: `quantity` `String(q)`; `unit_price` `money(final_price ÷ quantity)` (`final_price` itself when the quantity is 0, Python's `if`); `discount_percent`/`discount_amount` null when zero; `payment_method` the order's; `notes` null; `status` the order's; `refunded_qty` the line's. The buyback receipt and its type stay as they are. The route: `requireUser`, one `readSnapshot` for the order and the settings; 404 `Order not found`; settings missing → 500 `Settings not configured`.
- [ ] **Step 2: Write the tests**
  - `receipt.test.ts`: the sale shape (`test_receipt_builders` sale half), `test_sale_receipt_stone_value_propagated`, `test_sale_receipt_non_stone_item_unaffected`, `test_2_3_receipt_shows_discount` (10% → `"10.00"`/`"100.00"`; none → null), `unit_price` 100.00 over 3 → `"33.33"`, status and `refunded_qty` for each status.
  - `orders-reads.test.ts`: `test_4_1_sales_receipt_shows_customer_and_cashier`; a voided and a partly refunded order (P6); two statements via `countQueries`; 404, 401, a cashier gets in; Phase 8's buyback receipt tests unchanged (run `buyback-reads.test.ts`).
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/receipt.test.ts test/integration/routes/orders-reads.test.ts test/integration/routes/buyback-reads.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(orders): sale receipt with status and refunded quantities (P6)"`

### Task 6: Void

**Files:**
- Modify: `src/core/orders.ts`, `src/routes/orders/schemas.ts`, `src/routes/orders/routes.ts`
- Test: `test/integration/routes/orders-void.test.ts`, `test/integration/routes/orders-gl.test.ts`

**Interfaces:**
- Consumes: `lockStockRows`, `productStatusAfter`, `appendInventoryEvent`, `postSaleVoid`, `loadOrder`.
- Produces: `voidOrder(tx, d: { orderId: string; reason: string; actorId: string }): Promise<void>`; `voidBody` (`{reason: textField}`); `POST /:id/void` (`requireAdmin`).

- [ ] **Step 1: Write the code.** One transaction:
  1. Lock the order `FOR NO KEY UPDATE`; missing → 404 `Order not found`; VOIDED → 400 `Order already voided`; PARTIALLY_REFUNDED or REFUNDED → 400 `Cannot void a refunded or partially-refunded order; refund the remaining items instead` (carry a: `postSaleVoid` cannot see item refunds). All judged on the locked row.
  2. (Task 8 adds the credit invoice branch here.)
  3. Read its lines; `lockStockRows` for every line with a stock id; restore `quantity − refunded_qty` per line (carry c). A product's status follows the count, MELTED included (open point 2); a line whose stock row is gone (hard-deleted) restores nothing and writes no line row, as Python's `if product`.
  4. Update the order: VOIDED, `voided_at = now()`, `voided_by`, `void_reason`.
  5. Ledger: the umbrella `ORDER_VOID` (`order`), then one per restored line (payloads in "Side effects").
  6. `postSaleVoid(tx, { order: { id, orderNumber }, at: voided_at }, actorId)`: posts nothing when the sale was never posted or already reversed (carry h).
  - The route answers `orderOut(await loadOrder(tx, id))`.
- [ ] **Step 2: Write the tests**
  - `orders-void.test.ts`:
    - Ports from `test_order_void_refund_guard`: `test_void_and_refunds_lock_the_order_row` (void half: `heldNoKeyUpdate(url, 'orders', id)` while the void pauses on the held inventory head; an `ar_invoices` child insert with `order_id` succeeds), `test_void_and_refunds_check_the_locked_row_not_a_stale_copy`, `test_second_void_is_refused_with_one_restore_and_one_reversal` (race: 200 + 400, stock back once, one umbrella row, one reversal with auto-posting on), `test_1_5_one_ledger_event_per_refund_and_void_blocked` (void half).
    - A void restores a product, a coin and a bar; SOLD product → AVAILABLE; ledger rows exact; `unitDrifts` clean after (carry c).
    - Open point 2: sell 1 of 2, melt the other (Phase 8 route) → MELTED at 0; void → 1, AVAILABLE, a line row written.
    - A void racing an item refund (`queued` on the held order, both orders of arrival): the serial answer each way, stock back once.
    - A void and a checkout of the same coin (hold the coin type): both complete, the serial count; no deadlock.
    - Body: missing `reason` → 422 `missing`; `""` accepted; NUL → 422; 403 cashier; 401; 404; 414.
  - `orders-gl.test.ts` (void half): flag on → one reversal, memo `Void ORD-…`, Beirut day of `voided_at`; `test_void_completes_when_the_sale_entry_was_already_reversed_by_hand` (carry h: 200, no new entry); flag off at void time with a posted sale → no entry (accountant-revisit parity, pinned); R37: an item refund then a void → 400 and the books hold the refund entry only.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/orders-void.test.ts test/integration/routes/orders-gl.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(orders): void restores stock under the order lock and reverses the sale (carries a, c, h)"`

### Task 7: Item refund (P3)

**Files:**
- Modify: `src/core/orders.ts`, `src/routes/orders/schemas.ts`, `src/routes/orders/routes.ts`
- Test: `test/unit/core/orders.test.ts`, `test/integration/routes/orders-refund.test.ts`, `test/integration/routes/orders-gl.test.ts`

**Interfaces:**
- Consumes: `lockStockRows`, `productStatusAfter`, `lineCost`, `appendInventoryEvent`, `postItemRefund`, `ItemRefundDoc`.
- Produces:
  - `recomputeTotals(o: { vatPercent; discountPercent; lbpExchangeRate }, lines: { finalPrice; refundedAmount }[]): { subtotal; vatAmount; discountAmount; totalUsd; totalLbp }` (pure; Python's `_recompute_order_totals`)
  - `refundItem(tx, d: { orderId: string; itemId: string; quantity: number | null; actorId: string }): Promise<void>`
  - `refundBody` (`{quantity: orNull(intField({ le: INT4_MAX }))}`); `POST /:id/items/:itemId/refund` (`requireAdmin`)

- [ ] **Step 1: Write the code.** One transaction, in Python's order:
  1. Lock the order `FOR NO KEY UPDATE`; 404; status not COMPLETED or PARTIALLY_REFUNDED → 400; **a CREDIT order → 409 `Credit sales cannot be refunded by item; void the sale instead`** (P5; no Phase 9 code needed).
  2. Its lines; the line → 404 `Order item not found on this order`; nothing left → 400 `This line item is already fully refunded`; `qty = quantity ?? remaining`; `< 1` → 422 `quantity must be >= 1`; `> remaining` → 409 `Cannot refund {q}; only {n} unit(s) remaining on this line`.
  3. Lock the line's stock row (`lockStockRows` with one id); `+qty`; a product's status follows the count (open point 2).
  4. `value = (final_price ÷ quantity × qty)` half-even 2; the line's `refunded_qty += qty`, `refunded_amount += value`, `refunded_at = now()`.
  5. `before` = the order's stored totals; `after = recomputeTotals(order, lines)`; status REFUNDED when every line is fully refunded, else PARTIALLY_REFUNDED; update the order.
  6. Ledger `ORDER_ITEM_REFUND` (`refund_amount` = value, `cash_refunded_usd` = `before.total − after.total`).
  7. `postItemRefund(tx, doc, actorId)` with (carries b, f, g):
     - `value`, `discount`, `vat`, `cash` = `before − after` of subtotal, discount, VAT and total (so `cash = value − discount + vat` exactly);
     - `qty`, `seq` = the line's new `refunded_qty`;
     - `item.costBasisUsd` = the line's `cost_basis_usd`, or for a NULL one `lineCost(line, product's current cost)` for the whole line (Python's fallback);
     - `at` = `refunded_at`; `order.paymentMethod` the sale's (card refunds through card clearing).
  - The route answers `orderOut(await loadOrder(tx, id))`.
- [ ] **Step 2: Write the tests**
  - `orders.test.ts` (unit): `recomputeTotals` for `test_1_3` (1000.00 at 11% → refund the 500.00 product → 500.00/55.00/555.00, LBP `49672500.00`; then 2 coins of 5 → 300.00/33.00/333.00), `test_2_5` (proportional discount 50.00, total 505.00), three lines of 333.33 at 11% (each drop, and their sum equals the sale total).
  - `orders-refund.test.ts`: ports `test_1_1`–`test_1_6` (seed of `test_item_refund`: product K21 5 g, coin K22 8 g × 5, order 1000/110/1110 at 89500), `test_2_5b` (payload `refund_amount "500.00"`, `cash_refunded_usd "505.00"`), `test_item_refund_checks_the_locked_lines_not_a_stale_copy`, `test_refund_completes_when_the_sale_entry_was_already_reversed_by_hand`; two refunds of the last unit (race: 200 + 400, stock +1 once); 2 + 2 of 3 left (200 + 409); omitted and null `quantity` = the rest; `0` → 422 handler text; `"3"` → 422 `int_type` (planned); a CREDIT order → 409, nothing changed; a refund on a VOIDED order → 400; a MELTED product comes back (open point 2); 403 cashier, 401, 404 item, 414 on `:itemId`; `unitDrifts` clean.
  - `orders-gl.test.ts` (refund half, Review Focus 3): the 1010.00 sale refunded as 1 + 1 → two `ORDER_REFUND` entries (`{item}:1`, `{item}:2`) crediting 505.00 each, debiting discount 50.00 back, VAT 55.00; with the sale every account nets to zero; the same line refunded whole at once → cash 1010.00 (Python 1110.00, the audit's case); 333.33 × 3 refunds add to the sale's cash; a card sale → card clearing; a mixed sale → cash; a NULL-cost line → the fallback cost, slices adding to it; a sale never posted → no refund entry; Beirut day of `refunded_at`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/orders.test.ts test/integration/routes/orders-refund.test.ts test/integration/routes/orders-gl.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(orders): item refund whose books equal the cash handed back (P3/G1, carries b, f, g)"`

### Task 8: Credit sales and their invoice (P5) — waits for Phase 9 and a rebase

**Files:**
- Modify: `src/core/orders.ts`, `src/routes/orders/routes.ts`
- Test: `test/integration/routes/orders-credit.test.ts`

**Interfaces:**
- Consumes (*planned (Phase 9)*, see "Interfaces"): `lockCreditCustomer`, `createSaleInvoice`, `lockSaleInvoice`, `voidSaleInvoice`, `addCustomer`, `addArReceipt`, Phase 9's AR receipt route and AR control check.

- [ ] **Step 1: Write the code**
  - Checkout, replacing Task 2's temporary 422, after the discount checks: CREDIT without `customer_id` → 422 `Credit sale requires a customer_id`; then `lockCreditCustomer(tx, customer_id, total_usd)` (404, 422 limit). After `postSale`: `createSaleInvoice(tx, {order: {…, createdAt: created_at}, items in cart order, glEntryId: posted?.entry.id ?? null}, actorId)`.
  - Void, after the status checks and the stock-row locks: for a CREDIT order, `lockSaleInvoice(tx, orderId)`; `paymentApplied` → 409 `Cannot void a credit sale after a payment has been applied to its invoice` (nothing changed); after the order update, `voidSaleInvoice(tx, invoice.id)`. A credit order with no invoice (imported data) is voided like a cash one.
- [ ] **Step 2: Write the tests** (`orders-credit.test.ts`)
  - `test_credit_order_creates_invoice_and_ar`: OPEN invoice, `AR-{day}-001`, lines in cart order, unit prices, memo; with auto-posting on, the sale debits AR and the invoice links its entry; off → `gl_entry_id` null.
  - Over the limit → 422 with Phase 9's text, nothing written (no order, no invoice, no number); unknown customer → 404; no customer → 422.
  - **Two credit sales racing one limit** (hold the customer): one 201, one 422; the limit holds. Evidence: without Phase 9's customer lock both pass.
  - Void before payment → VOIDED, invoice VOID, stock back, the AR control check ties (open invoices = AR balance).
  - Void after a payment → 409, order, invoice and stock unchanged.
  - **A payment racing the void** (`queued` on the held invoice, both orders): payment first → void 409; void first → the payment is refused or skips the VOID invoice (Phase 9's rule).
  - Lock mode: `heldNoKeyUpdate(url, 'ar_invoices', id)` while the void pauses; an allocation insert succeeds.
  - A credit checkout and a Phase 9 standalone invoice on the same day (hold the GL head): both complete, no deadlock, `AR-…-001`/`-002`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/orders-credit.test.ts test/integration/routes/orders-void.test.ts test/integration/routes/orders-checkout.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(orders): credit sales create their invoice; a void needs an unpaid invoice and voids it (P5)"`

### Task 9: Frontend: the receipt banner (P6, open point 3)

**Files** (`jewelry_frontend`, branch `node-backend`):
- Modify: `src/types/api.ts`, `src/components/shared/Receipt.tsx`, `src/i18n/en.ts`, `src/i18n/ar.ts`
- Test: `src/components/shared/Receipt.test.tsx`

- [ ] **Step 1: Write the code**
  - Types: `Receipt.status?: "COMPLETED" | "PARTIALLY_REFUNDED" | "REFUNDED" | "VOIDED" | null`; `ReceiptLine.refunded_qty?: number`.
  - `Receipt`: under the title, a bordered banner when `status` is VOIDED, REFUNDED or PARTIALLY_REFUNDED (`r.statusBanner[status]`), inside `#receipt` so it prints; under a line with `refunded_qty > 0`, `r.refundedQty(refunded, quantity)`. Nothing for COMPLETED, a missing status or a buyback/supplier receipt.
  - i18n: en `statusBanner: { VOIDED: "VOIDED", REFUNDED: "REFUNDED", PARTIALLY_REFUNDED: "PARTLY REFUNDED" }`, `refundedQty: (n, m) => \`Refunded ${n} of ${m}\``; ar `ملغى`, `مسترد`, `مسترد جزئياً`, `(n, m) => \`مسترد ${n} من ${m}\``.
- [ ] **Step 2: Write the tests:** one per status (en), the line note, no banner for COMPLETED or for a buyback fixture, Arabic banner and note; `tsc` clean; lint count not above today's.
- [ ] **Step 3: Run:** `npx vitest run src/components/shared/Receipt.test.tsx && npx tsc --noEmit && npm run lint`
- [ ] **Step 4: Commit:** `git commit -m "feat(receipt): VOIDED, REFUNDED and PARTLY REFUNDED banner and refunded lines (P6)"`

### Task 10: Phase-10 recording and replay (waits for Task 8)

**Files:**
- Create: `tools/ref/seed-pos.sql`, `test/contract/phase-10/requests.json`, `test/contract/phase-10/pos.contract.test.ts`
- Generate: `test/contract/phase-10/recording.json`
- Modify: `tools/ref/README.md`; `test/helpers/contract.ts` (`replayRecording` takes an optional `mask(body)` applied to both sides)

**Interfaces:**
- Consumes: `capture`/`fillPath`/`captureVars`, `replayRecording`, `PlannedDifferences`, `node422`, `nullInputs`, `seedReferenceUsers`, `runSqlFile`, `expectPinned`.

- [ ] **Step 1: Write `seed-pos.sql`**, one DO block run after `seed-catalog.sql`, refusing any database but `jewelry_ref` or `jewelry_test_%`; every timestamp fixed (2026-01-15/16 UTC); every NOT NULL column filled from `schema.ts`; cashier `ref_cashier_000000000000000000001`:
  - `UPDATE settings SET max_discount_percent = 10` (VAT 11 and LBP 89500 come from `reset-ref.sql`; auto-posting stays off).
  - Product `ref_pos_ring` `REF-POS-RING` 'Gold Ring', Rings/`ref_cat_rings`, K21 5.000 g, margin 15.00, making 20.00, on hand 3, AVAILABLE, cost 300.00.
  - Customers `ref_cust_1` 'Credit Customer' (limit 5000.00) and `ref_cust_low` 'Low Limit' (limit 100.00).
  - Orders, each at its own fixed instant on 2026-01-15 (so the list's order is fixed), with fixed line ids and `line_no`, totals worked by Python's rules; each credit order has one `ref_coin_lira` × 1 line:
    - `ref_pos_ord_void` COMPLETED CASH: lines `ref_pos_oi_void_ring` (`ref_pos_ring` × 1) and `ref_pos_oi_void_coin` (`ref_coin_lira` × 1).
    - `ref_pos_ord_refund` COMPLETED CASH, 10% off: line `ref_pos_oi_refund`, `ref_coin_lira` × 2 at 1000.00 (1000.00/110.00/100.00/1010.00, LBP 90395000.00).
    - `ref_pos_ord_partial` PARTIALLY_REFUNDED: `ref_pos_ring` × 2, `refunded_qty` 1.
    - `ref_pos_ord_credit_open` COMPLETED CREDIT `ref_cust_1`, invoice `ref_inv_open` OPEN paid 0.00.
    - `ref_pos_ord_credit_paid` COMPLETED CREDIT `ref_cust_1`, invoice `ref_inv_paid` PARTIAL paid 100.00 (its allocation and receipt).
    - `ref_pos_ord_credit_refund` COMPLETED CREDIT `ref_cust_1`, line `ref_pos_oi_credit`, invoice OPEN.
- [ ] **Step 2: Write `requests.json`**, exactly these steps in this order. Sections A–G match or differ without changing state on Python's side; H holds the steps where the two change state differently.

```json
[
  { "name": "orders-without-session", "method": "GET", "path": "/api/orders", "cookies": "none" },
  { "name": "login-cashier", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.60" }, "body": { "email": "cashier@example.com", "password": "Reference-Pass-2026" } },
  { "name": "export-as-cashier", "method": "GET", "path": "/api/orders/export" },
  { "name": "void-as-cashier", "method": "POST", "path": "/api/orders/ref_pos_ord_void/void", "body": { "reason": "x" } },
  { "name": "refund-as-cashier", "method": "POST", "path": "/api/orders/ref_pos_ord_refund/items/ref_pos_oi_refund/refund", "body": {} },

  { "name": "checkout-cash", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "PRODUCT", "product_id": "ref_pos_ring", "quantity": 1 }, { "item_kind": "COIN", "coin_type_id": "ref_coin_lira", "quantity": 1 } ], "payment_method": "CASH", "customer_name": "Walk-in", "discount_percent": 10, "stale_rate_ack": null }, "capture": { "ord1": "id" } },
  { "name": "checkout-card", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "PRODUCT", "product_id": "ref_prod_chain", "quantity": 2 } ], "payment_method": "CARD", "customer_name": null, "discount_percent": 0 } },
  { "name": "checkout-bar-string-discount", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "OUNCE", "ounce_type_id": "ref_oz_bar", "quantity": 1 } ], "payment_method": "MIXED", "discount_percent": "2.50" } },
  { "name": "checkout-empty", "method": "POST", "path": "/api/orders", "body": { "items": [], "payment_method": "CASH" } },
  { "name": "checkout-missing-product-id", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "PRODUCT" } ], "payment_method": "CASH" } },
  { "name": "checkout-unknown-kind", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "RING", "product_id": "ref_pos_ring" } ], "payment_method": "CASH" } },
  { "name": "checkout-zero-qty", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_pos_ring", "quantity": 0 } ], "payment_method": "CASH" } },
  { "name": "checkout-coin-over-cap", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "COIN", "coin_type_id": "ref_coin_lira", "quantity": 101 } ], "payment_method": "CASH" } },
  { "name": "checkout-unknown-product", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "no-such-product" } ], "payment_method": "CASH" } },
  { "name": "checkout-unknown-coin", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "COIN", "coin_type_id": "no-such-coin" } ], "payment_method": "CASH" } },
  { "name": "checkout-melted", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_melted" } ], "payment_method": "CASH" } },
  { "name": "checkout-sold", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_sold" } ], "payment_method": "CASH" } },
  { "name": "checkout-twice-in-cart", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" }, { "product_id": "ref_prod_spare" } ], "payment_method": "CASH" } },
  { "name": "checkout-second-line-fails", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" }, { "item_kind": "COIN", "coin_type_id": "ref_coin_lira", "quantity": 50 } ], "payment_method": "CASH" } },
  { "name": "checkout-negative-discount", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" } ], "payment_method": "CASH", "discount_percent": -1 } },
  { "name": "checkout-discount-over-cap", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" } ], "payment_method": "CASH", "discount_percent": 15 } },
  { "name": "checkout-discount-null", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" } ], "payment_method": "CASH", "discount_percent": null } },
  { "name": "checkout-missing-payment", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" } ] } },
  { "name": "checkout-credit-no-customer", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" } ], "payment_method": "CREDIT" } },
  { "name": "checkout-credit-unknown-customer", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" } ], "payment_method": "CREDIT", "customer_id": "no-such-customer" } },
  { "name": "checkout-credit-over-limit", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "COIN", "coin_type_id": "ref_coin_lira", "quantity": 1 } ], "payment_method": "CREDIT", "customer_id": "ref_cust_low" } },
  { "name": "checkout-credit", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_prod_spare" } ], "payment_method": "CREDIT", "customer_id": "ref_cust_1", "customer_name": "Credit Customer" } },

  { "name": "order-get", "method": "GET", "path": "/api/orders/{ord1}" },
  { "name": "order-get-missing", "method": "GET", "path": "/api/orders/no-such-order" },
  { "name": "receipt-new", "method": "GET", "path": "/api/orders/{ord1}/receipt" },
  { "name": "receipt-partial", "method": "GET", "path": "/api/orders/ref_pos_ord_partial/receipt" },
  { "name": "receipt-missing", "method": "GET", "path": "/api/orders/no-such-order/receipt" },

  { "name": "list", "method": "GET", "path": "/api/orders?page_size=100" },
  { "name": "list-screen-day", "method": "GET", "path": "/api/orders?status=&page=1&granularity=day&date=2026-01-15" },
  { "name": "list-partial", "method": "GET", "path": "/api/orders?status=PARTIALLY_REFUNDED" },
  { "name": "list-card", "method": "GET", "path": "/api/orders?payment=CARD" },
  { "name": "list-cashier", "method": "GET", "path": "/api/orders?cashier=ref_cashier_000000000000000000001&page_size=5&page=2" },
  { "name": "list-range", "method": "GET", "path": "/api/orders?from_date=2026-01-01T00:00:00&to_date=2026-01-31T23:59:59" },
  { "name": "list-bad-date", "method": "GET", "path": "/api/orders?granularity=day&date=2026-02-30" },
  { "name": "list-bad-page", "method": "GET", "path": "/api/orders?page=0" },
  { "name": "list-bad-status", "method": "GET", "path": "/api/orders?status=BOGUS" },

  { "name": "login-admin", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.61" }, "body": { "email": "owner@example.com", "password": "Reference-Pass-2026" } },
  { "name": "export-range", "method": "GET", "path": "/api/orders/export?from_date=2026-01-01T00:00:00&to_date=2026-01-31T23:59:59" },
  { "name": "void-missing-reason", "method": "POST", "path": "/api/orders/ref_pos_ord_void/void", "body": {} },
  { "name": "void-missing-order", "method": "POST", "path": "/api/orders/no-such-order/void", "body": { "reason": "x" } },
  { "name": "void", "method": "POST", "path": "/api/orders/ref_pos_ord_void/void", "body": { "reason": "Customer changed mind" } },
  { "name": "void-again", "method": "POST", "path": "/api/orders/ref_pos_ord_void/void", "body": { "reason": "again" } },
  { "name": "void-partial", "method": "POST", "path": "/api/orders/ref_pos_ord_partial/void", "body": { "reason": "x" } },
  { "name": "void-credit-open", "method": "POST", "path": "/api/orders/ref_pos_ord_credit_open/void", "body": { "reason": "Credit return" } },
  { "name": "refund-zero", "method": "POST", "path": "/api/orders/ref_pos_ord_refund/items/ref_pos_oi_refund/refund", "body": { "quantity": 0 } },
  { "name": "refund-over", "method": "POST", "path": "/api/orders/ref_pos_ord_refund/items/ref_pos_oi_refund/refund", "body": { "quantity": 5 } },
  { "name": "refund-wrong-item", "method": "POST", "path": "/api/orders/ref_pos_ord_refund/items/no-such-item/refund", "body": {} },
  { "name": "refund-one-coin", "method": "POST", "path": "/api/orders/ref_pos_ord_refund/items/ref_pos_oi_refund/refund", "body": { "quantity": 1 } },
  { "name": "refund-rest", "method": "POST", "path": "/api/orders/ref_pos_ord_refund/items/ref_pos_oi_refund/refund", "body": { "quantity": null } },
  { "name": "refund-again", "method": "POST", "path": "/api/orders/ref_pos_ord_refund/items/ref_pos_oi_refund/refund", "body": {} },
  { "name": "refund-on-voided", "method": "POST", "path": "/api/orders/ref_pos_ord_void/items/ref_pos_oi_void_ring/refund", "body": {} },
  { "name": "order-refunded", "method": "GET", "path": "/api/orders/ref_pos_ord_refund" },
  { "name": "ledger-refunds", "method": "GET", "path": "/api/ledger?event_type=ORDER_ITEM_REFUND" },
  { "name": "ledger-voids", "method": "GET", "path": "/api/ledger?event_type=ORDER_VOID" },
  { "name": "ledger-sales", "method": "GET", "path": "/api/ledger?event_type=SALE_COIN" },

  { "name": "void-credit-paid", "method": "POST", "path": "/api/orders/ref_pos_ord_credit_paid/void", "body": { "reason": "Paid credit return" } },
  { "name": "refund-credit", "method": "POST", "path": "/api/orders/ref_pos_ord_credit_refund/items/ref_pos_oi_credit/refund", "body": {} },
  { "name": "checkout-qty-string", "method": "POST", "path": "/api/orders", "body": { "items": [ { "item_kind": "COIN", "coin_type_id": "ref_coin_lira", "quantity": "1" } ], "payment_method": "CASH" } },
  { "name": "checkout-bad-payment", "method": "POST", "path": "/api/orders", "body": { "items": [ { "product_id": "ref_pos_ring" } ], "payment_method": "CHEQUE" } },
  { "name": "whole-order-refund", "method": "POST", "path": "/api/orders/{ord1}/refund" },
  { "name": "ledger-verify-end", "method": "GET", "path": "/api/ledger/verify" }
]
```

- [ ] **Step 3: Write `pos.contract.test.ts`**
  - **Set-up:** as phase-08's (`createTestDatabase`, `seedReferenceUsers`, `seedDatabase`, `runSqlFile` of `seed-catalog.sql` then `seed-pos.sql`, `buildApp` with auto-posting off).
  - **Mask** (both sides, this test only): `ORD-\d{8}-` → `ORD-00000000-` in every string (the number's day is the recording's day; Python's is the UTC day). The sequence digits stay compared.
  - **Planned differences** (`node422` for body 422s):

    | Step | Why | Node's answer |
    |---|---|---|
    | `receipt-new`, `receipt-partial` | P6; cents | `status` appended; each line's `refunded_qty` appended; `unit_price` through `money()` |
    | `list-bad-status` | Python 500 | 422 `Invalid status 'BOGUS'` |
    | `ledger-sales` | payload scale | `gold_rate_at_sale` `"100.00"` (Python `"100.0"`) |
    | `void-credit-paid` | P5 | 409 `Cannot void a credit sale after a payment has been applied to its invoice` |
    | `refund-credit` | P5 | 409 `Credit sales cannot be refunded by item; void the sale instead` |
    | `checkout-qty-string` | strict integers | 422 `int_type` at `['body', 'items', 0, 'quantity']`, input `"1"` |
    | `checkout-bad-payment` | Python 500 | 422 `enum` at `payment_method` |
    | `whole-order-refund` | P4 | 404 `Not Found` |
    | `ledger-verify-end` | P5, strict input, P4 | the counts are Python's − k; the implementer derives k from section H and states it in the report |

    If a row turns out equal to Python's, drop it. If a Pydantic wording differs on a step expected to match (`checkout-discount-null`, `checkout-missing-payment`, `void-missing-reason`, `list-bad-page`), fix Node, not the recording. If Python's line order moved after an update (`order-refunded`), add a planned row that reorders the recorded lines by `line_no` and name it "lines in cart order".
  - **`NOT_IN_THE_RECORDING`**, checked by `expectPinned`:

    | Difference | Pinned by |
    |---|---|
    | Two tills at once, the last piece, opposite carts, the same product twice, lock modes | `test/integration/routes/orders-races.test.ts` |
    | The Beirut day in the number; the uncached rate; stale-rate 409s and the ack row; a refused checkout burns no number; unknown customer on CASH → 404 | `test/integration/routes/orders-checkout.test.ts` |
    | P3 entries (cash = drop, card clearing, sums), sale and void postings, hand-reversed sale, R37 | `test/integration/routes/orders-gl.test.ts` |
    | P5 invoice VOID, the payment race, the credit-limit race, the AR control ties | `test/integration/routes/orders-credit.test.ts` |
    | A melted design's piece comes back (open point 2); void/refund races; `unitDrifts` clean | `orders-void.test.ts`, `orders-refund.test.ts` |
    | Lines in cart order; CSV headers, quoting and the formula guard (open point 4); `id DESC` tie-break; statement counts | `orders-reads.test.ts`, `test/unit/core/csv.test.ts` |
    | NUL → 422, 414, trailing slash → 404, 403/401 on every route | each route file |
  - **Tests:** `"every planned difference names a recorded step"`, `"every NOT_IN_THE_RECORDING entry is pinned"` (`expectPinned`), `"Node matches the FastAPI recording for phase 10, apart from the planned fixes"` (60 s).
- [ ] **Step 4: Record**
  1. Start the feed stub and `tools/ref/run-ref.sh &` fresh; wait for `/health`.
  2. `psql jewelry_ref -f tools/ref/reset-ref.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-catalog.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-pos.sql && npm run record -- phase-10`.
  3. Stop uvicorn; port 8000 free; `grep -c eyJ test/contract/phase-10/recording.json` → 0.
  4. Check the recording shows what this plan expects: `checkout-cash` discount `"10.00"`, a VAT on the pre-discount subtotal; `checkout-twice-in-cart` 409 `requested 1, on hand 0`; `checkout-second-line-fails` 409 on the coin with the spare untouched; `checkout-discount-over-cap` `Discount 15% exceeds the maximum allowed 10.00%`; `refund-one-coin` total `"505.00"`; `void-credit-paid` 200 and `refund-credit` 200 (the P5 bug); `whole-order-refund` 200; `list-bad-status` 500.
- [ ] **Step 5: Run and commit:** `npx vitest run test/contract/phase-10 && npm run lint && npm run typecheck`, then earlier phases' replays one file at a time (the `mask` parameter is optional, so they are unchanged). `git commit -m "test(contract): phase-10 recording, replayed with planned differences (P2–P6, strict input)"`

### Task 11: Phase 10 close-out

**Files:**
- Create: `reports/phase-10.md` (generated)
- Modify: `reports/equivalent-mutants.json`, tests where mutants survive; `docs/plans/carries/phase-14-carries.md` (Adjustment 13)

- [ ] **Step 1: One combined whole-branch review** (opus): `superpowers:requesting-code-review` + `ponytail:ponytail-review` + the `security-audit` lens, on the branch against its base plus the frontend commit. Focus:
  - `requireUser` on checkout, list, detail, receipt; `requireAdmin` on export, void, refund; a cashier cannot void, refund or export
  - no 500 on any input: NUL, huge or fractional quantities, arrays, nested objects, `discount_percent` as `NaN` text, exponent and null
  - mass assignment: `status`, `total_usd`, `final_price`, `cashier_id`, `order_number`, `refunded_qty` in a body are ignored
  - every lock first and `FOR NO KEY UPDATE`, in the header's order; no number burned on a refusal
  - money: every rounding per P10; `cash = value − discount + vat`; no float anywhere
  - CSV: quoting and the formula guard; no cookie or token in a log
  - SQL only through Drizzle or parameterised `sql`
- [ ] **Step 2: One fix wave.** Each fix gets its test.
- [ ] **Step 3: ONE mutation run** (`TZ=UTC`):
  1. Seed `reports/mutation/stryker-incremental.json` from `backend-new/reports/mutation/` (main checkout); clear survivors on lines that no longer exist; re-check every `equivalent-mutants.json` key (file:line:mutator) after the last rebase.
  2. `npm run test:coverage && npm run mutation`.
  3. A local Timeout is not a kill: re-run each with `--mutate "file:L-L"`. Kill every survivor with a sharper test or list it as equivalent with its reason. Likely: the `quantity === 0` receipt branch, the gone-stock-row branch, the `line_no NULLS LAST` fallback. Never lower a target.
- [ ] **Step 4: Metrics gate:** `npm run metrics -- phase-10` → exit 0 (`src/core` 95/90/85, the rest 85/80/70, complexity ≤ 10, 0 tsc/ESLint/`any`). `git commit -m "chore: phase 10 metrics report"`.
- [ ] **Step 5: ZAP baseline** (`zap-scan`, native baseline) against `http://localhost:8001` on a throwaway local database, with real admin and cashier session cookies substituted into the headers (ZAP's `${ENV}` does not substitute there). The app is the owner's own.
- [ ] **Step 6: `playwright-cli` click-through** on a throwaway database (`npm run db:migrate && npm run db:seed`, `seed-catalog.sql`), backend `npx tsx src/server.ts` on :8001 with the environment passed explicitly (`DATABASE_URL`, `JWT_SECRET`, `PORT`, `NODE_ENV=development`), frontend `node-backend` on :3000 with the same `JWT_SECRET`, the feed stub:
  1. `/pos`: scan a ring twice and a Lira, 10% off, pay cash → the confirmation shows the server's total; print the receipt.
  2. `/admin/orders`: the day filter, the status filter, Export CSV (opens in a spreadsheet with exact amounts).
  3. Order detail: refund one Lira → totals drop; the receipt shows PARTLY REFUNDED and "Refunded 1 of 2"; refund the rest → REFUNDED.
  4. Another sale: void it → the detail stamp and the receipt banner VOIDED; stock back on the product page.
  5. `/admin/ledger`: `SALE_*`, `ORDER_VOID`, `ORDER_ITEM_REFUND`; `/admin/inventory/reconcile`: no drift.
  6. With auto-posting on, `/admin/accounting/journal`: the sale, the line refunds (cash = the drop) and the void's reversal.
  - Screenshots; fix what looks wrong, with a test per fix. Then `GET /api/ledger/verify` → intact; `verifyInventoryChain` and `verifyGlChain` → ok.
- [ ] **Step 7:** write Adjustment 13's carry into `phase-14-carries.md`.
- [ ] **Step 8:** `superpowers:finishing-a-development-branch`: squash merge (after Phase 9), push, `/graphify . --update` from the project root. The frontend branch stays unmerged until Phase 14.

---

## Self-review

- **Spec coverage:**
  - Routes: detail (Task 1), checkout (Task 2), list and export (Task 4), receipt (Task 5), void (Task 6), item refund (Task 7); credit checkout and the P5 void (Task 8); all recorded in Task 10. The whole-order refund is dropped (P4, C1) and recorded as a 404.
  - Fixes: P2 in Tasks 1–3 (the item-code half already fixed by Phase 5); P3/G1 in Task 7; P5 in Task 7 (refund 409) and Task 8 (void, invoice); P6 in Task 5 and the frontend in Task 9.
  - Design §10 and §9 races: two tills at once and the same product twice (Task 3); plus opposite carts, void/refund, credit limit and payment-versus-void (Tasks 3, 6, 7, 8).
  - Carries (a)–(h): Adjustment 12 maps each to its task; (e) is C1.
  - The ported Python tests are named in each task.
- **Types:** `LoadedOrder`, `LineRow`, `CheckoutIn`, `SaleReceiptOut` are defined once. Phase 6's `SaleDoc`, `ItemRefundDoc` and `SaleVoidDoc` are used exactly as built; `costBasisUsd` is never null (the fallback). Phase 9's four functions are used only in Task 8, with the signatures in "Interfaces".
- **Precedence:** every refusal is in Python's order, judged on locked rows (G4). Node's additions sit where they change nothing Python answered: the P5 refund 409 after the status check; the P5 void 409 after the status checks; the temporary CREDIT 422 where Python's credit checks run.
- **Lock order:** checkout and void/refund share no row they lock in opposite orders (stock rows are never locked before an order; an order is never locked after a stock row); the `ORD` counter is only ever taken by checkout, before the inventory head (C2).
- **Proportion:** the only code block is `requests.json` (its order is load-bearing). Everything else is signatures, values and test names.

## Open points for the owner

Answer "use recommendations", or pick per point. The plan is written with the recommended defaults.

1. **The "refund the whole sale" button that no screen uses (C1).** Today it marks the sale refunded and takes it out of the books, but never puts the pieces back on the shelf count, and the sale can then be neither voided nor refunded by line, so the stock is lost for good (P4).
   - (a) **Remove it.** A whole return is a void (same day, mistake) or a refund of every line, both of which put the stock back and fix the books. Cost: none for staff; a direct call gets "not found".
   - (b) Keep it, mending it so it returns the stock and reverses the sale. Cost: about half a day, and a third way to undo a sale whose rules overlap the other two.
   - **Recommended: (a).**
2. **A customer returns a piece whose design has since been melted down.** When the last pieces of a design are melted, the design reads MELTED with 0 on hand. The old system then refused to count the returned piece: it stayed off the stock count, and stock corrections refuse a MELTED design (your decision 1a in Phase 7), so it could never be added back.
   - (a) **Count it back.** The design shows 1 on hand and reads AVAILABLE again, as everywhere else where status follows the count. Cost: a design you thought finished reappears on the till until you sell or melt that piece.
   - (b) Do as the old system did. Cost: a physical piece the system does not know about; zakat and stock counts miss its gold.
   - **Recommended: (a).**
3. **What a reprinted receipt shows after a partial return (P6).** The design text names a VOID or REFUNDED banner.
   - (a) **A "PARTLY REFUNDED" banner too, and "Refunded 1 of 2" under each returned line.** The totals on a reprint are the totals after the return, so the line notes explain why the lines add up to more. Cost: two more labels in English and Arabic.
   - (b) Banners for voided and fully refunded sales only; a partly refunded receipt looks like an ordinary one with the reduced totals. Cost: a customer or auditor sees lines that do not add up.
   - **Recommended: (a).**
4. **Spreadsheet formulas in the order export.** A staff name that starts with `=`, `+`, `-` or `@` runs as a formula when the export is opened in Excel (a known way to plant links or commands in a file someone else opens).
   - (a) **Put a `'` in front of such a cell**, the usual guard; Excel shows the text as written. Cost: none for normal names; the file differs from the old one only in such cells.
   - (b) Write cells exactly as stored, as the old system did. Cost: the risk above, through the staff screen.
   - **Recommended: (a).**
5. **A return on a sale on credit that the customer has started paying (P5, design's call).** The design allows a void only while nothing has been paid on the customer's invoice, and never a return of single lines on a credit sale.
   - (a) **Keep the design.** Such a return is handled by the accountant (a journal entry and a manual stock correction) until a credit-note feature exists. Cost: a rare case needs the accountant; the till never offers credit sales today.
   - (b) Allow line returns on credit sales by reducing the invoice. Cost: a Phase 9 change (partly paid invoices, over-payments to refund) of one to two days, and new accounting rules to agree with the accountant.
   - **Recommended: (a).**

**Contradictions found between the sources** (the plan follows the recommended reading):
- **C1.** `phase-10-carries.md` (from the Phase 6 Task 8 review) says "Phase 10's full refund calls postSaleVoid and keeps its COMPLETED-only guard". Design §9 drops the whole-order refund (P4), and the audit says to delete it, not port it. **Recommended:** drop the route (open point 1 (a)); the carry becomes moot. The carry's useful part (a whole reversal goes through `postSaleVoid`) is what the void does.
- **C2.** Design §6 puts "the `gl_entry_sequence` row" last in the lock order. The order number must exist before the inventory head, because the sale's ledger rows carry `order_number` (Python's payload). **Recommended:** take the `ORD` counter row after the stock and customer rows and before the inventory head. It cannot deadlock: only a checkout ever locks an `ORD` row, and every checkout takes it at the same point. The JE and AR counters stay last, as §6 says. The alternative, dropping `order_number` from the sale's ledger rows, changes the ledger contract and the screen's history for no gain.
- **C3 (resolved, no change).** Carry (c) says a VOIDED order restores `quantity − refunded_qty`; Python's void restores `quantity`. They agree, because a void is refused once any line is refunded (carry a), so `refunded_qty` is 0 on every voidable order. Node writes `quantity − refunded_qty`, which is also right for imported data.
- **C4 (resolved).** The feature guide says a void puts "all stock" back; Python skipped melted designs. Settled by open point 2.

## Owner decisions


Owner answered "Use recommendations" (2026-12-09):
1. The whole-order refund route is removed (C1): a void, or a refund of every line, covers it.
2. A returned piece whose design was fully melted is counted back on the shelf; the design reads AVAILABLE again (status follows the count).
3. A reprinted receipt after a partial return shows a "PARTLY REFUNDED" banner and "Refunded n of m" under each returned line.
4. CSV export: a `'` goes in front of cells starting with `= + - @`.
5. A credit sale with any payment applied cannot be voided or refunded; the accountant handles it until a credit-note feature exists.
6. Coins and bars sold are relieved at Python's rate proxy, not their purchase cost (Phase 11's C3); added to `carries/accountant-revisit.md`.

Contradictions: C1 settled by 1; C2 the `ORD` counter is taken after the stock and customer rows and before the inventory head; C3 and C4 resolved as written.
Reconciled with the Phase 9 plan on 2026-12-09: Phase 9's names (`createSaleInvoice`, `lockSaleInvoice`, `voidSaleInvoice`) and its lock order (the void locks the invoice after the stock rows) win; see "Interfaces with Phases 9–11".
