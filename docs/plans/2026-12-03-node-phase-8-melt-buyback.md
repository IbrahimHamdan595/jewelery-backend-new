# Node Rebuild: Phase 8 (Melt, Polish and Buybacks) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve the 7 Phase 8 routes from Node with Python's shapes and messages: walk-in buybacks (quote, create, list, get, receipt), melt and polish. Add one new route, undo a melt recorded by mistake (open point 2). The phase fixes I3 (quantity on melt) and I8 (a polish that changes weight or karat posts to the books). It keeps the 2% rate-drift check and the stale-rate guard, and closes the Phase 4 carry on ack timestamps.

**Architecture:**
- **Core (`src/core/`), split by responsibility:**
  - `buyback-price.ts` (pure): Python's buyback formula with its half-up rounding, its three refusal texts, the margin choice, and the 2% drift check.
  - `buybacks.ts`: the four buyback kinds. Pure gold becomes a lot, coins and bars add to stock, and a used piece waits for melt or polish. One `walkin_buybacks` row is written per buyback: it is the history row Phase 7's reconcile reads.
  - `melts.ts`: melt a product (I3: a quantity) or a used buyback into a new lot, and undo a melt.
  - `polish.ts`: turn a used buyback into a product (I8 posting in Task 8).
  - `receipt.ts` (pure, plus one read): the shared receipt shape and the store header. Phase 10 adds the sale receipt here.
- **Routes:** `src/routes/buybacks/`, `src/routes/melts/`, `src/routes/polish/`. They follow Phases 2–7: `preValidation` auth hooks, Zod schemas with Pydantic-shaped 422s, one transaction per write, and the house lock order.
- **Every lock is taken first, then checked (G4).** The business row is locked `FOR NO KEY UPDATE` (a coin or bar type, a product, a used buyback; for an undo, the lot and then its source). Then the inventory-ledger head is locked through `appendInventoryEvent`. With auto-posting on, Phase 6's GL lock follows inside `postBuyback` or `postMelt`.
- **The gold rate** comes from Phase 4's shared 1 s cache (`rates`, decorated `goldRates`) through `currentRate`. The stale-rate guard (`assertRateAcceptable`, `recordStaleRateAck`) and the drift check run before anything is written.
- **Contract:** Python's answers are recorded as phase-08 against `jewelry_ref` (seed-catalog plus a new seed-buyback file) and replayed against Node. The recording reuses Phase 7's id capture for the created buybacks.
- Choices made for scalability rather than copied from Python are marked **[SCALE]**.

**Tech Stack:** Fastify 5.12.8, TypeScript 6 strict ESM with `.js` import suffixes, Zod 4.6.7, Drizzle 0.45.4 / drizzle-kit 0.31.11 on Postgres 17, decimal.js 10.6.0 (through `src/core/money.ts`), Vitest 5.1.2, StrykerJS 10.1.1. **No new dependencies and no migration.** Every Drizzle call this plan pins is already used in the code (`.for('no key update')`, `.returning()`, `sql` templates, `json ->>`). Check Context7 before using any other library API.

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 8, §§5–8, §10 (race tests on real Postgres), §11 and §11a.
- `backend-new/docs/feature-guide.md`: "Phase 8 — Melt, polish and buybacks".
- `backend-new/docs/audit-2026-11-29.md`:
  - I3 and I8
  - I1, its lot half: carry (a) and C1
  - I4 limits on grams and money inputs, I11 (melted lots keep their product; Phase 5 already refuses the hard delete)
  - G9 (the Beirut day of the postings, inside Phase 6)
- Carries:
  - Phase 7 pre-flight R25 and owner decisions 1a and 5a: carries (a)–(d), in "Adjustments" below
  - `backend-new/docs/plans/phase-0-1-followups.md` § Phase 8: ack timestamps get a round-trip check
- Python reference (read-only), in `jewelry_backend/`:
  - API: `app/api/buybacks.py`, `melts.py`, `polish.py`
  - Core: `app/core/pricing.py` (`compute_buyback_price`, `_round`), `gold_guard.py`, `gold_api.py` (`get_current_gold_rate`), `receipt.py` (`build_buyback_receipt`, `_store_header`), `gl_postings.py` (`post_buyback`, `post_melt`, `_cogs_cost_for_item`), `inventory.py` (`consume_from_lot`: its only caller is `suppliers.py:398`), `ledger.py` (event names), `daterange.py` (`parse_calendar_filter`)
  - Schemas: `app/schemas/buyback.py`, `transitions.py`, `receipt.py`, `lot.py`, `product.py`, `gold_rate.py` (`StaleRateAck`)
  - Tests ported below: `test_buyback_pricing`, `test_gold_guard_endpoints` (buyback half), `test_receipt_builders` (buyback shape), `test_receipt_endpoints` (4.3), `test_gl_postings_buyback_melt_adj` (buyback and melt, at route level). `tests/gl_replay_oracle.py` and `app/core/gl_replay.py` show a melt posts under source `MELT` with the lot id, dated by its MELT ledger event.
- Frontend callers, in `jewelry_frontend/src/` (branch `node-backend`):
  - `app/pos/buyback/page.tsx`: the quote and each kind's POST. It reads the quote's `rate_24k, rate_source, rate_is_stale, karat, purity_rate, effective_rate_per_gram, buy_price, margin_mode, margin_value`, and `id` from the POST.
  - `app/pos/buyback-receipt/[id]/page.tsx` and `components/shared/Receipt.tsx` (it prints `unit_price` through `formatUSD`); `app/admin/inventory/buybacks/page.tsx` (list, polish, buyback melt); `app/admin/orders/page.tsx` (Buybacks tab, `granularity` and `date`); `app/admin/products/[id]/page.tsx` (product melt); `app/admin/inventory/lots/page.tsx`; `types/api.ts`.

**Prerequisite:** Phases 4 and 5 are merged into `main` of `backend-new` (merge order 4 → 5 → 6 → 7 → 8). Branch `feat/phase-8-melt-buyback` is cut from that `main`. Phases 6 and 7 need not be merged (Adjustment 1).

---

## Adjustments for parallel phases

These override the tasks below where they differ.

