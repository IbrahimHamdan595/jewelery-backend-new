# Node Rebuild: Phase 7 (Stock Movements and Zakat) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve the 19 Phase 7 routes from Node with Python's shapes and messages: the inventory ledger list and verify (2), manual adjustments (2), stock-take (9), the two reconcile reports (2) and zakat (4). The phase fixes I1 (proved by race tests), the adjustment half of I2, I5, I6 and I7, and the adjustment half of I4.

**Architecture:**
- **Core (`src/core/`), split by responsibility:**
  - `adjustments.ts`: the only code that changes a lot's grams, a coin or bar type's quantity, or a product's quantity by hand. Stock-take approval goes through it too (Python's "single mutation path").
  - `stock-take.ts`: the ref-type mapping, the take lock, submit and the close-once step.
  - `reconcile.ts`: the unit and supplier drift reports, each one SQL statement, plus Python's Discord texts.
  - `zakat.ts`: holdings in one statement, the pure summary with Python's rounding, and the snapshot fingerprint in Node's canonical format (I7).
  - `inventory-ledger.ts`: gains the Phase 7 event names and `inventoryChainReport` (the verify report).
- **Routes:** `src/routes/ledger/`, `src/routes/adjustments/`, `src/routes/stock-takes/`, `src/routes/zakat/`, and the reconcile routes added to Phase 5's `src/routes/inventory/routes.ts`. They follow Phases 2–6: `preValidation` auth hooks, Zod schemas with Pydantic-shaped 422s, one transaction per write, and the house lock order.
- **Every lock is taken first, then checked (G4):** the business row `FOR NO KEY UPDATE` (stock take, then the lot, coin/bar type or product), then the inventory-ledger head through `appendInventoryEvent`, then, for a lot loss with auto-posting on, Phase 6's GL lock inside `postAdjustment`.
- **Contract:** Python's answers are recorded as phase-07 against `jewelry_ref` (seed-catalog plus a new seed-stock file) and replayed against Node. The recorder learns to capture a generated id from one response and put it in a later path, so whole stock-take flows are recorded from creation.
- Choices made for scalability rather than copied from Python are marked **[SCALE]**.

**Tech Stack:** Fastify 5.12.8, TypeScript 6 strict ESM with `.js` import suffixes, Zod 4.6.7, Drizzle 0.45.4 / drizzle-kit 0.31.11 on Postgres 17, decimal.js 10.6.0 (through `src/core/money.ts`), Vitest 5.1.2, StrykerJS 10.1.1. **No new dependencies.** Every Drizzle call this plan pins is already used in the code (`.for('no key update')`, `onConflictDoNothing({ target }).returning()`, `sql` templates). Context7 is checked before any other library API.

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 7, §§5–8, §10 (race tests on real Postgres), §11 and §11a.
- `backend-new/docs/feature-guide.md`: "Phase 7 — Stock movements and zakat".
- `backend-new/docs/audit-2026-11-29.md`: I1, I2 (adjustment half), I5, I6, I7. Also I4 (the adjustment schema), D2 (verify by links), P10 (each place keeps its rounding), G9 (the Beirut day of a lot-loss entry).
- Python reference (read-only), in `jewelry_backend/`:
  - API: `app/api/ledger.py`, `adjustments.py`, `stock_takes.py`, `inventory.py` (the two reconcile routes), `zakat.py`
  - Core: `app/core/zakat.py`, `stock_take.py`, `inventory.py` (`consume_from_lot`, for I1), `ledger.py` (event names), `notify.py`, `gold_api.py` (`get_current_gold_rate`), `gl_postings.py` (`post_adjustment`), `audit_chain.py` (`verify_chain`)
  - Schemas: `app/schemas/ledger.py`, `adjustment.py`, `stock_take.py`, `zakat.py`
  - Tests ported below: `test_stock_take_flow`, `test_stock_take_ref_type_mapping`, `test_inventory_reconcile_units`, `test_inventory_reconcile_alert`, `test_zakat_compute`, `test_zakat_filters`, `test_product_quantity` (its zakat cases), `test_audit_chain_multi_write`
- Frontend callers, in `jewelry_frontend/src/` (branch `node-backend`):
  - `app/admin/ledger/page.tsx` (ledger browser and the supplier reconcile panel)
  - `app/admin/inventory/reconcile/page.tsx` (unit reconcile)
  - `app/admin/inventory/lots/page.tsx` (lot adjust dialog), `components/admin/UnitCatalog.tsx` (coin and bar adjust dialog)
  - `app/admin/stock-take/page.tsx`, `app/admin/stock-take/[id]/page.tsx`
  - `app/admin/zakat/page.tsx`, `types/zakat.ts`, `types/stock-take.ts`, `types/api.ts` (`ManualAdjustment`, `LedgerEntry`)

**Prerequisite:** Phases 4 and 5 are merged into `main` of `backend-new` (merge order 4 → 5 → 6 → 7). Branch `feat/phase-7-stock-zakat` is cut from that `main`. Phase 6 need not be merged (Adjustment 1).

---

## Adjustments for parallel phases

These override the tasks below where they differ.

1. **Order of work (Phase 6 dependency).** Phase 7 may start in its own worktree `backend-new-phase-7` before Phase 6 merges. Task 4 (the lot-loss posting) calls Phase 6's `postAdjustment`, which does not exist yet. Every other task runs on `main` after Phase 5's merge. Task 4 waits until the controller has rebased this branch onto the Phase 6 branch, after Phase 6's posting functions (its Task 8) are committed and reviewed. The controller sequences this. An implementer that finds a Phase 6 posting name missing reports NEEDS_CONTEXT instead of inventing it. The small Phase 6 helpers in the table below follow the shared-name rule instead.
2. **Migration numbers.** Phase 4 generated 0005–0006, Phase 5 0007–0008, and Phase 6 generates one (`gl_entries_occurred_at`). Phase 7's one migration, `stock_take_count_time`, is generated by drizzle-kit after Phase 6's. Its number is whatever drizzle-kit assigns: never hard-code it, never hand-merge `drizzle/meta/_journal.json`. On a journal conflict during a rebase, drop Phase 7's SQL, snapshot and journal entry, rebase, and run `npx drizzle-kit generate --name stock_take_count_time` again.
3. **Files Phase 6 also edits:** `src/core/inventory-ledger.ts` (`INVENTORY_EVENT`), `src/core/chain.ts` and `auth-audit.ts` (`chainReport`), `src/core/fields.ts`, `src/routes/query.ts`, `src/app.ts`, `test/helpers/contract.ts`. A rebase conflict there is a union: keep both sides.
4. **Shared fields** (`src/core/fields.ts`): every free-text input and every string path or query parameter uses `textField`, or a NUL becomes a Postgres 22021 500. Text that lands in a btree index uses `shortTextField`.
5. **Locks** (Phase 3 Ruling 8): a row referenced by FKs from rows appended in the same request is locked `FOR NO KEY UPDATE`, never `FOR UPDATE`. Lock order is the business row first, then the chain head. Phase 7 has no hard delete, so it takes no `FOR UPDATE` lock at all.
6. **Routes:** `prefixTrailingSlash: 'no-slash'` on every `/` route, with a trailing-slash → 404 test.
7. **Contract registers:** a narrow `planned` list plus a `NOT_IN_THE_RECORDING` register whose `pinnedBy` tests exist. The recording runs the Python reference on port 8000 against `jewelry_ref` only. The controller serialises it with Phase 6's recording (one reference at a time).
8. **Frontend:** Task 9 edits `jewelry_frontend` on the shared `node-backend` branch. The controller serialises frontend edits with other phases.
9. **Leaner close-out:** Task 11 is the lean close-out. Small review fixes may be made by the controller directly.
10. **CPU:** while another phase's mutation run is going, run only single test files. The first full `npm test` waits until it ends.
11. **The Phase 5 carry** ("stock_take_lines soft reference not guarded on hard delete") cannot happen: `stock_take_lines.ref_type` is the enum `COIN_STOCK | OUNCE_STOCK`, so a line never points at a product, and coin and bar types have no hard delete (Phase 5: soft delete only). Task 5 pins both facts with a test. If a later phase adds a hard delete of coin or bar types, its guard must add `EXISTS (SELECT 1 FROM stock_take_lines WHERE ref_type = … AND ref_id = $1)`.

## Shared names with Phases 4, 5 and 6 (planned or built)

Rule for names Phase 6 plans but has not built: **if the name is on `main` (or on the Phase 6 branch after the rebase) when the task starts, use it. Otherwise add it in the same file with exactly the planned signature and wording**, so whichever phase merges second gets a no-op or a trivial union. Phase 6's posting functions are the exception: they wait (Adjustment 1).

| Name | File | Status | Used here for |
|---|---|---|---|
| `chainReport(rows: ChainRow[], head: ChainHead): ChainReport`, `type ChainReport`, `type FirstBreak` (moved from `auth-audit.ts`) | `src/core/chain.ts` | built in Phase 6 Task 1 (8513dc7, f64af02) | `GET /api/ledger/verify` |
| `parseIsoDate(raw): string \| Wording`, `dateField` | `src/core/fields.ts` | built in Phase 6 Task 1 (8513dc7, f64af02) | zakat `assessment_date` |
| `queryDate` (required; `.optional()` here) | `src/routes/query.ts` | built in Phase 6 Task 1 (8513dc7, f64af02) | zakat `from_date`, `to_date` |
| `countQueries<T>(fn): Promise<{ result: T; queries: number }>` | `test/helpers/gl.ts` | planned in Phase 6 Task 3, not built | the one-statement [SCALE] tests |
| `postAdjustment(tx, d: AdjustmentDoc, actorId): Promise<PostedEntry \| null>`, `type AdjustmentDoc = { id: string; occurredAt: string; karat: Karat \| null; grams: string \| null; costUsd: string }`, `PostedEntry` | `src/core/gl-postings.ts` | planned in Phase 6 Task 8, not built: **waits** | Task 4 |
| `fixedHalfEven(x, scale)`, `beirutDate(at)`, `INVENTORY_EVENT.GL_ENTRY_POSTED`, `accountingHarness`, `systemAccountId` | `money.ts`, `beirut.ts`, `inventory-ledger.ts`, `test/helpers/gl.ts` | planned in Phase 6 Tasks 1–3: **wait with Task 4** | Task 4 and its tests |
| `INVENTORY_EVENT`, `appendInventoryEvent`, `verifyInventoryChain` | `src/core/inventory-ledger.ts` | built (Phases 3, 5) | every write; chain checks |
| `textField`, `shortTextField`, `minChars`, `maxChars`, `decimalString`, `intField`, `INT4_MAX`, `instantField`, `dropNull`/`keep`/`clear` | `src/core/fields.ts` | built (Phases 3–5) | every schema |
| `queryInt`, `queryBool`, `queryDatetime`, `pageOffset`, `readSnapshot` | `src/routes/query.ts` | built (Phase 5) | lists, alerts, snapshots |
| `KARATS`, `KARAT_PURITY`, `Karat` | `src/core/karat.ts` | built (Phases 4–5) | zakat purity |
| `readRateRow`, `currentRate`, `CurrentRate`, `Config['gold']` | `src/core/gold-rate.ts` | built (Phase 4) | zakat rate |
| `createNotifier`, `Notify` | `src/core/notify.ts` | built (Phase 4) | reconcile alerts |
| `getSettings`, `pydanticJson`, `pydanticJsonOrNull`, `HttpError`, `pydanticParams`, `newId` | core | built | |
| `runSqlFile(url, path)`, `node422`, `nullInputs`, `noContentType`, `seedReferenceUsers`, `replayRecording`, `PlannedDifferences` | `test/helpers/contract.ts` | built (Phases 2–5) | the phase-07 replay |
| `harness`, `addUser`, `adminCookie`, `cashierCookie`, `ledgerRows`, `seedRate`, `seedSystemAccounts`; `addProduct`, `addUnitType`, `addLot`, `addReference` | `test/helpers/app.ts`, `test/helpers/catalog.ts` | built (Phases 2–5) | every integration test |

Phase 6's plan adds `runSql(db, path)` to `test/helpers/contract.ts`. Phase 5 already built `runSqlFile(url, path)` for the same job. Phase 7 uses `runSqlFile` (open point C4).

---

## Change list (read this first)