1. **Order of work (Phase 6 and Phase 7 dependencies).** Phase 8 may start in its own worktree `backend-new-phase-8` before Phases 6 and 7 merge, cut from the newest available tip (Phase 7's branch).
   - Task 8 (the postings) calls Phase 6's `postBuyback` and `postMelt`, which do not exist yet. It also calls `lockGlChain`, `findLiveEntry`, `findReversal` and `reverseEntry`, which are built on the Phase 6 branch but are not on Phase 7's tip.
   - Task 10 (the recording) needs Phase 7's id capture (its Task 10).
   - Every other task runs on Phase 7's tip.
   - Task 8 waits until the controller has rebased this branch onto the Phase 6 branch, after Phase 6's posting functions (its Task 8) are committed and reviewed. Task 10 waits for Phase 7's Task 10 and a rebase. The controller sequences both. An implementer that finds a Phase 6 posting name or Phase 7's `capture` missing reports NEEDS_CONTEXT instead of inventing it.
   - The small shared helpers in the table below follow the shared-name rule instead.
2. **Migrations.** Phase 8 adds none. If an owner decision adds one, generate it with drizzle-kit after Phase 7's `stock_take_count_time`:
   - Its number is whatever drizzle-kit assigns. Never hard-code it, and never hand-merge `drizzle/meta/_journal.json`.
   - On a journal conflict during a rebase, drop Phase 8's SQL, snapshot and journal entry, rebase, and generate again.
3. **Files other phases also edit:** `src/core/inventory-ledger.ts` (`INVENTORY_EVENT`), `src/core/fields.ts` (`intField`), `src/core/gold-guard.ts`, `src/core/datetime-out.ts`, `src/app.ts`, `src/routes/products/schemas.ts` and `routes.ts` (two exports), `test/helpers/app.ts` (`holdRowLock`'s table list), `tools/ref/README.md`. A rebase conflict there is a union: keep both sides.
4. **Shared fields** (`src/core/fields.ts`): every free-text input and every string path or query parameter uses `textField`, or a NUL becomes a Postgres 22021 500. Text that lands in a btree index uses `shortTextField`.
5. **Locks** (Phase 3 Ruling 8): a row that FKs from other requests can point at is locked `FOR NO KEY UPDATE`, never `FOR UPDATE`. The lock order is the business row first, then the inventory head, then the GL head. Phase 8 has no hard delete, so it takes no `FOR UPDATE` lock.
6. **Routes:** `prefixTrailingSlash: 'no-slash'` goes on every `/` route, with a trailing-slash → 404 test. It does nothing on other paths, so it is not added there.
7. **Contract registers:** a narrow `planned` list plus a `NOT_IN_THE_RECORDING` register whose `pinnedBy` tests exist. The recording runs the Python reference on port 8000 against `jewelry_ref` only. The controller serialises it with other phases' recordings (one reference at a time).
8. **Frontend:** Task 9 edits `jewelry_frontend` on the shared `node-backend` branch. The controller serialises frontend edits with other phases.
9. **Leaner close-out:** Task 11 is the lean close-out. The controller may make small review fixes directly.
10. **CPU:** while another phase's mutation run is going, run only single test files. The first full `npm test` waits until that run ends.
11. **Moved helpers.**
    - `readSnapshot` is imported from `src/db/client.ts` once Phase 6's e9397fb is in the base. Before that, it comes from `src/routes/query.ts` (Phase 7's rebase carry).
    - Phase 7 keeps one set of lock-wait helpers at its rebase: its `holdRowLock`/`waitForLockWaiters`, or Phase 6's `hold`/`release`/`waiters`/`untilWaiting`. Phase 8 uses whichever set survives, and adds `walkin_buybacks` to the table list.
12. **Carries addressed to Phase 8** (Phase 7 pre-flight R25 and owner decisions):
    - **(a) "Two consumers on one lot" (owner decision 5a).** A Python melt creates a lot and never takes grams from one (C1). Phase 8 still races everything it has on one lot: Task 7 races an undo against a lot adjustment, which provably waits and ends in the serial result. Whether the shared "take grams" helper moves to Phase 11 is open point 4.
    - **(b) Every coin or bar quantity change keeps its history row.** Each coin or bar buyback writes one `walkin_buybacks` row with `kind`, the type id and `quantity`, and no route ever changes that row. Task 3 pins that Phase 7's `unitDrifts` stays clean after a buyback.
    - **(c) A melted product is refused by adjustments (owner decision 1a).** Task 7 builds the undo (open point 2).
    - **(d) RESERVED.** A melt refuses a RESERVED product, as Python does (only AVAILABLE or INACTIVE melt). Node never writes RESERVED, and Phase 8 writes it nowhere.
13. **Phase 0–1 carry (ack timestamps).** Task 1 adds the calendar round trip to the stale-rate ack, with Pydantic's wording, and Task 10 records the 422. Pydantic accepts years 1–99, so Node parses them exactly instead of refusing them (C2).

## Shared names with Phases 4–7 (built or planned)

The rule for names that are planned but not built: **if the name is on the base (or on the Phase 6 or 7 branch after a rebase) when the task starts, use it. Otherwise add it in the same file with exactly the planned signature and wording**, so whichever phase merges second gets a no-op or a trivial union. Phase 6's posting functions and Phase 7's `capture` are the exception: they wait (Adjustment 1).

| Name | File | Status | Used here for |
|---|---|---|---|
| `readRateRow`, `currentRate(row, cfg, nowMs?)`, `CurrentRate`, `RateCache`, `NO_RATE_DETAIL`; the `rates` cache decorated `goldRates` | `src/core/gold-rate.ts`, `src/app.ts` | built (Phase 4, main 9378c2a) | quote and buyback rate |
| `assertRateAcceptable(rate, ack, nowMs?)`, `recordStaleRateAck(tx, {…})`, `staleRateAckField`, `requiresAck` | `src/core/gold-guard.ts` | built (Phase 4, main 9378c2a) | the stale-rate guard |
| `epochMicros`, `isoformat`, `pydanticJson`, `pydanticJsonOrNull` | `src/core/datetime-out.ts` | built (Phases 2–5) | instants out; Task 1 fixes years 1–99 in `epochMicros` |
| `parseCalendarFilter`, `isCalendarDate`, `BEIRUT_TZ` | `src/core/daterange.ts` | built (Phase 4; `isCalendarDate` exported by Phase 6 Task 1, 8513dc7) | list day filter, ack calendar |
| `beirutDate(at)` | `src/core/daterange.ts` (not `beirut.ts`, per Phase 6 R6; C4) | built (Phase 6 Task 1, 8513dc7) | GL dates, inside Phase 6 |
| `Dec`, `roundHalfUp`, `roundHalfEven`, `toScale`, `money`, `fixedHalfEven` | `src/core/money.ts` | built (Phases 1–6; `fixedHalfEven` 8513dc7) | prices, drift, receipt |
| `Karat`, `KARATS`, `KARAT_PURITY`, `KARAT_LABEL`, `parseKarat` | `src/core/karat.ts` | built (Phases 4–5, 61692cd) | karat parsing, purity, receipt label |
| `nextItemCode(db, 'PRODUCT', karat)` | `src/core/item-code.ts` | built (Phase 5, 61692cd) | the polished product's code |
| `textField`, `shortTextField`, `minChars`, `maxChars`, `decimalString`, `intField`, `INT4_MAX`, `parseChoice` | `src/core/fields.ts` | built (Phases 3–7; `parseChoice` 0a5c62c) | every schema; Task 1 adds `gt` to `intField` |
| `queryInt`, `pageOffset`, `readSnapshot` | `src/routes/query.ts`; `readSnapshot` in `src/db/client.ts` after Phase 6's e9397fb | built | lists |
| `lotOut`; `productOut`, `PRODUCT_DECIMALS`; `photosField` and `categoryMissing` (private today) | `src/routes/lots/schemas.ts`, `src/routes/products/schemas.ts`, `src/routes/products/routes.ts` | built (Phase 5, 61692cd); Task 6 exports the two private ones | melt and polish output, polish body, polish's unknown category |
| `getSettings(db)`, `SettingsRow` | `src/core/settings.ts` | built (Phase 3) | margins, drift limit, receipt store |
| `INVENTORY_EVENT` (Phase 7 names), `appendInventoryEvent`, `verifyInventoryChain`, `inventoryChainReport` | `src/core/inventory-ledger.ts` | built (Phases 3, 5, 7 0a5c62c) | every write; chain checks |
| `LOT_GRAMS_MAX`, `UNIT` (exported coin and bar table map), `productStatusAfter`, `adjustLot`, `adjustProductStock` | `src/core/adjustments.ts` | built (Phase 7: f785e82, ee8610a, dcfb21e) | limits, the unit table, the undo's status, race partners |
| `unitDrifts(q)`; `holdingRows(q)` | `src/core/reconcile.ts`; `src/core/zakat.ts` | planned in Phase 7 Tasks 7 and 8, not built | carry (b) and I3 zakat tests, added at the rebase |
| `ContractRequest.capture`, `fillPath`, `captureVars` | `tools/record/contract-types.ts` | planned in Phase 7 Task 10, not built: **waits** | Task 10 |
| `postBuyback(tx, d: BuybackDoc, actorId): Promise<PostedEntry \| null>`, `type BuybackDoc = { id: string; occurredAt: string; karat: Karat \| null; weightGrams: string \| null; buyPriceUsd: string }` | `src/core/gl-postings.ts` | planned in Phase 6 Task 8, not built: **waits** | Task 8 |
| `postMelt(tx, d: MeltDoc, actorId): Promise<PostedEntry \| null>`, `type MeltDoc = { id: string; occurredAt: string; fromKarat: Karat; fromGrams: string; toKarat: Karat; toGrams: string; costUsd: string }` | `src/core/gl-postings.ts` | planned in Phase 6 Task 8, not built: **waits**. Its pre-flight R16 (each line's columns) and R17 (skip rules after the lock) change no name | Task 8 (melt, polish I8) |
| `lockGlChain(tx)`, `findLiveEntry(q, sourceType, sourceId)`, `findReversal(q, entryId)`, `reverseEntry(tx, {originalId, actorId, entryDate, memo?, openPeriod?})`, `SOURCE`, `PostedEntry` | `src/core/gl.ts` | built on the Phase 6 branch (a1722af, e9397fb): **waits with Task 8** | Task 8 (undo) |
| `verifyGlChain(db)` | `src/core/gl-chain.ts` | built on the Phase 6 branch (a1722af): waits with Task 8 | Task 8 tests |
| `harness`, `addUser`, `adminCookie`, `cashierCookie`, `roleCookie`, `ledgerRows`, `seedRate`, `holdRowLock`, `waitForLockWaiters` | `test/helpers/app.ts` | built (Phases 2–7; lock helpers 0a5c62c, 52d815b) | every integration test |
| `addProduct`, `addLot`, `addUnitType`, `addCategory`, `addReference`; `addOrder`, `addOrderLine`, `addBuyback(db, over)` | `test/helpers/catalog.ts`, `test/helpers/stock.ts` | built (Phase 5; Phase 7 0316c65, `addBuyback` dcfb21e) | fixtures |
| `accountingHarness`, `systemAccountId`, `openPeriodRow`, `countQueries` | `test/helpers/gl.ts` | built on the Phase 6 branch (e9397fb): waits with Task 8, except `countQueries` (shared-name rule) | Task 8; the [SCALE] counts |
| `runSqlFile`, `node422`, `nullInputs`, `seedReferenceUsers`, `replayRecording`, `PlannedDifferences` | `test/helpers/contract.ts` | built (Phases 2–5) | the phase-08 replay |

---

## Change list (read this first)

**backend-new**, branch `feat/phase-8-melt-buyback`. It is cut from Phase 7's tip, rebased onto the Phase 6 branch for Task 8 and onto Phase 7's for Task 10, then onto `main` after Phases 6 and 7 merge:

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-03-node-phase-8-melt-buyback.md` | new | A copy of this plan |
| `src/core/inventory-ledger.ts` | changed | `INVENTORY_EVENT` gains `BUYBACK_PURE_GOLD`, `BUYBACK_COIN`, `BUYBACK_OUNCE`, `BUYBACK_USED_PRODUCT`, `MELT`, `POLISH` (Python's names) and `MELT_UNDONE` (open point 2) |
| `src/core/fields.ts` | changed | `intField` takes `gt` (Pydantic's `greater_than`), for `quantity` |
| `src/core/gold-guard.ts` | changed | The ack timestamp gets Pydantic's month, day, year-0 and time-range refusals (Phase 0–1 carry) |
| `src/core/datetime-out.ts` | changed | `epochMicros` reads years 1–99 as given (`Date.UTC` maps them to 1900–1999) |
| `src/core/buyback-price.ts` | new | `buybackPrice`, `resolveMargin`, `assertRateDrift` (pure) |
| `src/core/buybacks.ts` | new | `createBuyback` and the three kind writers; `BUYBACK_UNIT`; the column-limit check |
| `src/core/receipt.ts` | new | `ReceiptOut`, `storeHeader`, `buybackReceipt` (pure), `buybackReceiptRow` (one read) |
| `src/core/melts.ts` | new | `meltProduct` (I3), `meltBuyback`, `undoMelt` |
| `src/core/polish.ts` | new | `polishBuyback` |
| `src/routes/buybacks/schemas.ts`, `routes.ts` | new | `GET /quote`, `POST /` (201), `GET /`, `GET /:id`, `GET /:id/receipt` |
| `src/routes/melts/schemas.ts`, `routes.ts` | new | `POST /` (201), `POST /:lotId/undo` (open point 2) |
| `src/routes/polish/schemas.ts`, `routes.ts` | new | `POST /` (201) |
| `src/routes/products/schemas.ts`, `routes.ts` | changed | Export `photosField` and `categoryMissing` (no behaviour change) |
| `src/app.ts` | changed | Registers buybacks (with `rates` and `gold`), melts and polish |
| `tools/ref/seed-buyback.sql` | new | Guarded DO block: one multi-unit product with a cost, five buybacks with fixed ids (one per state the recording needs), and the pure-gold buyback's lot |
| `tools/ref/README.md` | changed | Phase 08: run `seed-catalog.sql`, then `seed-buyback.sql`, after the reset |
| `test/helpers/app.ts` | changed | `holdRowLock`'s table list gains `walkin_buybacks` |
| `test/unit/core/buyback-price.test.ts`, `receipt.test.ts` | new | The ports of `test_buyback_pricing` and `test_buyback_receipt_shape`; drift and margin |
| `test/unit/core/fields.test.ts`, `gold-guard.test.ts`, `datetime-out.test.ts` | changed | `intField` `gt`; the ack refusals; years 1–99 |
| `test/integration/routes/buybacks.test.ts`, `buyback-reads.test.ts`, `melts.test.ts`, `polish.test.ts`, `melt-undo.test.ts`, `transitions-gl.test.ts` | new | Every route, every fix, the side effects, the races and the postings |
| `test/contract/phase-08/requests.json`, `recording.json`, `buyback.contract.test.ts` | new | The recording and its replay |
| `reports/phase-08.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend**, on branch `node-backend` (open points 1 and 2):

| File | New / changed | What goes in it |
|---|---|---|
| `src/app/admin/products/[id]/page.tsx` | changed | The melt dialog gets a "pieces to melt" box (1 to `on_hand_qty`, shown when more than 1 is on hand) and sends `quantity`. The weight placeholder becomes weight × pieces. |
| `src/app/admin/inventory/lots/page.tsx` | changed | An "Undo melt" button on a MELT lot that is still whole, opening a dialog with a required reason |
| `src/i18n/en.ts`, `src/i18n/ar.ts` | changed | The new labels, and `meltStatusNote` changed to "turns MELTED only when the last piece is melted" |
| `src/app/admin/products/[id]/page.test.tsx`, `src/app/admin/inventory/lots/page.test.tsx` | changed | Two tests each |

**Not changed, and why:**
- **No migration.** A melt's quantity lives in its sealed MELT ledger row, which the undo reads back. No table records a melt or a polish, as in Python.
- **No shared "take grams from a lot" helper** (open point 4, C1). No Phase 8 route takes grams from an existing lot.
- **No PDF.** The buyback receipt is JSON that the frontend prints, as in Python (Phase 14 does the PDFs).
- **No stripping of text.** Python strips nothing in these routes, so the `.strip()`/`.trim()` difference does not arise.
- **No new index** ([SCALE] 2 and 5).
- **No change to the stale-rate guard's rules** (Phase 4). Only the ack's timestamp parsing changes.
- **No GL posting for a buyback or melt beyond Python's.** A melt that keeps its karat and weight posts nothing, as in Python.

## Scalability decisions [SCALE]

Each decision is justified here once. The tasks refer back to it by number.

1. **The rate comes from the shared 1 s cache** (`rates.get()`, Phase 4), as Phase 5's price lookup does. Python reads the rate and the settings on every quote and buyback. The override and refresh routes already invalidate the cache.
2. **The buyback list is two indexed queries.** `count(*)` and the page run in one `readSnapshot`, `ORDER BY occurred_at DESC, id DESC`, which is a backward scan of `ix_walkin_buybacks_occurred_at`. The `kind` and `cashier_id` filters have their own indexes. `// shortcut: OFFSET paging; switch to keyset if buybacks pass ~1M rows`.
3. **A receipt is two queries.** One statement reads the buyback left-joined to its coin, bar, product and cashier names, and one reads the settings row. Python runs four or five.
4. **Writes never re-read.** Buybacks, lots, products and the undo answer from the `RETURNING` rows. Python refreshes after commit.
5. **The undo looks up two ledger rows** through `ix_inventory_ledger_ref` (`ref_type`, `ref_id`): the melt's own MELT row, and an earlier `MELT_UNDONE` on the lot. `payload` is `json`, so `payload->>'lot_id'` works (checked on `jewelry_ref`).

## Global Constraints

Everything in the Global Constraints of the Phase 1–7 plans still holds. Verified against the Phase 7 worktree (HEAD a1c241f), the Phase 6 worktree (HEAD 988da61) and `main` (9378c2a):
- **Stack:** as in the header. Money and grams use `Dec` (28 digits, ties to even, as Python's context). Numerics and timestamps stay strings.
- **Layout:** `src/` holds code only, `test/` tests only, `tools/` tooling. Core never imports from `src/routes/` (Phase 6 lesson). Output shapes (`buybackOut`, `meltOut`, `productOut`, `lotOut`) live in the route schemas.
- **Code rules:** complexity ≤ 10 per function, no explicit `any`, one transaction per request, `newId()` for every id, `updated_at = now()` on every update of a row that has it.
- **Nothing new is installed.**
- **Owner's pipeline (design §8 and §11):** inside each task, write the code, then the tests, then run them, then commit. The close-out is Task 11:
  1. one combined whole-branch review (code + `security-audit` + ponytail, opus)
  2. one fix wave
  3. ONE incremental mutation run, after seeding `reports/mutation/stryker-incremental.json` from the main checkout and clearing stale survivors
  4. the metrics gate: `src/core` 95/90/85, everything else 85/80/70, complexity ≤ 10, 0 tsc, ESLint or `any` errors
  5. a native ZAP baseline with real substituted session cookies
  6. a `playwright-cli` click-through on a throwaway database
  7. squash merge and push
  8. `graphify --update`
- **Migrations:** none (Adjustment 2).
- **Fields:**
  - **`textField`:** every free-text field and string path or query parameter:
    - buyback bodies: `seller_name`, `seller_phone` (each `.pipe(minChars(1))`), `kind`, `karat`, `coin_type_id`, `ounce_type_id`, `margin_mode`, `notes`
    - melt: `product_id`, `walkin_buyback_id`, `override_karat`, `notes`; undo: `reason`
    - polish: `walkin_buyback_id`, `override_karat`, `notes`
    - queries: `karat`, `margin_mode`, `kind`, `cashier_id`, `granularity`, `date`
    - path parameters: `:id`, `:lotId`
  - **`shortTextField`** (255 code points): the polished product's `name_en`, `name_ar`, `category` and `category_id`, as Phase 5's product create (`category` sits in `ix_products_category_karat`). No buyback text lands in a btree index.
  - **`decimalString`**, one rule per column:
    - `weight_grams` and `override_weight_grams`: `{precision: 10, scale: 3, gt: 0}` (body and query)
    - `manual_price`: `{precision: 12, scale: 2, ge: 0, minusZero: 'refuse'}`
    - `margin_value`: `{precision: 12, scale: 4, ge: 0}`, as the settings column (open point 5)
    - `expected_rate`: `{precision: 10, scale: 2, gt: 0}`
    - `margin_percent` and `making_charge`: `PRODUCT_DECIMALS`
  - **`intField({ gt: 0, le: INT4_MAX })`** for `quantity` (buyback and melt): strict JSON integers, Pydantic's `greater_than` wording, and `-0` becomes 0 (then refused).
  - **The ack timestamp:** Task 1's parser. **Dates:** the list's `date` goes through `parseCalendarFilter` (Beirut day).
- **Rounding (P10 kept per place):**
  - Buyback price: **half-up** to 2 places (Python's `_round`) at the purity rate, the effective rate and the buy price. Each is computed from the unrounded value before it. A coin or bar price is the rounded unit price × quantity.
  - Drift: the unrounded percentage is compared with the limit and printed **half-even** to 2 places (Python's `format(…, '.2f')`; checked by running: `2.125 → 2.12`).
  - Melt cost: `cost_basis_usd × quantity`, exact.
  - Receipt `unit_price`: `money()` (planned difference).
  - Postings: Phase 6's half-even.
- **Locks:**
  - **What each lock is and why:**
    - `coin_types`/`ounce_types` and `products`: order items, purchase items and buybacks from other requests point at them by FK, so they are locked `FOR NO KEY UPDATE`.
    - `walkin_buybacks`: no FK points at it (checked on `jewelry_ref`). It is locked `FOR NO KEY UPDATE` for one rule everywhere.
    - `gold_lots` (undo): consumptions, purchase items and buybacks point at it, so `FOR NO KEY UPDATE`.
    - A new lot or product is referenced in the same request only, by the buyback row's own FK.
  - **Order:**
    - an undo locks the lot, then its source row
    - every write locks the business row, then the inventory head (`appendInventoryEvent`), then the GL heads (Phase 6, inside the posting)
  - G4: lock first, then check, then 409 or 422.
- **Auth:**
  - The five buyback routes use `requireUser` (any signed-in user, as Python's `get_current_user`).
  - Melt, polish and undo use `requireAdmin`.
  - The texts are Phase 2's: 401 "Not authenticated", 403 "Admin access required".
- **Routes:**
  - `prefixTrailingSlash: 'no-slash'` goes on `GET`/`POST /api/buybacks`, `POST /api/melts` and `POST /api/polish`, each with a trailing-slash → 404 test. `GET /api/buybacks/` may reach `/:id` with an empty id and answer 404 "Buyback not found"; the test asserts only the 404.
  - Static `/quote` wins over `/:id`, as in Python.
  - A path parameter over 100 characters gets Fastify's 414 (inherited register).
- **Contract:**
  - Record only against the local `jewelry_ref`: `tools/ref/run-ref.sh`, then `reset-ref.sql`, `seed-catalog.sql` and `seed-buyback.sql`. Never Neon, never read any `.env`.
  - `seed-buyback.sql` is one DO block that refuses any database but `jewelry_ref` or `jewelry_test_%`.
  - Replay against Node, with a narrow planned list and a `NOT_IN_THE_RECORDING` register whose `pinnedBy` files exist and pin the claim.
  - Recordings carry no token (`grep -c eyJ` = 0).
  - Steps where Python and Node change state differently come last (section H).
- **Dates (G9):** Phase 8 derives a date from an instant only for the postings, inside Phase 6's `autoPost` or `reverseEntry`: `beirutDate` of `walkin_buybacks.occurred_at`, or of the MELT, POLISH or `MELT_UNDONE` ledger row's `occurred_at`. The list's day filter is Phase 4's Beirut `parseCalendarFilter`.
- **Tests must be able to fail:**
  - No test starts from the state it asserts.
  - **Races really race.** A test transaction holds the target row (`holdRowLock`). Both requests are fired, `waitForLockWaiters(db, 2)` sees both waiting (pool queries are autocommit and scoped by `current_database()`), then the holder commits. The assertions are exact counts, the final state equal to the serial result, and an intact chain. Each race task's report shows the race test failing with the lock removed.
  - A lock-mode test runs an FK insert from another connection under `SET lock_timeout = '1s'` while the row is held. With `FOR UPDATE` it would time out.
  - Money and grams are asserted as exact strings.

### Contract with the frontend (copied from Python)

- **Key sets and order:**
  - `BuybackQuoteOut`: `rate_24k, rate_source, rate_is_stale, karat, purity_rate, weight_grams, margin_mode, margin_value, effective_rate_per_gram, buy_price`.
  - `BuybackReceiptOut` (POST, get, list items): `id, occurred_at, seller_name, seller_phone, cashier_id, kind, karat, weight_grams, quantity, coin_type_id, ounce_type_id, result_lot_id, product_id, buy_price_usd, gold_rate_at_buy, buyback_margin_mode, buyback_margin_value, price_mode, notes`. The list is `{items, total, page, page_size}`, newest `occurred_at` first.
  - `ReceiptOut`:
    - The top level is `type: 'BUYBACK', reference, issued_at, store: {name, name_ar, logo_url, address, phone, vat_number, footer}, cashier_name, party: {role: 'seller', name, phone}, lines, totals, payment_method: null, notes`.
    - There is one line, `{description, description_ar: null, code: null, karat, weight_grams, quantity, unit_price, stone_value: null, line_total}`.
    - `totals` is `{subtotal, discount_percent: null, discount_amount: null, vat_percent: null, vat_amount: null, total_usd, total_lbp: null, lbp_exchange_rate: null}`.
    - Values:
      - `reference` is the buyback id.
      - `karat` is the label (`"21K"`).
      - `quantity` is a decimal string (`"1"` when the buyback has none).
      - `description`: the coin, bar or product name, else the kind title-cased (`"Pure Gold"`, `"Used Product"`).
      - `address` and `phone` are `""` when null.
  - `MeltOut`: `id` (the new lot's), `occurred_at`, `source_type` (`'product' | 'walkin_buyback'`), `source_id`, `lot` (Phase 5's `LotOut`).
  - `PolishOut`: `walkin_buyback_id`, `product` (Phase 5's `ProductOut`).
  - Undo (Node only): `{lot: LotOut, source_type, source_id, quantity_restored}`. `quantity_restored` is `null` for a buyback source.
- **Values:** decimals are strings at their column's scale (grams 3, USD 2, rate 2, margin 4). Timestamps go through `pydanticJson`. `issued_at` and `MeltOut.occurred_at` are stored instants: the buyback's, and the MELT row's.
- **Statuses:** 201 for `POST /buybacks`, `POST /melts` and `POST /polish`. 200 for everything else, the undo included.
- **Query defaults and limits:**
  - `/buybacks/quote`: `karat` and `weight_grams` (> 0) are required. `margin_mode` and `margin_value` default to the settings; `''` means the default.
  - `/buybacks`: `kind`, `cashier_id`, `granularity` and `date` (`''` means no filter; both of the last two or neither); `page ≥ 1`, `page_size` 1–100 (default 20).
- **Messages, copied character for character** (plain-string details):
  - Quote and create, all 422:
    - `Invalid kind '{v}'`, `Invalid karat '{v}'`, `Invalid margin_mode '{v}'` (create)
    - `margin_mode must be 'USD_PER_GRAM' or 'PERCENT', got '{v}'` (quote, Python's repr)
    - `PERCENT margin must be < 100, got {v}`
    - `Buyback margin produces a non-positive rate (purity_rate={p}, effective={e}). Refusing to compute.`
    - `PURE_GOLD buyback requires karat and weight_grams`
    - `COIN buyback requires coin_type_id and quantity`, `OUNCE buyback requires ounce_type_id and quantity`
    - `USED_PRODUCT buyback requires karat, weight_grams, and manual_price. Used pieces are priced by hand.`
  - Create, 409: `Gold rate drifted {pct}% since quote (quoted {expected}, current {current}, max {max}%). Re-quote and confirm with seller.` Also Phase 4's `STALE_RATE_ACK_REQUIRED` and `STALE_RATE_ACK_MISMATCH` objects.
  - 404: `Coin type {id} not found`, `Ounce type {id} not found`, `Buyback not found` (get, receipt), `Product {id} not found`, `Buyback {id} not found` (melt, polish).
  - Melt:
    - 422 `Provide exactly one of product_id or walkin_buyback_id`
    - 409 `Cannot melt product {code} (status={S}). Only AVAILABLE or INACTIVE products can be melted.`
    - 409 `Only USED_PRODUCT buybacks can be melted from this endpoint; this buyback is kind={K}.`
    - 409 `This buyback was already polished into a product — cannot melt.`, `This buyback was already melted.`
    - 422 `USED_PRODUCT buyback missing weight or karat — cannot melt`
  - Polish:
    - 409 `Only USED_PRODUCT buybacks can be polished; this buyback is kind={K}.`
    - 409 `This buyback has already been polished`, `This buyback was already melted — cannot polish`
    - 422 `USED_PRODUCT buyback missing weight or karat — cannot polish`
  - The em dashes are Python's. Default lot notes: `From walk-in buyback {id}`, `Melted from product {code}`, `Melted from used-product buyback {id}`.
  - Python prints `{v!r}` in the quote's margin text. Node quotes with single quotes. `// shortcut: Python's repr switches to double quotes when the value holds a single quote; not copied` (Phase 7's precedent).
- **Node-only messages:**
  - I3 melt:
    - 409 `Cannot melt {q} of {code}: only {n} on hand.`
    - 422 `Only a product melt takes a quantity.`
    - 422 `Melted weight {w} is above 9999999.999.`
  - Buyback limits, 422: `Buyback is too large: {field} {value} is above {max}.`, where field is `weight_grams`, `buy_price_usd` or `on_hand_qty`.
  - Undo:
    - 404 `Lot {id} not found`
    - 409 `Lot {id} was not made by a melt.`
    - 409 `This melt was already undone.`
    - 409 `Lot {id} has been used since the melt; correct it with an adjustment instead.`
    - 409 `Lot {id} has no melt record; correct it with an adjustment instead.`

### Side effects (Python's, with Node's clean payloads per design §7)

Decimals in payloads are strings at column scale. `rate_24k` is `money(rate)`. A stale-rate ack, when one is required and given, adds `SALE_ON_STALE_RATE_ACK` (ref `walkin_buyback`, context `BUYBACK`) after the buyback's own row. With auto-posting on, `GL_ENTRY_POSTED` follows (Task 8).

| Action | Rows written | `inventory_ledger` rows, in order (ref) | Payload |
|---|---|---|---|
| Pure-gold buyback | a `gold_lots` row (`BUYBACK`, `walkin_buyback`/id, cost = price, note `From walk-in buyback {id}`), then the buyback with `result_lot_id` | `LOT_CREATED` (`gold_lot`), `BUYBACK_PURE_GOLD` (`walkin_buyback`) | lot `{karat, weight_grams, source, cost_basis_usd, from_buyback_id}`; buyback `{seller_name, seller_phone, karat, weight_grams, buy_price_usd, rate_24k, price_mode, result_lot_id}` |
| Coin or bar buyback | `on_hand_qty + q`; the buyback with `quantity` q, the type's karat and `weight × q`, the history row of carry (b) | `BUYBACK_COIN` / `BUYBACK_OUNCE` (`walkin_buyback`) | `{seller_name, seller_phone, coin_type_id \| ounce_type_id, coin_code \| ounce_code, quantity, buy_price_usd, rate_24k, price_mode, qty_after}` |
| Used-piece buyback | the buyback only | `BUYBACK_USED_PRODUCT` (`walkin_buyback`) | `{seller_name, seller_phone, karat, weight_grams, buy_price_usd, rate_24k, pending_polish: true}` |
| Melt of a product (I3) | a `MELT` lot (`product`/id, weight × q or the override, cost × q); the product `on_hand_qty − q`, `MELTED` only at 0 | `LOT_CREATED` (`gold_lot`), `MELT` (`product`) | lot `{karat, weight_grams, source, cost_basis_usd, from_product_id, from_product_code}`; melt `{product_code, quantity, qty_before, qty_after, status_before, status_after, lot_id, karat, weight_grams, cost_basis_usd, weight_override, karat_override}` |
| Melt of a used buyback | a `MELT` lot (`walkin_buyback`/id, cost = buy price); the buyback's `result_lot_id` | `LOT_CREATED`, `MELT` (`walkin_buyback`) | lot `{…, from_buyback_id}`; melt `{lot_id, karat, weight_grams, cost_basis_usd, seller_name, weight_override, karat_override}` |
| Polish | a product (new code, `is_used`, cost = buy price, quantity 1, `AVAILABLE`, `walkin_buyback`/id); the buyback's `product_id` | `POLISH` (`walkin_buyback`) | `{product_id, product_code, karat, weight_grams, cost_basis_usd, seller_name, weight_override, karat_override, notes}` |
| Undo a melt | the lot at 0 g, depleted; the product `+q` (status by count) or the buyback's `result_lot_id` cleared | `MELT_UNDONE` (`gold_lot`) | `{source_type, source_id, quantity_restored, karat, weight_grams, reason, qty_before, qty_after}` (the last two `null` for a buyback) |

The quote, the list, get and the receipt write nothing.

### Planned differences from Python

Each one is recorded or tested, naming its finding.
- **I3, melting a product:**
  - The body takes `quantity` (default 1). The lot gets `weight × quantity`, or `override_weight_grams` read as the batch's total (open point 1). The cost is `cost_basis_usd × quantity`.
  - The product loses `quantity` and reads `MELTED` only at 0. Otherwise its status is unchanged.
  - More than on hand → 409 `Cannot melt {q} of {code}: only {n} on hand.` A quantity on a buyback melt → 422 `Only a product melt takes a quantity.`
  - The MELT payload gains `quantity`, `qty_before` and `qty_after`, and `status_after` is the real status.
  - Python moved one unit's weight into the lot, set MELTED and kept the quantity, so the other pieces left the till, the alerts and zakat.
- **I8:** a polish whose karat or weight differs from the buyback's posts the change, like a melt (Task 8, open point 3). Python posted nothing.
- **Undo a melt:** a new route (open point 2, carry c).
- **G9:** every posting is dated by its Beirut day (Phase 6). Python used the server's UTC day, or `date.today()` for melts.
- **The rate's text:** `rate_24k` prints at 2 places (`"100.00"`) in the quote, in the drift message's `current` and in the buyback payloads. Python printed its float text (`"100.0"`), as Phase 7's zakat found.
- **Echoed inputs print at column scale:** the quote's `weight_grams` (3) and `margin_value` (4), the drift message's `quoted` (2), the `PERCENT margin …, got {v}` text (4). The two rates in the non-positive margin text print at 2 places. Python echoed the input's own digits.
- **Receipt `unit_price`** is `money(total ÷ quantity)`. Python printed the raw quotient: `"33.33333333333333333333333333"` for 100.00 over 3 (checked by running). The screen formats it to cents either way, so only the JSON differs.
- **Strict input:**
  - `quantity` takes only a JSON integer. Python accepted `"2"`.
  - A negative `margin_value` answers 422 (open point 5). Python accepted it.
  - `expected_rate` ≤ 0 answers 422. Python skipped the drift check.
  - `manual_price` `-0` answers 422.
  - Decimals with more places than their column answer 422. Python rounded them into the column.
  - The polish `photos` follow Phase 5's rule (http(s) URLs). Python took any objects.
  - A NUL anywhere answers 422. Python answered 500.
- **Python 500s become 4xx or 503:**
  - No rate → 503 `NO_RATE_DETAIL` (Phase 4). Python's `RuntimeError` gave 500.
  - A polish with an unknown `category_id` → 422 `Category not found` (Phase 5's mapping).
  - A buyback or melt past a column → the 422s above.
- **Locks:** coin or bar type and product rows are taken `FOR NO KEY UPDATE`. Python used `FOR UPDATE`, which made a sale of the same coin wait. The undo and the polish take their locks first, as before.
- **Stable order:** the list adds `id DESC` as a tie-break.
- **Inherited:** 422 redaction, a trailing slash → 404, 414 for a path parameter over 100 characters.

## Review Focus

1. **Melting 2 of 5 chains (I3).** Five 4.800 g K21 chains costing 120.00 each, melt 2. Expect:
   - a lot of 9.600 g costing 240.00
   - 3 chains still AVAILABLE, found by the till lookup and counted by zakat
   - melting the last 3 → MELTED at 0
   - melting 4 when 3 are left → 409 naming 3, with nothing written
   
   Tests in Task 5.
2. **Two staff on the same thing at once.** Two melts of the last piece; melts of 3 and 3 on 5; a melt and a −1 adjustment on the last piece; a melt and a polish of one used piece; an undo and a −2 g loss on one lot.
   - Exactly one success.
   - The loser gets the serial answer.
   - One lot or one product, no more.
   - The chain verifies.
   
   Tests in Tasks 5, 6 and 7.
3. **The rate moves between quote and pay, or the feed is down.**
   - Quoted at 97.00, paid at 100.00 → 409 "drifted 3.09%", nothing written. At 98.50 → 1.52%, accepted.
   - A live rate 2 hours old with no ack → 409 `STALE_RATE_ACK_REQUIRED`, nothing written.
   - With the matching ack → the buyback and one ack row, chained right after the buyback's row.
   - An ack for `2025-02-30` → 422 with Pydantic's text.
   
   Tests in Tasks 1 and 3.
4. **A polished piece weighs less than it was bought at (I8).** A 10.000 g K21 piece is polished to 9.500 g. With auto-posting on, one MELT-sourced entry moves 10.000 g out and 9.500 g in at the same cost, and the books balance per karat. The same weight posts nothing. Tests in Task 8.
5. **A coin buyback keeps the stock reconcile clean (carry b), and huge numbers do not crash.**
   - Three Liras bought on a type with no history → `on_hand_qty` 3, one `walkin_buybacks` row with quantity 3, and no drift.
   - A quantity of 2,000,000 → 422 `Buyback is too large: weight_grams …`, nothing written.
   
   Tests in Task 3.

---

## Setup (controller, before Task 1)

> **Starting early (as Phase 7 did):** when the owner says "Start", the branch is cut from Phase 7's tip (a1c241f or later: Phases 4 and 5, Phase 6 Tasks 1–2, Phase 7 Tasks 1–3 and 5–6) instead of `main`. Phase 6's later commits arrive by `git rebase --onto` before Task 8, and Phase 7's Task 10 before Task 10. After Phases 4–7 merge, the branch is rebased onto `main`.

> **Started (owner said "start phase 8", 2026-12-04):** cut from Phase 7's tip dc9cbeb, which already holds Phase 6 through Task 10 (ea56b03: posting functions, GL oracle, recording tooling, seed-accounting.sql) and Phase 7 Tasks 1–10. So no rebase is needed before Task 8 or Task 10. Phase 6 is being rebased onto main for its merge; after Phases 6 and 7 merge, this branch is rebased onto `main`. Carries: `docs/plans/carries/phase-08-carries.md` (nullable `occurred_at` → `row.occurred_at!` at the postBuyback/postMelt call sites).

- [ ] Cut `feat/phase-8-melt-buyback` in a worktree `backend-new-phase-8` (see the note above). Copy this file to `backend-new/docs/plans/`.
- [ ] Note which shared names (table above) are on the base. Each implementer is told which to add.
- [ ] Run `npm ci && npm run lint && npm run typecheck`, then single test files (CPU rule). Expected: green.
- [ ] Commit with `git commit -m "docs: Phase 8 plan"`.

### Task 1: Event names, `intField` `gt`, the ack's calendar check

**Files:**
- Modify:
  - `src/core/inventory-ledger.ts`, `src/core/fields.ts`, `src/core/gold-guard.ts`, `src/core/datetime-out.ts`
  - `test/helpers/app.ts`
- Test: `test/unit/core/fields.test.ts`, `test/unit/core/gold-guard.test.ts`, `test/unit/core/datetime-out.test.ts`

**Interfaces:**
- Consumes: `isCalendarDate`, `pydanticParams`, `Wording`, `MISSING`.
- Produces:
  - `INVENTORY_EVENT.BUYBACK_PURE_GOLD | BUYBACK_COIN | BUYBACK_OUNCE | BUYBACK_USED_PRODUCT | MELT | POLISH | MELT_UNDONE`
  - `intField({ gt?: number; ge?: number; le?: number })`. `gt` fails with `greater_than`, "Input should be greater than {gt}", ctx `{gt}`. It is checked where `ge` is.
  - `parseAckInstant(raw: string): Wording | null` in `gold-guard.ts`: null when acceptable. `staleRateAck.rate_fetched_at` uses it.
  - `epochMicros` gives years 1–99 their own epoch.
  - `holdRowLock`'s table union gains `'walkin_buybacks'`.

- [ ] **Step 1: Write the code**
  - **The ack timestamp.** Keep Phase 4's rules: a zone is required, and a shape that is not a timestamp gets `datetime_parsing` "Input should be a valid datetime". Then add Pydantic's checks, in Pydantic's order (checked by running):
    1. Month outside 1–12 → `datetime_from_date_parsing`, "Input should be a valid datetime or date, month value is outside expected range of 1-12", ctx `{error}`.
    2. A day not in the month → the same type, "…, day value is outside expected range". When the year is 0, the day is judged on year 2000's calendar, as Phase 6's `dateField` does.
    3. Year 0 → `datetime_parsing`, "Input should be a valid datetime, year 0 is out of range", ctx `{error: 'year 0 is out of range'}`.
    4. Hour > 23, minute > 59 or second > 59 → `datetime_from_date_parsing`, "…, unexpected extra characters at the end of the input".
    
    Years 1–99 are accepted, as Pydantic does (C2). They then compare as their true instant (a 409 MISMATCH against any real rate).
  - **`epochMicros`:** for a year below 100, set the year with `setUTCFullYear` after `Date.UTC`, so year 99 is not 1999.
- [ ] **Step 2: Write the tests**
  - `fields.test.ts`: `"intField({gt: 0}): 0 → greater_than 'Input should be greater than 0' ctx {gt: 0}; -0 → the same; 1 → 1"`.
  - `gold-guard.test.ts`, `staleRateAck`:
    - `"2025-02-30T10:00:00Z → datetime_from_date_parsing, day text"`
    - `"2025-02-29 → day text; 2024-02-29T10:00:00Z passes"`
    - `"2025-13-01T… and 0000-13-01T… → month text"`, `"0000-02-30T… → day text"`, `"0000-06-01T00:00:00Z → datetime_parsing year 0"`
    - `"2025-06-01T25:00:00Z and T10:61:00Z → unexpected extra characters"`
    - `"0099-06-01T00:00:00+00:00 passes"`
    - Phase 4's cases are unchanged: a zone-less timestamp is refused, and garbage gets `datetime_parsing`.
  - `gold-guard.test.ts`, `assertRateAcceptable`: `"an ack of 0099-06-01T00:00:00Z on a market-closed rate → 409 STALE_RATE_ACK_MISMATCH (not a 1999 instant)"`.
  - `datetime-out.test.ts`: `"epochMicros('0099-06-01 00:00:00+00') equals Date.parse('0099-06-01T00:00:00Z') × 1000"` and `"'2026-…' unchanged"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/fields.test.ts test/unit/core/gold-guard.test.ts test/unit/core/datetime-out.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(core): Phase 8 event names, intField gt, ack timestamps refused as Pydantic does (Phase 4 carry)"`

### Task 2: Buyback price and the quote

**Files:**
- Create: `src/core/buyback-price.ts`, `src/routes/buybacks/schemas.ts`, `src/routes/buybacks/routes.ts`
- Modify: `src/app.ts`
- Test: `test/unit/core/buyback-price.test.ts`, `test/integration/routes/buybacks.test.ts`

**Interfaces:**
- Consumes: `KARAT_PURITY`, `Karat`, `parseKarat`, `Dec`, `roundHalfUp`, `money`, `HttpError`, `currentRate`, `RateCache`, `getSettings`, `decimalString`, `textField`.
- Produces:
  - `type MarginMode = 'USD_PER_GRAM' | 'PERCENT'`
  - `buybackPrice(p: { rate24k: string; karat: Karat; weightGrams: string; marginMode: string; marginValue: string }): { purityRate: string; effectiveRatePerGram: string; buyPrice: string }`. It throws `HttpError(422)` with Python's three texts, in Python's order: mode, then PERCENT ≥ 100, then effective ≤ 0.
  - `resolveMargin(b: { manual_price: string | null; margin_mode: string | null; margin_value: string | null }, s: SettingsRow): { priceMode: 'FORMULA' | 'MANUAL'; marginMode: MarginMode | null; marginValue: string | null }`. A manual price gives MANUAL, null, null. Otherwise the body or settings mode is checked with `parseChoice`, giving `Invalid margin_mode '{v}'`.
  - `assertRateDrift(current: string, expected: string, maxPct: string): void`
  - `buybackRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; rates: RateCache; gold: Config['gold'] }>` at `/api/buybacks`

- [ ] **Step 1: Write the code**
  - **`buybackPrice`:** `purity = rate × KARAT_PURITY[karat]`. USD_PER_GRAM gives `effective = purity − margin`; PERCENT gives `effective = purity × (1 − margin / 100)`. Then `buy = effective × weight`. Each of the three is `roundHalfUp(…, 2)` of the unrounded value. The non-positive text prints `purity` and `effective` through `money()` (planned difference).
  - **`assertRateDrift`:** `pct = |current − expected| / expected × 100`. If `pct > maxPct`, throw 409 with Python's text: `pct.toFixed(2)` (half-even, the `Dec` default), `expected` as given (scale 2), `current` through `money()`, and `maxPct` as stored (`'2.00'`).
  - **`GET /quote`** (`requireUser`):
    - Query `{ karat: textField, weight_grams: decimalString({precision: 10, scale: 3, gt: 0}), margin_mode: textField.optional(), margin_value: decimalString({precision: 12, scale: 4, ge: 0}).optional() }`.
    - In order:
      1. `getSettings`.
      2. `currentRate(await rates.get(), gold)`. None → 503 ([SCALE] 1).
      3. `parseKarat`.
      4. The mode is the query's or the settings', and `''` means the default. The value is the query's or the settings'.
      5. `buybackPrice`.
    - Reply `BuybackQuoteOut`: `rate_24k: money(rate.rate24k)`, `rate_source: rate.source`, `rate_is_stale: rate.isStale`, `weight_grams` and `margin_value` as parsed, `margin_mode` as resolved.
  - Register `buybackRoutes` in `app.ts` with `rates` and `config.gold`.
- [ ] **Step 2: Write the tests**
  - **Unit** (port of `test_buyback_pricing`, same names and values):
    - `"usd per gram margin k21"`: rate 80, K21, 10 g, 2 → purity `'70.00'`, effective `'68.00'`, buy `'680.00'`
    - `"percent margin k24"`: rate 100, 5 g, 5 % → `'99.90'`, `'94.91'`, `'474.53'` (half-up from 474.525)
    - `"k22 supported"`: rate 100, 8 g, 0 → `'91.70'`, `'733.60'`
    - `"zero margin pays full metal value"`: rate 70, K18, 4 g → `'210.00'`
    - `"margin cannot push buy price negative"`: K18 at 70, margin 100 → 422 `…(purity_rate=52.50, effective=-47.50)…`
    - `"invalid margin mode"`: 'BOGUS' → 422 `margin_mode must be 'USD_PER_GRAM' or 'PERCENT', got 'BOGUS'`
    - `"percent margin above 100 rejected"`: 105.0000 → `PERCENT margin must be < 100, got 105.0000`; 100.0000 is refused too
    - `"returned keys"`
    - Plus: `"buy price is rounded from the unrounded effective rate"`, and `"resolveMargin: a manual price wins; 'BOGUS' → Invalid margin_mode 'BOGUS'; null mode → the settings' mode"`.
  - **Drift** (unit):
    - `"current 100.00, quoted 97.00, max 2.00 → 409 'Gold rate drifted 3.09% since quote (quoted 97.00, current 100.00, max 2.00%). Re-quote and confirm with seller.'"`
    - `"98.50 → passes (1.52%)"`
    - `"exactly 2.00% → passes"` (current 102.00, quoted 100.00)
    - `"2.125 prints 2.12"`
  - **Route** (`buybacks.test.ts`, describe "quote"; rates from `seedRate` or an override, then `app.goldRates.invalidate()`):
    - Access: no session → 401. A cashier, an accountant and an admin all → 200.
    - `"K21 10.000 g at override 100.00, settings margin → BuybackQuoteOut keys in order; rate_24k '100.00', purity '87.50', effective '85.50', buy '855.00', margin_value '2.0000', rate_source 'override', rate_is_stale false"`
    - `"PERCENT 5.0000 on K24 5.000 → '474.53'"`; `"margin_mode '' → the settings' mode"`
    - `"a live rate 20 minutes old → rate_is_stale true (no ack is needed for a quote)"`
    - `"karat 'K99' → 422; weight_grams 0 → greater_than; missing karat → missing at ['query', 'karat']; margin_value -1 → greater_than_equal; weight '1.0005' → decimal_max_places"`
    - `"no rate at all → 503 NO_RATE_DETAIL"`
    - `"a NUL in karat → 422"`; `"/api/buybacks/quote/x → 404"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/buyback-price.test.ts test/integration/routes/buybacks.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(buybacks): Python's buyback price and quote, rate from the shared cache"`

### Task 3: Create a buyback, four kinds (stale guard, drift, carry b)

**Files:**
- Create: `src/core/buybacks.ts`
- Modify: `src/routes/buybacks/schemas.ts`, `src/routes/buybacks/routes.ts`
- Test: `test/integration/routes/buybacks.test.ts`

**Interfaces:**
- Consumes: Task 2's names; `assertRateAcceptable`, `recordStaleRateAck`, `staleRateAckField`, `appendInventoryEvent`, `INVENTORY_EVENT`, `UNIT`, `LOT_GRAMS_MAX`, `INT4_MAX`, `intField`, `parseChoice`, `newId`, `toScale`; enum `buybackkindEnum`.
- Produces:
  - `type BuybackRow = typeof walkinBuybacks.$inferSelect`
  - `type BuybackIn` = the parsed body; `type BuyCtx = { actorId: string; rate: CurrentRate; settings: SettingsRow }`
  - `createBuyback(tx: Tx, b: BuybackIn, ctx: BuyCtx): Promise<BuybackRow>`, which dispatches to `buyPureGold`, `buyUnit` and `buyUsedProduct`
  - `BUYBACK_UNIT: Record<'COIN' | 'OUNCE', { unit: 'COIN_STOCK' | 'OUNCE_STOCK'; label: 'Coin type' | 'Ounce type'; idKey; codeKey; event }>`. It uses Phase 7's `UNIT` for the table: no third table map.
  - `buybackOut(row: BuybackRow)` in `schemas.ts`

- [ ] **Step 1: Write the code**
  - **Body** `buybackBody`, in Python's key order:
    - `seller_name` and `seller_phone`: `textField.pipe(minChars(1))`
    - `kind: textField`
    - `karat: textField.nullable().optional()`, `weight_grams`, `coin_type_id`, `ounce_type_id`
    - `quantity: intField({gt: 0, le: INT4_MAX}).nullable().optional()`
    - `manual_price`, `margin_mode`, `margin_value`, `expected_rate`, `notes`
    - `stale_rate_ack: staleRateAckField`
    
    Unknown keys are dropped.
  - **`POST /`** (`requireUser`, `prefixTrailingSlash: 'no-slash'`), in Python's order:
    1. `parseChoice` on `kind` → `Invalid kind '{v}'`.
    2. `getSettings`, then `rate = currentRate(await rates.get(), gold)`.
    3. `assertRateAcceptable(rate, body.stale_rate_ack)`: 409 before anything is written.
    4. If `expected_rate` is given, `assertRateDrift(rate.rate24k, expected_rate, settings.buybackRateDriftPctMax)`.
    5. One transaction: `createBuyback`.
    6. Reply 201 `buybackOut(row)` from `RETURNING` ([SCALE] 4).
  - **`buyPureGold`:**
    1. Karat or weight missing → 422.
    2. `parseKarat`.
    3. `resolveMargin`. A manual price is the price; otherwise `buybackPrice(...)`.
    4. Check the limits.
    5. `lotId = newId()` and `id = newId()`.
    6. Insert the lot (`BUYBACK`, `walkin_buyback`/id, cost = price, `From walk-in buyback {id}`).
    7. Insert the buyback with `result_lot_id = lotId`, the lot first so the FK holds with no UPDATE.
    8. Append `LOT_CREATED`, then `BUYBACK_PURE_GOLD`.
    9. `recordStaleRateAck(tx, { actorUserId, rate, refType: 'walkin_buyback', refId: id, context: 'BUYBACK', ack })`.
  - **`buyUnit` (COIN, OUNCE):**
    1. The type id or quantity is missing or empty → 422 (Python's `not …` test).
    2. The type row `FOR NO KEY UPDATE` (lock first). Missing → 404 `{label} {id} not found`.
    3. `resolveMargin`. A manual price is the total. A formula price is the unit `buybackPrice(rate, type.karat, type.weight_grams).buyPrice × quantity`.
    4. Check the limits (below).
    5. `UPDATE … SET on_hand_qty = on_hand_qty_locked + q, updated_at`.
    6. Insert the buyback with `quantity`, `karat` = the type's and `weight_grams = weight × q`. This is the history row for carry (b).
    7. Append `BUYBACK_COIN`/`BUYBACK_OUNCE`, then the ack.
  - **`buyUsedProduct`:**
    1. Karat, weight or manual price missing → 422.
    2. `parseKarat`.
    3. Insert the buyback (MANUAL, null margins), then `BUYBACK_USED_PRODUCT` with `pending_polish: true`, then the ack.
  - **Limits** (one helper): weight ≤ `LOT_GRAMS_MAX`, price ≤ `9999999999.99`, and the type's new quantity ≤ `INT4_MAX`. Otherwise 422 `Buyback is too large: {field} {value} is above {max}.` Python answered 500.
- [ ] **Step 2: Write the tests** (`buybacks.test.ts`; override 100.00 unless stated; `addUnitType`)
  - **Access:** no session → 401; a cashier → 201; `"/api/buybacks/ → 404"`.
  - **Pure gold:**
    - `"K21 10.000 g by formula → 201 BuybackReceiptOut keys only; buy_price_usd '855.00', gold_rate_at_buy '100.00', margin 'USD_PER_GRAM'/'2.0000', price_mode FORMULA, cashier_id the cashier"`
    - `"one BUYBACK lot of 10.000 g costing 855.00, source_ref walkin_buyback/id, note 'From walk-in buyback {id}', result_lot_id is that lot"`
    - `"ledger LOT_CREATED then BUYBACK_PURE_GOLD with Python's keys; rate_24k '100.00'"`
    - `"a manual price 500.00 → MANUAL, null margins"`
  - **Coins and bars:**
    - `"2 Liras (K22 8.000 g) by formula on 3 → 201 buy_price_usd '1435.20', weight_grams '16.000', karat K22, quantity 2; on_hand 5; BUYBACK_COIN {quantity: 2, qty_after: 5, coin_code}"`
    - `"1 bar, manual 3000.00 → '3000.00', MANUAL"`
    - `"unknown → 404 'Coin type no-such-coin not found' / 'Ounce type … not found'"`
    - `"missing quantity, or coin_type_id '' → 422 Python's text"`
  - **Used piece:** `"K22 4.500 g manual 320.00 → result_lot_id null, product_id null, MANUAL; no lot; BUYBACK_USED_PRODUCT {pending_polish: true}"`; `"no manual_price → 422 Python's text"`.
  - **Input:**
    - `"kind 'GOLD' → 422 \"Invalid kind 'GOLD'\""`, `"karat 'K99' → 422"`, `"margin_mode 'BOGUS' (no manual price) → 422 \"Invalid margin_mode 'BOGUS'\""`
    - `"PERCENT 100.0000 → 422 'PERCENT margin must be < 100, got 100.0000'"`
    - `"seller_name '' → string_too_short"`, `"quantity 0 → greater_than"`, `"quantity '2' → int_type"`, `"manual_price '-0' → 422"`, `"margin_value '-1' → greater_than_equal"`, `"expected_rate '0' → greater_than"`
    - `"a NUL in notes → 422"`
    - Each case writes nothing: counts of buybacks, lots and ledger rows unchanged.
  - **Drift** (Review Focus 3): `"expected_rate '97.00' → 409 'Gold rate drifted 3.09% …'; nothing written"`, `"'98.50' → 201"`, `"no expected_rate → no check"`.
  - **Stale-rate guard** (ports of `test_gold_guard_endpoints`' buyback half; a live `seedRate` 180 minutes old, no override):
    - `"stale buyback without ack is rejected and writes nothing"`: 409 `STALE_RATE_ACK_REQUIRED`; 0 buybacks, 0 ledger rows
    - `"stale buyback with ack completes and records one chained row"`: one `SALE_ON_STALE_RATE_ACK` (ref the buyback, context BUYBACK, `rate_24k` as `money`, `age_minutes` 179–181); its `prev_hash` is the `BUYBACK_PURE_GOLD` row's `entry_hash`
    - `"a mismatched ack → 409 MISMATCH, nothing written"`
    - `"an unnecessary ack on a fresh buyback writes no row"`
    - `"used product buyback records the ack"`
    - `"ack row rolls back with the buyback"`: call `createBuyback` with the matching ack inside an open test transaction, see the ack row there, throw to roll back, then assert 0 buybacks and 0 ack rows
  - **Carry (b)** (Review Focus 5):
    - `"3 Liras on a type with no history → on_hand 3, one walkin_buybacks row {kind COIN, coin_type_id, quantity 3}"`
    - Plus `"unitDrifts shows no drift for it"` once Phase 7's `unitDrifts` is on the base. Until then the history-row assertion stands alone, and the controller adds this line at the rebase.
  - **Limits:** `"quantity 2000000 of an 8.000 g coin → 422 'Buyback is too large: weight_grams 16000000.000 is above 9999999.999.'; on_hand unchanged"`.
  - **Race** (I1 pattern): `"two coin buybacks of 3 and 2 on a coin at 4 → both 201; on_hand 9; qty_after values {7, 9} or {6, 9}; two buyback rows; two BUYBACK_COIN rows; verifyInventoryChain ok"`. Hold `coin_types`, fire both, `waitForLockWaiters(db, 2)`, release.
  - **Lock mode:** `"buyUnit holds the coin FOR NO KEY UPDATE"`. Inside an open test transaction, call `createBuyback`. From another connection, under `SET lock_timeout = '1s'`, insert an `order_items` row for that coin (`addOrderLine`). It succeeds.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/buybacks.test.ts test/unit/core/buyback-price.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(buybacks): four kinds under the stale-rate guard and the 2% drift check; each coin or bar buyback keeps its history row"`

### Task 4: Buyback list, get and receipt

**Files:**
- Create: `src/core/receipt.ts`
- Modify: `src/routes/buybacks/routes.ts`, `src/routes/buybacks/schemas.ts`
- Test: `test/unit/core/receipt.test.ts`, `test/integration/routes/buyback-reads.test.ts`

**Interfaces:**
- Consumes: `parseCalendarFilter`, `parseChoice`, `queryInt`, `pageOffset`, `readSnapshot`, `KARAT_LABEL`, `money`, `pydanticJson`, `getSettings`.
- Produces:
  - `type ReceiptOut` (the contract shape), `storeHeader(s: SettingsRow)`
  - `type BuybackReceiptRow = BuybackRow & { description: string | null; cashierName: string | null }`
  - `buybackReceiptRow(q: DbOrTx, id: string): Promise<BuybackReceiptRow | undefined>`
  - `buybackReceipt(r: BuybackReceiptRow, s: SettingsRow): ReceiptOut` (pure)

- [ ] **Step 1: Write the code**
  - **`GET /`** (`requireUser`, `prefixTrailingSlash: 'no-slash'`):
    - Query `{ kind, cashier_id, granularity, date: textField.default(''), page: queryInt(1, 1), page_size: queryInt(20, 1, 100) }`.
    - A non-empty `kind` goes through `parseChoice` → `Invalid kind '{v}'`.
    - `parseCalendarFilter(granularity, date)` → `occurred_at >= start AND < end`.
    - Count and page in `readSnapshot` ([SCALE] 2). Reply `{items, total, page, page_size}`.
  - **`GET /:id`:** the row, or 404 `Buyback not found`.
  - **`GET /:id/receipt`** ([SCALE] 3):
    - `buybackReceiptRow` is one statement: `LEFT JOIN coin_types, ounce_types, products, users`. `description = COALESCE(coin name, ounce name, product name)`, the coin first as in Python.
    - Then `getSettings`, then `buybackReceipt`.
    - `buybackReceipt` follows Python's `build_buyback_receipt`:
      - `qty = quantity ?? 1`, so `quantity` is `String(qty)`.
      - `description` is the joined name, else the kind with `_` → space, title-cased.
      - `unit_price = money(price ÷ qty)` (planned difference).
      - `line_total`, `subtotal` and `total_usd` are the price.
      - `issued_at = pydanticJson(occurred_at)`.
- [ ] **Step 2: Write the tests**
  - **Unit** (`receipt.test.ts`):
    - Port of `test_buyback_receipt_shape`: reference `bb1`, party seller with phone, one line, `line_total` and `total_usd` `'1200.00'`, VAT fields null.
    - `"description falls back to 'Pure Gold' / 'Used Product'"`, `"karat 'K21' prints '21K'"`
    - `"unit_price: 100.00 over 3 → '33.33'; 90.00 over 3 → '30.00'; no quantity → '1' and the full price"`
    - `"address and phone null → ''"`
  - **Routes** (`buyback-reads.test.ts`; rows from `addBuyback`):
    - Access: no session → 401 on all three; a cashier → 200.
    - `"newest occurred_at first; two rows at one instant order by id DESC; total counts all matches"`
    - `"kind=COIN filters; kind=GOLD → 422 \"Invalid kind 'GOLD'\"; cashier_id filters exactly"`
    - `"granularity=day&date=2026-02-03 is the Beirut day: a row at 2026-02-02T22:30Z is in, one at 2026-02-03T22:30Z is out"`
    - `"date=2026-02-30 → 422 \"Invalid date '2026-02-30'; expected YYYY-MM-DD\""`, `"granularity alone → no filter"`
    - `"page_size 101 → 422 less_than_equal"`, `"page 2 of size 2"`
    - `"GET unknown → 404 'Buyback not found'"`; `"a 101-character id → 414"`; `"a NUL in the id → 422"`
    - **Receipt** (port of `test_receipt_endpoints` 4.3): `"a PURE_GOLD buyback → type BUYBACK, party seller, cashier_name the cashier's name, total '1200.00'"`
    - `"a coin buyback → description the coin's name_en; a polished used piece → the product's name"`
    - `"receipt of unknown → 404 'Buyback not found'"`
    - `"the receipt is two queries"` (`countQueries`)
    - `"EXPLAIN of the list page (enable_seqscan off) uses ix_walkin_buybacks_occurred_at"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/receipt.test.ts test/integration/routes/buyback-reads.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(buybacks): list with the Beirut day filter, get, and the receipt in two queries"`

### Task 5: Melt, with a quantity (I3)

**Files:**
- Create: `src/core/melts.ts`, `src/routes/melts/schemas.ts`, `src/routes/melts/routes.ts`
- Modify: `src/app.ts`
- Test: `test/integration/routes/melts.test.ts`

**Interfaces:**
- Consumes: `parseKarat`, `appendInventoryEvent`, `INVENTORY_EVENT`, `LOT_GRAMS_MAX`, `Dec`, `toScale`, `intField`, `decimalString`, `textField`, `lotOut`, `pydanticJson`.
- Produces:
  - `type MeltIn = { productId: string | null; buybackId: string | null; quantity: number | undefined; overrideWeightGrams: string | null; overrideKarat: string | null; notes: string | null; actorId: string }`
  - `type MeltResult = { lot: LotRow; occurredAt: string; sourceType: 'product' | 'walkin_buyback'; sourceId: string; from: { karat: Karat; grams: string } }`. `from` is the pre-melt karat and grams that Task 8 posts.
  - `meltProduct(tx: Tx, m: MeltIn): Promise<MeltResult>`, `meltBuyback(tx: Tx, m: MeltIn): Promise<MeltResult>`
  - `meltOut(r: MeltResult)` in `schemas.ts`; `meltRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/melts`

- [ ] **Step 1: Write the code**
  - **Body:**
    - `product_id`, `walkin_buyback_id`: `textField.nullable().optional()`
    - `quantity: intField({gt: 0, le: INT4_MAX}).optional()`
    - `override_weight_grams: decimalString({precision: 10, scale: 3, gt: 0}).nullable().optional()`
    - `override_karat`, `notes`: `textField.nullable().optional()`
  - **`POST /`** (`requireAdmin`, `prefixTrailingSlash: 'no-slash'`):
    1. Exactly one of the two ids is non-empty, else 422 (Python's truthiness: `''` is absent).
    2. A buyback melt with `quantity` other than 1 → 422 `Only a product melt takes a quantity.`
    3. One transaction: `meltProduct` or `meltBuyback`.
    4. Reply 201 `meltOut`: `id` = the lot's id, `occurred_at` = the MELT row's.
  - **`meltProduct`:**
    1. The product `FOR NO KEY UPDATE`. Missing → 404 `Product {id} not found`.
    2. Status not AVAILABLE or INACTIVE → 409 Python's text. RESERVED is refused here (carry d).
    3. `q = quantity ?? 1`. `q > on_hand_qty` → 409 `Cannot melt {q} of {code}: only {n} on hand.`
    4. The karat is `parseKarat(override)` when the override is non-empty, else the product's.
    5. `grams = override ?? toScale(weight × q, 3)`. Above `LOT_GRAMS_MAX` → 422 `Melted weight {w} is above 9999999.999.`
    6. `cost = toScale((cost_basis_usd ?? 0) × q, 2)`. `// shortcut: cost × quantity above numeric(12,2) (stock worth $10 billion) would 500`
    7. Insert the `MELT` lot (`product`/id, note `notes || 'Melted from product {code}'`).
    8. `UPDATE products SET on_hand_qty = n − q, status = (n − q = 0 ? 'MELTED' : status), updated_at`.
    9. Append `LOT_CREATED`, then `MELT`, with the side-effects payloads.
    10. `from = { karat: product.karat, grams: toScale(weight × q, 3) }`.
  - **`meltBuyback`:**
    1. The buyback `FOR NO KEY UPDATE`. Missing → 404 `Buyback {id} not found`.
    2. Then in Python's order: the kind → 409; `product_id` set → 409; `result_lot_id` set → 409; weight or karat null → 422.
    3. The karat override, as above.
    4. Insert the `MELT` lot (`walkin_buyback`/id, cost = buy price, note `notes || 'Melted from used-product buyback {id}'`).
    5. `UPDATE walkin_buybacks SET result_lot_id`.
    6. Append `LOT_CREATED`, then `MELT`.
    7. `from` = the buyback's karat and weight.
  - Register `meltRoutes` in `app.ts`.
- [ ] **Step 2: Write the tests** (`melts.test.ts`; products from `addProduct`, buybacks from `addBuyback`)
  - **Access:** no session → 401, a cashier → 403 (with a valid body); `"/api/melts/ → 404"`.
  - **I3** (Review Focus 1; five K21 4.800 g chains, `cost_basis_usd` 120.00):
    - `"melt 2 → 201 MeltOut keys only; lot K21 9.600/9.600 g, cost '240.00', source MELT, source_ref product/id, note 'Melted from product REF-…'"`
    - `"the product reads 3, AVAILABLE, is_active unchanged; GET /api/products/lookup/{code} answers 200"`
    - `"MELT payload {product_code, quantity: 2, qty_before: 5, qty_after: 3, status_before: 'AVAILABLE', status_after: 'AVAILABLE', lot_id, karat: 'K21', weight_grams: '9.600', cost_basis_usd: '240.00', weight_override: false, karat_override: false}; LOT_CREATED before it"`
    - `"then melt 3 → MELTED at 0; then melt 1 → 409 'Cannot melt product … (status=MELTED). …'"`
    - `"melt 4 of 3 → 409 'Cannot melt 4 of REF-…: only 3 on hand.'; nothing written"`
    - `"no quantity → 1"`
    - `"override 9.400 g on 2 → the lot is 9.400 g (the batch's total), cost still × 2"`
    - `"override_karat K22 → a K22 lot, karat_override true"`
    - `"a product with no cost → cost '0.00'"`
    - `"zakat's holdingRows count 3 × 4.800 g of products plus the 9.600 g lot"` (added at the rebase if Phase 7's Task 8 is not on the base)
  - **Refusals:**
    - `"both ids, neither, or both '' → 422 'Provide exactly one of product_id or walkin_buyback_id'"`
    - `"unknown product → 404 'Product no-such-product not found'"`
    - `"SOLD, MELTED and RESERVED → 409 Python's text"`; `"INACTIVE → 201"`
    - `"override_karat 'K99' → 422 \"Invalid karat 'K99'\"; nothing written"`
    - `"override_weight '0' → greater_than; quantity 0 → greater_than; quantity '2' → int_type"`
    - `"weight × quantity above 9999999.999 → 422"`
  - **Used buyback:**
    - `"melt a K21 10.000 g buyback with override 9.500 and notes → lot 9.500, cost = buy price, note as given; result_lot_id set; MELT ref walkin_buyback with seller_name"`
    - `"again → 409 'This buyback was already melted.'"`
    - `"a polished one → 409 '… polished into a product — cannot melt.'"`
    - `"a PURE_GOLD one → 409 '…; this buyback is kind=PURE_GOLD.'"`
    - `"one with null karat → 422 '… missing weight or karat — cannot melt'"`
    - `"unknown → 404 'Buyback no-such-buyback not found'"`
    - `"quantity 2 → 422 'Only a product melt takes a quantity.'; quantity 1 → 201"`
  - **Races** (Review Focus 2):
    - `"two melts of the last piece → one 201, one 409 status=MELTED; one lot; product MELTED 0; verifyInventoryChain ok"`
    - `"melts of 3 and 3 on 5 → one 201, one 409 'only 2 on hand.'"`
    - `"a melt and a −1 adjustment on the last piece → exactly one success; if the melt wins the adjustment answers 409 'Cannot adjust …: it was melted.', if the adjustment wins the melt answers 409 '… (status=SOLD) …'"`
  - **Lock mode:** `"meltProduct holds the product FOR NO KEY UPDATE"`. An `order_items` insert for it from another connection under `lock_timeout = '1s'` succeeds.
  - `"the lot cannot be hard-deleted with its product"`: Phase 5's guard (I11) answers 409 on `DELETE /api/products/{id}?hard=true`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/melts.test.ts test/integration/routes/products.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(melts): melt a quantity of a product (I3) or a used buyback into a lot, under the row lock"`

### Task 6: Polish a used buyback into a product

**Files:**
- Create: `src/core/polish.ts`, `src/routes/polish/schemas.ts`, `src/routes/polish/routes.ts`
- Modify: `src/routes/products/schemas.ts` (export `photosField`), `src/routes/products/routes.ts` (export `categoryMissing`), `src/app.ts`
- Test: `test/integration/routes/polish.test.ts`

**Interfaces:**
- Consumes: `nextItemCode`, `parseKarat`, `appendInventoryEvent`, `productOut`, `PRODUCT_DECIMALS`, `photosField`, `categoryMissing`, `shortTextField`, `minChars`.
- Produces:
  - `type PolishIn` = the parsed body + `actorId`
  - `polishBuyback(tx: Tx, p: PolishIn): Promise<{ buyback: BuybackRow; product: ProductRow; occurredAt: string }>`, where `buyback` is as locked, before the change
  - `polishRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/polish`

- [ ] **Step 1: Write the code**
  - **Body**, in Python's order:
    - `walkin_buyback_id: textField`
    - `name_en: shortTextField.pipe(minChars(1))`, `name_ar: shortTextField.default('')`
    - `category: shortTextField.pipe(minChars(1))`
    - `category_id`: Phase 5's blank-to-null `shortTextField`, nullable
    - `margin_percent`, `making_charge`: `PRODUCT_DECIMALS`
    - `photos: photosField.default([])`
    - `override_weight_grams`, `override_karat`, `notes`
  - **`POST /`** (`requireAdmin`, `prefixTrailingSlash: 'no-slash'`): one transaction runs `polishBuyback`. The route catches `categoryMissing(e)` → 422 `Category not found`. Reply 201 `{walkin_buyback_id, product: productOut(product)}`.
  - **`polishBuyback`:**
    1. The buyback `FOR NO KEY UPDATE`.
    2. Python's order: 404; kind 409; `product_id` 409; `result_lot_id` 409; null karat or weight 422.
    3. The karat override.
    4. `code = nextItemCode(tx, 'PRODUCT', karat)`.
    5. Insert the product: `is_used` true, `cost_basis_usd` = buy price, `status` AVAILABLE, `on_hand_qty` 1, `is_active` true (the column has no default), `source_ref` `walkin_buyback`/id.
    6. `UPDATE walkin_buybacks SET product_id`.
    7. Append `POLISH` with Python's payload.
- [ ] **Step 2: Write the tests**
  - **Access:** no session → 401, a cashier → 403; `"/api/polish/ → 404"`.
  - `"polish a K18 6.000 g buyback bought at 300.00 with override 5.800 → 201 {walkin_buyback_id, product}; product code FN-18K-…, weight '5.800', karat K18, is_used true, cost_basis_usd '300.00', status AVAILABLE, on_hand_qty 1, is_active true, source_ref walkin_buyback/id; ProductOut keys only"`
  - `"the buyback's product_id is set; POLISH {product_id, product_code, karat, weight_grams: '5.800', cost_basis_usd: '300.00', seller_name, weight_override: true, karat_override: false, notes}"`
  - `"the product is found by the till lookup and can be sold (status AVAILABLE, quantity 1)"`
  - `"again → 409 'This buyback has already been polished'"`; `"a melted one → 409 '… already melted — cannot polish'"`; `"PURE_GOLD → 409 '…; this buyback is kind=PURE_GOLD.'"`; `"null karat → 422 '… cannot polish'"`; `"unknown → 404"`
  - `"name_en '' → string_too_short"`, `"category '' → string_too_short"`, `"margin_percent -1 → greater_than_equal"`, `"a 256-character category → 422"`, `"photos [{url: 'javascript:…'}] → 422"`
  - `"category_id 'no-such' → 422 'Category not found'; no product, buyback unchanged"`; `"category_id '' → null"`
  - **Race:** `"a melt and a polish of one buyback at once → exactly one 201; the other 409 with the matching text; exactly one of result_lot_id / product_id set; one lot or one product"`. Hold `walkin_buybacks`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/polish.test.ts test/integration/routes/products.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(polish): a used buyback becomes a product under the buyback's lock"`

### Task 7: Undo a melt recorded by mistake (open point 2; carries a and c)

If the owner declines open point 2, drop this task, `MELT_UNDONE`, and the frontend button in Task 9.

**Files:**
- Modify: `src/core/melts.ts`, `src/routes/melts/schemas.ts`, `src/routes/melts/routes.ts`
- Test: `test/integration/routes/melt-undo.test.ts`

**Interfaces:**
- Consumes: `productStatusAfter`, `appendInventoryEvent`, `lotOut`, `minChars`, `maxChars`.
- Produces:
  - `type UndoResult = { lot: LotRow; sourceType: 'product' | 'walkin_buyback'; sourceId: string; quantityRestored: number | null; occurredAt: string }`
  - `undoMelt(tx: Tx, u: { lotId: string; reason: string; actorId: string }): Promise<UndoResult>`

- [ ] **Step 1: Write the code**
  - **`POST /:lotId/undo`** (`requireAdmin`):
    - Body `{ reason: textField.pipe(minChars(3)).pipe(maxChars(500)) }`.
    - One transaction: `undoMelt`.
    - Reply 200 `{lot: lotOut(lot), source_type, source_id, quantity_restored}`.
  - **`undoMelt`**, lock first, then check:
    1. The lot `FOR NO KEY UPDATE`. Missing → 404 `Lot {id} not found`. `source <> 'MELT'` → 409 `Lot {id} was not made by a melt.`
    2. A `MELT_UNDONE` row for `('gold_lot', lot.id)` exists → 409 `This melt was already undone.` ([SCALE] 5)
    3. `weight_remaining_grams <> weight_grams` or `is_depleted` → 409 `Lot {id} has been used since the melt; correct it with an adjustment instead.`
    4. The melt's own row: `event_type = 'MELT' AND ref_type = lot.source_ref_type AND ref_id = lot.source_ref_id AND payload->>'lot_id' = lot.id`. Missing → 409 `Lot {id} has no melt record; correct it with an adjustment instead.`
    5. The source `FOR NO KEY UPDATE` (lot, then source; no other path locks them in the other order):
       - A product: `on_hand_qty + q`, where `q` is the MELT row's `quantity`. `status = productStatusAfter(…)`, then `updated_at`.
       - A buyback: `result_lot_id = NULL`, so it is pending again.
       
       `// shortcut: on_hand + q above INT4_MAX would 500; it restores units the product held`
    6. `UPDATE gold_lots SET weight_remaining_grams = 0, is_depleted = true, updated_at`. The lot stays as history.
    7. Append `MELT_UNDONE` with the side-effects payload.
- [ ] **Step 2: Write the tests**
  - **Access** (401, cashier 403); `"a 101-character lot id → 414"`.
  - `"melt 2 of 5, then undo → 200; product 5 AVAILABLE; lot 0.000 depleted; MELT_UNDONE {source_type: 'product', quantity_restored: 2, qty_before: 3, qty_after: 5, reason, …}"`
  - `"undo the melt of the last piece → product back to AVAILABLE 1; an adjustment on it is accepted again"` (carry c; starts MELTED, so it can fail)
  - `"undo a buyback melt → result_lot_id null; the buyback can then be polished"`
  - `"undo twice → 409 'This melt was already undone.'"`
  - `"a lot adjusted −1.000 g after the melt → 409 '… has been used since the melt…'; nothing written"`
  - `"a SEED lot → 409 '… was not made by a melt.'"`; `"unknown → 404 'Lot no-such-lot not found'"`
  - `"a MELT lot with no MELT row (inserted with addLot) → 409 '… has no melt record…'"`
  - `"reason 'no' → string_too_short; 501 characters → string_too_long; a NUL → 422"`
  - **Race, carry (a)** (Review Focus 2): `"an undo and a −2.000 g lot loss at once on a 9.600 g melted lot"`. Hold `gold_lots`, fire both, `waitForLockWaiters(db, 2)`, release. Exactly one succeeds:
    - **The undo wins:** 200, then the loss → 422 `…below zero: current 0.000, delta -2.000`, lot 0.000, product restored.
    - **The loss wins:** 201, then the undo → 409 "used since the melt", lot 7.600, product not restored.
    
    Either way: one `MELT_UNDONE` or one `MANUAL_ADJUSTMENT`, never both; `verifyInventoryChain` ok. The report shows the test failing with the lot lock removed.
  - **Lock mode:** `"undoMelt holds the lot FOR NO KEY UPDATE"`. A `gold_lot_consumptions` insert for it from another connection under `lock_timeout = '1s'` succeeds.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/melt-undo.test.ts test/integration/routes/adjustments.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(melts): undo a melt while its lot is untouched; races a lot adjustment to the serial result"`

### Task 8: Postings: buybacks, melts, polish (I8) and the undo (waits for Phase 6's Task 8)

**Files:**
- Modify: `src/core/buybacks.ts`, `src/core/melts.ts`, `src/core/polish.ts`
- Test: `test/integration/routes/transitions-gl.test.ts`

**Interfaces:**
- Consumes:
  - `postBuyback(tx, d: BuybackDoc, actorId)`, `postMelt(tx, d: MeltDoc, actorId)`
  - `lockGlChain`, `findLiveEntry`, `findReversal`, `reverseEntry`, `SOURCE`, `beirutDate`, `verifyGlChain`
  - test helpers `accountingHarness`, `systemAccountId`, `openPeriodRow`
- Produces: nothing new. The writers post.

- [ ] **Step 1: Write the code.** Each call goes after the writer's last ledger append (lock order: business row, inventory head, then the GL heads inside the posting). Results are not used: the flag, the duplicate check and the Beirut date belong to Phase 6.
  - **Each buyback kind**, after the ack:
    ```
    postBuyback(tx, { id, occurredAt: row.occurred_at, karat: row.karat, weightGrams: row.weight_grams, buyPriceUsd: row.buy_price_usd }, actorId)
    ```
    The used piece posts too, as in Python.
  - **Each melt:**
    ```
    postMelt(tx, { id: lot.id, occurredAt, fromKarat: from.karat, fromGrams: from.grams, toKarat: lot.karat, toGrams: lot.weight_grams, costUsd: lot.cost_basis_usd }, actorId)
    ```
    For a product, `fromGrams` is weight × quantity (I3). Phase 6 posts nothing when karat and grams are unchanged.
  - **Polish (I8):**
    ```
    postMelt(tx, { id: product.id, occurredAt, fromKarat: buyback.karat, fromGrams: buyback.weight_grams, toKarat: product.karat, toGrams: product.weight_grams, costUsd: buyback.buy_price_usd }, actorId)
    ```
    It posts under source `MELT` with the product's id (open point 3). The live-source index keeps it to one.
  - **Undo:**
    1. `lockGlChain(tx)`.
    2. `live = findLiveEntry(tx, SOURCE.MELT, lot.id)`.
    3. If `live` exists and `findReversal(tx, live.id)` is empty: `reverseEntry(tx, { originalId: live.id, actorId, entryDate: beirutDate(undo.occurredAt), openPeriod: true })`.
    
    It reverses whatever the flag says now: an entry that exists must leave the books when the stock comes back.
- [ ] **Step 2: Write the tests** (`accountingHarness`, auto-posting on unless stated; exact lines with all 7 decimal columns, per Phase 6 R16)
  - **Buybacks:**
    - `"pure gold 10.000 g K21 at 855.00 → one BUYBACK entry, memo 'Walk-in buyback', source_id the buyback, lines exactly METAL_INVENTORY D base 855.00 10.000 K21 'buyback in', CASH C 855.00 (money and base) 'buyback cash out', METAL_CLEARING C 10.000 K21 'metal acquired (clearing)'"`
    - `"2 Liras → 1435.20 and 16.000 K22"` (the row's totals, not × quantity again)
    - `"a used piece posts too"`
  - **Melts:**
    - `"melt 2 of a 4.800 g K21 product costing 120.00, no override → no entry"`
    - `"with override 9.400 → one MELT entry, source_id the lot: METAL_INVENTORY C 240.00 9.600 K21 'melt consume', METAL_CLEARING D 9.600 K21 'melt clearing A', METAL_INVENTORY D 240.00 9.400 K21 'melt result', METAL_CLEARING C 9.400 K21 'melt clearing B'"`
    - `"a buyback K21 10.000 → K22 9.500 at 800.00 → four lines, each karat balanced"`
  - **I8** (Review Focus 4):
    - `"polish K21 10.000 → 9.500 at 800.00 → one MELT entry, source_id the product, lines as above with 10.000 out and 9.500 in"`
    - `"polish K18 → K21, same weight → an entry"`, `"no override → no entry"`
    - `"the trial balance's metal_balanced stays true"`
  - **Undo:**
    - `"undo a melt that posted → one REVERSAL entry with reverses_entry_id = the melt's, entry_date = beirutDate(MELT_UNDONE row)"`
    - `"undo a melt that posted nothing → no entry"`
    - `"a melt entry already reversed by hand → the undo succeeds with no second reversal"`
    - `"posted with the flag on, undone with it off → still reversed"`
  - `"each entry's date is beirutDate of its own instant"`: computed from the stored rows (G9).
  - `"ledger rows: the writer's rows, then GL_ENTRY_POSTED; verifyInventoryChain and verifyGlChain ok"`
  - `"flag off → no entry for any of them"`
  - `"the Beirut month's period CLOSED → a buyback answers 422 'Accounting period … is CLOSED.'; no buyback, coin unchanged, no ledger rows"`; the same for a melt
  - `"a coin buyback and a manual journal entry at once complete without 40P01"`
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/transitions-gl.test.ts test/integration/routes/buybacks.test.ts test/integration/routes/melts.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(gl): buybacks, melts and the undo post through Phase 6; a polish posts its weight or karat change (I8)"`

### Task 9: Frontend: pieces to melt, and undo a melt (open points 1 and 2)

If the owner declines open point 2, keep only the first change.

**Files** (`jewelry_frontend`, branch `node-backend`):
- Modify: `src/app/admin/products/[id]/page.tsx`, `src/app/admin/inventory/lots/page.tsx`, `src/i18n/en.ts`, `src/i18n/ar.ts`
- Test: `src/app/admin/products/[id]/page.test.tsx`, `src/app/admin/inventory/lots/page.test.tsx`

**Interfaces:**
- Consumes: `POST /api/melts` with `quantity` (Task 5) and `POST /api/melts/{lotId}/undo` (Task 7).
- Produces: none.

- [ ] **Step 1: Write the code**
  - **`MeltProductDialog`:**
    - A number box "Pieces to melt" (min 1, max `on_hand_qty`, default 1), shown when `on_hand_qty > 1`. It is sent as `quantity`.
    - The weight placeholder is `weight × pieces` to 3 places.
    - `meltStatusNote` reads "The item turns {MELTED} only when the last piece is melted; a new lot is created."
  - **Lots page:**
    - Show an "Undo melt" button when `source === 'MELT'`, `!is_depleted` and `weight_remaining_grams === weight_grams`.
    - The dialog has a required reason (3–500 characters), POSTs, then revalidates the list. A 409 shows its text.
  - Add the new strings to `en.ts` and `ar.ts`.
- [ ] **Step 2: Write the tests**
  - `"melting 2 of 5 posts {product_id, quantity: 2, override_weight_grams: null, override_karat: null, notes: null} and the placeholder reads 9.600"`
  - `"a single piece shows no pieces box and posts quantity 1"`
  - `"Undo melt shows only on a whole MELT lot and posts {reason}"`
  - `"a 409 from the backend shows its text in the dialog"`
- [ ] **Step 3: Run:** `npm run lint && npx tsc --noEmit && npx vitest run 'src/app/admin/products/[id]/page.test.tsx' src/app/admin/inventory/lots/page.test.tsx`. Lint stays within its warning limit (zero new warnings, Phase 7 R27).
- [ ] **Step 4: Commit** (on `node-backend`): `git commit -m "feat(melt): choose how many pieces to melt (I3); undo a melt from the lots screen"`

### Task 10: Phase-08 recording and replay (waits for Phase 7's id capture)

**Files:**
- Create: `tools/ref/seed-buyback.sql`, `test/contract/phase-08/requests.json`, `test/contract/phase-08/buyback.contract.test.ts`
- Generate: `test/contract/phase-08/recording.json`
- Modify: `tools/ref/README.md`

**Interfaces:**
- Consumes: Phase 7's `capture`/`fillPath`/`captureVars`; `replayRecording`, `PlannedDifferences`, `nullInputs`, `node422`, `seedReferenceUsers`, `runSqlFile`, `createTestDatabase`, `seedDatabase`, `buildApp`.
- Produces: the recording.

- [ ] **Step 1: Write `seed-buyback.sql`.** It is one DO block, run after `seed-catalog.sql`:
  - It refuses any database but `jewelry_ref` or `jewelry_test_%`.
  - Every `created_at`, `occurred_at` and `acquired_at` is fixed.
  - Every NOT NULL column is filled from `schema.ts`.
  - The cashier on every buyback is `ref_cashier_000000000000000000001`.
  
  Rows:
  - **Product `ref_prod_bangle`** `REF-BANGLE-0001` 'Gold Bangle', Rings/`ref_cat_rings`, K21 7.500 g, margin 15.00, making 20.00, `[]`, on hand 4, AVAILABLE, `cost_basis_usd` 600.00.
  - **Lot `ref_lot_bb_pure`:** K21 10.000/10.000, BUYBACK, `walkin_buyback`/`ref_bb_pure`, 855.00, note `From walk-in buyback ref_bb_pure`.
  - **Buybacks** (all at 10:00 UTC):

    | id | Date | Kind and details |
    |---|---|---|
    | `ref_bb_pure` | 2026-02-01 | PURE_GOLD K21 10.000 g, 855.00, rate 100.00, FORMULA USD_PER_GRAM 2.0000, result lot `ref_lot_bb_pure` |
    | `ref_bb_coin_manual` | 2026-02-02 | COIN `ref_coin_lira` × 3, K22 24.000 g, 100.00, MANUAL |
    | `ref_bb_used_1` | 2026-02-03 | USED_PRODUCT K21 10.000 g, 800.00, MANUAL |
    | `ref_bb_used_2` | 2026-02-04 | USED_PRODUCT K18 6.000 g, 300.00, MANUAL |
    | `ref_bb_used_3` | 2026-02-05 | USED_PRODUCT K22 4.000 g, 250.00, MANUAL |
- [ ] **Step 2: Write `requests.json`**, exactly these steps in this order.
  - Sections A–G match, or differ with no state change on Python's side.
  - Section H holds the steps where Python and Node change state differently.
  - Receipts are recorded only for seeded buybacks, because `reference` is the id and is not masked.

```json
[
  { "name": "buybacks-without-session", "method": "GET", "path": "/api/buybacks", "cookies": "none" },
  { "name": "login-cashier", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.50" }, "body": { "email": "cashier@example.com", "password": "Reference-Pass-2026" } },
  { "name": "melt-as-cashier", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_spare" } },
  { "name": "polish-as-cashier", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "ref_bb_used_2", "name_en": "x", "category": "Rings", "margin_percent": "20.00", "making_charge": "25.00" } },

  { "name": "quote-usd", "method": "GET", "path": "/api/buybacks/quote?karat=K21&weight_grams=10.000" },
  { "name": "quote-percent", "method": "GET", "path": "/api/buybacks/quote?karat=K24&weight_grams=5.000&margin_mode=PERCENT&margin_value=5.0000" },
  { "name": "quote-bad-karat", "method": "GET", "path": "/api/buybacks/quote?karat=K99&weight_grams=10.000" },
  { "name": "quote-bad-mode", "method": "GET", "path": "/api/buybacks/quote?karat=K21&weight_grams=10.000&margin_mode=BOGUS" },
  { "name": "quote-percent-100", "method": "GET", "path": "/api/buybacks/quote?karat=K21&weight_grams=10.000&margin_mode=PERCENT&margin_value=100.0000" },
  { "name": "quote-margin-too-big", "method": "GET", "path": "/api/buybacks/quote?karat=K18&weight_grams=4.000&margin_value=80.0000" },
  { "name": "quote-zero-weight", "method": "GET", "path": "/api/buybacks/quote?karat=K21&weight_grams=0" },
  { "name": "quote-missing-weight", "method": "GET", "path": "/api/buybacks/quote?karat=K21" },

  { "name": "buyback-pure", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "Walk-in A", "seller_phone": "+961 70 000001", "kind": "PURE_GOLD", "karat": "K21", "weight_grams": "10.000", "expected_rate": "100.00", "notes": "Contract pure" }, "capture": { "bb1": "id" } },
  { "name": "buyback-get", "method": "GET", "path": "/api/buybacks/{bb1}" },
  { "name": "buyback-coin-formula", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "Walk-in B", "seller_phone": "+961 70 000002", "kind": "COIN", "coin_type_id": "ref_coin_lira", "quantity": 2, "notes": null } },
  { "name": "buyback-ounce-manual", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "Walk-in C", "seller_phone": "+961 70 000003", "kind": "OUNCE", "ounce_type_id": "ref_oz_bar", "quantity": 1, "manual_price": "3000.00" } },
  { "name": "buyback-used", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "Walk-in D", "seller_phone": "+961 70 000004", "kind": "USED_PRODUCT", "karat": "K22", "weight_grams": "4.500", "manual_price": "320.00", "stale_rate_ack": null } },
  { "name": "buyback-percent", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "Walk-in E", "seller_phone": "+961 70 000005", "kind": "PURE_GOLD", "karat": "K24", "weight_grams": "5.000", "margin_mode": "PERCENT", "margin_value": "5.0000" } },
  { "name": "buyback-drift", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "Walk-in F", "seller_phone": "1", "kind": "PURE_GOLD", "karat": "K21", "weight_grams": "10.000", "expected_rate": "97.00" } },
  { "name": "buyback-drift-ok", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "Walk-in G", "seller_phone": "1", "kind": "PURE_GOLD", "karat": "K21", "weight_grams": "1.000", "expected_rate": "98.50" } },
  { "name": "buyback-bad-kind", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "GOLD" } },
  { "name": "buyback-pure-missing-weight", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "PURE_GOLD", "karat": "K21" } },
  { "name": "buyback-pure-bad-karat", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "PURE_GOLD", "karat": "K99", "weight_grams": "1.000" } },
  { "name": "buyback-bad-margin-mode", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "PURE_GOLD", "karat": "K21", "weight_grams": "1.000", "margin_mode": "BOGUS" } },
  { "name": "buyback-coin-missing-qty", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "COIN", "coin_type_id": "ref_coin_lira" } },
  { "name": "buyback-coin-unknown", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "COIN", "coin_type_id": "no-such-coin", "quantity": 1 } },
  { "name": "buyback-ounce-unknown", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "OUNCE", "ounce_type_id": "no-such-bar", "quantity": 1 } },
  { "name": "buyback-used-no-price", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "USED_PRODUCT", "karat": "K21", "weight_grams": "1.000" } },
  { "name": "buyback-empty-seller", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "", "seller_phone": "1", "kind": "PURE_GOLD" } },
  { "name": "buyback-zero-weight", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "PURE_GOLD", "karat": "K21", "weight_grams": "0" } },
  { "name": "buyback-zero-qty", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "COIN", "coin_type_id": "ref_coin_lira", "quantity": 0 } },
  { "name": "buyback-negative-price", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "USED_PRODUCT", "karat": "K21", "weight_grams": "1.000", "manual_price": "-1" } },
  { "name": "buyback-missing-kind", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1" } },
  { "name": "buyback-ack-bad-day", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "PURE_GOLD", "karat": "K21", "weight_grams": "1.000", "stale_rate_ack": { "rate_fetched_at": "2025-02-30T10:00:00Z" } } },
  { "name": "buyback-ack-year-zero", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "PURE_GOLD", "karat": "K21", "weight_grams": "1.000", "stale_rate_ack": { "rate_fetched_at": "0000-06-01T00:00:00Z" } } },

  { "name": "buybacks-list", "method": "GET", "path": "/api/buybacks?page_size=100" },
  { "name": "buybacks-list-coin", "method": "GET", "path": "/api/buybacks?kind=COIN" },
  { "name": "buybacks-list-admin", "method": "GET", "path": "/api/buybacks?cashier_id=ref_admin_0000000000000000000001" },
  { "name": "buybacks-list-day", "method": "GET", "path": "/api/buybacks?granularity=day&date=2026-02-03" },
  { "name": "buybacks-list-bad-kind", "method": "GET", "path": "/api/buybacks?kind=GOLD" },
  { "name": "buybacks-list-bad-date", "method": "GET", "path": "/api/buybacks?granularity=day&date=2026-02-30" },
  { "name": "buybacks-list-page-size", "method": "GET", "path": "/api/buybacks?page_size=101" },
  { "name": "buyback-unknown", "method": "GET", "path": "/api/buybacks/no-such-buyback" },
  { "name": "receipt-pure", "method": "GET", "path": "/api/buybacks/ref_bb_pure/receipt" },
  { "name": "receipt-coin-manual", "method": "GET", "path": "/api/buybacks/ref_bb_coin_manual/receipt" },
  { "name": "receipt-used", "method": "GET", "path": "/api/buybacks/ref_bb_used_1/receipt" },
  { "name": "receipt-unknown", "method": "GET", "path": "/api/buybacks/no-such-buyback/receipt" },

  { "name": "login-admin", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.51" }, "body": { "email": "owner@example.com", "password": "Reference-Pass-2026" } },
  { "name": "melt-both-ids", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_spare", "walkin_buyback_id": "ref_bb_used_1" } },
  { "name": "melt-neither", "method": "POST", "path": "/api/melts", "body": { "notes": "x" } },
  { "name": "melt-unknown-product", "method": "POST", "path": "/api/melts", "body": { "product_id": "no-such-product" } },
  { "name": "melt-sold", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_sold" } },
  { "name": "melt-melted", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_melted" } },
  { "name": "melt-bad-karat", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_ring", "override_karat": "K99" } },
  { "name": "melt-zero-weight", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_ring", "override_weight_grams": "0" } },
  { "name": "melt-used-1", "method": "POST", "path": "/api/melts", "body": { "walkin_buyback_id": "ref_bb_used_1", "override_weight_grams": "9.500", "override_karat": "K21", "notes": "Assayed" } },
  { "name": "melt-used-1-again", "method": "POST", "path": "/api/melts", "body": { "walkin_buyback_id": "ref_bb_used_1" } },
  { "name": "polish-melted", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "ref_bb_used_1", "name_en": "x", "category": "Rings", "margin_percent": "20.00", "making_charge": "25.00" } },
  { "name": "melt-pure-buyback", "method": "POST", "path": "/api/melts", "body": { "walkin_buyback_id": "ref_bb_pure" } },
  { "name": "melt-unknown-buyback", "method": "POST", "path": "/api/melts", "body": { "walkin_buyback_id": "no-such-buyback" } },
  { "name": "polish-used-2", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "ref_bb_used_2", "name_en": "Polished Ring", "name_ar": "", "category": "Rings", "category_id": "ref_cat_rings", "margin_percent": "20.00", "making_charge": "25.00", "photos": [], "override_weight_grams": "5.800", "override_karat": null, "notes": "Polished" } },
  { "name": "polish-again", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "ref_bb_used_2", "name_en": "x", "category": "Rings", "margin_percent": "20.00", "making_charge": "25.00" } },
  { "name": "melt-polished", "method": "POST", "path": "/api/melts", "body": { "walkin_buyback_id": "ref_bb_used_2" } },
  { "name": "polish-pure", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "ref_bb_pure", "name_en": "x", "category": "Rings", "margin_percent": "20.00", "making_charge": "25.00" } },
  { "name": "polish-unknown", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "no-such-buyback", "name_en": "x", "category": "Rings", "margin_percent": "20.00", "making_charge": "25.00" } },
  { "name": "polish-empty-name", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "ref_bb_used_3", "name_en": "", "category": "Rings", "margin_percent": "20.00", "making_charge": "25.00" } },
  { "name": "polish-negative-margin", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "ref_bb_used_3", "name_en": "x", "category": "Rings", "margin_percent": "-1", "making_charge": "25.00" } },
  { "name": "polish-unknown-category", "method": "POST", "path": "/api/polish", "body": { "walkin_buyback_id": "ref_bb_used_3", "name_en": "x", "category": "Rings", "category_id": "no-such-category", "margin_percent": "20.00", "making_charge": "25.00" } },
  { "name": "lots-melt", "method": "GET", "path": "/api/lots?source=MELT" },
  { "name": "ledger-buybacks", "method": "GET", "path": "/api/ledger?ref_type=walkin_buyback&page_size=200" },

  { "name": "melt-bangle-two", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_bangle", "quantity": 2 } },
  { "name": "product-bangle", "method": "GET", "path": "/api/products/ref_prod_bangle" },
  { "name": "melt-bangle-rest", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_bangle", "quantity": 2 } },
  { "name": "melt-bangle-over", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_bangle", "quantity": 1 } },
  { "name": "melt-chain-over", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_chain", "quantity": 9 } },
  { "name": "melt-buyback-qty", "method": "POST", "path": "/api/melts", "body": { "walkin_buyback_id": "ref_bb_used_3", "quantity": 2 } },
  { "name": "buyback-qty-string", "method": "POST", "path": "/api/buybacks", "body": { "seller_name": "x", "seller_phone": "1", "kind": "COIN", "coin_type_id": "ref_coin_lira", "quantity": "2" } },
  { "name": "melt-spare", "method": "POST", "path": "/api/melts", "body": { "product_id": "ref_prod_spare" } },
  { "name": "product-spare", "method": "GET", "path": "/api/products/ref_prod_spare" },
  { "name": "lots-melt-after", "method": "GET", "path": "/api/lots?source=MELT" },
  { "name": "ledger-verify-end", "method": "GET", "path": "/api/ledger/verify" }
]
```

- [ ] **Step 3: Write `buyback.contract.test.ts`**
  - **Set-up:** as phase-05's contract test (`createTestDatabase`, `seedReferenceUsers`, `seedDatabase`), then `runSqlFile(url, 'tools/ref/seed-catalog.sql')` and `runSqlFile(url, 'tools/ref/seed-buyback.sql')`, then `buildApp` with the contract config (auto-posting off).
  - **Planned differences** (`node422` for body 422s):

    | Step | Why | Node's answer |
    |---|---|---|
    | `quote-usd`, `quote-percent` | rate text | `rate_24k: "100.00"` (Python `"100.0"`) |
    | `quote-margin-too-big` | money() in the text | `… (purity_rate=75.00, effective=-5.00). Refusing to compute.` |
    | `buyback-drift` | rate text | `… (quoted 97.00, current 100.00, max 2.00%). …` |
    | `buyback-missing-kind` | 422 redaction | `nullInputs` |
    | `receipt-coin-manual` | cents | `lines[0].unit_price: "33.33"` |
    | `ledger-buybacks` | rate text | every `BUYBACK_*` payload's `rate_24k` is `"100.00"` |
    | `polish-unknown-category` | Python 500 | 422 `Category not found` |
    | `melt-bangle-two` | I3 | `lot.weight_grams` and `weight_remaining_grams` `"15.000"`, `cost_basis_usd` `"1200.00"` |
    | `product-bangle` | I3 | `status: "AVAILABLE"`, `on_hand_qty: 2` |
    | `melt-bangle-rest` | I3 | 201: Node's `melt-bangle-two` answer |
    | `melt-chain-over` | I3 | 409 `Cannot melt 9 of REF-CHAIN-0001: only 5 on hand.` |
    | `melt-buyback-qty` | I3 | 422 `Only a product melt takes a quantity.` |
    | `buyback-qty-string` | strict integers | 422 `int_type` at `quantity`, input `"2"` |
    | `product-spare` | I3 | `on_hand_qty: 0` |
    | `lots-melt-after` | I3 | the two bangle lots at 15.000 g / 1200.00 each, no `ref_prod_chain` lot, no `ref_bb_used_3` lot; `total` to match |
    | `ledger-verify-end` | I3, strict input | `total_rows` and `head_row_count` are Python's − 3 (Python + 2 chain, + 2 buyback-qty, + 1 qty-string; Node + 2 bangle-rest) |

    If the recording shows Python's answer already equal to Node's for a row, drop that row. If a Pydantic wording differs on a step expected to match (for example `buyback-zero-qty`, `buyback-ack-bad-day`), fix Node's wording, not the recording.
  - **`NOT_IN_THE_RECORDING`**, each with an existing `pinnedBy`:

    | Difference | Pinned by |
    |---|---|
    | Stale-rate 409s; the ack row chained after the buyback's and rolled back with it; no row for an unneeded ack; an ack in year 99 → MISMATCH; a 25:00 time → 422 | `test/integration/routes/buybacks.test.ts`, `test/unit/core/gold-guard.test.ts` |
    | Drift edges (98.50 accepted, exactly 2.00 % accepted, `expected_rate` 0 → 422); negative margin → 422; `manual_price -0` → 422 | `test/integration/routes/buybacks.test.ts`, `test/unit/core/buyback-price.test.ts` |
    | Coin race, lock mode, carry (b) history row, the too-large 422 (Python 500), no rate → 503 (Python 500) | `test/integration/routes/buybacks.test.ts` |
    | I3 details: cost × quantity, the batch override, the weight cap; melt races and lock mode; RESERVED refused | `test/integration/routes/melts.test.ts` |
    | Polish race; photos rule; 255-character text | `test/integration/routes/polish.test.ts` |
    | The undo route, its race with a lot adjustment and its lock mode (Node only) | `test/integration/routes/melt-undo.test.ts` |
    | I8 posting, buyback and melt postings, the undo's reversal, G9 dates, the closed-period rollback | `test/integration/routes/transitions-gl.test.ts` |
    | The Beirut day filter at the midnight edge; the receipt in two queries; the list's index | `test/integration/routes/buyback-reads.test.ts` |
    | NUL in text, path or query → 422; trailing slash → 404; 414 | `buybacks.test.ts`, `buyback-reads.test.ts`, `melts.test.ts`, `polish.test.ts` |
  - **Tests:**
    - `"every planned difference names a recorded step"`
    - `"every NOT_IN_THE_RECORDING entry is pinned by a file that exists"`
    - `"Node matches the FastAPI recording for phase 08, apart from the planned fixes"` (60 s timeout)
- [ ] **Step 4: Record**
  1. Start the feed stub and `tools/ref/run-ref.sh &` fresh, and wait for `/health`.
  2. Run `psql jewelry_ref -f tools/ref/reset-ref.sql && psql jewelry_ref -f tools/ref/seed-catalog.sql && psql jewelry_ref -f tools/ref/seed-buyback.sql && npm run record -- phase-08`.
  3. Stop uvicorn and confirm port 8000 is free. Check `grep -c eyJ test/contract/phase-08/recording.json` → 0.
  4. Check that the recording shows what this plan expects:
     - `quote-usd`: purity `"87.50"`, effective `"85.50"`, buy `"855.00"`, `rate_24k` `"100.0"`
     - `buyback-coin-formula`: `buy_price_usd` `"1435.20"`, `weight_grams` `"16.000"`
     - `buyback-drift`: "drifted 3.09%"
     - `buyback-ack-bad-day`: `datetime_from_date_parsing`
     - `receipt-coin-manual`: `unit_price` `"33.33333333333333333333333333"`
     - `melt-bangle-two`: a 7.500 g lot (the I3 bug)
     - `melt-chain-over`: 201
     - `polish-unknown-category`: 500
- [ ] **Step 5: Run and commit**
  - Run: `npx vitest run test/contract/phase-08 && npm run lint && npm run typecheck`. Then the earlier phases' replays, one file at a time (CPU rule). Expected: all pass.
  - `git commit -m "test(contract): phase-08 recording, replayed with planned differences (I3, strict input, rate text)"`

### Task 11: Phase 8 close-out

**Files:**
- Create: `reports/phase-08.md` (generated)
- Modify: `reports/equivalent-mutants.json`, tests where mutants survive

- [ ] **Step 1: One combined whole-branch review** (opus): `superpowers:requesting-code-review` + `ponytail:ponytail-review` + the `security-audit` lens on the branch against its base, plus the frontend `node-backend` commit. Focus:
  - `requireUser` on the five buyback routes and `requireAdmin` on melt, polish and undo
  - no 500 on any body, query or path input: NUL, huge numbers, arrays, nested objects, year 0, a 25:00 ack
  - every lock taken first and `FOR NO KEY UPDATE`: lot, then source, then the inventory head, then the GL head
  - mass assignment through extra keys (`status`, `on_hand_qty`, `cost_basis_usd`, `result_lot_id` in a body)
  - a cashier cannot reach melt, polish or undo
  - SQL built only through Drizzle or parameterised `sql`
  - seller data kept to the buyback row and its ledger row
- [ ] **Step 2: One fix wave.** Small fixes may go in directly; each one gets its test.
- [ ] **Step 3: ONE mutation run.**
  1. Copy `backend-new/reports/mutation/stryker-incremental.json` (main checkout) into this worktree's `reports/mutation/`. Clear survivors recorded for lines that no longer exist.
  2. `npm run test:coverage && npm run mutation`.
  3. Kill every survivor with a sharper test, or list it in `equivalent-mutants.json` with the reason. Likely candidates: the unreachable "missing weight or karat" branches, and the `on_hand + q` shortcut. Never lower a target or widen an exclude.
- [ ] **Step 4: Metrics gate.** `npm run metrics -- phase-08`. Expected: exit 0, with `src/core` at 95/90/85, the rest at 85/80/70, complexity ≤ 10, and 0 tsc, ESLint or `any` errors. Commit with `git commit -m "chore: phase 08 metrics report"`.
- [ ] **Step 5: ZAP baseline** (`zap-scan`, the native baseline) against `http://localhost:8001` on a throwaway local database, with real admin and cashier session cookies substituted into the headers (ZAP's `${ENV}` does not substitute there). The app is the owner's own.
- [ ] **Step 6: `playwright-cli` click-through.**
  - **Setup:**
    - A throwaway database with `npm run db:migrate && npm run db:seed` and `seed-catalog.sql`.
    - Node on :8001 in development mode, and the frontend `node-backend` on :3000 with the same `JWT_SECRET`.
    - The feed stub.
  - **Steps:**
    1. **`/pos/buyback`:**
       1. Buy back pure gold by formula, 2 Liras, a bar at a manual price, and a used piece.
       2. Each receipt prints.
       3. Set the override from 100 to 103 between the quote and the submit: the drift message shows.
       4. Clear the override with the feed down: the market-closed banner and the ack box show, and the buyback completes.
    2. **`/admin/inventory/buybacks`:** filter pending; polish one piece with a lower weight (it appears in products); melt another (it appears in lots).
    3. **`/admin/products/{chain}`:** melt 2 of 5. The item shows 3 and stays on sale; the lot shows 9.600 g.
    4. **`/admin/inventory/lots`:** undo that melt. The item shows 5 and the lot is empty.
    5. **`/admin/orders` → Buybacks:** the day filter.
    6. **`/admin/ledger`:** filter `BUYBACK_COIN`, `MELT`, `POLISH` and `MELT_UNDONE`.
    7. **`/admin/inventory/reconcile`:** no coin drift after the coin buyback.
    8. With auto-posting on, **`/admin/accounting/journal`** shows the buyback, melt, polish and reversal entries.
  - Take screenshots. Fix what looks wrong, with a test per fix.
- [ ] **Step 7: Chain checks on that database.** `GET /api/ledger/verify` → `intact`; `verifyInventoryChain` and `verifyGlChain` print `ok`.
- [ ] **Step 8:** `superpowers:finishing-a-development-branch`: squash merge (after Phase 7), push, then `/graphify . --update` from the project root. The frontend `node-backend` branch stays unmerged until Phase 14.

---

## Self-review

- **Spec coverage:**
  - The routes: quote (Task 2), create (Task 3), list, get and receipt (Task 4), melt (Task 5), polish (Task 6), undo (Task 7); all recorded and replayed in Task 10.
  - Fixes: I3 in Task 5, with the posting grams in Task 8 and the screen in Task 9; I8 in Task 8.
  - Kept: the 2% drift check (Tasks 2 and 3) and the stale-rate guard (Task 3, Python's guard tests ported).
  - Carries: (a) Task 7's lot race and open point 4; (b) Task 3; (c) Task 7; (d) Task 5; Phase 0–1 ack timestamps, Tasks 1 and 10.
  - Design §10 race tests: two appends to the chain at once (Tasks 3, 5, 6 and 7). Two consumers on one lot is Task 7's undo against an adjustment, which is all Phase 8 has (C1).
  - The ported Python tests are named in each task.
- **Types:** `BuybackRow`, `BuybackIn`, `BuyCtx`, `MeltIn`, `MeltResult`, `UndoResult`, `PolishIn`, `BuybackReceiptRow` and `ReceiptOut` are each defined once. `MeltResult.from` is what Task 8 posts. Phase 6's `BuybackDoc` and `MeltDoc` are used exactly as its Task 8 states. Phase 7's `UNIT`, `LOT_GRAMS_MAX` and `productStatusAfter` are imported, not copied.
- **Precedence:** every refusal order is Python's. The lock comes first (G4), and Python already locked first in these routes. The I3 checks sit after the status check, and the quantity-on-a-buyback check sits before any lock.
- **Proportion:** the only code blocks are `requests.json` (its order is load-bearing) and the three posting calls of Task 8. Everything else is signatures, values and test names.

## Open points for the owner

Answer "use recommendations", or pick per point. The plan is written with the recommended defaults.

1. **Melting some pieces of an item that has several (I3).** Today, melting one of five chains takes all five off sale, and the gold of the other four disappears from the stock and from zakat.
   - (a) **Staff choose how many pieces to melt (default 1).** The weight box, if filled, is what the scale shows for all the pieces melted together; left empty, it is one piece's weight × the number. The item keeps its other pieces on sale, and reads MELTED only when its last piece is melted. Cost: a "pieces to melt" box on the melt screen.
   - (b) The same, but the weight box is per piece. Cost: a batch whose pieces weigh differently cannot be recorded as weighed.
   - **Recommended: (a).**
2. **Undoing a melt recorded by mistake.** When the last piece of an item is melted, the item reads MELTED, and stock adjustments refuse it (your decision 1a in Phase 7).
   - (a) **An "Undo melt" button on the lots screen, allowed only while the new lot is untouched.** No grams can have been used, sold or adjusted. It puts the pieces back on the item (or makes the used piece "pending" again), empties the lot, records the reason in the sealed history, and takes back the melt's accounting entry if one was made. Cost: about a day; one new kind of history entry.
   - (b) The same action without the button. Cost: nobody can use it until a screen is added.
   - (c) No undo. Cost: a wrongly melted last piece never returns to sale. Fixing the lot with a loss adjustment also books a loss that never happened, when auto-posting is on.
   - **Recommended: (a).**
3. **The accounting entry when a polished piece's weight or karat changes (I8).** Today nothing is booked, so the books keep the bought weight after polishing.
   - (a) **Book it like a melt that changes weight or karat:** the grams move at the same cost and the books balance per karat. The entry is labelled "Melt / refining" and points at the new product. Cost: the accountant sees polish corrections under the melt label.
   - (b) A separate "Polish" entry type. Cost: about half a day more, and a database change.
   - **Recommended: (a).**
4. **Where the "two people taking grams from one lot" safeguard is built (C1).** In Phase 7 you chose to add it with melts, but a melt never takes grams from a lot: it creates a new one. The first thing that really takes grams out of a lot is paying a supplier in gold (Phase 11).
   - (a) **Build it in Phase 11 with supplier gold payments.** Phase 8 still proves its own lot race: undoing a melt while someone adjusts that lot waits correctly. It also proves its other races: two melts of the last piece, a melt and a polish of one piece, and two coin buybacks at once. Cost: the controller adds it to Phase 11's carries, and that plan must build it.
   - (b) Build it now and move Phase 7's lot losses onto it. Cost: reworks finished, reviewed code with no change for the shop, and the helper still has no payment to serve until Phase 11.
   - **Recommended: (a).**
5. **A negative margin typed at the till.** The formula pays the gold value minus the margin. A negative margin pays more than the gold is worth.
   - (a) **Refuse a negative margin, as the settings screen already does.** A cashier who must pay more types the price by hand; that buyback is recorded as MANUAL, so it is visible. Cost: none for the screens, which never send one.
   - (b) Allow it, as the old system did. Cost: a buyback can pay above the gold value while looking like a normal formula price.
   - **Recommended: (a).**

**Contradictions found between the sources** (the plan follows the recommended reading):
- **C1.** Phase 7's owner decision 5a and its pre-flight R25 say the shared "take grams from a lot" helper and its race test arrive with Phase 8's melts. Python's melt never takes grams from a lot. It locks the product or the buyback and creates a lot (`melts.py`), and `consume_from_lot` has one caller, `suppliers.py:398`. The audit's I1 cites `melts.py:61`, which is the product lock. Design §10's "two payments drawing on the same lot" is Phase 11. **Recommended:** open point 4 (a).
- **C2.** `phase-0-1-followups.md` asks Phase 8 to refuse ack timestamps in "years 0–99". Pydantic refuses only year 0 and accepts years 1–99 (checked by running: `0099-06-01T00:00:00Z` validates). Python then answers 409 MISMATCH. **Recommended:** follow Python. Year 0 → 422 with Pydantic's text. Years 1–99 are parsed as written (no 1900s rollover), and they then mismatch.
- **C3.** The Phase 8 brief lists `quantityAfter` among Phase 7's built names. It exists in `src/core/adjustments.ts` but is not exported, and its texts begin "Adjustment would push …". **Recommended:** Phase 8 does not use it. Buybacks and melts keep their own texts, so nothing is changed in Phase 7's file.
- **C4.** Phase 7's plan places `beirutDate` in `src/core/beirut.ts`. Phase 6's pre-flight R6 put it in `src/core/daterange.ts`, where it is built (8513dc7). **Resolved:** Phase 8 imports it from `daterange.ts`.

## Owner decisions


Owner answered "Use recommendations" (2026-12-03):
1. Staff choose how many pieces to melt (default 1); the weight box is the scale reading for the whole batch; the item reads MELTED only when its last piece is melted (1a).
2. An "Undo melt" button on the lots screen, allowed only while the new lot is untouched; it puts the pieces back, empties the lot, records the reason in the sealed history and reverses the melt's accounting entry (2a).
3. A polish that changes weight or karat is booked like a melt ("Melt / refining", the same total cost spread over the new weight, balanced per karat); no new entry type (3a).
4. The shared "take grams from a lot" helper and its two-consumers race test are built in Phase 11 with supplier gold payments; Phase 8 races its own paths (two melts of the last piece, melt vs polish, two coin buybacks, undo vs a lot adjustment) (4a).
5. A negative margin at the till is refused, as in settings; a higher payout is typed by hand and recorded as MANUAL (5a).

Contradictions: C1 settled by 4a (carry to Phase 11); C2 follow Python (year 0 → 422; years 1–99 parsed as written, then 409 MISMATCH) and correct phase-0-1-followups.md when Phase 8 starts; C3 Phase 8 keeps its own texts, quantityAfter unused; C4 resolved (beirutDate in daterange.ts).