**backend-new**, branch `feat/phase-7-stock-zakat`, cut from `main` after Phase 5's squash merge; rebased onto the Phase 6 branch for Task 4, then onto `main` after Phase 6 merges:

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-03-node-phase-7-stock-zakat.md` | new | A copy of this plan |
| `src/core/inventory-ledger.ts` | changed | `INVENTORY_EVENT` gains 10 names (`MANUAL_ADJUSTMENT`, `COIN_STOCK_ADJUSTED`, `OUNCE_STOCK_ADJUSTED`, `PRODUCT_STOCK_ADJUSTED`, the five `STOCK_TAKE_*`, `ZAKAT_SNAPSHOT_CREATED`). `inventoryChainReport(db)`, sharing the row mapping with `verifyInventoryChain` |
| `src/core/chain.ts`, `src/core/auth-audit.ts` | changed if absent | `chainReport`, `ChainReport`, `FirstBreak` (shared-name rule) |
| `src/core/fields.ts` | changed | `parseChoice` (Python's plain `Invalid … '…'` 422s). `dateField` is reused as built by Phase 6 Task 1 (it already refuses year 0 with Pydantic's wording; see C6) |
| `src/routes/query.ts` | changed if absent | `queryDate` (shared-name rule) |
| `src/core/adjustments.ts` | new | `adjustLot`, `adjustUnitStock`, `adjustProductStock` (I2), `wholeDelta`, `productStatusAfter`, `adjustmentOut`; the lot-loss posting (Task 4) |
| `src/core/stock-take.ts` | new | `toAdjustmentTarget`, `unitQty`, `lockTake`, `submitTake`, `closeIfResolved`, `takeOut`, `lineOut` |
| `src/core/reconcile.ts` | new | `unitDrifts` (I5, one statement), `supplierDrifts` (one statement), `unitDriftAlert`, `supplierDriftAlert` |
| `src/core/zakat.ts` | new | `holdingRows` (one statement), `zakatHoldings`, `zakatSummary`, `breakdownJson`, `zakatHashFields`, `zakatHash` (I7), `ZAKAT_NO_RATE_DETAIL` |
| `src/routes/ledger/routes.ts` | new | `GET /api/ledger`, `GET /api/ledger/verify` |
| `src/routes/adjustments/schemas.ts`, `routes.ts` | new | `POST /api/adjustments` (201), `GET /api/adjustments` |
| `src/routes/stock-takes/schemas.ts`, `routes.ts` | new | The 9 stock-take routes |
| `src/routes/inventory/routes.ts` | changed | `GET /reconcile`, `GET /reconcile-units`; the plugin takes `notify` |
| `src/routes/zakat/schemas.ts`, `routes.ts` | new | `GET /api/zakat`, `POST`/`GET /snapshots`, `GET /snapshots/:id` |
| `src/app.ts` | changed | Registers ledger, adjustments, stock-takes and zakat; passes `notify` to `inventoryRoutes` and `gold` to `zakatRoutes` |
| `src/db/schema.ts` | changed | `stock_take_lines.expected_qty_at_count integer` (nullable) for I6 (open point 4) |
| the next generated migration, named `stock_take_count_time`, and `drizzle/meta/*` | new (generated) | That column |
| `tools/record/contract-types.ts`, `tools/record/record.ts` | changed | `ContractRequest.capture`, `fillPath`, `captureVars`: a generated id from one response fills a later path, on both sides (open point 8) |
| `tools/ref/seed-stock.sql` | new | Guarded DO block: two coin/bar types with sales history (I5), suppliers with purchases, a payment and balances (one drift, one orphan) |
| `tools/ref/README.md` | changed | Phase 07: run `seed-catalog.sql`, then `seed-stock.sql`, after the reset |
| `test/helpers/contract.ts` | changed | The replay fills paths and captures ids (`fillPath`, `captureVars`) |
| `test/helpers/app.ts` | changed | `waitForLockWaiters(db, n)`; `holdRowLock(url, table, id)` (an open transaction holding `FOR UPDATE`) |
| `test/helpers/stock.ts` | new | `addOrderLine`, `addPurchaseItem`, `addBuyback`, `addSupplier`, `addPurchase`, `addSupplierPayment`, `addSupplierBalance`, `addTakeLine` (direct insert) |
| `test/unit/core/adjustments.test.ts`, `stock-take.test.ts`, `reconcile.test.ts`, `zakat.test.ts` | new | Pure logic, including the ports of `test_zakat_compute`, `test_stock_take_ref_type_mapping`, `test_inventory_reconcile_alert` |
| `test/unit/core/fields.test.ts`, `test/unit/routes/query.test.ts` | changed | `parseChoice`; the date helpers if added here |
| `test/integration/core/inventory-ledger.test.ts`, `reconcile.test.ts`, `zakat.test.ts` | new / changed | The SQL statements, filters and query counts |
| `test/integration/routes/ledger.test.ts`, `adjustments.test.ts`, `adjustments-gl.test.ts`, `stock-takes.test.ts`, `inventory-reconcile.test.ts`, `zakat.test.ts` | new | Every route, every fix, the side effects, the races |
| `test/integration/db/stock-scale.test.ts` | new | EXPLAIN: the ledger page uses `ix_inventory_ledger_occurred_at` |
| `test/tools/record.test.ts` | changed | Capture and path filling |
| `test/contract/phase-07/requests.json`, `recording.json`, `stock.contract.test.ts` | new | The recording and its replay |
| `reports/phase-07.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend**, on branch `node-backend` (open points 2 and 3):

| File | New / changed | What goes in it |
|---|---|---|
| `src/components/admin/UnitCatalog.tsx` | changed | `StockAdjustDialog` is exported and takes `row: { id; code; on_hand_qty }` and `adjustmentTarget: "COIN_STOCK" \| "OUNCE_STOCK" \| "PRODUCT"` |
| `src/app/admin/products/page.tsx` | changed | An "Adjust stock" button per product row opens that dialog with `PRODUCT` and refreshes the list after a save |
| `src/app/admin/products/page.test.tsx` | changed | Two tests that pin it |
| `src/app/admin/ledger/page.tsx` | changed | `EVENT_PRESETS` gains `PRODUCT_STOCK_ADJUSTED` |

No new i18n strings: the dialog's labels already live in `t.unitCatalog`.

**Not changed, and why:**
- **No GL posting for coin, bar or product adjustments, or for lot gains** (open point 6). Python posts only a lot loss.
- **No shared "take grams from a lot" helper yet** (open point 5). Phase 7's only lot consumer is the adjustment; melts (Phase 8) and gold payments (Phase 11) add the helper and its race test with their first caller.
- **No product reconcile** (open point 7). Python reconciles coins and bars only.
- **No new index.** The ledger page uses the existing `ix_inventory_ledger_occurred_at` (stamps are unique and increasing per chain, [SCALE] 1). Manual adjustments, stock takes and zakat snapshots are tens to hundreds of rows a year; their existing indexes cover the filters.
- **Zakat stays gross**, as Python's documented switchpoint says: supplier gold debts are not subtracted.
- **No `pgError` mapping.** The one duplicate (a stock-take line) is caught by `ON CONFLICT … DO NOTHING RETURNING`.
- **No Python-format fingerprint check for zakat snapshots.** Node starts on an emptied database (design §11), so every snapshot it reads was written by Node (open point C3).
- **`GET /api/inventory/alerts` is unchanged** (Phase 5).

## Scalability decisions [SCALE]

Each decision is justified here once. The tasks refer back to it by number.

1. **Ledger page in two indexed queries.** `count(*)` and the page run in one `readSnapshot`. The page is `ORDER BY occurred_at DESC LIMIT/OFFSET`, a backward scan of `ix_inventory_ledger_occurred_at`. `appendChainRow` stamps each row strictly after the previous one, so `occurred_at` is unique and needs no tie-break column. The `event_type` and `(ref_type, ref_id)` filters use their existing indexes. `// shortcut: OFFSET paging; switch to keyset if the ledger passes ~1M rows`.
2. **Verify in two queries** (rows, then the head) in one repeatable-read snapshot, walked by links (D2, G6). This is the pattern of Phase 3's `verifyInventoryChain`, which keeps its shortcut comment.
3. **Unit reconcile in one statement.** Python runs 4 queries per coin or bar type. Node runs one statement: each history source is grouped by type and joined to the type tables (Task 7). `HAVING stored <> computed` returns only drifts.
4. **Supplier reconcile in one statement.** Python loads every purchase and payment into memory. Node sums them in SQL, with `json_each_text` for the per-karat gold dues, full-joined to `supplier_balances`.
5. **Zakat holdings in one statement.** Python runs 4 row loads. Node runs one `UNION ALL` of four grouped sums. Postgres `numeric` sums `weight × qty` exactly, and one statement sees one consistent state, so a sale between Python's four reads cannot skew a snapshot.
6. **Stock-take list in two queries.** A count, then the page joined to its lines with `count(*) FILTER (…)` per summary field. Python loads every line of every take on the page.
7. **Submit in one statement.** One `UPDATE stock_take_lines … FROM (…) RETURNING` freezes every line's expected quantity and variance. Python reads each target separately. The close check is one `count(*) FILTER` query.
8. **Writes never re-read.** Adjustments, lines, takes and snapshots answer from the `RETURNING` row. Python refreshes after commit.

## Global Constraints

Everything in the Global Constraints of the Phase 1–6 plans still holds. Verified against the Phase 5 worktree (HEAD fdb64c8):
- **Stack:** as in the header. Money and grams use `Dec`. Numerics and timestamps stay strings (`client.ts` parsers).
- **Layout:** `src/` code only, `test/` tests only, `tools/` tooling.
- **Code rules:** complexity ≤ 10 per function, no explicit `any`, one transaction per request, `newId()` for every id, `updated_at = now()` on every update of a row that has it.
- **Nothing new is installed.**
- **Owner's pipeline (design §8 and §11, overrides TDD order):** inside each task, write the code, then the tests, then run them, then commit. Every task still ends with its own tests (open point C1). The close-out is Task 11:
  1. one combined whole-branch review (code + `security-audit` + ponytail, opus)
  2. one fix wave
  3. ONE incremental mutation run, after seeding `reports/mutation/stryker-incremental.json` from the main checkout
  4. the metrics gate: `src/core` 95/90/85, everything else 85/80/70, complexity ≤ 10, 0 tsc, ESLint or `any` errors
  5. a ZAP baseline against the local app
  6. a `playwright-cli` click-through on a throwaway database
  7. squash merge and push
  8. `graphify --update`
- **Migrations:** one, generated (Adjustment 2).
- **Fields:**
  - `textField` on every free-text field, string path parameter and string query parameter: `notes`, `target_type`, `reason` (adjustment), `reason` (reject), `ref_type`, `event_type`, the ledger `ref_type`/`ref_id`, `status`, `target_id` (query), and the path ids `:takeId`, `:lineId`, `:id`.
  - `shortTextField` (255 code points) on btree-indexed text that is inserted: the adjustment body's `target_id` (`ix_manual_adjustments_target`) and the line body's `ref_id` (`uq_stock_take_lines_unique_per_take`).
  - `intField({ ge: 0, le: INT4_MAX })` for `counted_qty`: strict JSON integers, and `-0` becomes 0.
  - `delta`: `decimalString({ precision: 12, scale: 3 })`, the `manual_adjustments.delta` column. It is signed by design, so a minus sign is allowed. A zero, including `-0` and `-0.000`, answers "delta must be non-zero", as Python.
  - Instants: `queryDatetime` (bounded to 0001-01-02..9999-12-30). Dates: `dateField`, `queryDate`.
- **Rounding (P10 kept per place):**
  - Zakat: every figure **half-up** (Python's `ROUND_HALF_UP`), at the place Python rounds.
  - Lot-loss cost: **half-even** to 0.01 (Python's default `quantize` in `post_adjustment`), through `fixedHalfEven`.
  - Reconcile: sums are exact; drift amounts print at the balance column's scale (3).
- **Locks:**
  - Lots, products, coin and bar types, and stock takes are all referenced by FKs, so each is locked `FOR NO KEY UPDATE`.
  - Order: the stock take, then the lot, coin/bar type or product, then the inventory head (`appendInventoryEvent`), then the GL heads (Phase 6, lot loss only).
  - Approve and reject update the stock-take line after the inventory head. Lines are reachable only under the take lock, so this cannot deadlock (Python's order).
  - G4: lock first, then check, then 409 or 422. That includes the line add, edit and delete, which Python ran without a lock.
- **Auth:** every Phase 7 route is `requireAdmin` (Python's `require_admin`). The texts are Phase 2's: 401 "Not authenticated", 403 "Admin access required".
- **Routes:** `prefixTrailingSlash: 'no-slash'` on `/api/ledger`, `/api/adjustments`, `/api/stock-takes` and `/api/zakat`, each with a trailing-slash → 404 test. A path parameter over 100 characters gets Fastify's 414 (inherited register).
- **Contract:**
  - Record only against the local `jewelry_ref`: `tools/ref/run-ref.sh`, then `reset-ref.sql`, `seed-catalog.sql` and `seed-stock.sql`. Never Neon, never read any `.env`.
  - `seed-stock.sql` is one DO block that refuses any database but `jewelry_ref` or `jewelry_test_%`.
  - Replay against Node, with a narrow planned list and a `NOT_IN_THE_RECORDING` register whose `pinnedBy` files exist and pin the claim.
  - Recordings carry no token (`grep -c eyJ` = 0).
  - Steps where Python and Node change state differently come last (section H).
- **Dates (G9):** the only date Phase 7 derives from an instant is a lot-loss entry's date: `beirutDate(adjustment.occurred_at)`, inside Phase 6's `postAdjustment`.
- **Tests must be able to fail:**
  - No test starts from the state it asserts.
  - **Races really race.** A test transaction holds the target row (`holdRowLock`). Both requests are fired, `waitForLockWaiters(db, 2)` sees both waiting, then the holder commits. The assertions are exact counts, the final amount, and an intact chain.
  - A lock-mode test runs an FK insert from another connection under `SET lock_timeout = '1s'` while the row is held; `FOR UPDATE` would time out.

### Contract with the frontend (copied from Python)

- **Key sets and order:**
  - `LedgerEntryOut`: `id, event_type, actor_user_id, occurred_at, ref_type, ref_id, payload, created_at`. The list is `{items, total, page, page_size}`, newest `occurred_at` first.
  - Ledger verify: Phase 2's report, `{status: 'intact'|'empty'|'broken', total_rows, first_break, head_row_count, head_latest_hash, computed_latest_hash, head_matches}`.
  - `AdjustmentOut`: `id, target_type, target_id, delta, reason, notes, occurred_at, actor_user_id, created_at`. `delta` is a string at scale 3 (`"-2.500"`). **The list is a plain JSON array**, newest first.
  - `StockTakeLineOut`: `id, stock_take_id, ref_type, ref_id, counted_qty, expected_qty_at_submit, variance, resolution, rejection_reason, adjustment_id, resolved_at, resolved_by_user_id, created_at`. The new `expected_qty_at_count` column is not in the output.
  - `StockTakeOut`: `id, started_at, started_by_user_id, submitted_at, closed_at, status, notes, lines` (lines by `created_at`, then `id`).
  - `StockTakeListItem`: `id, started_at, started_by_user_id, submitted_at, closed_at, status, notes, line_count, variance_line_count, approved_count, rejected_count`. The list is `{items, total, page, page_size}`, newest `started_at` first.
  - Supplier reconcile: `{supplier_balance_drifts: [{supplier_id, unit, karat, stored, computed, drift, supplier_name}], drift_count, discord_alerted}`. `karat` is `null` for `""`. The amounts are strings.
  - Unit reconcile: `{unit_drifts: [{kind: 'COIN'|'OUNCE', id, code, name_en, stored, computed, drift}], drift_count, discord_alerted}`. The amounts are integers; `drift = stored − computed`.
  - `ZakatSummaryOut`: `{holdings: {by_karat: [{karat, grams_by_source: {products, coins, ounces, lots}, total_weight_grams, au_grams}], total_au_grams}, gold_rate_24k, gold_rate_source, gold_rate_is_stale, gold_rate_fetched_at, nisab_grams, meets_nisab, total_au_value_usd, zakat_au_grams, zakat_value_usd}`.
    - `by_karat` always holds all four karats, in the order K18, K21, K22, K24.
  - `ZakatSnapshotOut`: `id, taken_at, assessment_date, taken_by_user_id, notes, gold_rate_24k_usd_per_gram, gold_rate_source, nisab_grams_used, total_au_grams, total_au_value_usd, zakat_au_grams, zakat_value_usd, meets_nisab, breakdown_by_karat, integrity_hash, integrity_ok`.
    - `breakdown_by_karat` is `{K18: {products, coins, ounces, lots, total_weight_grams, au_grams}, …}`, strings at scale 3.
    - **The snapshot list is `{items, total}`**, with no page fields, newest `taken_at` first.
- **Values:** decimals are strings at their column's scale (grams 3, USD 2, rate 2). Timestamps go through `pydanticJson`. Dates are `YYYY-MM-DD`.
- **Statuses:** 201 for `POST /adjustments`, `POST /stock-takes`, `POST /stock-takes/{id}/lines` and `POST /zakat/snapshots`. 204 (no body) for the line delete. 200 for everything else.
- **Query defaults and limits:**
  - `/ledger`: `page ≥ 1`, `page_size` 1–200 (default 50); `event_type`, `ref_type`, `ref_id` exact, `''` means no filter; `since`/`until` inclusive.
  - `/adjustments`: `target_type`, `target_id`, `page`, `page_size` 1–200 (default 50).
  - `/stock-takes`: `status`, `page`, `page_size` 1–200 (default 50).
  - `/zakat/snapshots`: `page`, `page_size` 1–200 (default 50), `from_date`/`to_date` inclusive on `assessment_date`.
  - The reconcile routes: `alert` (Pydantic's lax booleans, default false).
- **Messages, copied character for character** (plain-string details):
  - Adjustments, all 422 unless noted:
    - `Invalid target_type '{v}'`, `Invalid reason '{v}'`, `delta must be non-zero`
    - `delta must be an integer for COIN_STOCK / OUNCE_STOCK adjustments`
    - `Adjustment would push lot remaining below zero: current {remaining}, delta {delta}`
    - `Adjustment would push on_hand_qty below zero: current {qty}, delta {delta}`
    - 404: `Lot {id} not found`, `coin_type {id} not found`, `ounce_type {id} not found`, `Product {id} not found`
  - Stock-take:
    - 404: `Stock-take {id} not found`, `Line {id} not found`, `{REF_TYPE} {id} not found at submit time` (Python uses this text when a line is added, too)
    - 409: `Cannot add lines to stock-take in status {S}`, `Cannot edit lines on stock-take in status {S}`, `Cannot delete lines on stock-take in status {S}`, `Cannot submit stock-take in status {S}`, `Cannot approve lines on stock-take in status {S}`, `Cannot reject lines on stock-take in status {S}`
    - 409: `A line for ({ref_type}, {ref_id}) already exists in this stock-take.`, `Line is already {R}; cannot approve.`, `Line is already {R}; cannot reject.`, `Line has no variance to approve (should have been NO_VARIANCE).`
    - 422: `Cannot submit a stock-take with zero lines`, `Invalid ref_type '{v}'; expected COIN_STOCK or OUNCE_STOCK`, `Invalid status '{v}'`
    - Python prints `{v!r}`; Node quotes with single quotes. `// shortcut: Python's repr switches to double quotes when the value holds a single quote; not copied`
  - Zakat: 404 `Snapshot not found`; 503 `No gold rate available — run the poller or seed a rate` (an em dash; Python's text, not Phase 4's `NO_RATE_DETAIL`; the zakat screen looks for "rate" in either).
- **Discord texts** (`alert=true` with drifts; the first 10 rows):
  - `⚠️ Supplier-balance drift detected ({n} row(s)).` then per row `  • {supplier_name} ({unit}[ {karat}]): stored={stored}, expected={computed}, drift={drift}`
  - `⚠️ Coin/ounce stock drift detected ({n} row(s)).` then per row `  • {kind} {code} ({name_en}): stored={stored}, expected={computed}, drift={±drift}` (a plus sign on a positive drift)
  - `discord_alerted` is `alert && drifts.length > 0`. Python's `send_discord_alert` swallows every failure, and Node's `notify.alert` never throws, so a blank webhook also reads `true`, as in Python.

### Side effects (Python's, with Node's clean payloads per design §7)

Every adjustment also inserts one `manual_adjustments` row. Decimals in payloads are strings at column scale.

| Action | `inventory_ledger` row | ref | Payload |
|---|---|---|---|
| Lot adjustment | `MANUAL_ADJUSTMENT` | `gold_lot` / id | `{adjustment_id, delta_grams, reason, notes, remaining_before, remaining_after, is_depleted_after}` |
| Lot loss, auto-post on | then `GL_ENTRY_POSTED` (Phase 6) | `gl_journal_entry` / id | Phase 6's |
| Coin or bar adjustment | `COIN_STOCK_ADJUSTED` / `OUNCE_STOCK_ADJUSTED` | `coin_type` / `ounce_type` | `{adjustment_id, delta_qty, reason, notes, qty_before, qty_after}`, plus `stock_take_line_id` from an approval |
| Product adjustment (I2) | `PRODUCT_STOCK_ADJUSTED` (open point 2) | `product` / id | `{adjustment_id, product_code, delta_qty, reason, notes, qty_before, qty_after, status_before, status_after}` |
| Stock take created | `STOCK_TAKE_STARTED` | `stock_take` / id | `{notes}` |
| Submitted | `STOCK_TAKE_SUBMITTED` | `stock_take` / id | `{line_count, variance_count, total_variance_abs}` |
| Line approved | the unit's `…_STOCK_ADJUSTED`, then `STOCK_TAKE_LINE_APPROVED` | `stock_take_line` / id | `{stock_take_id, ref_type, ref_id, counted_qty, expected_qty, variance, adjustment_id}` |
| Line rejected | `STOCK_TAKE_LINE_REJECTED` | `stock_take_line` / id | `{stock_take_id, ref_type, ref_id, counted_qty, expected_qty, variance, reason}` |
| Last pending line resolved (by submit, approve or reject) | then `STOCK_TAKE_CLOSED`, exactly once | `stock_take` / id | `{approved_count, rejected_count, no_variance_count}` |
| Zakat snapshot | `ZAKAT_SNAPSHOT_CREATED` | `zakat_snapshot` / id | `{assessment_date, total_au_grams, zakat_au_grams, zakat_value_usd, gold_rate_24k, gold_rate_source, integrity_hash}` |

Line add, edit and delete, both reconciles, live zakat and every list write no row, as in Python.

### Planned differences from Python

Each one is recorded or tested, naming its finding.
- **I2 (adjustment half):**
  - A product adjustment takes any non-zero whole number. It changes `on_hand_qty` under the row lock, refuses a result below 0 with the coin text, and sets `SOLD` at 0 and `AVAILABLE` above 0. A `MELTED` product answers 409 `Cannot adjust {code}: it was melted.` (open point 1).
  - Python: only ±1, which flipped the status between `AVAILABLE` and `INACTIVE` and hid the whole item.
  - The row is `PRODUCT_STOCK_ADJUSTED` with quantities, not `PRODUCT_STATUS_CHANGED` (open point 2).
  - A fractional delta answers `delta must be an integer for PRODUCT adjustments`.
- **I1:** each adjustment re-reads the row under its lock, so two staff on one lot, coin type or product never both pass the check. Node has no ORM identity map, so this holds by construction; race tests pin it. Nothing differs on a sequential run.
- **I5:** the unit reconcile subtracts `quantity − refunded_qty` for every order that is not `VOIDED`. Python subtracted the whole quantity of `COMPLETED` and `REFUNDED` orders and skipped `PARTIALLY_REFUNDED` ones, so every item refund showed a false drift.
- **I6:**
  - When a line is added or its count edited, Node notes the system quantity at that moment in `expected_qty_at_count` (open point 4).
  - Submit freezes `expected_qty_at_submit` from that number, so a sale between counting and submitting no longer shows as a false surplus. A line with no count-time number (a row older than the migration) falls back to Python's submit-time read.
  - Approval still applies the frozen variance to today's quantity, as Python does.
- **I7:**
  - The snapshot fingerprint is `sha256(canonicalJson(fields))` (design §7) over the stored, column-scale values, computed from the same object that is inserted. Read and write always agree, so `integrity_ok` is `true` for a rate ending in 0. Python: `false` for about 1 in 10 snapshots.
  - `gold_rate_24k` in the live summary and in the ledger payload prints at 2 places (`"100.00"`). Python printed its float text (`"100.0"`).
  - `integrity_hash` values differ in format from Python's; the replay masks them.
- **I4 (adjustment half):**
  - `delta` with more than 3 decimals or more than 9 whole digits answers 422. Python rounded the decimals into the column or answered 500.
  - A result past the column answers 422: `Adjustment would push lot remaining above 9999999.999: current {c}, delta {d}` and `Adjustment would push on_hand_qty above 2147483647: current {c}, delta {d}`. Python answered 500.
  - The `delta` inside the lot's below-zero text prints at 3 places (`-500.000`). Python echoed the input's own digits (`-500`). The unit texts print whole numbers in both.
- **G9:** a lot-loss entry is dated by the Beirut day of the adjustment. Python used the server's `date.today()`.
- **Strict input:**
  - `counted_qty` takes only a JSON integer. Python accepted `"5"`.
  - A NUL in any text, path or query answers 422. Python answered 500.
  - A `target_id` or line `ref_id` over 255 characters answers 422. Python answered 404.
  - A ledger `since`/`until` before 0001-01-02 or after 9999-12-30 answers 422 (Phase 5's bounded instants).
- **Python 500s become 4xx:** a delta past the column (above); an `assessment_date` in year 0 (422, open point C6).
- **Stable order:**
  - Supplier drifts are sorted by `(supplier_id, unit, karat)`. Python's came out of a `set`, in random order.
  - Unit drifts are ordered by kind, then code. Adjustments, takes and snapshots add `id DESC` as a tie-break; lines add `id`.
- **Supplier drift amounts print at 3 places** (`"0.000"`). Python printed `str(Decimal)` of its sum (`"0"`, `"600.00"`).
- **Lines under the take lock:** a line add, edit or delete waits for the take's lock and judges its status afterwards. Python checked an unlocked read, so a line could join a take mid-submit and stay `PENDING` with no variance.
- **Inherited:** 422 redaction, a trailing slash → 404, a 204 with no content type, 414 for a path parameter over 100 characters, clean ledger payloads.

## Review Focus

1. **A sale between counting a shelf and submitting the stock-take (I6).** Staff count 10 Lira coins while the system says 10. A cashier sells one before the admin submits. Expect `expected_qty_at_submit` 10 and variance 0: no false surplus, and nothing to approve. Counted 12 at 10 with 3 sold afterwards gives +2, and approval leaves 9. Test in Task 6.
2. **Two staff adjusting the same stock at once (I1).** Two −8 g losses on a 10 g lot, two −3 on 5 coins, two −1 on the last ring. Expect one success and one 422 that names the true current amount. The lot never goes below 0, and exactly one `manual_adjustments` row and one ledger row exist per success. Tests in Tasks 2 and 3.
3. **A "−1 stolen" on a ring with 5 on the shelf (I2).** Expect 4 rings, still `AVAILABLE`, still found by the till, the alerts and zakat. The last one sold or lost sets `SOLD`. A +1 on a `SOLD` ring brings it back to the till. A melted item is refused. Tests in Task 3.
4. **A zakat snapshot at a rate ending in 0, and a hand-edited snapshot (I7).** At 2650.40 and at 100.00: `integrity_ok` is true on the create response and on every later read. A figure edited under the maintenance flag reads `false`. Tests in Task 8.
5. **Reconcile after item refunds and voids (I5).** One of three Lira coins refunded, a bar refunded in full, an order voided. Expect no drift. A hand-edited quantity shows a drift with the right sign. Tests in Task 7.

---

## Setup (controller, before Task 1)

> **Started early (owner said "Start", 2026-12-03):** the branch was cut from Phase 6's tip (e421e22: Phases 4, 5 and Phase 6 Tasks 1–2) instead of `main`, the same way Phase 6 sits on Phase 5. Phase 6's later commits are brought in by `git rebase --onto` before the tasks that need them; after Phases 4–6 merge, the branch is rebased onto `main`. Phase 6 Task 1's `dateField`, `queryDate`, `beirutDate`, `chainReport` and `requireAccounting` are already here.

- [ ] Cut `feat/phase-7-stock-zakat` from `main` (after Phase 5's squash merge) in a worktree `backend-new-phase-7`. Copy this file to `backend-new/docs/plans/`.
- [ ] Note which shared names (table above) are on `main` or on the Phase 6 branch. Each implementer is told which to add.
- [ ] Run `npm ci && npm run lint && npm run typecheck && npm test` (or single files, per the CPU rule). Expected: green.
- [ ] Commit with `git commit -m "docs: Phase 7 plan"`.

### Task 1: Ledger list and verify, Phase 7 event names, shared helpers

**Files:**
- Create: `src/routes/ledger/routes.ts`
- Modify:
  - `src/core/inventory-ledger.ts`, `src/core/fields.ts`, `src/app.ts`
  - `src/core/chain.ts`, `src/core/auth-audit.ts`, `src/routes/query.ts` (only if Phase 6's names are absent)
  - `test/helpers/app.ts`
- Test:
  - `test/integration/routes/ledger.test.ts`, `test/integration/db/stock-scale.test.ts` (new)
  - `test/integration/core/inventory-ledger.test.ts`, `test/unit/core/fields.test.ts`, `test/unit/routes/query.test.ts`

**Interfaces:**
- Consumes: `appendInventoryEvent`, `verifyByLinks`, `chainEnd`, `stampOrRaw`, `readSnapshot`, `queryInt`, `queryDatetime`, `pageOffset`, `pydanticJson`, `HttpError`.
- Produces:
  - `INVENTORY_EVENT.MANUAL_ADJUSTMENT | COIN_STOCK_ADJUSTED | OUNCE_STOCK_ADJUSTED | PRODUCT_STOCK_ADJUSTED | STOCK_TAKE_STARTED | STOCK_TAKE_SUBMITTED | STOCK_TAKE_LINE_APPROVED | STOCK_TAKE_LINE_REJECTED | STOCK_TAKE_CLOSED | ZAKAT_SNAPSHOT_CREATED`
  - `inventoryChainReport(db: Db): Promise<ChainReport>`
  - `parseChoice<T extends string>(values: readonly T[], raw: string, detail: string): T`: throws `HttpError(422, detail)` unless `raw` is exactly one of `values`
  - `chainReport`, `ChainReport`, `FirstBreak`, `dateField`, `parseIsoDate`, `queryDate` if absent (shared-name rule; Phase 6's signatures)
  - `ledgerRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/ledger`
  - Test helpers:
    - `holdRowLock(url: string, table: string, id: string): Promise<{ release(): Promise<void> }>`: its own `pg.Client`, `BEGIN`, `SELECT 1 FROM <table> WHERE id = $1 FOR UPDATE`; `release` commits and ends the client. `table` comes from a fixed union in the test code, never from input.
    - `waitForLockWaiters(db: Db, n: number, timeoutMs = 5000): Promise<void>`: polls `pg_stat_activity` (this database, `wait_event_type = 'Lock'`) until at least `n` sessions wait, else throws

- [ ] **Step 1: Write the code**
  - **`inventoryChainReport`:** one repeatable-read read-only transaction loads every row (by `id`) and the head row, maps rows exactly as `verifyInventoryChain` does (extract the shared `toChainRow`), then returns `chainReport(chain, head)`. A missing head throws (`run the seed`), as `verifyAuthAuditChain` does.
  - **`GET /`** (`requireAdmin`, `prefixTrailingSlash: 'no-slash'`):
    - Query `{ event_type: textField.default(''), ref_type: textField.default(''), ref_id: textField.default(''), since: queryDatetime, until: queryDatetime, page: queryInt(1, 1), page_size: queryInt(50, 1, 200) }`.
    - In `readSnapshot`: `count(*)` and the page under the same `WHERE`, `ORDER BY occurred_at DESC` ([SCALE] 1).
    - Reply `{items, total, page, page_size}`, each item in `LedgerEntryOut` order, `occurred_at` and `created_at` through `pydanticJson`.
  - **`GET /verify`** (`requireAdmin`): `inventoryChainReport(db)`.
  - Register `ledgerRoutes` at `/api/ledger` in `app.ts`.
- [ ] **Step 2: Write the tests**
  - **`ledger.test.ts`** (rows written with `appendInventoryEvent` in the test, never assumed):
    - Access: no session → 401 "Not authenticated"; cashier → 403 "Admin access required", for both routes.
    - `"newest first, LedgerEntryOut keys only, payload as stored"`
    - `"event_type, ref_type and ref_id filter exactly; '' means no filter"`
    - `"since and until are inclusive"`: rows at three stamps; `since` equal to the middle stamp returns two.
    - `"page 2 of size 2 holds the 3rd and 4th rows; total counts all matches"`
    - `"page_size 201 → 422 less_than_equal {le: 200}"`, `"since 'yesterday' → 422"`, `"since '0000-01-01' → 422"`
    - `"a NUL in ref_id → 422"`, `"/api/ledger/ → 404"`
  - **`inventory-ledger.test.ts`** (core):
    - `"empty → status 'empty', total_rows 0, head_matches true"`
    - `"three rows → intact, total_rows 3, first_break null"`
    - `"a payload edited under app.ledger_maintenance → broken, first_break.id names that row"`
    - `"a deleted middle row → broken link"`
    - `"verify makes the same number of queries for 3 rows and for 60"` (`countQueries`)
  - **`stock-scale.test.ts`:** with `SET LOCAL enable_seqscan = off`, EXPLAIN of the ledger page query shows `Index Scan Backward using ix_inventory_ledger_occurred_at`.
  - **`fields.test.ts`:** `"parseChoice: an exact value passes; 'lot' and 'LOT ' → HttpError 422 with the given detail"`. The date-helper cases, if they are added here (Phase 6's list, plus `'0000-06-01'` → 422).
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/ledger.test.ts test/integration/core/inventory-ledger.test.ts test/integration/db/stock-scale.test.ts test/unit/core/fields.test.ts test/integration/routes/auth-audit.test.ts`. Expected: all pass. The auth-audit file runs too, because `chainReport` may have moved.
- [ ] **Step 4: Commit:** `git commit -m "feat(ledger): /api/ledger list and verify by links, Phase 7 event names"`

### Task 2: Lot, coin and bar adjustments (I1, I4)

**Files:**
- Create: `src/core/adjustments.ts`, `src/routes/adjustments/schemas.ts`, `src/routes/adjustments/routes.ts`
- Modify: `src/app.ts`
- Test: `test/unit/core/adjustments.test.ts`, `test/integration/routes/adjustments.test.ts`

**Interfaces:**
- Consumes: `appendInventoryEvent`, `INVENTORY_EVENT`, `parseChoice`, `decimalString`, `shortTextField`, `textField`, `minChars`, `queryInt`, `pageOffset`, `INT4_MAX`, `Dec`, `toScale`, `pydanticJson`; enums `adjustmenttargetEnum`, `adjustmentreasonEnum`.
- Produces:
  - `type AdjustmentRow = typeof manualAdjustments.$inferSelect`
  - `type AdjustmentIn = { targetId: string; delta: string; reason: AdjustmentReason; notes: string; actorId: string }`. `delta` is a non-zero string at scale 3.
  - `adjustLot(tx: Tx, a: AdjustmentIn): Promise<{ adj: AdjustmentRow; lot: typeof goldLots.$inferSelect }>` (the lot as locked, before the change)
  - `adjustUnitStock(tx: Tx, target: 'COIN_STOCK' | 'OUNCE_STOCK', a: AdjustmentIn, extra?: Record<string, CanonicalValue>): Promise<AdjustmentRow>`. This is the only code that changes `coin_types.on_hand_qty` or `ounce_types.on_hand_qty` by hand; `extra` is merged into the ledger payload.
  - `wholeDelta(delta: string, label: string): number`: the delta as an integer, or 422 `delta must be an integer for {label} adjustments`
  - `adjustmentOut(row: AdjustmentRow): AdjustmentOut`
  - `LOT_GRAMS_MAX = '9999999.999'`
  - `adjustmentRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/adjustments`

- [ ] **Step 1: Write the code**
  - **Body** `adjustmentBody`, in Python's key order: `target_type: textField`, `target_id: shortTextField`, `delta: decimalString({ precision: 12, scale: 3 })`, `reason: textField`, `notes: textField.pipe(minChars(1))`. Unknown keys are dropped.
  - **`POST /`** (`requireAdmin`, `prefixTrailingSlash: 'no-slash'`), checks in Python's order:
    1. `parseChoice` on `target_type` → `Invalid target_type '{v}'`.
    2. `parseChoice` on `reason` → `Invalid reason '{v}'`.
    3. `delta` equals 0 → 422 `delta must be non-zero`.
    4. In one transaction, dispatch on the target. `PRODUCT` arrives in Task 3; until then it answers 422 `Adjustments for target 'PRODUCT' are not enabled yet.` (Python's text for an unsupported target).
    5. Reply 201 `adjustmentOut(adj)`, built from the `RETURNING` row ([SCALE] 8).
  - **`adjustLot`:**
    1. `SELECT … FROM gold_lots WHERE id = $1 FOR NO KEY UPDATE`, else 404 `Lot {id} not found`.
    2. `after = remaining + delta`. Below 0 → 422 below-zero text. Above `LOT_GRAMS_MAX` → 422 above text. Both print the current remaining and `delta` at scale 3.
    3. `UPDATE gold_lots SET weight_remaining_grams = after, is_depleted = (after <= 0), updated_at = now()`.
    4. Insert the `manual_adjustments` row (`id: newId()`, `RETURNING`).
    5. `MANUAL_ADJUSTMENT` with Python's payload keys; the decimals at scale 3.
  - **`adjustUnitStock`:**
    1. `wholeDelta(a.delta, 'COIN_STOCK / OUNCE_STOCK')`, before any lock (Python's order).
    2. The coin or bar type row `FOR NO KEY UPDATE`, else 404 `coin_type {id} not found` / `ounce_type {id} not found`.
    3. Below 0 → 422 below-zero text; above `INT4_MAX` → 422 above text.
    4. `UPDATE … SET on_hand_qty, updated_at`, insert the adjustment, then `COIN_STOCK_ADJUSTED` / `OUNCE_STOCK_ADJUSTED` with `{…, ...extra}`.
  - **`GET /`** (`requireAdmin`, `prefixTrailingSlash: 'no-slash'`):
    - Query `{ target_type: textField.default(''), target_id: textField.default(''), page: queryInt(1, 1), page_size: queryInt(50, 1, 200) }`.
    - A non-empty `target_type` goes through `parseChoice` (`Invalid target_type '{v}'`).
    - One query, `ORDER BY occurred_at DESC, id DESC`. Reply a plain array.
    - `// shortcut: unfiltered list sorts the whole table; manual adjustments are a few hundred a year`
- [ ] **Step 2: Write the tests**
  - **`adjustments.test.ts`** (unit): `"wholeDelta: '2.000' → 2, '-3.000' → -3, '1.500' → 422 with the label in the text"`.
  - **`adjustments.test.ts`** (routes; lots, coins and bars from `addLot`, `addUnitType`):
    - Access (401, cashier 403); `"/api/adjustments/ → 404"`.
    - **Lot:**
      - `"a −2.500 loss on 80.000 g → 201 AdjustmentOut keys only, delta '-2.500'; lot 77.500; one manual_adjustments row; MANUAL_ADJUSTMENT {delta_grams: '-2.500', reason: 'LOSS', notes, remaining_before: '80.000', remaining_after: '77.500', is_depleted_after: false}"`
      - `"to exactly 0 → is_depleted true; then +1.000 → false"`
      - `"below zero → 422 'Adjustment would push lot remaining below zero: current 77.500, delta -500.000'; lot, adjustments and ledger unchanged"`
      - `"unknown → 404 'Lot no-such-lot not found'"`
    - **Coins and bars:**
      - `"coin +2 on 3 → 5; COIN_STOCK_ADJUSTED {delta_qty: 2, qty_before: 3, qty_after: 5}"`, and the same for a bar −1
      - `"'1.500' → 422 'delta must be an integer for COIN_STOCK / OUNCE_STOCK adjustments'; '2.000' is 2"`
      - `"below zero → 422 'Adjustment would push on_hand_qty below zero: current 5, delta -50'"`
      - `"unknown → 404 'coin_type no-such-coin not found' / 'ounce_type … not found'"`
    - **I4:**
      - `"'1.0005' → decimal_max_places {decimal_places: 3}"`, `"'1234567890' → decimal_whole_digits {whole_digits: 9}"`
      - `"a lot result above 9999999.999 → 422 above text"`, `"a coin at INT4_MAX − 1 plus 2 → 422 above text"`; nothing written in either
    - **Input:**
      - `"target_type 'SHELF' → 422 \"Invalid target_type 'SHELF'\""`, `"reason 'LOST' → 422 \"Invalid reason 'LOST'\""`
      - `"delta '0', '-0' and '-0.000' → 422 'delta must be non-zero'"`
      - `"notes '' → string_too_short 'String should have at least 1 character'"`, `"a NUL in notes → 422"`
      - `"delta missing → missing; 'abc' → decimal_parsing; true → decimal_type"`
      - `"target_id of 256 characters → 422 string_too_long"`
    - **List:**
      - `"a plain array, newest first; two rows in one transaction order by id DESC"`
      - `"target_type=LOT and target_id filter; target_type=SHELF → 422; page_size 201 → 422"`
    - **I1 races** (Review Focus 2), each by `holdRowLock` → fire two requests → `waitForLockWaiters(db, 2)` → release:
      - `"two −8.000 on a 10.000 g lot → one 201, one 422 'current 2.000, delta -8.000'; lot 2.000; one adjustment; verifyInventoryChain ok"`
      - `"two −3 on 5 coins → one 201, one 422 'current 2, delta -3'; qty 2"`
    - **Lock mode:** `"adjustLot holds the lot FOR NO KEY UPDATE"`. Inside an open test transaction, call `adjustLot`. From another connection, under `SET lock_timeout = '1s'`, insert a `gold_lot_consumptions` row for that lot. It succeeds. With `FOR UPDATE` it would time out.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/adjustments.test.ts test/integration/routes/adjustments.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(adjustments): lot, coin and bar adjustments under the row lock (I1), column limits (I4)"`

### Task 3: Product adjustments change the quantity (I2)

**Files:**
- Modify: `src/core/adjustments.ts`, `src/routes/adjustments/routes.ts`
- Test: `test/unit/core/adjustments.test.ts`, `test/integration/routes/adjustments.test.ts`

**Interfaces:**
- Consumes: Task 2's names; `productstatusEnum`.
- Produces:
  - `productStatusAfter(qtyAfter: number): 'SOLD' | 'AVAILABLE'`
  - `adjustProductStock(tx: Tx, a: AdjustmentIn): Promise<AdjustmentRow>`

- [ ] **Step 1: Write the code**
  - **`adjustProductStock`:**
    1. `wholeDelta(a.delta, 'PRODUCT')`.
    2. The product `FOR NO KEY UPDATE`, else 404 `Product {id} not found`.
    3. `status = 'MELTED'` → 409 `Cannot adjust {code}: it was melted.` (open point 1).
    4. Below 0 → the coin below-zero text; above `INT4_MAX` → the above text.
    5. `UPDATE products SET on_hand_qty, status = productStatusAfter(after), updated_at = now()`. This covers `SOLD`, `INACTIVE` and `RESERVED`. No route writes `RESERVED` (Python's own note), and `is_active` is not touched.
    6. Insert the adjustment, then `PRODUCT_STOCK_ADJUSTED` with the payload in the side-effects table.
  - The POST dispatcher sends `PRODUCT` here; Task 2's "not enabled yet" branch goes.
- [ ] **Step 2: Write the tests**
  - Unit: `"productStatusAfter: 0 → SOLD, 1 → AVAILABLE"`.
  - Routes (products from `addProduct`; Review Focus 3):
    - `"−1 of 5 → 4, AVAILABLE, is_active unchanged; PRODUCT_STOCK_ADJUSTED {product_code, delta_qty: -1, qty_before: 5, qty_after: 4, status_before: 'AVAILABLE', status_after: 'AVAILABLE'}"`
    - `"the last unit → SOLD; then +1 → AVAILABLE and GET /api/products/lookup/{code} answers 200 again"`
    - `"+3 on 2 → 5"`, `"an INACTIVE product +1 → AVAILABLE"`
    - `"MELTED → 409 'Cannot adjust REF-…: it was melted.'; nothing written"`
    - `"−1 on 0 → 422 'Adjustment would push on_hand_qty below zero: current 0, delta -1'"`
    - `"'0.500' → 422 'delta must be an integer for PRODUCT adjustments'"`
    - `"unknown → 404 'Product no-such-product not found'"`
    - `"race: two −1 on 1 → one 201 (SOLD), one 422"`, by the Task 2 race pattern
    - `"an adjusted product cannot be hard-deleted (Phase 5's guard) → 409"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/adjustments.test.ts test/integration/routes/adjustments.test.ts test/integration/routes/products.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(adjustments): product adjustments change the quantity, SOLD at 0 and AVAILABLE above (I2)"`

### Task 4: Lot-loss posting (waits for Phase 6's posting functions)

**Files:**
- Modify: `src/core/adjustments.ts`
- Test: `test/integration/routes/adjustments-gl.test.ts`

**Interfaces:**
- Consumes: `postAdjustment(tx, d: AdjustmentDoc, actorId): Promise<PostedEntry | null>`, `fixedHalfEven`, `beirutDate`, `INVENTORY_EVENT.GL_ENTRY_POSTED`, `verifyGlChain`; test helpers `accountingHarness`, `systemAccountId`.
- Produces: nothing new; `adjustLot` posts.

- [ ] **Step 1: Write the code.** In `adjustLot`, after the `MANUAL_ADJUSTMENT` append and only when `delta < 0`:
  - `lost = toScale(−delta, 3)`
  - `cost = weight_grams > 0 ? fixedHalfEven(cost_basis_usd × lost / weight_grams, 2) : '0.00'` (the locked lot's values; half-even, as Python's `quantize`)
  - `await postAdjustment(tx, { id: adj.id, occurredAt: adj.occurredAt, karat: lot.karat, grams: lost, costUsd: cost }, a.actorId)`

  The result is not used: the flag, the duplicate check and the Beirut date belong to Phase 6. Lock order holds: the lot, then the inventory head (already held from the append), then the GL heads.
- [ ] **Step 2: Write the tests** (`accountingHarness`, `accounting_auto_post_enabled` on):
  - `"a −2.000 loss on a 100.000 g K21 lot costing 5000.00 → one ADJUSTMENT entry, source_id = adjustment id, memo 'Inventory adjustment', lines exactly ADJUSTMENT_EXPENSE D 100.00 'inventory loss', METAL_INVENTORY C 100.00 2.000 K21 'metal written off', METAL_CLEARING D 2.000 K21 'metal loss (clearing)'"`
  - `"entry_date is beirutDate(adjustment.occurred_at)"` (G9; the test computes it from the stored row)
  - `"ledger rows MANUAL_ADJUSTMENT then GL_ENTRY_POSTED; both chains verify"`
  - `"cost is half-even: 3.000 g costing 10.00, −1.000 → '3.33'; a lot of 2.000 g costing 0.05, −1.000 → '0.02'"`
  - `"no entry for a gain, with the flag off, or for coin, bar and product adjustments"`
  - `"the Beirut month's period is CLOSED → 422 'Accounting period … is CLOSED.'; no adjustment row, the lot unchanged"`
  - `"a lot loss and a manual journal entry at once complete without 40P01"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/adjustments-gl.test.ts test/integration/routes/adjustments.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(adjustments): a lot loss posts to the GL on the Beirut day (G9)"`

### Task 5: Stock-take drafts: create, list, get, lines (I6 count-time quantity)

**Files:**
- Create: `src/core/stock-take.ts`, `src/routes/stock-takes/schemas.ts`, `src/routes/stock-takes/routes.ts`, `test/helpers/stock.ts`
- Modify: `src/db/schema.ts`, `src/app.ts`; generate the migration `stock_take_count_time`
- Test: `test/unit/core/stock-take.test.ts`, `test/integration/routes/stock-takes.test.ts`

**Interfaces:**
- Consumes: `appendInventoryEvent`, `parseChoice`, `intField`, `shortTextField`, `textField`, `maxChars`, `queryInt`, `pageOffset`, `readSnapshot`, `pydanticJson`, `pydanticJsonOrNull`; enums `stocktakereftypeEnum`, `stocktakestatusEnum`.
- Produces:
  - `type TakeRow`, `type LineRow` (`$inferSelect`)
  - `toAdjustmentTarget(ref: StockTakeRefType): 'COIN_STOCK' | 'OUNCE_STOCK'`: an explicit `Record`, no name matching (port of `app/core/stock_take.py`)
  - `unitQty(q: DbOrTx, ref: StockTakeRefType, id: string): Promise<number | null>`: one primary-key read, no lock
  - `lockTake(tx: Tx, id: string): Promise<TakeRow>`: `FOR NO KEY UPDATE`, else 404 `Stock-take {id} not found`
  - `takeOut(take: TakeRow, lines: LineRow[])`, `lineOut(line: LineRow)`
  - `stockTakeRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/stock-takes`
  - Test helpers: `addTakeLine(db, takeId, over)` (a direct insert, for rows without a count-time quantity) and the order, purchase, buyback and supplier helpers Task 7 uses

- [ ] **Step 1: Write the schema change.** Add `expectedQtyAtCount: integer('expected_qty_at_count')` (nullable) to `stockTakeLines`. Run `npx drizzle-kit generate --name stock_take_count_time`. A second `generate` reports no changes.
- [ ] **Step 2: Write the code** (all `requireAdmin`):
  - **`POST /`** (201, `prefixTrailingSlash: 'no-slash'`):
    - Body `{ notes: textField.pipe(maxChars(1000)).nullable().default(null) }`.
    - Insert the take `RETURNING`, then `STOCK_TAKE_STARTED {notes}`. Reply `takeOut(take, [])`.
  - **`GET /`** (`prefixTrailingSlash: 'no-slash'`):
    - Query `{ status: textField.default(''), page: queryInt(1, 1), page_size: queryInt(50, 1, 200) }`. A non-empty `status` goes through `parseChoice` → `Invalid status '{v}'`.
    - In `readSnapshot` ([SCALE] 6): the count, then the page `ORDER BY started_at DESC, id DESC`, left-joined to lines and grouped by take, with:
      - `count(l.id)` as `line_count`
      - `count(*) FILTER (WHERE l.variance <> 0)` as `variance_line_count`
      - `… FILTER (WHERE l.resolution = 'APPROVED')` and `'REJECTED'`
  - **`GET /:takeId`:** the take (404 text), then its lines `ORDER BY created_at, id`.
  - **`POST /:takeId/lines`** (201):
    - Body `{ ref_type: textField, ref_id: shortTextField, counted_qty: intField({ ge: 0, le: INT4_MAX }) }`.
    - In one transaction, in Python's order:
      1. `lockTake`, then `status <> 'DRAFT'` → 409 `Cannot add lines …`.
      2. `parseChoice` on `ref_type` → `Invalid ref_type '{v}'; expected COIN_STOCK or OUNCE_STOCK`.
      3. `qty = unitQty(…)`; null → 404 `{ref_type} {ref_id} not found at submit time`.
      4. `INSERT … ON CONFLICT (stock_take_id, ref_type, ref_id) DO NOTHING RETURNING`, with `expected_qty_at_count = qty` (I6). No row → 409 `A line for ({ref_type}, {ref_id}) already exists in this stock-take.`
    - Reply `lineOut`. No ledger row.
  - **`PATCH /:takeId/lines/:lineId`:**
    - Body `{ counted_qty }`.
    - `lockTake`, then not DRAFT → 409 `Cannot edit lines …`.
    - `UPDATE … SET counted_qty, expected_qty_at_count = unitQty(line's target) WHERE id = $line AND stock_take_id = $take RETURNING` (a re-count is a new count time). No row → 404 `Line {id} not found`.
  - **`DELETE /:takeId/lines/:lineId`** (204, no body): `lockTake`, then not DRAFT → 409 `Cannot delete lines …`. `DELETE … RETURNING`; no row → 404.
  - Register `stockTakeRoutes` in `app.ts`.
- [ ] **Step 3: Write the tests**
  - **Unit** (port of `test_stock_take_ref_type_mapping`): `"each ref type maps to the same-named adjustment target"`, `"every stocktakereftypeEnum value has a mapping"`, `"the mapping is one-to-one"`.
  - **Routes:**
    - Access per route; `"/api/stock-takes/ → 404"`; `"a 101-character take id → 414"`.
    - **Create:** `"201 StockTakeOut, lines [], status DRAFT; STOCK_TAKE_STARTED {notes: null}"`; `"notes of 1001 characters → string_too_long"`.
    - **List:**
      - `"summary counts after a mixed take: line_count 3, variance_line_count 2, approved 1, rejected 1"` (lines set up with direct updates)
      - `"?status=CLOSED filters; ?status=OPEN → 422 \"Invalid status 'OPEN'\"; page_size 201 → 422"`
      - `"newest first; two takes with one started_at order by id DESC"`
    - **Get:** `"lines in created_at then id order"`; `"unknown → 404 'Stock-take no-such-take not found'"`.
    - **Add:**
      - `"201 StockTakeLineOut with expected_qty_at_submit null; the stored expected_qty_at_count is the coin's quantity then"` (I6)
      - `"duplicate → 409 with Python's text"`
      - `"ref_type 'PRODUCT' → 422 Python's text"`, `"unknown coin → 404 'COIN_STOCK no-such-coin not found at submit time'"`
      - `"counted_qty -1 → greater_than_equal; '5' → int_type; 2147483648 → less_than_equal"`, `"ref_id of 256 characters → 422"`
    - **Edit:** `"after a coin adjustment, an edit re-reads expected_qty_at_count"`; `"a line of another take → 404 'Line … not found'"`.
    - **Delete:** `"204 with no body and no content type"`; `"unknown → 404"`.
    - `"add, edit and delete on a SUBMITTED take → 409 with each text; lines write no ledger rows"`.
    - **Lock:** `"a line add waits for a held take lock and answers 409 once the holder has set SUBMITTED"`. The holder updates the status, `waitForLockWaiters(db, 1)`, then commits.
    - **Phase 5 carry:** `"a line can only name a coin or bar type, and deleting that type is soft: the line's target still exists"`.
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/stock-take.test.ts test/integration/routes/stock-takes.test.ts`, then `npx drizzle-kit generate` → "No schema changes".
- [ ] **Step 5: Commit:** `git commit -m "feat(stock-takes): drafts and lines under the take lock; the system count is noted at count time (I6)"`

### Task 6: Submit, approve, reject; close exactly once (I6)

**Files:**
- Modify: `src/core/stock-take.ts`, `src/routes/stock-takes/routes.ts`, `src/routes/stock-takes/schemas.ts`
- Test: `test/integration/routes/stock-takes.test.ts`

**Interfaces:**
- Consumes: `lockTake`, `toAdjustmentTarget`, `adjustUnitStock`, `appendInventoryEvent`, `minChars`, `maxChars`.
- Produces:
  - `submitTake(tx: Tx, take: TakeRow, actorId: string): Promise<void>`
  - `closeIfResolved(tx: Tx, take: TakeRow, actorId: string): Promise<void>`

- [ ] **Step 1: Write the code**
  - **`POST /:takeId/submit`:**
    1. `lockTake`; not DRAFT → 409 `Cannot submit stock-take in status {S}`.
    2. No lines → 422 `Cannot submit a stock-take with zero lines`.
    3. `submitTake` ([SCALE] 7): one `UPDATE stock_take_lines … FROM` a subquery of the take's lines, where `expected = COALESCE(expected_qty_at_count, <the coin or bar type's on_hand_qty>)`. It sets:
       - `expected_qty_at_submit = expected`, `variance = counted_qty − expected`
       - for a zero variance: `resolution 'NO_VARIANCE'`, `resolved_at now()`, `resolved_by_user_id`
       
       It returns the variances. A line whose target is gone (expected null) → 404 `{ref_type} {ref_id} not found at submit time`.
    4. `UPDATE stock_takes SET status 'SUBMITTED', submitted_at now()`, then `STOCK_TAKE_SUBMITTED {line_count, variance_count, total_variance_abs}`.
    5. `closeIfResolved`, then reply `takeOut` with fresh lines.
  - **`closeIfResolved`:**
    - The take is already CLOSED → return (a lost race).
    - One query: `count(*) FILTER` for PENDING, APPROVED, REJECTED and NO_VARIANCE.
    - PENDING > 0 → return. Otherwise `UPDATE … SET status 'CLOSED', closed_at now()` and `STOCK_TAKE_CLOSED {approved_count, rejected_count, no_variance_count}`.
    - The caller holds the take lock: that is what makes the close happen once.
  - **`POST /:takeId/lines/:lineId/approve`**, in Python's order:
    1. `lockTake`; not SUBMITTED → 409 `Cannot approve lines …`.
    2. The line, else 404; not PENDING → 409 `Line is already {R}; cannot approve.`; variance null or 0 → 409 `Line has no variance …`.
    3. `adjustUnitStock(tx, toAdjustmentTarget(ref_type), { targetId: ref_id, delta: toScale(variance, 3), reason: 'CORRECTION', notes: 'Stock-take {take.id} approval (line {line.id})', actorId }, { stock_take_line_id: line.id })`. A result below 0 → its 422, and nothing is written.
    4. `UPDATE` the line to APPROVED with `adjustment_id`, `resolved_at`, `resolved_by_user_id` `RETURNING`, then `STOCK_TAKE_LINE_APPROVED`.
    5. `closeIfResolved`, then reply `lineOut`.
  - **`POST /:takeId/lines/:lineId/reject`:** body `{ reason: textField.pipe(minChars(3)).pipe(maxChars(500)) }`. Same guards with "reject". Set REJECTED, `rejection_reason`, `resolved_*`, write `STOCK_TAKE_LINE_REJECTED`, then `closeIfResolved`. Stock is untouched.
- [ ] **Step 2: Write the tests** (ports of `test_stock_take_flow` named as in Python):
  - `"happy path: approve adjusts qty and links the adjustment"`
  - `"no variance auto-resolves and closes"`
  - `"reject records the reason and does not touch inventory"`
  - `"double approve → 409 'Line is already APPROVED; cannot approve.' and no second adjustment"`
  - `"expected qty frozen at submit survives concurrent changes"`: counted 12 at 10, submit, sale −3, approve → 9
  - `"status guards block invalid transitions"` (every route × DRAFT/SUBMITTED/CLOSED, Python's texts)
  - `"approving a coin line posts an adjustment with target COIN_STOCK exactly"`; the same for a bar
  - **I6** (Review Focus 1):
    - `"counted 10 at 10, a sale of 1 before submit → expected 10, variance 0, NO_VARIANCE, take CLOSED, qty 9"`
    - `"counted 12 at 10, 3 sold before submit → variance +2; approve → 9"`
    - `"a line inserted with no expected_qty_at_count uses the quantity at submit"` (`addTakeLine`)
  - `"approving the last line writes COIN_STOCK_ADJUSTED (with stock_take_line_id), STOCK_TAKE_LINE_APPROVED, STOCK_TAKE_CLOSED in that order, and the chain verifies"` (port of `test_audit_chain_multi_write`)
  - `"an approve that would push the coin below 0 → 422; the line stays PENDING; nothing written"`
  - `"reject reason 'no' → string_too_short (3); 501 characters → string_too_long; a NUL → 422"`
  - **Races** (the Task 2 pattern, holding the take row):
    - `"double submit → one 200, one 409; one STOCK_TAKE_SUBMITTED"`
    - `"two approves of one line → one 200, one 409; one adjustment"`
    - `"the last two lines approved at once → both 200, exactly one STOCK_TAKE_CLOSED"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/stock-takes.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(stock-takes): submit freezes the count-time quantity (I6), approve and reject, close once"`

### Task 7: The two reconcile reports (I5)

**Files:**
- Create: `src/core/reconcile.ts`
- Modify: `src/routes/inventory/routes.ts`, `src/app.ts`, `test/helpers/stock.ts`
- Test: `test/unit/core/reconcile.test.ts`, `test/integration/core/reconcile.test.ts`, `test/integration/routes/inventory-reconcile.test.ts`

**Interfaces:**
- Consumes: `queryBool`, `Notify`, `toScale`, `Dec`.
- Produces:
  - `type UnitDrift = { kind: 'COIN' | 'OUNCE'; id: string; code: string; name_en: string; stored: number; computed: number; drift: number }`
  - `unitDrifts(q: DbOrTx): Promise<UnitDrift[]>`
  - `type SupplierDrift = { supplier_id: string; unit: 'CASH' | 'GOLD'; karat: string | null; stored: string; computed: string; drift: string; supplier_name: string }`
  - `supplierDrifts(q: DbOrTx): Promise<SupplierDrift[]>`
  - `unitDriftAlert(d: UnitDrift[]): string`, `supplierDriftAlert(d: SupplierDrift[]): string` (Python's texts, the first 10 rows)
  - `inventoryRoutes` now takes `{ db; auth; notify: Notify }`
  - Test helpers in `test/helpers/stock.ts`:
    - `addOrderLine(db, o: { kind: 'COIN' | 'OUNCE'; unitId: string; quantity: number; refundedQty?: number; status: OrderStatus })`
    - `addPurchaseItem(db, o: { kind: 'COIN' | 'OUNCE'; unitId: string; quantity: number })`
    - `addBuyback(db, o: { kind: 'COIN' | 'OUNCE'; unitId: string; quantity: number })`
    - `addSupplier(db, name)`, `addPurchase(db, o)`, `addSupplierPayment(db, o)`, `addSupplierBalance(db, o)`
    
    Each fills every NOT NULL column of `schema.ts` with fixed values.

- [ ] **Step 1: Write `reconcile.ts`.** `unitDrifts` is this statement (I5, [SCALE] 3); the order lines are the fix:

```sql
WITH moves AS (
  SELECT 'COIN' AS kind, coin_type_id AS id, quantity::bigint AS n FROM supplier_purchase_items WHERE item_kind = 'COIN'
  UNION ALL SELECT 'OUNCE', ounce_type_id, quantity FROM supplier_purchase_items WHERE item_kind = 'OUNCE'
  UNION ALL SELECT 'COIN', coin_type_id, quantity FROM walkin_buybacks WHERE kind = 'COIN'
  UNION ALL SELECT 'OUNCE', ounce_type_id, quantity FROM walkin_buybacks WHERE kind = 'OUNCE'
  UNION ALL SELECT 'COIN', target_id, delta::bigint FROM manual_adjustments WHERE target_type = 'COIN_STOCK'
  UNION ALL SELECT 'OUNCE', target_id, delta::bigint FROM manual_adjustments WHERE target_type = 'OUNCE_STOCK'
  UNION ALL SELECT 'COIN', i.coin_type_id, -(i.quantity - i.refunded_qty) FROM order_items i JOIN orders o ON o.id = i.order_id
            WHERE i.item_kind = 'COIN' AND o.status <> 'VOIDED'
  UNION ALL SELECT 'OUNCE', i.ounce_type_id, -(i.quantity - i.refunded_qty) FROM order_items i JOIN orders o ON o.id = i.order_id
            WHERE i.item_kind = 'OUNCE' AND o.status <> 'VOIDED'),
units AS (SELECT 'COIN' AS kind, id, code, name_en, on_hand_qty FROM coin_types
          UNION ALL SELECT 'OUNCE', id, code, name_en, on_hand_qty FROM ounce_types)
SELECT u.kind, u.id, u.code, u.name_en, u.on_hand_qty AS stored, COALESCE(sum(m.n), 0) AS computed
FROM units u LEFT JOIN moves m ON m.kind = u.kind AND m.id = u.id
GROUP BY u.kind, u.id, u.code, u.name_en, u.on_hand_qty
HAVING u.on_hand_qty <> COALESCE(sum(m.n), 0)
ORDER BY u.kind, u.code
```

  `drift = stored − computed`, mapped to JS integers (`Number`; quantities are within `INT4_MAX`).

  **`supplierDrifts`** ([SCALE] 4) is one statement:
  - Expected amounts are `UNION ALL` of:
    - each purchase's `total_cash_due − cash_paid_at_creation` under `(supplier, 'CASH', '')`
    - each `json_each_text(total_grams_due_by_karat)` pair, `value::numeric − COALESCE((grams_paid_at_creation_by_karat ->> key)::numeric, 0)`, under `(supplier, 'GOLD', key)`
    - each payment's `−amount` under `(supplier, unit, CASE unit WHEN 'CASH' THEN '' ELSE COALESCE(karat::text, '') END)`
  - These are grouped and `FULL JOIN`ed to `supplier_balances` on the three keys, with `COALESCE(…, 0)` on both sides, keeping only rows where they differ.
  - Supplier names come from a left join; a missing name is `'?'`.
  - `ORDER BY supplier_id, unit, karat`. `stored`, `computed` and `drift` print through `toScale(…, 3)`; `karat` is `null` for `''`.
- [ ] **Step 2: Write the routes** (`requireAdmin`, query `{ alert: queryBool(false) }`):
  - **`GET /reconcile`:** `drifts = supplierDrifts(db)`. If `alert` and any drift, `notify.alert(supplierDriftAlert(drifts))`. Reply `{supplier_balance_drifts, drift_count, discord_alerted: alert && drifts.length > 0}`.
  - **`GET /reconcile-units`:** the same with `unitDrifts`, `unitDriftAlert`, and the key `unit_drifts`.
  - `app.ts` passes `notify` to `inventoryRoutes`.
- [ ] **Step 3: Write the tests**
  - **Unit** (port of `test_inventory_reconcile_alert`):
    - `"the gold drift line names the karat once: 'Beirut Bullion (GOLD K21)', never 'KK21'"`
    - `"a CASH line has no karat"`
    - `"unit drift prints +2 and -3"`
    - `"only the first 10 rows, under the count of all"`
  - **Core** (ports of `test_inventory_reconcile_units`, then I5):
    - `"expected qty sums every source"`: purchase 10, buyback 4, adjustments −2 and +5, a COMPLETED sale of 1 → computed 16
    - `"reports drift when stored disagrees: stored 10, computed 8, drift 2"`
    - `"clean when stored matches"`, `"isolates per unit type"`
    - **I5** (Review Focus 5):
      - `"purchase 10, PARTIALLY_REFUNDED sale of 3 with 1 refunded, stored 8 → no drift"`
      - `"REFUNDED sale of 2 with 2 refunded, stored = purchases → no drift"`
      - `"VOIDED sale → no drift"`
    - `"a hand-edited quantity shows with the right sign"`
    - `"unitDrifts is one statement for 2 and for 40 unit types"` (`countQueries`)
    - **Supplier:**
      - `"cash 1000.00 due, 400.00 paid at creation, a 100.000 payment, balance 500.000 → no drift"`
      - `"gold 30.000 K21 due, 10.000 paid, balance 25.000 → {unit: 'GOLD', karat: 'K21', stored: '25.000', computed: '20.000', drift: '5.000'}"`
      - `"a balance with no history → computed '0.000', supplier_name set"`
      - `"drifts sorted by supplier_id, unit, karat"`
      - `"supplierDrifts is one statement"`
  - **Routes:**
    - access
    - `"alert=maybe → 422 bool_parsing"`
    - `"alert=true with drifts and a webhook stub → discord_alerted true and one POST carrying Python's text"`. The stub is a local `node:http` server, as in Phase 4's notify tests; `harness({ DISCORD_WEBHOOK_URL: stub.url })`.
    - `"alert=true with no drift → false; with a blank webhook and drifts → true (Python parity)"`
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/reconcile.test.ts test/integration/core/reconcile.test.ts test/integration/routes/inventory-reconcile.test.ts test/integration/routes/inventory-alerts.test.ts`
- [ ] **Step 5: Commit:** `git commit -m "feat(inventory): reconcile reports in one statement each; item refunds no longer show false drift (I5)"`

### Task 8: Zakat, with a fingerprint that read and write agree on (I7)

**Files:**
- Create: `src/core/zakat.ts`, `src/routes/zakat/schemas.ts`, `src/routes/zakat/routes.ts`
- Modify: `src/app.ts`
- Test: `test/unit/core/zakat.test.ts`, `test/integration/core/zakat.test.ts`, `test/integration/routes/zakat.test.ts`

**Interfaces:**
- Consumes: `readRateRow`, `currentRate`, `CurrentRate`, `getSettings`, `KARATS`, `KARAT_PURITY`, `roundHalfUp`, `toScale`, `canonicalJson`, `appendInventoryEvent`, `dateField`, `queryDate`, `queryInt`, `pageOffset`, `readSnapshot`, `maxChars`, `textField`.
- Produces:
  - `ZAKAT_RATE = '0.025'`, `ZAKAT_SOURCES = ['products', 'coins', 'ounces', 'lots'] as const`, `type ZakatSource`
  - `ZAKAT_NO_RATE_DETAIL = 'No gold rate available — run the poller or seed a rate'`
  - `type HoldingRow = { source: ZakatSource; karat: Karat; grams: string }`
  - `holdingRows(q: DbOrTx): Promise<HoldingRow[]>`
  - `type ZakatHoldings = { by_karat: { karat: Karat; grams_by_source: Record<ZakatSource, string>; total_weight_grams: string; au_grams: string }[]; total_au_grams: string }`
  - `zakatHoldings(rows: HoldingRow[]): ZakatHoldings` (pure)
  - `type ZakatSummary` (the contract shape) and `zakatSummary(h: ZakatHoldings, rate: CurrentRate, nisabGrams: string): ZakatSummary` (pure)
  - `breakdownJson(h: ZakatHoldings): Record<Karat, Record<string, string>>`
  - `zakatHashFields(row: SnapshotValues): Record<string, CanonicalValue>` and `zakatHash(row: SnapshotValues): string`, where `SnapshotValues` holds `assessmentDate, goldRate24KUsdPerGram, goldRateSource, nisabGramsUsed, totalAuGrams, totalAuValueUsd, zakatAuGrams, zakatValueUsd, meetsNisab, breakdownByKarat`
  - `snapshotOut(row: typeof zakatSnapshots.$inferSelect): ZakatSnapshotOut`
  - `zakatRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; gold: Config['gold'] }>` at `/api/zakat`

- [ ] **Step 1: Write `zakat.ts`**
  - **`holdingRows`** ([SCALE] 5), Python's filters exactly:

```sql
SELECT 'products' AS source, karat, sum(weight_grams * on_hand_qty) AS grams FROM products
 WHERE status IN ('AVAILABLE', 'RESERVED') AND on_hand_qty > 0 GROUP BY karat
UNION ALL SELECT 'coins', karat, sum(weight_grams * on_hand_qty) FROM coin_types WHERE on_hand_qty > 0 GROUP BY karat
UNION ALL SELECT 'ounces', karat, sum(weight_grams * on_hand_qty) FROM ounce_types WHERE on_hand_qty > 0 GROUP BY karat
UNION ALL SELECT 'lots', karat, sum(weight_remaining_grams) FROM gold_lots WHERE NOT is_depleted GROUP BY karat
```

  - **`zakatHoldings`** (port of `_compute_holdings_from_rows`; all half-up):
    - each source rounds to 3
    - `total_weight_grams` rounds the unrounded sum of sources
    - `au_grams` rounds `unrounded total × KARAT_PURITY`
    - `total_au_grams` rounds the sum of unrounded `au`
    - All four karats appear, in `KARATS` order. A missing source is `'0.000'`.
  - **`zakatSummary`:**
    - `total_au_value_usd = roundHalfUp(total_au_grams × rate, 2)`
    - `zakat_au_grams = roundHalfUp(total_au_grams × 0.025, 3)`
    - `zakat_value_usd = roundHalfUp(zakat_au_grams × rate, 2)`
    - `meets_nisab = total_au_grams ≥ nisab`, on the rounded figures, as Python
    - `gold_rate_24k = toScale(rate.rate24k, 2)` (I7), `gold_rate_source = rate.source`, `gold_rate_is_stale = rate.isStale`, `gold_rate_fetched_at = pydanticJson(rate.fetchedAt)`
  - **`breakdownJson`:** `{K18: {products, coins, ounces, lots, total_weight_grams, au_grams}, …}` in that key order (the `json` column keeps it).
  - **`zakatHashFields`** keys are Python's ten integrity fields (`assessment_date, gold_rate_24k_usd_per_gram, gold_rate_source, nisab_grams_used, total_au_grams, total_au_value_usd, zakat_au_grams, zakat_value_usd, meets_nisab, breakdown_by_karat`), with values as stored: decimals at column scale, the date `YYYY-MM-DD`, the breakdown as its JSON object. `zakatHash = sha256(canonicalJson(fields))` (design §7; no `__prev`, as nothing chains).
- [ ] **Step 2: Write the routes** (all `requireAdmin`):
  - **`GET /`** (`prefixTrailingSlash: 'no-slash'`): in `readSnapshot`:
    1. `readRateRow(tx)`; none → 503 `ZAKAT_NO_RATE_DETAIL` (before anything else, as Python).
    2. `currentRate(row, gold)`, `getSettings(tx).nisabGrams`, `holdingRows(tx)`.
    3. Reply `zakatSummary(…)`.
  - **`POST /snapshots`** (201):
    - Body `{ assessment_date: dateField, notes: textField.pipe(maxChars(1000)).nullable().default(null) }`.
    - In one transaction, the live summary as above, then build **one** `values` object at column scale: rate 2, nisab 3, grams 3, USD 2, the breakdown. `integrityHash = zakatHash(values)`.
    - `INSERT … RETURNING`, then `ZAKAT_SNAPSHOT_CREATED`, with the payload decimals taken from `values`.
    - Reply `snapshotOut(returned)`. Duplicates per date are allowed, as Python.
  - **`GET /snapshots`:**
    - Query `{ page: queryInt(1, 1), page_size: queryInt(50, 1, 200), from_date: queryDate.optional(), to_date: queryDate.optional() }`.
    - Count and page in `readSnapshot`, `ORDER BY taken_at DESC, id DESC`. Reply `{items, total}`.
  - **`GET /snapshots/:id`:** the row or 404 `Snapshot not found`.
  - `snapshotOut` recomputes `zakatHash(row)` from the row read back and sets `integrity_ok = (that === row.integrityHash)`.
- [ ] **Step 3: Write the tests**
  - **Unit** (ports of `test_zakat_compute`):
    - `"sums all four types and all four karats"`
    - `"empty inventory → '0.000' everywhere, four buckets"`
    - `"rows of one karat and source accumulate"`
    - `"coin quantity multiplies weight"` (as SQL rows); `"ounce quantity multiplies weight"`
    - `"lots use the remaining grams"`
    - `"by_karat comes back in K18, K21, K22, K24 order"`
    - `"hash is deterministic"`, `"hash changes when any of the ten fields changes"`, `"hash ignores key order"`
    - Plus:
      - `"half-up at each place: a source sum of 0.0005 → '0.001'; a value of x.xx5 → up"`
      - `"meets_nisab: equal to the nisab → true"`
      - `"gold_rate_24k prints '2650.40', not '2650.4'"`
  - **Core:**
    - `"filters exclude sold, melted, depleted and zero-quantity rows"`: port of `test_zakat_filters`, Python's seeded rows and totals (K18 lots 50.000 / au 37.500, K21 products 20.000 / 17.500, K22 coins 20.000 / 18.340, K24 ounces 62.208 / 62.146, total 135.486); RESERVED and inactive coin types included
    - `"product weight × quantity"`: the ports of `test_product_quantity`'s two zakat cases
    - `"holdingRows is one statement"` (`countQueries`)
  - **Routes:**
    - access; `"/api/zakat/ → 404"`; `"a 101-character snapshot id → 414"`
    - `"live: ZakatSummaryOut keys and order; source 'override'; nisab '85.000' from settings"`
    - `"no rate → 503 'No gold rate available — run the poller or seed a rate'"`
    - **I7** (Review Focus 4), at an override of 2650.40, then 100.00:
      - `"snapshot → 201, integrity_ok true"`
      - `"GET by id and the list → integrity_ok true"`
      - `"the stored integrity_hash equals zakatHash of the RETURNING row"`
    - `"a zakat_value_usd edited under app.ledger_maintenance → integrity_ok false on get and list"`
    - `"ZAKAT_SNAPSHOT_CREATED payload exact, gold_rate_24k '2650.40'"`
    - `"two snapshots for one date are both kept"`
    - `"from_date and to_date are inclusive"`
    - `"assessment_date '2026-13-01' → month text; '0000-06-01' → 422; missing → missing"`
    - `"notes of 1001 characters → 422"`, `"page_size 201 → 422"`, `"unknown id → 404 'Snapshot not found'"`
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/zakat.test.ts test/integration/core/zakat.test.ts test/integration/routes/zakat.test.ts`
- [ ] **Step 5: Commit:** `git commit -m "feat(zakat): holdings in one statement, snapshots fingerprinted in the canonical format (I7)"`

### Task 9: Frontend: adjust a product's stock from the products list (I2)

This task depends on open points 2 and 3. If the owner declines open point 3, drop the first three files; the preset line stays.

**Files** (`jewelry_frontend`, branch `node-backend`):
- Modify: `src/components/admin/UnitCatalog.tsx`, `src/app/admin/products/page.tsx`, `src/app/admin/ledger/page.tsx`
- Test: `src/app/admin/products/page.test.tsx`

**Interfaces:**
- Consumes: `POST /api/adjustments` with `target_type: "PRODUCT"` (Task 3).
- Produces: `export function StockAdjustDialog({ row, adjustmentTarget, onClose, onSaved }: { row: { id: string; code: string; on_hand_qty: number }; adjustmentTarget: "COIN_STOCK" | "OUNCE_STOCK" | "PRODUCT"; onClose(): void; onSaved(): void | Promise<void> })`

- [ ] **Step 1: Write the code**
  - Widen and export `StockAdjustDialog`. Its body is unchanged.
  - In `ProductsTab`, an icon button per row (title `t.unitCatalog.adjustStock`) opens it with `"PRODUCT"`; `onSaved` revalidates the list.
  - Add `"PRODUCT_STOCK_ADJUSTED"` to `EVENT_PRESETS`.
- [ ] **Step 2: Write the tests** (`page.test.tsx`):
  - `"Adjust stock on a product posts {target_type: 'PRODUCT', target_id, delta: '-1', reason, notes} and refreshes the list"`
  - `"a 422 from the backend shows its text in the dialog"`
- [ ] **Step 3: Run:** `npm run lint && npx tsc --noEmit && npx vitest run src/app/admin/products/page.test.tsx src/components/admin/UnitCatalog.test.tsx`. Lint stays within its warning limit.
- [ ] **Step 4: Commit** (on `node-backend`): `git commit -m "feat(products): adjust a product's stock from the list (I2)"`

### Task 10: Phase-07 recording and replay (with id capture)

**Files:**
- Create: `tools/ref/seed-stock.sql`, `test/contract/phase-07/requests.json`, `test/contract/phase-07/stock.contract.test.ts`
- Generate: `test/contract/phase-07/recording.json`
- Modify: `tools/record/contract-types.ts`, `tools/record/record.ts`, `test/helpers/contract.ts`, `tools/ref/README.md`, `test/tools/record.test.ts`

**Interfaces:**
- Consumes: `replayRecording`, `PlannedDifferences`, `nullInputs`, `noContentType`, `node422`, `seedReferenceUsers`, `runSqlFile`, `createTestDatabase`, `seedDatabase`, `buildApp`.
- Produces:
  - `ContractRequest.capture?: Record<string, string>`: a variable name → a dot path into the JSON response body (`"id"`, `"lines.0.id"`)
  - `fillPath(path: string, vars: Map<string, string>): string`: replaces `{name}`; an unknown name throws `Error('unknown capture {name}')`
  - `captureVars(body: unknown, capture: Record<string, string> | undefined, vars: Map<string, string>): void`: a missing path throws

  Both are in `contract-types.ts`, used by the recorder and the replay alike. The recording stores the template path, so each side fills it from its own responses.

- [ ] **Step 1: Write the capture.** About 15 lines in `contract-types.ts`, a call to each in `record.ts` and `replayRecording`. Tests in `test/tools/record.test.ts`:
  - `"a captured id fills the next step's path on both sides"`
  - `"an unknown {name} throws"`
  - `"a capture path missing from the body throws"`
- [ ] **Step 2: Write `seed-stock.sql`** (one DO block; refuses any database but `jewelry_ref` or `jewelry_test_%`; fixed `created_at`; every NOT NULL column filled from `schema.ts`):
  - **Types:**
    - `ref_coin_half` `REF-COIN-HALF` 'Half Lira' K21 4.000 g, on hand 8
    - `ref_oz_half` `REF-OZ-HALF` 'Half oz Bar' K24 15.552 g, on hand 5
  - **Supplier `ref_sup_gold`** 'Contract Gold Supplier':
    - purchase `ref_pur_cash`: CASH, `total_cash_due` 1000.00, `cash_paid_at_creation` 400.00, with items COIN `ref_coin_half` × 10 and OUNCE `ref_oz_half` × 5
    - purchase `ref_pur_gold`: GOLD, `total_grams_due_by_karat` `{"K21": "30.000"}`, `grams_paid_at_creation_by_karat` `{"K21": "10.000"}`
    - payment `ref_pay_cash`: CASH 100.000
    - balances: CASH `''` 500.000 (correct); GOLD `'K21'` 25.000 (drift +5.000)
  - **Supplier `ref_sup_orphan`** 'Contract Orphan Supplier': balance CASH `''` 12.500, no history.
  - **Orders** (cashier `ref_cashier_000000000000000000001`):
    - `ref_ord_partial` PARTIALLY_REFUNDED: COIN `ref_coin_half` × 3, `refunded_qty` 1
    - `ref_ord_refunded` REFUNDED: OUNCE `ref_oz_half` × 2, `refunded_qty` 2
    - `ref_ord_voided` VOIDED: COIN `ref_coin_half` × 4, `refunded_qty` 0
  
  With Phase 5's `seed-catalog.sql` this gives:
  - Python's unit reconcile: LIRA +3, HALF −2 (I5), OZ-1 +1, OZ-HALF +2 (I5)
  - Node's: LIRA +3 and OZ-1 +1 only
- [ ] **Step 3: Write `requests.json`**, exactly these steps in this order.
  - Sections A–G match, or differ with no state change on Python's side.
  - Section H holds the steps where Python and Node change state differently.
  - There is no unfiltered ledger list and no adjustment list after section F, because an approval's `notes` carries generated ids, which the replay cannot mask.

```json
[
  { "name": "ledger-without-session", "method": "GET", "path": "/api/ledger", "cookies": "none" },
  { "name": "login-cashier", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.40" }, "body": { "email": "cashier@example.com", "password": "Reference-Pass-2026" } },
  { "name": "ledger-as-cashier", "method": "GET", "path": "/api/ledger" },
  { "name": "adjust-as-cashier", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "-1.000", "reason": "LOSS", "notes": "x" } },
  { "name": "stock-takes-as-cashier", "method": "GET", "path": "/api/stock-takes" },
  { "name": "reconcile-as-cashier", "method": "GET", "path": "/api/inventory/reconcile-units" },
  { "name": "zakat-as-cashier", "method": "GET", "path": "/api/zakat" },
  { "name": "login-admin", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.41" }, "body": { "email": "owner@example.com", "password": "Reference-Pass-2026" } },

  { "name": "ledger-empty", "method": "GET", "path": "/api/ledger" },
  { "name": "ledger-verify-empty", "method": "GET", "path": "/api/ledger/verify" },
  { "name": "ledger-page-size-too-big", "method": "GET", "path": "/api/ledger?page_size=500" },
  { "name": "ledger-bad-since", "method": "GET", "path": "/api/ledger?since=yesterday" },

  { "name": "zakat-live", "method": "GET", "path": "/api/zakat" },
  { "name": "zakat-snapshot", "method": "POST", "path": "/api/zakat/snapshots", "body": { "assessment_date": "2026-11-30", "notes": "Contract snapshot" }, "capture": { "snap": "id" } },
  { "name": "zakat-snapshot-get", "method": "GET", "path": "/api/zakat/snapshots/{snap}" },
  { "name": "zakat-snapshots", "method": "GET", "path": "/api/zakat/snapshots?page_size=200" },
  { "name": "zakat-snapshots-from", "method": "GET", "path": "/api/zakat/snapshots?from_date=2026-12-01" },
  { "name": "zakat-snapshots-bad-date", "method": "GET", "path": "/api/zakat/snapshots?to_date=2026-02-30" },
  { "name": "zakat-snapshot-bad-month", "method": "POST", "path": "/api/zakat/snapshots", "body": { "assessment_date": "2026-13-01" } },
  { "name": "zakat-snapshot-year-zero", "method": "POST", "path": "/api/zakat/snapshots", "body": { "assessment_date": "0000-06-01" } },
  { "name": "zakat-snapshot-missing-date", "method": "POST", "path": "/api/zakat/snapshots", "body": { "notes": null } },
  { "name": "zakat-snapshot-unknown", "method": "GET", "path": "/api/zakat/snapshots/no-such-snapshot" },

  { "name": "reconcile", "method": "GET", "path": "/api/inventory/reconcile" },
  { "name": "reconcile-alert", "method": "GET", "path": "/api/inventory/reconcile?alert=true" },
  { "name": "reconcile-units", "method": "GET", "path": "/api/inventory/reconcile-units" },
  { "name": "reconcile-units-bad-alert", "method": "GET", "path": "/api/inventory/reconcile-units?alert=maybe" },

  { "name": "adjust-lot-loss", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "-2.500", "reason": "LOSS", "notes": "Contract loss" } },
  { "name": "adjust-lot-gain", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "1.250", "reason": "CORRECTION", "notes": "Contract recount" } },
  { "name": "adjust-lot-below-zero", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "-500.000", "reason": "LOSS", "notes": "x" } },
  { "name": "adjust-lot-unknown", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "no-such-lot", "delta": "-1.000", "reason": "LOSS", "notes": "x" } },
  { "name": "adjust-coin-add", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "COIN_STOCK", "target_id": "ref_coin_lira", "delta": "2", "reason": "CORRECTION", "notes": "Found two" } },
  { "name": "adjust-coin-fraction", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "COIN_STOCK", "target_id": "ref_coin_lira", "delta": "1.5", "reason": "CORRECTION", "notes": "x" } },
  { "name": "adjust-coin-below-zero", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "COIN_STOCK", "target_id": "ref_coin_lira", "delta": "-50", "reason": "LOSS", "notes": "x" } },
  { "name": "adjust-ounce-remove", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "OUNCE_STOCK", "target_id": "ref_oz_bar", "delta": "-1", "reason": "THEFT", "notes": "Missing bar" } },
  { "name": "adjust-ounce-unknown", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "OUNCE_STOCK", "target_id": "no-such-bar", "delta": "1", "reason": "CORRECTION", "notes": "x" } },
  { "name": "adjust-product-unknown", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "PRODUCT", "target_id": "no-such-product", "delta": "-1", "reason": "THEFT", "notes": "x" } },
  { "name": "adjust-bad-target", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "SHELF", "target_id": "ref_lot_seed", "delta": "1", "reason": "LOSS", "notes": "x" } },
  { "name": "adjust-bad-reason", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "1", "reason": "LOST", "notes": "x" } },
  { "name": "adjust-zero", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "0", "reason": "LOSS", "notes": "x" } },
  { "name": "adjust-empty-notes", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "1", "reason": "LOSS", "notes": "" } },
  { "name": "adjust-missing-delta", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "reason": "LOSS", "notes": "x" } },
  { "name": "adjust-delta-text", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "abc", "reason": "LOSS", "notes": "x" } },
  { "name": "adjustments-list", "method": "GET", "path": "/api/adjustments" },
  { "name": "adjustments-list-lot", "method": "GET", "path": "/api/adjustments?target_type=LOT" },
  { "name": "adjustments-list-bad-type", "method": "GET", "path": "/api/adjustments?target_type=SHELF" },
  { "name": "ledger-list", "method": "GET", "path": "/api/ledger" },
  { "name": "ledger-list-page-2", "method": "GET", "path": "/api/ledger?page=2&page_size=2" },
  { "name": "ledger-list-lot", "method": "GET", "path": "/api/ledger?event_type=MANUAL_ADJUSTMENT" },
  { "name": "ledger-verify", "method": "GET", "path": "/api/ledger/verify" },

  { "name": "take-create", "method": "POST", "path": "/api/stock-takes", "body": { "notes": null }, "capture": { "take1": "id" } },
  { "name": "take-list", "method": "GET", "path": "/api/stock-takes?page_size=50" },
  { "name": "take-list-bad-status", "method": "GET", "path": "/api/stock-takes?status=OPEN" },
  { "name": "take-get", "method": "GET", "path": "/api/stock-takes/{take1}" },
  { "name": "take-get-unknown", "method": "GET", "path": "/api/stock-takes/no-such-take" },
  { "name": "line-add-coin", "method": "POST", "path": "/api/stock-takes/{take1}/lines", "body": { "ref_type": "COIN_STOCK", "ref_id": "ref_coin_lira", "counted_qty": 4 }, "capture": { "line1": "id" } },
  { "name": "line-add-ounce", "method": "POST", "path": "/api/stock-takes/{take1}/lines", "body": { "ref_type": "OUNCE_STOCK", "ref_id": "ref_oz_bar", "counted_qty": 0 }, "capture": { "line2": "id" } },
  { "name": "line-add-duplicate", "method": "POST", "path": "/api/stock-takes/{take1}/lines", "body": { "ref_type": "COIN_STOCK", "ref_id": "ref_coin_lira", "counted_qty": 1 } },
  { "name": "line-add-bad-ref-type", "method": "POST", "path": "/api/stock-takes/{take1}/lines", "body": { "ref_type": "PRODUCT", "ref_id": "ref_prod_chain", "counted_qty": 1 } },
  { "name": "line-add-unknown-ref", "method": "POST", "path": "/api/stock-takes/{take1}/lines", "body": { "ref_type": "COIN_STOCK", "ref_id": "no-such-coin", "counted_qty": 1 } },
  { "name": "line-add-negative", "method": "POST", "path": "/api/stock-takes/{take1}/lines", "body": { "ref_type": "COIN_STOCK", "ref_id": "ref_coin_half", "counted_qty": -1 } },
  { "name": "line-edit", "method": "PATCH", "path": "/api/stock-takes/{take1}/lines/{line1}", "body": { "counted_qty": 6 } },
  { "name": "line-edit-unknown", "method": "PATCH", "path": "/api/stock-takes/{take1}/lines/no-such-line", "body": { "counted_qty": 6 } },
  { "name": "line-add-spare", "method": "POST", "path": "/api/stock-takes/{take1}/lines", "body": { "ref_type": "COIN_STOCK", "ref_id": "ref_coin_half", "counted_qty": 8 }, "capture": { "line3": "id" } },
  { "name": "line-delete", "method": "DELETE", "path": "/api/stock-takes/{take1}/lines/{line3}" },
  { "name": "take-submit", "method": "POST", "path": "/api/stock-takes/{take1}/submit" },
  { "name": "take-submit-again", "method": "POST", "path": "/api/stock-takes/{take1}/submit" },
  { "name": "line-add-after-submit", "method": "POST", "path": "/api/stock-takes/{take1}/lines", "body": { "ref_type": "COIN_STOCK", "ref_id": "ref_coin_half", "counted_qty": 8 } },
  { "name": "line-edit-after-submit", "method": "PATCH", "path": "/api/stock-takes/{take1}/lines/{line1}", "body": { "counted_qty": 7 } },
  { "name": "line-delete-after-submit", "method": "DELETE", "path": "/api/stock-takes/{take1}/lines/{line1}" },
  { "name": "line-reject-short-reason", "method": "POST", "path": "/api/stock-takes/{take1}/lines/{line1}/reject", "body": { "reason": "no" } },
  { "name": "line-approve-no-variance", "method": "POST", "path": "/api/stock-takes/{take1}/lines/{line2}/approve" },
  { "name": "line-approve", "method": "POST", "path": "/api/stock-takes/{take1}/lines/{line1}/approve" },
  { "name": "line-approve-again", "method": "POST", "path": "/api/stock-takes/{take1}/lines/{line1}/approve" },
  { "name": "take-get-closed", "method": "GET", "path": "/api/stock-takes/{take1}" },
  { "name": "take2-create", "method": "POST", "path": "/api/stock-takes", "body": { "notes": "Second count" }, "capture": { "take2": "id" } },
  { "name": "take2-line", "method": "POST", "path": "/api/stock-takes/{take2}/lines", "body": { "ref_type": "COIN_STOCK", "ref_id": "ref_coin_lira", "counted_qty": 2 }, "capture": { "line4": "id" } },
  { "name": "take2-submit", "method": "POST", "path": "/api/stock-takes/{take2}/submit" },
  { "name": "take2-reject", "method": "POST", "path": "/api/stock-takes/{take2}/lines/{line4}/reject", "body": { "reason": "Recount tomorrow" } },
  { "name": "take2-reject-again", "method": "POST", "path": "/api/stock-takes/{take2}/lines/{line4}/reject", "body": { "reason": "Recount tomorrow" } },
  { "name": "take3-create", "method": "POST", "path": "/api/stock-takes", "body": { "notes": null }, "capture": { "take3": "id" } },
  { "name": "take3-submit-empty", "method": "POST", "path": "/api/stock-takes/{take3}/submit" },
  { "name": "take-list-closed", "method": "GET", "path": "/api/stock-takes?status=CLOSED" },
  { "name": "ledger-stock-takes", "method": "GET", "path": "/api/ledger?ref_type=stock_take" },
  { "name": "ledger-approvals", "method": "GET", "path": "/api/ledger?event_type=STOCK_TAKE_LINE_APPROVED" },
  { "name": "ledger-verify-after", "method": "GET", "path": "/api/ledger/verify" },
  { "name": "zakat-live-after", "method": "GET", "path": "/api/zakat" },
  { "name": "reconcile-units-after", "method": "GET", "path": "/api/inventory/reconcile-units" },

  { "name": "adjust-product-remove", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "PRODUCT", "target_id": "ref_prod_chain", "delta": "-1", "reason": "THEFT", "notes": "Missing chain" } },
  { "name": "adjust-product-restore", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "PRODUCT", "target_id": "ref_prod_chain", "delta": "1", "reason": "CORRECTION", "notes": "Found it" } },
  { "name": "adjust-product-two", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "PRODUCT", "target_id": "ref_prod_chain", "delta": "2", "reason": "CORRECTION", "notes": "Restock" } },
  { "name": "adjust-product-half", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "PRODUCT", "target_id": "ref_prod_chain", "delta": "0.5", "reason": "CORRECTION", "notes": "x" } },
  { "name": "adjust-product-sold-remove", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "PRODUCT", "target_id": "ref_prod_sold", "delta": "-1", "reason": "LOSS", "notes": "x" } },
  { "name": "adjust-product-sold-restock", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "PRODUCT", "target_id": "ref_prod_sold", "delta": "1", "reason": "CORRECTION", "notes": "Returned to stock" } },
  { "name": "adjust-product-melted", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "PRODUCT", "target_id": "ref_prod_melted", "delta": "1", "reason": "CORRECTION", "notes": "x" } },
  { "name": "adjust-lot-four-places", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "-0.0005", "reason": "LOSS", "notes": "x" } },
  { "name": "adjust-lot-huge", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "99999999999", "reason": "CORRECTION", "notes": "x" } },
  { "name": "adjust-lot-above-column", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "LOT", "target_id": "ref_lot_seed", "delta": "9999999.000", "reason": "CORRECTION", "notes": "x" } },
  { "name": "line-add-string-qty", "method": "POST", "path": "/api/stock-takes/{take3}/lines", "body": { "ref_type": "OUNCE_STOCK", "ref_id": "ref_oz_half", "counted_qty": "5" } },
  { "name": "take4-create", "method": "POST", "path": "/api/stock-takes", "body": { "notes": "Count before a sale" }, "capture": { "take4": "id" } },
  { "name": "take4-line", "method": "POST", "path": "/api/stock-takes/{take4}/lines", "body": { "ref_type": "COIN_STOCK", "ref_id": "ref_coin_half", "counted_qty": 8 } },
  { "name": "take4-sale", "method": "POST", "path": "/api/adjustments", "body": { "target_type": "COIN_STOCK", "target_id": "ref_coin_half", "delta": "-1", "reason": "CORRECTION", "notes": "Sold during the count" } },
  { "name": "take4-submit", "method": "POST", "path": "/api/stock-takes/{take4}/submit" },
  { "name": "ledger-verify-end", "method": "GET", "path": "/api/ledger/verify" }
]
```

- [ ] **Step 4: Write `stock.contract.test.ts`**
  - **Set-up:** as phase-05's contract test (`createTestDatabase`, `seedReferenceUsers`, `seedDatabase`), then `runSqlFile(url, 'tools/ref/seed-catalog.sql')` and `runSqlFile(url, 'tools/ref/seed-stock.sql')`, then `buildApp` with the contract config (auto-post off, blank Discord webhook).
  - **Planned differences** (`node422` for body 422s):

    | Step | Why | Node's answer |
    |---|---|---|
    | `zakat-live`, `zakat-live-after` | I7 | `gold_rate_24k: "100.00"` (Python `"100.0"`) |
    | `zakat-snapshot`, `zakat-snapshot-get`, `zakat-snapshots` | I7 | `integrity_ok: true` |
    | `ledger-list` | I7 | the `ZAKAT_SNAPSHOT_CREATED` item's `payload.gold_rate_24k` is `"100.00"` |
    | `zakat-snapshot-missing-date`, `adjust-missing-delta` | 422 redaction | `nullInputs` |
    | `zakat-snapshot-year-zero` | only if Python answered 500 | 422 `date_parsing` "Input should be a valid date in the format YYYY-MM-DD, year 0 is out of range" at `assessment_date` (Phase 6's `dateField`; C6) |
    | `reconcile`, `reconcile-alert` | stable order, scale 3 | drifts sorted by `(supplier_id, unit, karat)`; the orphan's `computed` is `"0.000"` |
    | `reconcile-units`, `reconcile-units-after` | I5 | the `REF-COIN-HALF` and `REF-OZ-HALF` rows removed; `drift_count` − 2 |
    | `line-delete` | 204 | `noContentType` |
    | `adjust-product-two` | I2 | 201 `AdjustmentOut`, `delta: "2.000"` |
    | `adjust-product-half` | I2 | 422 `delta must be an integer for PRODUCT adjustments` |
    | `adjust-product-sold-remove` | I2 | 422 `Adjustment would push on_hand_qty below zero: current 0, delta -1` |
    | `adjust-product-sold-restock` | I2 | 201 `AdjustmentOut`, `delta: "1.000"` |
    | `adjust-product-melted` | I2 | 409 `Cannot adjust REF-MELT-0001: it was melted.` |
    | `adjust-lot-four-places` | I4 | 422 `decimal_max_places {decimal_places: 3}`, input `'-0.0005'` |
    | `adjust-lot-huge` | I4 (Python 500) | 422 `decimal_whole_digits {whole_digits: 9}` |
    | `adjust-lot-above-column` | I4 (Python 500) | 422 `Adjustment would push lot remaining above 9999999.999: current 78.750, delta 9999999.000` |
    | `line-add-string-qty` | strict integers | 422 `int_type` at `counted_qty`, input `'5'` |
    | `take4-submit` | I6 | the line: `expected_qty_at_submit` 8, `variance` 0, `NO_VARIANCE`, `resolved_*` set; the take `CLOSED` with `closed_at` set (Python: 7, +1, PENDING, SUBMITTED) |
    | `ledger-verify-end` | I2, I4, I6 | `total_rows` and `head_row_count` are Python's + 2 (Node: +1 product-two, +1 sold-restock, +1 `STOCK_TAKE_CLOSED`, −1 four-places) |

    If the recording shows Python's answer already equal to Node's for a row, drop that row. If a Pydantic wording differs on a step expected to match, fix Node's wording, not the recording.
  - **`NOT_IN_THE_RECORDING`**, each with an existing `pinnedBy`:

    | Difference | Pinned by |
    |---|---|
    | I1 races (lot, coin, product) and the lot lock mode | `test/integration/routes/adjustments.test.ts` |
    | I2 status rules (SOLD at 0, AVAILABLE above, INACTIVE), `PRODUCT_STOCK_ADJUSTED` payload; column-bound 422s; 255-character `target_id` | same |
    | Lot-loss posting on the Beirut day, half-even cost (G9) | `test/integration/routes/adjustments-gl.test.ts` |
    | I6 approve after a sale; the count-time number re-read on edit; the fallback for a line without one | `test/integration/routes/stock-takes.test.ts` |
    | Stock-take races: double submit, double approve, close once; a line add waits for the take lock; 255-character `ref_id`; 414 | same |
    | I7 tampering → `integrity_ok` false; a rate of 2650.40; the no-rate 503 text | `test/integration/routes/zakat.test.ts` |
    | One statement for reconcile, holdings and verify (query counts) | `test/integration/core/reconcile.test.ts`, `test/integration/core/zakat.test.ts`, `test/integration/core/inventory-ledger.test.ts` |
    | The Discord message text | `test/unit/core/reconcile.test.ts`, `test/integration/routes/inventory-reconcile.test.ts` |
    | NUL in text, path or query → 422; bounded `since`/`until`; trailing slash → 404 | `ledger.test.ts`, `adjustments.test.ts`, `stock-takes.test.ts`, `zakat.test.ts` |
  - **Tests:**
    - `"every planned difference names a recorded step"`
    - `"every NOT_IN_THE_RECORDING entry is pinned by a file that exists"`
    - `"Node matches the FastAPI recording for phase 07, apart from the planned fixes"` (60 s timeout)
- [ ] **Step 5: Record**
  1. Start the feed stub and `tools/ref/run-ref.sh &` fresh, and wait for `/health`.
  2. Run `psql jewelry_ref -f tools/ref/reset-ref.sql && psql jewelry_ref -f tools/ref/seed-catalog.sql && psql jewelry_ref -f tools/ref/seed-stock.sql && npm run record -- phase-07`.
  3. Stop uvicorn and confirm port 8000 is free. Check `grep -c eyJ test/contract/phase-07/recording.json` → 0.
  4. Check the recording shows what this plan expects:
     - `zakat-snapshot` has `integrity_ok: false` (the I7 bug at rate 100.00)
     - `reconcile-units` has the four drifts
     - `take-submit` freezes line1 at expected 5, variance +1, and line2 as `NO_VARIANCE`
     - `line-approve` returns `APPROVED`
     - `take4-submit` shows expected 7, variance +1
- [ ] **Step 6: Run and commit**
  - Run: `npx vitest run test/contract test/tools/record.test.ts && npm run lint && npm run typecheck`. Expected: all pass, and the earlier phases' replays are unchanged.
  - `git commit -m "test(contract): phase-07 recording with id capture, replayed with planned differences (I2, I4, I5, I6, I7)"`

### Task 11: Phase 7 close-out

**Files:**
- Create: `reports/phase-07.md` (generated)
- Modify: `reports/equivalent-mutants.json`, tests where mutants survive

- [ ] **Step 1: One combined whole-branch review** (opus): `superpowers:requesting-code-review` + `ponytail:ponytail-review` + the `security-audit` lens on `main..feat/phase-7-stock-zakat`, plus the frontend `node-backend` commit. Focus:
  - `requireAdmin` on all 19 routes
  - no 500 on any body, query or path input (NUL, huge numbers, arrays, nested objects, year 0)
  - every lock taken first and `FOR NO KEY UPDATE`; the stock-take, then the unit row, then the head order
  - mass assignment through extra keys (`status`, `expected_qty_at_count`, `on_hand_qty` in a line body)
  - SQL built only through Drizzle or parameterised `sql`
  - the zakat hash fields
  - the Discord text carrying only names and numbers
- [ ] **Step 2: One fix wave.** Small fixes may go in directly; each one gets its test.
- [ ] **Step 3: ONE mutation run.**
  1. Copy `backend-new/reports/mutation/stryker-incremental.json` (main checkout) into this worktree's `reports/mutation/`.
  2. `npm run test:coverage && npm run mutation`.
  3. Kill every survivor with a sharper test, or list it in `equivalent-mutants.json` with the reason. Likely candidates: the unreachable `Line has no variance` 409, and the submit 404 for a vanished target. Never lower a target or widen an exclude.
- [ ] **Step 4: Metrics gate.** `npm run metrics -- phase-07`. Expected: exit 0, with `src/core` at 95/90/85, the rest at 85/80/70, complexity ≤ 10, and 0 tsc, ESLint or `any` errors. Commit with `git commit -m "chore: phase 07 metrics report"`.
- [ ] **Step 5: ZAP baseline** (`zap-scan`) against `http://localhost:8001`: a throwaway local database, an admin session. The app is the owner's own.
- [ ] **Step 6: `playwright-cli` click-through.**
  - **Setup:** a throwaway database with `npm run db:migrate && npm run db:seed` and `seed-catalog.sql`; Node on :8001 in development mode; the frontend `node-backend` on :3000 with the same `JWT_SECRET`.
  - **Steps:**
    1. **`/admin/inventory/lots`:** adjust the seed lot −2.5 g, then +1.25 g. The remaining grams update. −500 g shows the 422 text.
    2. **Products → coins and bars:** add 2 Lira; remove 1 bar; 1.5 shows the integer text.
    3. **Products list:** adjust the chain −1, and it shows 4. Adjust a sold item +1; it is back in the list and found by the till scan.
    4. **`/admin/stock-take`:**
       1. Start a take.
       2. Count the Lira and the bar.
       3. Sell a coin through an adjustment.
       4. Submit. No false variance shows (I6).
       5. Approve one line and reject one with a reason. The take closes.
    5. **`/admin/inventory/reconcile`:** run it with and without the alert box.
    6. **`/admin/ledger`:** filter by `MANUAL_ADJUSTMENT`, `PRODUCT_STOCK_ADJUSTED` and a ref id. Run the supplier reconcile panel.
    7. **`/admin/zakat`:** the live summary; take a snapshot. It shows as intact (I7).
  - Take screenshots. Fix what looks wrong, with a test per fix.
- [ ] **Step 7: Chain checks on that database.** `GET /api/ledger/verify` → `intact`. `verifyInventoryChain` prints `ok: true`.
- [ ] **Step 8:** `superpowers:finishing-a-development-branch`: squash merge, push, then `/graphify . --update` from the project root. The frontend `node-backend` branch stays unmerged until Phase 14.

---

## Self-review

- **Spec coverage:**
  - Design Phase 7 routes:
    - ledger list and verify: Task 1
    - adjustments: Tasks 2–4
    - stock-take, all 9: Tasks 5–6
    - the two reconciles: Task 7
    - zakat, all 4: Task 8
    - all recorded and replayed: Task 10
  - Fixes:
    - I1: Tasks 2 and 3 (races, lock mode)
    - I2 adjustment half: Task 3, plus the screen in Task 9
    - I5: Task 7
    - I6: Tasks 5 and 6
    - I7: Task 8
    - I4 adjustment half: Task 2
    - G9 lot-loss date: Task 4
  - Design §10 race tests: two consumers on one lot (Task 2); two appends to the chain at once (Tasks 2, 3 and 6).
  - The Phase 5 carry: Adjustment 11 and Task 5.
  - The ported Python tests are named in each task.
- **Types:**
  - `AdjustmentIn`, `AdjustmentRow`, `TakeRow`, `LineRow`, `UnitDrift`, `SupplierDrift`, `HoldingRow`, `ZakatHoldings`, `ZakatSummary` and `SnapshotValues` are each defined once.
  - Phase 6's `AdjustmentDoc` and `postAdjustment` are used exactly as its Task 8 states.
  - `adjustUnitStock` is the only writer of coin and bar quantities by hand. Task 6 calls it; it does not copy it.
- **Precedence:** every refusal order is Python's, with the lock moved first (G4) for the line routes.
- **Proportion:** the code blocks are the two reconcile and holdings SQL statements (where the fix lives) and `requests.json` (load-bearing order). Everything else is signatures, values and test names.

## Open points for the owner

Answer "use recommendations", or pick per point. The plan is written with the recommended defaults.

1. **What a product stock adjustment does to the item's state (I2).**
   - (a) **The count goes up or down. At 0 the item reads SOLD, and above 0 AVAILABLE, so it is back at the till. A melted item is refused.** Cost: an item melted by mistake cannot be brought back by an adjustment; that needs Phase 8's melt correction.
   - (b) The same, but a melted item may be adjusted back too. Cost: stock can reappear while its gold also sits in a lot, so zakat and the books count it twice.
   - **Recommended: (a).**
2. **The name of a product adjustment in the tamper-sealed history.**
   - (a) **A new entry type, "product stock adjusted", carrying the counts before and after, like coins.** The history screen's filter list gains it. Cost: one new name.
   - (b) Keep Python's "product status changed" with the counts added. Cost: the name says "status" for a count change, and old and new entries mean different things.
   - **Recommended: (a).**
3. **A screen to adjust a product's stock.** Today no screen can change a product's count: the edit form hides the quantity (Phase 5), and its hint points to adjustments.
   - (a) **An "Adjust stock" button on the products list, reusing the coins' dialog.** Cost: a small frontend change on the `node-backend` branch.
   - (b) Backend only for now. Cost: staff cannot correct a product count from any screen until a later phase.
   - **Recommended: (a).**
4. **Where the stock-take keeps the count-time system number (I6).**
   - (a) **A new database column, filled when staff enter or correct a count.** The screens see the same fields as today. Cost: one small migration.
   - (b) No new column: the number goes into the existing "expected at submit" field while counting. Cost: the screen shows an "expected" figure during the count (it shows none today), and the field's name no longer says what it holds.
   - **Recommended: (a).**
5. **Two consumers on one lot (I1).** Design §9 asks for this race test in Phase 7. In Phase 7 the only thing that takes grams from a lot is an adjustment. Design §10 also names "two payments drawing on the same lot", which is Phase 11's supplier gold payment.
   - (a) **Phase 7 races two adjustments on one lot (and on one coin type and one product). The shared "take grams from a lot" helper, and its race test with a melt or a payment, arrive with their first user (Phase 8 melts, Phase 11 payments).** Cost: none now; Phases 8 and 11 must carry the test.
   - (b) Build that helper now, for later phases. Cost: code nobody calls for a phase or more.
   - **Recommended: (a).**
6. **Accounting entries for the other adjustments.** With auto-posting on, Python books only a lot loss.
   - (a) **Keep Python's rule.** A coin, bar or product loss, and any gain, changes stock but not the books. Cost: with auto-posting on, inventory in the books drifts from the shelf after such adjustments, until the accountant posts a manual entry.
   - (b) Post them all. Cost: a posting rule for coins (no cost basis is stored) and for gains, which needs the accountant.
   - **Recommended: (a), revisit with the accountant before launch.**
7. **The stock reconcile covering products.** Products are now counted by quantity (I2), but Python's reconcile checks coins and bars only.
   - (a) **Coins and bars only, as Python.** Cost: a product count that drifts from its history is found only by a physical check.
   - (b) Add products. Cost: their history spans creation, purchases, sales, buybacks and melts; about a day more work.
   - **Recommended: (a).**
8. **How the comparison with the old system covers stock-takes.** Most stock-take routes need the id of a take created moments earlier.
   - (a) **Teach the recording tool to carry that id from one answer to the next request, on both sides.** Whole stock-takes are compared from creation to close. Cost: about 15 lines of tooling.
   - (b) Load ready-made stock-takes from a seed file. Cost: creation and counting are never compared with the old system.
   - **Recommended: (a).**

**Contradictions found between the sources** (the plan follows the recommended reading):
- **C1.** The brief asks for TDD tasks. Design §8 and §11 fix the owner's order: code, then tests, then mutation, then metrics. The plan follows §11, as Phase 6 does: each task writes its code, then its tests. **Recommended: keep §11.**
- **C2.** Design §9 names the I1 race as "two consumers on one lot". §10 names "two payments drawing on the same lot", which Phase 7 has no route for. See open point 5.
- **C3.** Audit I7's fix says it "also clears the false alarm on snapshots already saved". Design §7 and §9 move the fingerprint to Node's own format, so a Python-written snapshot would read as tampered under Node. No such snapshot exists, because Node starts on an emptied database (design §11). **Recommended:** keep Node's format. If launch data ever imports old snapshots, re-fingerprint them at import.
- **C4.** Phase 6's plan adds `runSql(db, path)`. Phase 5 already built `runSqlFile(url, path)` for the same job. **Resolved (controller, 2026-12-03):** Phase 6's pre-flight Ruling 9 already switched Phase 6 to `runSqlFile`; Phase 7 uses it too.
- **C5.** The Phase 5 ledger carries "stock_take_lines soft reference not guarded on hard delete" to this phase. A stock-take line can name only a coin or bar type, and those have no hard delete. **Recommended:** nothing to guard; Task 5 pins it (Adjustment 11).
- **C6.** Phase 6's planned `dateField` checks month and day but not year 0. `'0000-06-01'` would reach Postgres and fail with a 500 on a zakat snapshot. **Resolved (controller, 2026-12-03):** Phase 6 Task 1 (commit f64af02) built `dateField` with the year-0 refusal in Pydantic's exact wording (type `date_parsing`, "…year 0 is out of range", checked after month and day as Pydantic does). Phase 7 reuses it; Task 1 adds nothing to `fields.ts` for dates.

## Owner decisions


Owner answered "Use recommendations" (2026-12-03):
1. A product adjustment changes the count; 0 reads SOLD, above 0 AVAILABLE; a melted item is refused (1a).
2. A new history entry, "product stock adjusted", with the counts before and after (2a).
3. An "Adjust stock" button on the products list, reusing the coins dialog (3a).
4. A new column holds the stock-take's count-time system number (4a).
5. Race two adjustments on one lot, one coin type and one product now; the shared "take grams from a lot" helper and its race test arrive with melts (Phase 8) and supplier gold payments (Phase 11) (5a).
6. Keep Python's posting rule: only a lot loss posts; revisit with the accountant before launch (6a).
7. Stock reconcile stays coins and bars only (7a).
8. The recording tool carries a created id into the next request (8a).

Contradictions: C1 keep design §11 (code, then tests); C2 see 5; C3 keep Node's fingerprint format, re-fingerprint only if old snapshots are ever imported; C4 and C6 resolved by Phase 6 (Ruling 9; Task 1 f64af02); C5 nothing to guard, Task 5 pins it.
