# Node Rebuild: Phase 5 (Catalog) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve the catalog from Node with Python's shapes and messages: categories, products (list, detail, till lookup, status toggle, soft and hard delete, photo upload), coins and ounce bars as one shared module, gold lots, and stock alerts. The phase fixes P1, the item-code half of P2, the edit-form half of I2, and I4, I9, I10 and I11.

**Architecture:**
- **Core, in `src/core/`:**
  - `pricing.ts`: one pricing function per stock kind. The till lookup uses it now and checkout uses it in Phase 10 (P1).
  - `item-code.ts`: codes from Postgres sequences, with no max+1 read (P2).
  - `image-type.ts` and `r2.ts`: the upload checks (I9) and the R2 client.
- **Routes:** these follow the pattern of Phases 2–4: a Zod schema, `preValidation` auth hooks, one transaction per write, and the house lock order.
  - `src/routes/categories/`
  - `src/routes/products/`
  - `src/routes/catalog/`: one module serves both `/coins` and `/ounces` (I10)
  - `src/routes/lots/`
  - `src/routes/inventory/`
- **Contract:** Python's answers are recorded as the phase-05 contract against a fixed catalog seed, then replayed against Node. R2 is blank in the reference, so the recording covers every upload refusal plus the 503. The success path is tested against a local S3-compatible stub.
- **[SCALE]:** choices made for scalability and efficiency, rather than copied from Python, carry this mark. They are justified once, in "Scalability decisions".

**Tech Stack:**
- Already installed: Fastify 5.12.8, TypeScript strict ESM, Zod 4.6.7, Drizzle 0.45.4 on Postgres 17, decimal.js 10.6.0, Vitest, StrykerJS.
- **New:** `@fastify/multipart` and `@aws-sdk/client-s3`. Both are named in design §6. Pin the current releases with `npm i -E`, after checking them with Context7.
- **New Postgres extension:** `pg_trgm`. It is a trusted extension and is available on Neon (open point 5).
- `node:http` serves the S3 stub.

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 5, §§5–8, §11 and §11a.
- `backend-new/docs/feature-guide.md`: "Phase 5 — Catalog".
- `backend-new/docs/audit-2026-11-29.md`: P1, P2 (item-code half), I2 (edit-form half), I4, I9, I10 and I11. Also D2 (chain checks), A5 (the nulls rule Phase 3 set), and P10 (each place keeps its rounding rule).
- The earlier plans, whose names this plan uses as given:
  - `backend-new/docs/plans/2026-12-01-node-phase-2-login.md` and `2026-12-01-phase-2-code.md`
  - `docs/plans/2026-12-01-node-phase-3-staff-settings.md`
  - `docs/plans/2026-12-01-node-phase-4-gold-rate.md`
- Python reference (read-only), in `jewelry_backend/app/`:
  - API: `api/products.py`, `categories.py`, `coins.py`, `ounces.py`, `lots.py`, and `inventory.py` (alerts only)
  - Core: `core/pricing.py`, `core/r2.py`, and `core/ledger.py` (the event names)
  - Schemas: `schemas/product.py`, `category.py`, `unit_stock.py`, `lot.py`
  - Tests: `test_hard_delete`, `test_ledger_category`, `test_ledger_product`, `test_product_lookup_photo`, `test_products_category_filter`, `test_products_stone_api`, `test_r2_upload`, `test_unit_pricing`, `test_pricing_stone`, and `test_product_quantity` (its alert case)
- Frontend callers, in `jewelry_frontend/src/`:
  - Pages: `app/admin/products/{page,new/page,[id]/page}.tsx`, `app/admin/categories/page.tsx`, `app/admin/inventory/{lots,alerts}/page.tsx`, `app/admin/qr-labels/page.tsx`, and `app/pos/page.tsx` (scan → `/products/lookup/{code}`)
  - Components: `components/admin/ProductForm.tsx`, `components/admin/UnitCatalog.tsx`, and `components/pos/AddUnitDialog.tsx` (`/{coins|ounces}/{id}/price`)
  - Other screens that call these routes: `app/admin/suppliers/[id]/purchases/new/page.tsx` and `app/admin/stock-take/[id]/page.tsx`

**Prerequisite:** Phases 2, 3 and 4 are merged into `main` of `backend-new`. Each name below lands with the phase given, and this plan treats it as given:
- **Phase 1:**
  - `Dec`, `money`, `roundHalfUp`, `roundHalfEven`
  - `newId`, `Db`, `Tx`, `DbOrTx`
  - `appendInventoryEvent`, `verifyInventoryChain`
  - `createTestDatabase`, `seedDatabase`
- **Phase 2:**
  - `authHooks`, `AuthHooks`, `requireUser`, `requireAdmin`, `signedIn`
  - `HttpError`, `pydanticParams`, `pydanticJson`, `isoformat`
  - `queryInt` and `queryDatetime` (in `routes/auth-audit/routes.ts`; Task 1 moves them)
  - The harness: `harness`, `addUser`, `login`, `sessionOf`, `testConfig`, `ADMIN`, `freshIp`
  - `recordPhase` and `replayRecording`, `PlannedDifferences`
- **Phase 3:**
  - `decimalString(rule)`, `DecimalRule`, `minChars(n)`, `emailField`
  - `fieldDiff`, `DiffValue`, `INVENTORY_EVENT`
  - `getSettings`, `SettingsRow`
  - Test helpers: `adminCookie(app)`, `ledgerRows(db, eventType?)`, `nullInputs`
  - The rule that a no-op write writes nothing, and that `null` for a NOT NULL field is dropped (A5)
- **Phase 4:**
  - `KARAT_PURITY`, `Karat` (`src/core/karat.ts`)
  - `readRateRow`, `currentRate`, `CurrentRate`, `NO_RATE_DETAIL`
  - The 1-second single-flight cache `RateCache` (`rates` in `app.ts`), and `Config['gold']`
  - `maxChars(n)`
  - Test helpers: `seedRate(db, r)`, `cashierCookie(app, db)`, `seedReferenceUsers(db)`
  - `replayRecording(app, rec, planned, { beforeStep })`

---

## Adjustments after Phases 2–3 (owner asked to start Phase 5 in parallel, 2026-12-02)

These override the tasks below where they differ.

1. **Order of work (Phase 4 dependency).** Phase 5 consumes Phase 4's `readRateRow`, `currentRate`, `CurrentRate`, `NO_RATE_DETAIL`, `RateCache` and `Config['gold']`, which do not exist yet. Task 1 (shared helpers) runs first, on Phase 3's tip. Every task that consumes a Phase 4 name waits until the controller has rebased this branch onto the Phase 4 branch after Phase 4's rate path (its Tasks 2–3) is committed and reviewed. The controller sequences this; an implementer that finds a Phase 4 name missing reports NEEDS_CONTEXT instead of inventing it.
2. **Migration numbers.** Phase 2 used 0003, Phase 3 used 0004, Phase 4 generates 0005–0006. Phase 5's migrations are generated by drizzle-kit after Phase 4's, in this order: the custom `pg_trgm` migration (`drizzle-kit generate --custom --name pg_trgm`), then the generated `catalog_scale`. The numbers are whatever drizzle-kit assigns (expected 0007–0008); never hard-code them, never hand-merge `drizzle/meta/_journal.json`; on a journal conflict during a rebase, drop Phase 5's generated files and regenerate.
3. **Shared fields from Phase 3** (`src/core/fields.ts`): `decimalString`, `emailField`, `minChars`, `passwordField`, **`textField`** (refuses NUL with a 422 `value_error`). Every free-text input and every string path/query parameter uses `textField`, or a NUL becomes a Postgres 22021 500. Phase 4 adds `maxChars` to the same file; if Task 1 also needs it, coordinate through the controller (one definition).
4. **Locks** (Phase 3 Ruling 8): a row referenced by FKs from rows appended in the same request is locked `FOR NO KEY UPDATE`, never `FOR UPDATE` (FK KEY SHARE deadlock); lock order is the business row first, then the chain head. This includes the till lookup's product lock where the plan says `FOR UPDATE`.
5. **Routes:** `prefixTrailingSlash: 'no-slash'` on every `/` route, with a trailing-slash → 404 test.
6. **Contract registers:** a narrow `planned` list plus a `NOT_IN_THE_RECORDING` register whose `pinnedBy` tests exist (`nullInputs` and `noContentType` live in `test/helpers/contract.ts`). Recording runs the Python reference on port 8000 against `jewelry_ref` only; the controller serialises it with Phase 4's recording (one reference at a time).
7. **Frontend:** Task 10 edits `jewelry_frontend` on the shared `node-backend` branch (Phase 3's email fix and Phase 4's gold-rate card change are there too); the controller serialises frontend edits.
8. **Leaner close-out (owner, 2026-12-02):** one combined review (code + `security-audit` + ponytail, opus) of the whole branch, one fix wave, **then** one mutation run (seed `reports/mutation/stryker-incremental.json` from the main checkout first), then metrics; ZAP baseline; the browser click-through. Small review fixes may be made by the controller directly.
9. **CPU:** while another phase's mutation run is going, run only single test files; the first full `npm test` waits until it ends.

## Change list (read this first)

**backend-new**, branch `feat/phase-5-catalog`, cut from Phase 3's final tip `d7f17b4` (worktree `backend-new-phase-5`); rebased onto the Phase 4 branch once Phase 4's rate path lands, then onto `main` after Phases 3 and 4 merge:

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-01-node-phase-5-catalog.md` | new | A copy of this plan |
| `package.json`, `package-lock.json` | changed | `@fastify/multipart` and `@aws-sdk/client-s3`, exact pins |
| `src/config.ts` | changed | `Config.r2`: Python's five `R2_*` variables plus an `R2_ENDPOINT` override; all set or none, else the start fails |
| `.env.example`, `README.md` | changed | The R2 variables. A "Photos" section covering the local S3 stub and the click-through setup |
| `src/core/fields.ts` | changed | `intField(rule)` (strict JSON integers, Pydantic wording), `httpUrlField`, and `parseInstant` / `instantField`, moved from Phase 2's query parser |
| `src/core/karat.ts` | changed | Adds `KARATS`, `KARAT_LABEL` and `parseKarat`, which answers 422 `Invalid karat '…'` |
| `src/core/field-diff.ts` | changed | `DiffValue` widened to canonical JSON (integers, arrays, objects). Non-decimal keys are compared deeply |
| `src/core/pg-error.ts` | new | `pgError(e)`: the SQLSTATE and constraint name, read through Drizzle's error wrapper |
| `src/core/inventory-ledger.ts` | changed | `INVENTORY_EVENT` gains 13 catalog events |
| `src/core/pricing.ts` | new | **P1.** `productPrice`, `unitPrice`, `karatMarkup`, and `priceProduct` / `priceUnit`, the only entry points that lookup and checkout call |
| `src/core/item-code.ts` | new | **P2 [SCALE].** `nextItemCode(db, kind, karat)` from 12 Postgres sequences |
| `src/core/image-type.ts` | new | **I9.** `sniffImage(bytes)`, which recognises JPEG, PNG, GIF, WebP and AVIF from their magic bytes, plus the upload texts and the 10 MiB constant |
| `src/core/r2.ts` | new | **[SCALE].** `createImageStore(cfg)`: one S3 client per process, timeouts, two attempts, a key built from the detected type |
| `src/routes/query.ts` | new | `queryInt` and `queryDatetime`, moved from auth-audit (Phase 2's shortcut said to move them with the next paged route). Adds `queryBool`, `pageOffset` and `readSnapshot` |
| `src/routes/auth-audit/routes.ts` | changed | Imports the moved parsers. The shortcut comment goes |
| `src/routes/categories/schemas.ts`, `routes.ts` | new | `GET`, `POST`, `PATCH` and `DELETE ?hard` |
| `src/routes/products/schemas.ts`, `routes.ts` | new | List (filters and paging), `GET /{id}`, `POST`, `PATCH` (I2, I4), `PATCH /{id}/status` (I11), `DELETE ?hard` (I11) |
| `src/routes/products/lookup.ts` | new | **P1 [SCALE].** `GET /lookup/{code}`: one indexed query, run alongside the cached rate |
| `src/routes/products/upload.ts` | new | **I9 [SCALE].** `POST /upload-image`. Multipart is registered in this scope only |
| `src/routes/catalog/unit-schemas.ts`, `unit-types.ts` | new | **I10.** One module, registered twice (`/api/coins` and `/api/ounces`): list, `/{id}`, `/{id}/price`, `POST`, `PATCH`, and soft `DELETE` |
| `src/routes/lots/schemas.ts`, `routes.ts` | new | List, `/totals`, `/{id}`, `POST` (SEED/ADJUSTMENT only), and `PATCH` (notes) |
| `src/routes/inventory/routes.ts` | new | `GET /alerts`, as one query. Phase 7 adds its reconcile routes here |
| `src/app.ts` | changed | Builds the image store and registers the catalog routes, passing `rates` and `config.gold` |
| `src/db/schema.ts` | changed | 12 `pgSequence`s. Four products indexes: `(created_at DESC, id DESC)`, `category_id`, and trigram GIN on `name_en` and `code` |
| `drizzle/0006_pg_trgm.sql` (custom), `drizzle/0007_catalog_scale.sql`, `drizzle/meta/*` | new | The extension, then the generated sequences and indexes |
| `tools/ref/seed-catalog.sql` | new | Fixed categories, products, coin, ounce bar, lots, an active override of 100.00 and `markup_k18 = 1.50`, for the reference and Node's contract database |
| `tools/ref/s3-stub.ts` | new | A local S3-compatible stub (PUT/GET, modes `ok`/`error`/`hang`, a PUT counter). It is a CLI for the click-through and is imported by the tests |
| `tools/ref/README.md` | changed | Run `seed-catalog.sql` after the reset |
| `tools/record/contract-types.ts` | changed | `ContractRequest.upload`, plus `multipartBody(upload)`, which builds the same bytes for the recorder and the replay |
| `tools/record/upload-fixtures.ts` | new | Named upload bodies: tiny real images, SVG, text, HTML as JPEG, and JPEGs of exactly 10 MiB and 10 MiB + 1 |
| `tools/record/record.ts` | changed | Sends `upload` steps as multipart |
| `test/helpers/contract.ts` | changed | The replay sends `upload` steps. Adds `runSqlFile(url, path)`. `node422` moves here from the phase-03 and phase-04 tests, its third use |
| `test/helpers/app.ts` | changed | `testConfig` leaves R2 blank by default |
| `test/helpers/catalog.ts` | new | `addCategory`, `addProduct`, `addUnitType`, `addLot`, `addReference`, `r2Env(stub)` |
| `test/unit/core/pricing.test.ts`, `image-type.test.ts`, `field-diff.test.ts`, `fields.test.ts`, `karat.test.ts`, `pg-error.test.ts`; `test/unit/routes/query.test.ts`; `test/unit/config.test.ts` | new / changed | Pure logic, including the ports of `test_pricing_stone` and `test_unit_pricing` |
| `test/integration/core/item-code.test.ts`, `r2.test.ts`; `test/integration/db/catalog-scale.test.ts` | new | Sequences, races, the S3 client against the stub, and EXPLAIN index checks |
| `test/integration/routes/categories.test.ts`, `products.test.ts`, `product-lookup.test.ts`, `product-upload.test.ts`, `unit-types.test.ts`, `lots.test.ts`, `inventory-alerts.test.ts` | new | Every route, every fix, the side effects, and the races |
| `test/contract/phase-05/requests.json`, `recording.json`, `catalog.contract.test.ts` | new | The recorded Python answers and their replay |
| `test/contract/phase-03/…`, `phase-04/…` contract tests | changed | Import `node422` from the helpers |
| `test/tools/record.test.ts` | changed | An `upload` step is sent as multipart with the fixture's bytes |
| `reports/phase-05.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend**, on branch `node-backend` (design §11a.3; created in Phase 3):

| File | New / changed | What goes in it |
|---|---|---|
| `src/components/admin/ProductForm.tsx` | changed | **I2:** when editing, the quantity is shown read-only with a hint and is not sent. The new-product form still sends it |
| `src/components/admin/ProductForm.test.tsx` | changed | Two tests that pin this |
| `src/i18n/en.ts`, `src/i18n/ar.ts` | changed | `products.qtyEditHint` (type and both values) |

**Not changed, and why:**
- **No index on `coin_types`, `ounce_types` or `gold_lots`. [SCALE]** These hold tens to a few thousand rows, and only admins list them. The existing `ix_*_is_active`, `ix_gold_lots_karat` and `ix_gold_lots_is_depleted` already cover the filters.
- **No index on `order_items.product_id`, `walkin_buybacks.product_id` or `supplier_purchase_items.product_id`. [SCALE]** These are only read by a hard delete, a rare admin action. An index would slow every checkout insert. This is marked in code with `// shortcut: unindexed EXISTS on a rare admin path; index product_id if hard deletes become routine`.
- **Coin and bar prices ignore karat**, as Python's `calculate_unit_price` states ("markup absorbs numismatic premiums"). K22 has no markup setting, so its markup is 0 (design non-goal).
- **A product keeps its code when its karat is edited**, as in Python.
- **Lot notes write no ledger row**, as in Python. Notes are not stock.
- **`core/cloudflare.py` is not ported** (I10: it is never used).
- **The Beirut date ranges from Phase 4 are not used.** No catalog route filters by date.
- **QR labels** read `/products?status=active&page_size=100`, so only the 100 newest products appear. That is a frontend limit, left as it is.

## Scalability decisions [SCALE]

Each decision is justified here once. The tasks refer back to it by number.

1. **The till scan is one query plus the cached rate.**
   - `GET /products/lookup/{code}` runs one statement: the product by its unique code (`products_code_key`) left-joined to the settings row for the three markups.
   - It runs alongside Phase 4's `rates.get()`, the per-instance 1-second single-flight cache (Phase 4 §SCALE 2 names this lookup). So a scan costs one index probe, plus at most one rate read per second per instance.
   - Python runs four queries per scan: override, history, product and settings.
   - `GET /{coins|ounces}/{id}/price` is the same: one primary-key read alongside the cached rate.
   - Only the rate is cached. Product and settings edits show on the next scan.
   - Checkout (Phase 10) reads the rate uncached inside its transaction. Both paths price through the same `priceProduct` / `priceUnit` (P1).
2. **Item codes come from Postgres sequences, not max+1 and not a locked row.**
   - `nextval` takes no row lock and is never rolled back. Two admins, two instances, or polish (Phase 8) and purchases (Phase 11) creating items at the same moment never wait on each other or collide.
   - Python's max+1 read races (P2), and its string sort sticks at 9999. The `gl_entry_sequence` locked counter that design §9 names would serialise every create of a karat until its transaction commits.
   - The cost: a rolled-back create leaves a gap in the numbers. Item codes are labels, not fiscal numbers (open point 1).
3. **Lists are two indexed queries, never one per row.**
   - Products, coins, ounces and lots each run a `count(*)` and a page query, both in one read-only repeatable-read snapshot (Phase 2's `listAuthAudit` pattern).
   - Every list has a stable order with an `id` tie-break.
   - No list makes per-row queries, so there is no N+1. A product carries its `category` name, so the list needs no join.
   - Products get indexes:
     - `(created_at DESC, id DESC)` for the default page
     - `category_id` for the filter, and for the foreign-key check when a category is deleted
     - trigram GIN on `name_en` and `code` for the search box, so `ILIKE '%…%'` does not scan the table (open point 5)
   - LIKE wildcards in the search text are escaped.
   - OFFSET paging stays, because the frontend asks for page numbers. This is marked `// shortcut: OFFSET paging; switch to keyset if a list passes ~100k rows`.
4. **Writes are single race-safe statements where possible.**
   - Category and coin creates use `INSERT … ON CONFLICT DO NOTHING RETURNING`, so a duplicate is a 409 and never a 500.
   - The status toggle is one `UPDATE … SET is_active = NOT is_active RETURNING`.
   - Edits lock the row `FOR UPDATE`, diff it, and update only the changed columns. A no-op writes nothing.
   - The hard-delete guard is one statement of `EXISTS` clauses, where Python runs three counts. The foreign keys are the backstop: a 23503 becomes the same 409.
5. **Alerts are one `UNION ALL` query** where Python runs three. The alerts screen polls every 60 s.
6. **Uploads are bounded at every step.**
   - The admin check runs in `preValidation`, before any body byte is read.
   - Multipart is registered only inside the upload route's scope.
   - Busboy enforces `fileSize: 10 MiB` and `files: 1` while the request streams. `toBuffer()` stops at the limit and throws, so the file part holds at most 10 MiB. Text fields are bounded too (Ruling 8: `fields: 10`, `fieldSize: 1024`, `parts: 11`; over a limit → 413, a malformed body → 400 `There was an error parsing the body`), so a request holds at most 10 MiB plus about 10 KiB. There are no temp files.
   - The type comes from the magic bytes.
   - One `S3Client` serves the whole process, with keep-alive, `connectionTimeout` 3 s, `requestTimeout` 15 s and `maxAttempts: 2`. Python built a boto3 client per upload in a worker thread.
   - A comment marks the buffer: `// shortcut: buffers ≤10 MiB per upload; stream with @aws-sdk/lib-storage if uploads grow`.

## Global Constraints

Everything in the Global Constraints of the Phase 1–4 plans still holds:
- `src/` holds code only and `test/` holds tests only.
- Complexity ≤ 10 per function, and no explicit `any`.
- Numerics and timestamps stay strings, and money uses `Dec`.
- One transaction per request, and `newId()` for ids.
- Metrics targets (lines / branches / mutation): `src/core` 95/90/85, everything else 85/80/70.
- Use Context7 before any library API. Only the two packages above are installed.

**Owner's pipeline (overrides TDD order).** Inside each task: write the code, then the tests, then run them, then commit. Mutation testing, metrics and review run once, in Task 12 and the controller's post-steps.

**Lock order** (design §6):
- First the business row (`FOR UPDATE`, or the row an `UPDATE` locks).
- Then the inventory ledger head, through `appendInventoryEvent`.
- `nextval` takes no lock.
- A hard delete locks the target row first, checks references, appends the ledger row, then deletes.

**Contract with the frontend.** These are copied exactly from Python:
- **Key sets and order:**
  - `CategoryOut`: `id, name_en, name_ar, slug, is_active, created_at`
  - `ProductOut`: `id, code, name_en, name_ar, category, category_id, karat, weight_grams, margin_percent, making_charge, photos, is_active, on_hand_qty, min_stock_qty, is_used, cost_basis_usd, status, source_ref_type, source_ref_id, stone_value_usd, stone_cost_usd, stone_carats, stone_count, stone_cert, stone_note, created_at, updated_at`
  - `ProductListOut` and every paged list: `{items, total, page, page_size}`
  - `ProductLookupOut`: `id, code, name_en, name_ar, karat, weight_grams, margin_percent, making_charge, gold_rate_24k, purity_rate, final_price, on_hand_qty, photo_url`
  - `UnitTypeOut`: `id, code, name_en, name_ar, karat, weight_grams, markup_per_gram, margin_mode, margin_value, on_hand_qty, min_stock_qty, photo_url, is_active, created_at, updated_at`
  - `UnitPriceOut`: `type_id, code, gold_rate_24k, effective_rate, metal_value, margin_amount, final_price, on_hand_qty, rate_source, rate_is_stale`
  - `LotOut`: `id, karat, weight_grams, weight_remaining_grams, source, source_ref_type, source_ref_id, cost_basis_usd, acquired_at, notes, is_depleted, created_at, updated_at`
  - `LotTotalsOut`: `{by_karat: [{karat, total_remaining_grams, total_original_grams, lot_count, cost_basis_remaining_usd}], grand_total_remaining_grams}`
  - Alerts: `{below_threshold: [{kind, id, code, name_en, on_hand_qty, min_stock_qty}], total}`
  - Upload: `{url}`
- **Values:**
  - Decimals are strings at the column's scale.
  - Computed prices are 2-place strings.
  - `gold_rate_24k` goes through `money()`.
  - Timestamps go through `pydanticJson`.
- **Statuses:**
  - `POST` creates answer 201.
  - `DELETE` answers 204 with no body.
  - Everything else answers 200.
- **Messages:**
  - 404s: `Category not found`, `Product not found`, `Coin type not found`, `Ounce type not found`, `Lot not found`
  - Lookup 404: `Product '{code}' not available`
  - 409: `Category slug already exists`
  - 409: `Cannot permanently delete: this category is used by products. Reassign or deactivate instead.`
  - 409: `Cannot permanently delete: this product has sales/buyback/purchase history. Deactivate it instead.`
  - 409: `{Coin|Ounce} type with code '{code}' already exists`
  - 422, as plain string details:
    - `Invalid karat '{v}'`, `Invalid margin_mode '{v}'`, `Invalid source '{v}'`
    - `Source '{v}' cannot be created via this endpoint; use the buyback / supplier purchase / melt endpoints (Phases 3–6).`
  - 400: `File must be an image`, `Image too large (max 10 MB)`
  - 503: `R2 storage is not configured`
  - Auth: Phase 2's 401 messages, and 403 `Admin access required`
- **Access:**
  - Any signed-in user: `GET` categories, products (list, one, lookup), coins and ounces (list, one, price).
  - Admin only: every write and the upload, and all of `/lots` and `/inventory/alerts`.
- **Query defaults and limits:**
  - Products: `page` ≥ 1, `page_size` 1–100, default 20.
  - Coins and ounces: `page_size` 1–200, default 50.
  - Lots: `page_size` default 20. The cap is 200 (open point 2; Python 100).

**Rounding (P10: each place keeps Python's rule).** Every price figure is the unrounded value, rounded **half-up** to 2 places, once. `final_price` is summed from **unrounded** parts and then rounded. Lot `cost_basis_remaining_usd` is the SQL sum, rounded **half-even** to 2 places (Python's `quantize`).

**Side effects** (Node's clean payloads, per design §7; decimals as strings at column scale):

| Action | Ledger row (`inventory_ledger`) | ref_type / ref_id | Payload |
|---|---|---|---|
| Category create | `CATEGORY_CREATED` | `category` / id | `{name_en, slug}` |
| Category update, when something changed | `CATEGORY_UPDATED` | same | `{diff}` |
| Category soft delete, only when it was active | `CATEGORY_DELETED` | same | `{soft_delete: true}` |
| Category hard delete | `CATEGORY_HARD_DELETED`, then the row is deleted | same | `{name_en, name_ar, slug}` |
| Product create | `PRODUCT_CREATED` | `product` / id | `{code, name_en, karat, on_hand_qty}` (open point 4 adds `on_hand_qty`) |
| Product update, when something changed | `PRODUCT_UPDATED` | same | `{diff}` |
| Status toggle (**I11**; Python writes nothing) | `PRODUCT_UPDATED` | same | `{diff: {is_active: {from, to}}}` |
| Product soft delete, only when it was active | `PRODUCT_DELETED` | same | `{soft_delete: true}` |
| Product hard delete | `PRODUCT_HARD_DELETED`, then the row is deleted | same | `{code, name_en, karat, weight_grams, category, category_id}` |
| Coin or bar create | `COIN_TYPE_CREATED` / `OUNCE_TYPE_CREATED` | `coin_type` / `ounce_type` | `{code, karat, weight_grams, markup_per_gram, margin_mode, margin_value}` |
| Coin or bar update, when something changed | `COIN_TYPE_UPDATED` / `OUNCE_TYPE_UPDATED` | same | `{diff}` |
| Coin or bar soft delete, only when it was active | `…_UPDATED` | same | `{diff: {is_active: {from: true, to: false}}, soft_delete: true}` |
| Lot create | `LOT_CREATED` | `gold_lot` / id | `{karat, weight_grams, source, cost_basis_usd}` |
| Lot notes | none, as in Python | | |

**Planned differences from Python.** Each is recorded or tested, and names its finding:
- **P1:** the lookup `final_price` includes `stone_value_usd`.
- **P2:** codes from sequences.
  - No duplicate ever. FN-18K-9999 is followed by FN-18K-10000.
  - An auto coin code that a hand-picked code already took is skipped.
- **I2:** `PATCH /products/{id}` ignores `on_hand_qty`, which Python overwrote. The edit form stops sending it.
- **I4:** limits on every catalog number:
  - Products:
    - `weight_grams` (10,3) > 0
    - `margin_percent` (5,2) ≥ 0
    - `making_charge` (10,2) ≥ 0
    - `stone_value_usd` and `stone_cost_usd` (12,2) ≥ 0
    - `stone_carats` (8,3) ≥ 0
    - `on_hand_qty`, `min_stock_qty` and `stone_count` are integers from 0 to 2,147,483,647
  - Coins and bars:
    - `weight_grams` (10,3) > 0 on update too
    - `markup_per_gram` (10,4), signed
    - `margin_value` (12,2) ≥ 0
    - `min_stock_qty` ≥ 0 on update too
  - Lots: `weight_grams` (10,3) > 0, `cost_basis_usd` (12,2) ≥ 0.
  - An unknown karat answers 422 `Invalid karat '…'` everywhere. Python answered 500 on product create and update and on the product and lot list filters. An unknown lot source on the list answers 422 too.
- **I9:**
  - Only JPEG, PNG, GIF, WebP and AVIF pass, recognised by their bytes. Anything else declared `image/*` answers 400 `Only JPEG, PNG, WebP, GIF or AVIF images are allowed`.
  - The extension and the stored Content-Type come from the bytes.
  - The 10 MiB limit is checked while streaming.
  - A failed R2 put answers 502 `R2 upload failed`, without Python's appended exception text.
- **I10:** coins and ounces share one module. Their answers are unchanged.
- **I11:**
  - A hard delete is refused when a melt lot points at the product, or when a manual adjustment targets it (open point 3).
  - The status toggle writes a ledger row.
- **Duplicates are a 409, never a 500:**
  - category `name_en`: `Category name already exists`
  - a slug taken by a category update: `Category slug already exists`
  - races on create
- **Nulls and blanks:**
  - `null` for a NOT NULL field in a PATCH is dropped (Phase 3's A5 rule; Python answered 500).
  - `category_id: ""` (the new-product form with no category chosen) means `null`. Python answered 500.
  - An unknown `category_id` answers 422 `Category not found`. Python answered 500.
- **An omitted category slug is made from `name_en`.** Python stored `""` because Pydantic skips validators on defaults. The frontend always sends a slug.
- **Search treats `%`, `_` and `\` literally.**
- **Strict integers.** A string such as `"4"` is refused with `int_type`, like Phase 3's strict booleans.
- **Photos.** `photos` is a list of `{url, isHero?, order?}`:
  - `url` must be http(s), at most 2048 characters.
  - `order` must be an integer.
  - Unknown keys inside a photo are dropped.
  - This is required because canonical hashing refuses fractions, and it is a security check (Task 5).
- **No-op writes write nothing.** No ledger row, and `updated_at` does not move. Soft-deleting an inactive row writes no second row.
- **Stable order:**
  - `by_karat` is ordered by karat.
  - Alerts are ordered COIN, OUNCE, PRODUCT, then by code.
  - Python's order inside a group is the hash order.
- **No rate:** 503 `NO_RATE_DETAIL` (Phase 4). Python answered 500.
- **Lots `page_size` up to 200** (open point 2).
- **R2 config:** if some but not all of the five `R2_*` variables are set, the start fails, naming what is missing. Python answered 503 at upload time.
- **Inherited from Phases 2–4:**
  - 422 redaction (`input: null` for missing fields)
  - a trailing slash answers 404 where Python answers 307
  - clean ledger payloads

## Review Focus

1. **The product edit screen's whole-form save.**
   - The form sends `has_stones`, numbers as JSON numbers, `null` for any emptied number box (`NaN`), `category_id` (`""` when none is chosen), and, from an old frontend, `on_hand_qty`.
   - Expect 200. The diff names only the real changes. The quantity is untouched. An emptied NOT NULL box is ignored.
   - Test in Task 5: `"the edit form's whole-form save"`.
2. **Two admins, or two instances, creating items of one karat at once, and the 10,000th item.**
   - Expect distinct codes, no 500, and FN-18K-10000 after FN-18K-9999.
   - Tests in Task 3 (`"20 concurrent calls give 20 distinct codes"`, `"9999 is followed by 10000"`) and Task 5 (`"10 concurrent creates of one karat"`).
3. **Scanning a stone piece at the till.**
   - The lookup price equals the price checkout will charge.
   - A sold, inactive, melted or unknown code answers 404 with Python's text.
   - No rate at all answers 503.
   - A new override shows on the next scan.
   - Tests in Task 6.
4. **A disguised or oversized photo:**
   - an SVG carrying a script
   - an HTML page named `.jpg`
   - an iPhone HEIC
   - exactly 10 MiB, against 10 MiB + 1
   
   Expect refusals with nothing reaching R2. Exactly 10 MiB is accepted. Tests in Task 7.
5. **Hard-deleting an item with history:** a sale, a buyback, a supplier purchase, a melt lot or an adjustment. Expect 409 with nothing deleted and no ledger row. A double soft delete writes one row. A category in use answers 409. Tests in Tasks 4 and 5.

---

## Setup (controller, before Task 1)

- [x] Owner decision (2026-12-02): start Phase 5 before Phases 3–4 merge ("can we start also with phase 5"). Worktree `/Users/admin/Desktop/nexlor/projects/jewelry/backend-new-phase-5`, branch `feat/phase-5-catalog` cut from Phase 3's final tip `d7f17b4`; see Adjustment 1 for the Phase 4 rebase.
- [ ] Copy this file to `backend-new/docs/plans/2026-12-01-node-phase-5-catalog.md`.
- [ ] Run `npm ci && npm run lint && npm run typecheck && npm test`. Expected: green.
- [ ] Commit: `git commit -m "docs: Phase 5 plan"`.

### Task 1: Shared field, query, karat and error helpers

**Files:**
- Create: `src/routes/query.ts`, `src/core/pg-error.ts`
- Modify:
  - `src/core/fields.ts`, `src/core/karat.ts`, `src/core/field-diff.ts`, `src/core/inventory-ledger.ts`
  - `src/routes/auth-audit/routes.ts`
- Test:
  - `test/unit/core/fields.test.ts`, `karat.test.ts`, `field-diff.test.ts`, `pg-error.test.ts`
  - `test/unit/routes/query.test.ts`
  - `test/integration/routes/auth-audit.test.ts` (must pass unchanged)

**Interfaces:**
- Consumes: `pydanticParams`, `HttpError`, `karatEnum`, `CanonicalValue` (`src/core/canonical.ts`), and Phase 2's `queryInt` and `queryDatetime` bodies.
- Produces:
  - `INT4_MAX = 2_147_483_647`
  - `intField(rule: { ge?: number; le?: number }): z.ZodType<number>`
  - `httpUrlField: z.ZodType<string>`
  - `parseInstant(raw: string): string | null`, which is Phase 2's `queryInstant`, moved
  - `instantField: z.ZodType<string>`, the body form of `queryDatetime`
  - `KARATS: readonly Karat[]` (`['K18','K21','K22','K24']`)
  - `KARAT_LABEL: Record<Karat, '18K' | '21K' | '22K' | '24K'>`
  - `parseKarat(raw: string): Karat`, which throws `HttpError(422, \`Invalid karat '${raw}'\`)`
  - `queryInt(fallback, ge, le?)` and `queryDatetime` (moved), and `queryBool(fallback: boolean | undefined)`
  - `pageOffset(page: number, size: number): number`
  - `readSnapshot<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T>` (repeatable read, read only)
  - `pgError(e: unknown): { code: string; constraint: string | undefined } | null`
  - `DiffValue = CanonicalValue`. `fieldDiff` keeps its signature
  - `INVENTORY_EVENT` gains `CATEGORY_CREATED`, `CATEGORY_UPDATED`, `CATEGORY_DELETED`, `CATEGORY_HARD_DELETED`, `PRODUCT_CREATED`, `PRODUCT_UPDATED`, `PRODUCT_DELETED`, `PRODUCT_HARD_DELETED`, `COIN_TYPE_CREATED`, `COIN_TYPE_UPDATED`, `OUNCE_TYPE_CREATED`, `OUNCE_TYPE_UPDATED`, `LOT_CREATED`

- [ ] **Step 1: Write the code**
  - **`intField`** is a Zod transform over unknown input, like `decimalString`. It returns the first failing check:
    1. Not a JSON number (a string, boolean, object or `null` that reached it): `int_type`, "Input should be a valid integer".
    2. A number that is not an integer: `int_from_float`, "Input should be a valid integer, got a number with a fractional part".
    3. Below `ge`: `greater_than_equal` `{ge}`. Above `le`: `less_than_equal` `{le}`. The ctx values are JSON numbers.
  - **`httpUrlField`:**
    - If `new URL(v)` throws: `url_parsing`, "Input should be a valid URL, relative URL without a base".
    - If the protocol is not `http:` or `https:`: `url_scheme`, "URL scheme should be 'http' or 'https'".
    - Over 2048 characters: `maxChars(2048)`.
  - **Move** `queryInstant` (renamed `parseInstant`) into `fields.ts`, and `intComplaint`, `queryInt` and `queryDatetime` into `src/routes/query.ts`. Delete the Phase 2 shortcut comment. `instantField` uses `parseInstant` with the same `datetime_from_date_parsing` issue.
  - **`queryBool(fallback)`:** absent gives `fallback`. Otherwise, case-insensitively:
    - `1/true/t/yes/y/on` → true
    - `0/false/f/no/n/off` → false
    - anything else → `bool_parsing`, "Input should be a valid boolean, unable to interpret input"
  - **`pgError`:** read `code` and `constraint` from the error or from its `cause` (Drizzle 0.45 wraps driver errors in `DrizzleQueryError`; check the class with Context7). Return `null` unless `code` is a 5-character string.
  - **`fieldDiff`:** keys in `byValue` keep `Dec.eq`. Other keys compare with `node:util`'s `isDeepStrictEqual`, so a `photos` array with one changed `isHero` is a change.
- [ ] **Step 2: Write the tests**
  - **`fields.test.ts`:**
    - `"intField"`, table-driven at `{ge: 0, le: INT4_MAX}`:
      - `0`, `5` and `2147483647` pass
      - `-1` → `greater_than_equal`
      - `2147483648` → `less_than_equal`
      - `1.5` → `int_from_float`
      - `"4"`, `true` and `{}` → `int_type`
      - `4.0` passes (JSON reads it as 4)
    - `"httpUrlField"`:
      - `https://cdn.example.test/a.jpg` passes
      - `javascript:alert(1)` and `ftp://x/y` → `url_scheme`
      - `"/a.jpg"` → `url_parsing`
      - 2049 characters → `string_too_long`
    - `"instantField accepts Z, ±HH:MM and zone-less (UTC); refuses '2026-02-30'"`
  - **`query.test.ts`:** the `queryBool` table, including `"TRUE"` and `" yes"`. A leading space → `bool_parsing`.
  - **`karat.test.ts`:**
    - `"parseKarat('K21') → 'K21'"`
    - `"parseKarat('k21') and 'K99' → 422 with the exact text"`
    - `"KARAT_LABEL covers every karat"`
  - **`field-diff.test.ts`** (added to Phase 3's file):
    - `"arrays compared deeply"`
    - `"an equal array is no change"`
    - `"integers compared by value"`
  - **`pg-error.test.ts`:**
    - `"reads a bare pg error"`
    - `"reads through a wrapper's cause"`
    - `"null for a plain Error"`
- [ ] **Step 3: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/unit/core test/unit/routes/query.test.ts test/integration/routes/auth-audit.test.ts`
  - Expected: all pass.
- [ ] **Step 4: Commit**
  - `git commit -m "feat(core): strict int and URL fields, shared query parsers with queryBool, karat parsing, deep field diff, catalog ledger events"`

### Task 2: Shared pricing (P1)

**Files:**
- Create: `src/core/pricing.ts`
- Test: `test/unit/core/pricing.test.ts`

**Interfaces:**
- Consumes: `Dec`, `money`, `KARAT_PURITY`, `Karat`, `SettingsRow`, and the row types `typeof products.$inferSelect` and `typeof coinTypes.$inferSelect`.
- Produces (Phase 10's checkout must import these and never re-derive a price):
  - `type ProductPrice = { purityRate: string; effectiveRate: string; metalValue: string; marginAmount: string; stoneValue: string; finalPrice: string }`
  - `productPrice(i: { rate24k: string; karat: Karat; weightGrams: string; marginPercent: string; makingCharge: string; karatMarkup: string; stoneValue: string | null }): ProductPrice`
  - `type UnitPrice = { effectiveRate: string; metalValue: string; marginAmount: string; finalPrice: string }`
  - `unitPrice(i: { rate24k: string; weightGrams: string; markupPerGram: string; marginMode: 'USD' | 'PERCENT'; marginValue: string }): UnitPrice`
  - `type KaratMarkups = Pick<SettingsRow, 'markupK18' | 'markupK21' | 'markupK24'>`
  - `karatMarkup(m: KaratMarkups, karat: Karat): string`, where K22 → `'0'`
  - `type PricedProduct = Pick<ProductRow, 'karat' | 'weightGrams' | 'marginPercent' | 'makingCharge' | 'stoneValueUsd'>`
  - `priceProduct(p: PricedProduct, rate24k: string, m: KaratMarkups): ProductPrice`. It always passes `p.stoneValueUsd` (P1).
  - `type PricedUnit = Pick<CoinRow, 'weightGrams' | 'markupPerGram' | 'marginMode' | 'marginValue'>`
  - `priceUnit(u: PricedUnit, rate24k: string): UnitPrice`

- [ ] **Step 1: Write `src/core/pricing.ts`** as a port of Python's `calculate_price` and `calculate_unit_price`:
  - **Products:**
    - purity = rate × purity
    - effective = purity + markup
    - metal = effective × weight
    - margin = metal × margin% / 100
    - final = metal + margin + making + stone
  - **Units:**
    - effective = rate + markup
    - metal = effective × weight
    - margin = metal × v / 100 for PERCENT, else v
    - final = metal + margin
  - **Rounding:** every returned field is `money(<unrounded>)` (half-up, 2 places). `stoneValue: null` counts as `'0'`.
  - An unknown margin mode throws `Error`. The database enum makes it unreachable from routes.
- [ ] **Step 2: Write the tests**
  - Ports of `test_pricing_stone.py`:
    - `"stone value adds after margin and making"`: 60, K21, 10 g, 20%, 15 → `645.00`. With stone 300 → `945.00`, `marginAmount` unchanged, `stoneValue` `'300.00'`.
    - `"no stone is identical to today"`: 57.33, K18, 4.8, 18%, 25, markup 1.5 → `277.03`, `stoneValue` `'0.00'`. This also pins rounding once at the end.
  - Ports of `test_unit_pricing.py`:
    - flat with positive markup: 70, 10, +5, USD 20 → `75.00 / 750.00 / 20.00 / 770.00`
    - flat with negative markup: 70, 8, −3, USD 10 → `546.00`
    - percent: 100, 5, 0, 12% → `560.00`
    - quantisation: 71.234 × 3.333 → `237.42`
    - an invalid mode throws
  - `"the audit's P1 ring"`: rate 100, K24, 5 g, 10%, making 5.55, stone 300 → `priceProduct` `finalPrice` `'855.00'`, and `'555.00'` with stone `null`. (With 11% VAT that is 949.05 against the till's 616.05.)
  - `"karatMarkup: K18/K21/K24 from settings, K22 is '0'"`.
  - `"priceUnit: the seeded lira (K22, 8 g, +1.5, USD 10) at 100 → 101.50/812.00/10.00/822.00; the bar (31.103 g, 0, PERCENT 2) → 3110.30/62.21/3172.51"`.
- [ ] **Step 3: Run**
  - Run: `npx vitest run test/unit/core/pricing.test.ts`
  - Expected: all pass.
- [ ] **Step 4: Commit**
  - `git commit -m "feat(pricing): one pricing function per stock kind, stone value included (P1)"`

### Task 3: Migrations, item codes (P2) and the products indexes

**Files:**
- Create:
  - `src/core/item-code.ts`
  - `drizzle/0006_pg_trgm.sql` (custom), `drizzle/0007_catalog_scale.sql` (generated), `drizzle/meta/*`
- Modify: `src/db/schema.ts`
- Test:
  - `test/integration/core/item-code.test.ts`
  - `test/integration/db/catalog-scale.test.ts`
  - `test/integration/db/baseline.test.ts` (only if it counts sequences or extensions)

**Interfaces:**
- Consumes: `KARAT_LABEL`, `Karat` (Task 1); `DbOrTx`.
- Produces:
  - `type ItemKind = 'PRODUCT' | 'COIN' | 'OUNCE'`
  - `ITEM_CODE_SEQUENCE: Record<ItemKind, Record<Karat, string>>`, giving names such as `'item_code_product_k18'`
  - `itemCodePrefix(kind: ItemKind, karat: Karat): string`, giving `FN-18K-`, `FN-COIN-22K-` and `FN-OZ-24K-`
  - `nextItemCode(db: DbOrTx, kind: ItemKind, karat: Karat): Promise<string>`. Phases 8 (polish) and 11 (purchases) reuse it.
  - The indexes `ix_products_created_at_id`, `ix_products_category_id`, `ix_products_name_trgm`, `ix_products_code_trgm`

- [ ] **Step 1: Write the migrations, in this order**
  1. Run `npx drizzle-kit generate --custom --name pg_trgm`. The file holds one line: `CREATE EXTENSION IF NOT EXISTS pg_trgm;`. It must come before the indexes that use it.
  2. In `schema.ts`, add 12 exports `pgSequence('item_code_<product|coin|ounce>_<k18|k21|k22|k24>', { startWith: 1 })`. They are written out one by one, because drizzle-kit only sees top-level exports.
  3. In `schema.ts`, add the four indexes to `products`:
     - `index('ix_products_created_at_id').using('btree', table.createdAt.desc(), table.id.desc())`
     - `index('ix_products_category_id').using('btree', table.categoryId)`
     - `index('ix_products_name_trgm').using('gin', table.nameEn.op('gin_trgm_ops'))`
     - `index('ix_products_code_trgm').using('gin', table.code.op('gin_trgm_ops'))`
  4. Run `npx drizzle-kit generate --name catalog_scale`. A second `npx drizzle-kit generate` must report "No schema changes".
- [ ] **Step 2: Write `src/core/item-code.ts`**
  - `nextItemCode` runs ``sql`SELECT nextval(${name}::regclass) AS n` ``. The name is a bound parameter taken only from the constant map, never from input.
  - It returns `itemCodePrefix(kind, karat) + String(n).padStart(4, '0')`. After 9999 the number simply grows to five digits.
  - The file header comment says: `// [SCALE] sequences: no lock, no max+1 read; a rolled-back create leaves a gap (codes are labels, not fiscal numbers)`.
- [ ] **Step 3: Write the tests**
  - **`item-code.test.ts`**, on a fresh test database:
    - `"first codes per kind and karat"`: FN-18K-0001 then 0002; FN-21K-0001; FN-COIN-22K-0001; FN-OZ-24K-0001.
    - `"20 concurrent calls give 20 distinct codes 0001–0020"` (Review Focus 2).
    - `"9999 is followed by 10000"`: after `SELECT setval('item_code_product_k18', 9999)`, the next codes are FN-18K-10000 and then FN-18K-10001 (P2's string-sort bug).
    - `"a rolled-back transaction leaves a gap, never a duplicate"`.
  - **`catalog-scale.test.ts`:**
    - `"pg_trgm is installed and the 12 sequences exist"`.
    - `"the hot catalog queries use their indexes"`: run inside a transaction with `SET LOCAL enable_seqscan = off`, using `EXPLAIN (FORMAT JSON)`:
      - the default product page (`ORDER BY created_at DESC, id DESC LIMIT 20`) names `ix_products_created_at_id`
      - `name_en ILIKE '%ring%' OR code ILIKE '%ring%'` names both trigram indexes
      - `category_id = $1` names `ix_products_category_id`
- [ ] **Step 4: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/core/item-code.test.ts test/integration/db`
  - Expected: all pass. `npx drizzle-kit generate` reports "No schema changes".
- [ ] **Step 5: Commit**
  - `git commit -m "feat(catalog): item codes from Postgres sequences (P2); products indexes for the page, category filter and trigram search"`

### Task 4: Categories

**Files:**
- Create:
  - `src/routes/categories/schemas.ts`, `src/routes/categories/routes.ts`
  - `test/helpers/catalog.ts` (`addCategory`, `addProduct`)
- Modify: `src/app.ts`
- Test: `test/integration/routes/categories.test.ts`

**Interfaces:**
- Consumes:
  - Task 1: `queryBool`, `pgError`, `INVENTORY_EVENT`
  - Phase 3: `fieldDiff`, `minChars`
  - Phase 2: `AuthHooks`, `signedIn`, `HttpError`, `pydanticJson`
  - `appendInventoryEvent`
- Produces:
  - `slugify(v: string): string`: lower-case, runs of characters outside `[a-z0-9]` become `-`, leading and trailing `-` are trimmed (Python's `_slugify`)
  - `categoryCreateBody`, `categoryUpdateBody`, `categoryOut(row)`
  - `categoryRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/categories`
  - Test helpers:
    - `addCategory(db, over?): Promise<CategoryRow>`
    - `addProduct(db, over?): Promise<ProductRow>`, which inserts directly: code `T-<n>`, K18, 1.000 g, AVAILABLE, quantity 1, unless overridden

- [ ] **Step 1: Write the schemas**
  - `categoryCreateBody = z.object({ name_en: z.string(), name_ar: z.string().default(''), slug: z.string().optional() })`.
    - The slug becomes `slugify(slug || name_en)`. A blank or omitted slug is made from the name (planned difference).
  - `categoryUpdateBody`: `name_en`, `name_ar`, `slug` (`z.string()`) and `is_active` (`z.boolean()`).
    - All are optional.
    - `null` is dropped, because every column is NOT NULL.
    - The slug is stored as given, as in Python.
  - Unknown keys are stripped.
- [ ] **Step 2: Write the routes**
  - **`GET /`** (`prefixTrailingSlash: 'no-slash'`, `requireUser`):
    - `include_inactive: queryBool(false)`
    - `WHERE is_active` unless included, `ORDER BY name_en`
  - **`POST /`** (`requireAdmin`), answers 201. In one transaction:
    1. `insert … onConflictDoNothing().returning()`. This covers both unique keys and is race-safe ([SCALE] 4).
    2. With no row back: if the slug is taken, 409 `Category slug already exists`; otherwise 409 `Category name already exists`.
    3. Ledger `CATEGORY_CREATED`.
  - **`PATCH /:id`** (`requireAdmin`):
    - An empty patch is a plain read (404 if missing).
    - Otherwise, in one transaction:
      1. Lock the row `FOR UPDATE` (404 `Category not found`).
      2. `fieldDiff`. An empty diff returns the row.
      3. Update only the diff's columns.
      4. A 23505 maps by constraint: `categories_slug_key` → 409 slug text, `categories_name_en_key` → 409 name text.
      5. Ledger `CATEGORY_UPDATED {diff}`.
  - **`DELETE /:id`** (`requireAdmin`, `hard: queryBool(false)`). In one transaction:
    - **Soft:** `UPDATE … SET is_active = false WHERE id = $1 AND is_active RETURNING id`.
      - A row came back: ledger `CATEGORY_DELETED`.
      - No row: 404 if the category does not exist, else a silent no-op.
    - **Hard:**
      1. Lock the row (404).
      2. `EXISTS (SELECT 1 FROM products WHERE category_id = $1)` → 409 with Python's text.
      3. Ledger `CATEGORY_HARD_DELETED`.
      4. Delete. A 23503 also becomes the 409.
  - Register in `app.ts`: `await app.register(categoryRoutes, { prefix: '/api/categories', db, auth })`.
- [ ] **Step 3: Write the tests**, on `harness()`:
  - **Access:**
    - `"no session → 401"`
    - `"a cashier lists; POST, PATCH and DELETE as a cashier → 403, nothing written"`
  - **List:**
    - `"active only, by name_en"`
    - `"include_inactive=true lists all"`
    - `"include_inactive=maybe → 422 bool_parsing"`
  - **Create:**
    - `"201; slug 'Gold Rings!' → 'gold-rings'; CATEGORY_CREATED {name_en, slug}"`
    - `"blank or omitted slug comes from name_en: 'Ear Rings & Studs' → 'ear-rings-studs'"`
    - `"a taken slug → 409 'Category slug already exists'"`
    - `"a taken name → 409 'Category name already exists'"`
    - `"name_en missing → 422 missing, input null"`
  - **`"race: two creates with one slug at once → one 201, one 409, never 500"`**.
  - **Update:**
    - `"changes only what differs; CATEGORY_UPDATED {diff}"`
    - `"a no-op writes nothing"`
    - `"null name_en is dropped"`
    - `"a taken slug or name → 409"`
    - `"is_active 'yes' → 422 bool_type"`
    - `"404"`
  - **Delete:**
    - `"soft: inactive, one CATEGORY_DELETED; again → 204 and no second row"`
    - `"hard, unused → 204, row gone, CATEGORY_HARD_DELETED {name_en, name_ar, slug}"`
    - `"hard, used by a product → 409 with Python's text, nothing deleted, no ledger row"` (Review Focus 5; port of `test_hard_delete`)
    - `"404 soft and hard"`
  - **`"the ledger order is CREATED, UPDATED, DELETED and the chain verifies"`** (port of `test_ledger_category`).
- [ ] **Step 4: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/routes/categories.test.ts`
  - Expected: all pass.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(categories): /api/categories with race-safe uniqueness, diffed updates, guarded hard delete"`

### Task 5: Products — list, detail, create, edit, status, delete (I2, I4, I11)

**Files:**
- Create: `src/routes/products/schemas.ts`, `src/routes/products/routes.ts`
- Modify: `src/app.ts`, `test/helpers/catalog.ts` (`addReference`)
- Test: `test/integration/routes/products.test.ts`

**Interfaces:**
- Consumes:
  - Task 1: `intField`, `httpUrlField`, `parseKarat`, `queryInt`, `queryBool`, `pageOffset`, `readSnapshot`, `pgError`, `INVENTORY_EVENT`
  - Task 3: `nextItemCode`
  - Phase 3: `decimalString`, `fieldDiff`
  - Phase 2: the auth hooks, `pydanticJson`
- Produces:
  - `PRODUCT_DECIMALS: Record<string, DecimalRule>`
  - `photosField`
  - `productCreateBody`, `productUpdateBody`
  - `productOut(row): ProductOut`
  - `escapeLike(s: string): string`
  - `productRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/products`
  - Test helper `addReference(db, productId, kind: 'order' | 'buyback' | 'purchase' | 'melt-lot' | 'adjustment'): Promise<void>`. It inserts the minimal parent rows with fixed values for every NOT NULL column in `schema.ts`.

- [ ] **Step 1: Write `schemas.ts`**

  | Field | Create | Update |
  |---|---|---|
  | `name_en`, `category` | `z.string()`, required | optional; `null` dropped |
  | `name_ar` | `z.string()`, default `''` | optional; `null` dropped |
  | `category_id` | `''` → `null`; `z.string().nullable()`, default `null` | `''` → `null`; `null` clears |
  | `karat` | `z.string()`, then `parseKarat` in the handler | same; `null` dropped |
  | `weight_grams` | `decimalString({precision: 10, scale: 3, gt: 0})` | same; `null` dropped |
  | `margin_percent` | `(5,2)`, `ge 0` | same; `null` dropped |
  | `making_charge` | `(10,2)`, `ge 0` | same; `null` dropped |
  | `photos` | `photosField`, default `[]` | optional; `null` dropped |
  | `on_hand_qty` | `intField({ge: 0, le: INT4_MAX})`, default 1 | **absent: stripped (I2)** |
  | `min_stock_qty`, `stone_count` | `intField({ge: 0, le: INT4_MAX}).nullable()`, default `null` | `null` clears |
  | `stone_value_usd`, `stone_cost_usd` | `(12,2)`, `ge 0`, nullable | `null` clears |
  | `stone_carats` | `(8,3)`, `ge 0`, nullable | `null` clears |
  | `stone_cert`, `stone_note` | `z.string().nullable()` | `null` clears |
  | `is_active` | absent | `z.boolean()`; `null` dropped |

  - `photosField = z.array(z.object({ url: httpUrlField, isHero: z.boolean().optional(), order: intField({ge: 0}).optional() }))`. Unknown keys inside a photo are stripped.
  - Object keys follow Python's field order, which is the order of the 422 list.
  - Unknown keys are stripped: `has_stones`, `on_hand_qty` on update, `status`, `code`, `is_used`, `cost_basis_usd`, `source_ref_*`.
  - Nulls are dropped through one `z.preprocess`, as in Phase 3.
- [ ] **Step 2: Write `routes.ts`**
  - **`GET /`** (`no-slash`, `requireUser`):
    - Query: `search`, `category`, `category_id`, `karat` (each defaults to `''`), `status` (`'active'`/`'inactive'`; anything else is ignored), `page: queryInt(1, 1)`, `page_size: queryInt(20, 1, 100)`.
    - A non-empty `karat` goes through `parseKarat` (422).
    - The search condition is `name_en ILIKE $p OR code ILIKE $p`, where `$p = '%' + escapeLike(search) + '%'`. `escapeLike` backslash-escapes `\`, `%` and `_`.
    - In `readSnapshot`: one `count()` and one page, ordered `created_at DESC, id DESC`, with `offset(pageOffset(…))` ([SCALE] 3).
  - **`GET /:id`** (`requireUser`): 404 `Product not found`.
  - **`POST /`** (`requireAdmin`), answers 201:
    1. `karat = parseKarat(body.karat)`.
    2. In one transaction:
       - `code = await nextItemCode(tx, 'PRODUCT', karat)`.
       - Insert with `status = on_hand_qty > 0 ? 'AVAILABLE' : 'SOLD'`, `isActive: true` and `id: newId()`.
       - A 23503 on `fk_products_category_id` becomes 422 `Category not found`.
       - Ledger `PRODUCT_CREATED {code, name_en, karat, on_hand_qty}`.
    3. Reply `productOut` of the `RETURNING` row.
  - **`PATCH /:id`** (`requireAdmin`):
    1. `karat` goes through `parseKarat` when present.
    2. An empty patch is a read (404).
    3. Otherwise, in one transaction:
       - Lock the row `FOR UPDATE` (404).
       - `diff = fieldDiff(pick(productOut(row), keys), patch, new Set(Object.keys(PRODUCT_DECIMALS)))`. An empty diff returns the row.
       - Update only the diff's columns plus `updatedAt: sql\`now()\``, using a typed API-name → column map so a missing field fails `tsc`.
       - Map 23503 to 422 as on create.
       - Ledger `PRODUCT_UPDATED {diff}`.
       - Reply from `RETURNING`.
  - **`PATCH /:id/status`** (`requireAdmin`; the frontend sends JSON headers with no body):
    - One `UPDATE products SET is_active = NOT is_active, updated_at = now() WHERE id = $1 RETURNING *` (404 when no row).
    - Ledger `PRODUCT_UPDATED {diff: {is_active: {from: !new, to: new}}}` (I11).
  - **`DELETE /:id`** (`requireAdmin`, `hard: queryBool(false)`):
    - **Soft:** as for categories, with `PRODUCT_DELETED {soft_delete: true}` only when the product was active.
    - **Hard:**
      1. Lock the row (404).
      2. Run the guard below. True → 409 with Python's product text.
      3. Ledger `PRODUCT_HARD_DELETED {code, name_en, karat, weight_grams, category, category_id}`.
      4. Delete. A 23503 also becomes the 409.

    The guard is one statement ([SCALE] 4; I11 adds the last two clauses; carry the shortcut comment from "Not changed"):
    ```sql
    SELECT EXISTS (SELECT 1 FROM order_items WHERE product_id = $1)
        OR EXISTS (SELECT 1 FROM walkin_buybacks WHERE product_id = $1)
        OR EXISTS (SELECT 1 FROM supplier_purchase_items WHERE product_id = $1)
        OR EXISTS (SELECT 1 FROM gold_lots WHERE source_ref_type = 'product' AND source_ref_id = $1)
        OR EXISTS (SELECT 1 FROM manual_adjustments WHERE target_type = 'PRODUCT' AND target_id = $1) AS referenced
    ```
  - Keep each handler at complexity ≤ 10, with parse, diff and write as separate helpers.
  - Register in `app.ts`: `await app.register(productRoutes, { prefix: '/api/products', db, auth })`.
- [ ] **Step 3: Write the tests**, on `harness()` with `addCategory` and `addProduct`:
  - **Access:**
    - `"no session → 401"`
    - `"a cashier reads the list and one product; POST, PATCH, status and DELETE as a cashier → 403, nothing written"`
  - **List:**
    - `"newest first, id breaks ties; page 2 of size 2; total counts every filtered row"`
    - `"a page past the end is empty with the true total"`
    - `"search matches name or code, any case"`
    - `"'%', '_' and '\\' are literal"`
    - `"filters: category, category_id, karat, status active and inactive; an unknown status is ignored"` (port of `test_filter_by_category_id`)
    - `"karat=K99 → 422 \"Invalid karat 'K99'\""`
    - `"page_size 101 and page 0 → 422 with Pydantic's texts"`
  - **Create:**
    - `"201 with FN-21K-0001, AVAILABLE, is_used false, source_ref null; PRODUCT_CREATED {code, name_en, karat, on_hand_qty: 4}"`
    - `"on_hand_qty 0 → SOLD"`
    - `"the new-product form's shape → 201"`: has_stones, JSON numbers, `category_id: ''` → `null`, stone fields as numbers; `has_stones` is not stored.
    - `"stones persist; without stones every stone field is null"` (port of `test_products_stone_api`)
    - `"category_id persists"` (port of `test_create_persists_category_id`)
    - `"an unknown category_id → 422 'Category not found'; no product, no ledger row"`
  - **`"I4 limits"`**, table-driven. Each case answers 422 with the exact `{type, loc, msg, input, ctx}`, and writes no product and no ledger row:
    - `weight_grams`: `-5`, `0`, `'1.2345'`, `'10000000'`
    - `margin_percent`: `-1`, `'1000'`
    - `making_charge`: `-1`
    - `on_hand_qty`: `-1`, `1.5`, `'4'`, `2147483648`
    - `min_stock_qty`: `-1`
    - `stone_value_usd`: `-1`
    - `stone_carats`: `'0.0001'`
    - `stone_count`: `-1`
    - `photos`: `[{url: 'javascript:alert(1)'}]` → `url_scheme`; `[{url: 'https://x.test/a.jpg', order: 1.5}]` → `int_from_float`
    - `karat` `'K99'` → 422 `Invalid karat 'K99'` (string detail)
  - **`"10 concurrent creates of one karat → FN-18K-0001…0010, all 201, chain intact"`** (Review Focus 2).
  - **Detail:** `"GET unknown → 404 'Product not found'"`.
  - **Update:**
    - `"the edit form's whole-form save"` (Review Focus 1):
      - Take the GET body.
      - Set `margin_percent: 20` as a number, `has_stones: false`, every stone field `null`, `on_hand_qty: 99`, `weight_grams: null` and the same `category_id`.
      - Expect 200, `on_hand_qty` unchanged and `weight_grams` unchanged.
      - Expect one `PRODUCT_UPDATED` row whose diff is exactly `{margin_percent: {from: '18.00', to: '20.00'}}`.
    - `"same values in another notation → no ledger row, updated_at unchanged"`
    - `"on_hand_qty alone → 200 and no write (I2)"`
    - `"null clears category_id, min_stock_qty and stone_value_usd"`
    - `"null for NOT NULL fields is dropped"`
    - `"a karat change keeps the code; karat 'K99' → 422"`
    - `"a photos change is diffed as whole arrays"`
    - `"404"`
    - `"race: two PATCHes at once → the second row's from equals the first row's to; the chain verifies"`
  - **Status:**
    - `"toggle flips is_active, moves updated_at, writes PRODUCT_UPDATED {diff: {is_active: {from: true, to: false}}} (I11)"`
    - `"404"`
    - `"race: two toggles at once end where they started, with two rows whose from/to chain"`
  - **Delete:**
    - `"soft: inactive, one PRODUCT_DELETED {soft_delete: true}; again → 204, no second row"` (Review Focus 5)
    - `"hard, unreferenced → 204, gone, PRODUCT_HARD_DELETED with weight_grams '4.800'"` (port of `test_hard_delete_unreferenced_product`)
    - `"hard refused for each reference"`: `describe.each(['order', 'buyback', 'purchase', 'melt-lot', 'adjustment'])` → 409 with Python's text; the product, its ledger history and the reference all stay (I11; port of `test_hard_delete_referenced_product_returns_409`)
    - `"404 soft and hard"`
    - `"hard=maybe → 422 bool_parsing"`
  - **`"the ledger order is CREATED, UPDATED, DELETED and the chain verifies"`** (port of `test_ledger_product`).
- [ ] **Step 4: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/routes/products.test.ts`
  - Expected: all pass.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(products): /api/products list, edit without quantity (I2), input limits (I4), ledgered toggle and guarded hard delete (I11)"`

### Task 6: The till lookup (P1)

**Files:**
- Create: `src/routes/products/lookup.ts`
- Modify: `src/app.ts`
- Test: `test/integration/routes/product-lookup.test.ts`

**Interfaces:**
- Consumes:
  - Task 2: `priceProduct`, `karatMarkup`
  - Phase 4: `RateCache`, `currentRate`, `readRateRow`, `NO_RATE_DETAIL`, `Config['gold']`
  - Phase 3: `getSettings`
  - Test helpers: `seedRate`, `cashierCookie`
- Produces:
  - `heroPhotoUrl(photos: unknown): string | null`: the first photo with a truthy `isHero`, else the first photo, else null; then its `url`, or null
  - `productLookupRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; rates: RateCache; gold: Config['gold'] }>` at `/api/products`
  - `LOOKUP_SQL`, exported so the EXPLAIN test runs the same statement

- [ ] **Step 1: Write `lookup.ts`**
  - **`GET /lookup/:code`** (`requireUser`):
    1. `const [row, rateRow] = await Promise.all([lookupRow(db, code), rates.get()])` ([SCALE] 1).
    2. No row → 404 `Product '${code}' not available`. This is checked before the rate, as in Python.
    3. `rate = currentRate(rateRow, gold)`, which answers 503 when there is no rate.
    4. `price = priceProduct(row, rate.rate24k, row)`. The row carries the three markups.
    5. Reply `ProductLookupOut`:
       - `gold_rate_24k: money(rate.rate24k)`
       - `purity_rate: price.purityRate`
       - `final_price: price.finalPrice`
       - `photo_url: heroPhotoUrl(row.photos)`
  - `lookupRow` is one statement:
    ```sql
    SELECT p.id, p.code, p.name_en, p.name_ar, p.karat, p.weight_grams, p.margin_percent, p.making_charge,
           p.stone_value_usd, p.on_hand_qty, p.photos,
           COALESCE(s.markup_k18, 0) AS markup_k18, COALESCE(s.markup_k21, 0) AS markup_k21, COALESCE(s.markup_k24, 0) AS markup_k24
      FROM products p LEFT JOIN settings s ON s.id = 'singleton'
     WHERE p.code = $1 AND p.is_active AND p.status = 'AVAILABLE'
    ```
  - Register it in `app.ts` under the same prefix: `{ prefix: '/api/products', db, auth, rates, gold: config.gold }`.
- [ ] **Step 2: Write the tests**, on `harness()`. Each test seeds its rate before the first price read, because the 1 s cache would otherwise serve the old one.
  - **`"P1: the scan price equals the checkout price for a stone ring"`** (Review Focus 3):
    - Rate 100.00 and the audit's ring (K24, 5 g, 10%, making 5.55, stone 300).
    - The lookup answers `final_price` `'855.00'` and `purity_rate` `'99.90'`.
    - Then compute what Phase 10's checkout will compute: in a transaction, lock the product `FOR UPDATE` and take `currentRate(await readRateRow(tx), gold).rate24k` and `getSettings(tx)`, then `priceProduct(...)`. Its `finalPrice` is identical.
  - `"a K18 chain with markup_k18 1.50 at 100 → purity_rate '75.00', final '458.30'"`.
  - `"K22 takes no markup"`.
  - `"a settings markup change shows on the next scan (only the rate is cached)"`.
  - `"a new override set through /api/gold-price/override shows on the next scan"`.
  - Photos (port of `test_product_lookup_photo`):
    - `"photo_url is the hero"`
    - `"else the first photo"`
    - `"else null"`
  - 404s with `Product '…' not available`:
    - `"unknown"`
    - `"SOLD"`
    - `"inactive"`
    - `"MELTED"`
  - `"no rate → 503 NO_RATE_DETAIL; an unknown code with no rate is still 404"`.
  - `"a cashier scans; no session → 401"`.
  - `"the lookup uses products_code_key"`: `EXPLAIN (FORMAT JSON)` of `LOOKUP_SQL`, inside a transaction with `SET LOCAL enable_seqscan = off` ([SCALE] 1).
- [ ] **Step 3: Run**
  - Run: `npx vitest run test/integration/routes/product-lookup.test.ts`
  - Expected: all pass.
- [ ] **Step 4: Commit**
  - `git commit -m "feat(products): till lookup priced like checkout, stone value included (P1); one indexed query with the cached rate"`

### Task 7: Photo upload (I9)

**Files:**
- Create:
  - `src/core/image-type.ts`, `src/core/r2.ts`, `src/routes/products/upload.ts`
  - `tools/ref/s3-stub.ts`, `tools/record/upload-fixtures.ts`
- Modify:
  - `package.json`, `src/config.ts`, `src/app.ts`, `.env.example`, `README.md`
  - `test/helpers/app.ts`, `test/helpers/catalog.ts` (`r2Env`)
- Test:
  - `test/unit/core/image-type.test.ts`, `test/unit/config.test.ts`
  - `test/integration/core/r2.test.ts`, `test/integration/routes/product-upload.test.ts`

**Interfaces:**
- Consumes: `HttpError`, `newId`, `AuthHooks`; Context7 docs for `@fastify/multipart` (`req.file({ limits })`, `toBuffer()`, `RequestFileTooLargeError`) and for `@aws-sdk/client-s3`.
- Produces:
  - `MAX_IMAGE_BYTES = 10 * 1024 * 1024`
  - `NOT_AN_IMAGE_DETAIL = 'File must be an image'`, `TOO_LARGE_DETAIL = 'Image too large (max 10 MB)'`, `UNSUPPORTED_IMAGE_DETAIL = 'Only JPEG, PNG, WebP, GIF or AVIF images are allowed'`
  - `type ImageType = { mime: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | 'image/avif'; ext: '.jpg' | '.png' | '.gif' | '.webp' | '.avif' }`
  - `sniffImage(bytes: Uint8Array): ImageType | null`
  - `Config.r2: { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string; publicUrl: string; endpoint: string } | null`
  - `R2_NOT_CONFIGURED_DETAIL`, `R2_FAILED_DETAIL = 'R2 upload failed'`
  - `type ImageStore = { putImage(body: Buffer, type: ImageType): Promise<string> }`
  - `createImageStore(cfg: Config['r2'], opts?: { timeoutMs?: number; log?: (msg: string) => void }): ImageStore`
  - `productUploadRoutes: FastifyPluginAsyncZod<{ auth: AuthHooks; images: ImageStore }>` at `/api/products`
  - From `tools/ref/s3-stub.ts`:
    - `startS3Stub(port = 0, bucket = 'photos'): Promise<S3Stub>`
    - `S3Stub = { endpoint: string; bucket: string; objects: Map<string, { body: Buffer; contentType: string }>; puts: number; mode(m: 'ok' | 'error' | 'hang'): void; close(): Promise<void> }`
  - From `tools/record/upload-fixtures.ts`:
    - `type UploadFixture = 'png' | 'jpeg' | 'gif' | 'webp' | 'avif' | 'heic' | 'svg' | 'text' | 'html-as-jpeg' | 'jpeg-10mib' | 'jpeg-10mib-plus-1'`
    - `uploadFixture(name: UploadFixture): Buffer`
  - Test helper `r2Env(stub): NodeJS.ProcessEnv`: the five `R2_*` variables, `R2_PUBLIC_URL=https://cdn.example.test/`, and `R2_ENDPOINT=stub.endpoint`

- [ ] **Step 1: Install and configure**
  - Run `npm i -E @fastify/multipart @aws-sdk/client-s3`, after checking the current versions with Context7.
  - **`Config.r2`:**
    - It reads `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` and `R2_PUBLIC_URL` (Python's names), and the optional `R2_ENDPOINT`. The endpoint defaults to `https://${accountId}.r2.cloudflarestorage.com` and must be an http(s) URL.
    - None set → `null`.
    - Some but not all of the five set → throw at start: `R2 is half configured; set all of R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL or none (missing: …)`.
  - `testConfig` defaults all five to `''`.
  - `.env.example` gets one commented line per variable. The README "Photos" section covers R2, and running `npx tsx tools/ref/s3-stub.ts` locally (port 8098, bucket `photos`).
- [ ] **Step 2: Write `image-type.ts` and `r2.ts`**
  - **`sniffImage`**, on the first bytes:

    | Type | Bytes | ext |
    |---|---|---|
    | JPEG | `FF D8 FF` at 0 | `.jpg` |
    | PNG | `89 50 4E 47 0D 0A 1A 0A` at 0 | `.png` |
    | GIF | `GIF87a` or `GIF89a` at 0 | `.gif` |
    | WebP | `RIFF` at 0 and `WEBP` at 8 | `.webp` |
    | AVIF | `ftyp` at 4 and `avif` or `avis` at 8 | `.avif` |

    Anything else, including SVG, HTML, HEIC (`ftypheic`) and anything shorter than 12 bytes, → `null`.
  - **`createImageStore`.** With `cfg` null, `putImage` throws `HttpError(503, R2_NOT_CONFIGURED_DETAIL)`. Otherwise it builds **one** `S3Client` ([SCALE] 6):
    - `region: 'auto'`, `endpoint`, `credentials`, `forcePathStyle: true`
    - `requestChecksumCalculation: 'WHEN_REQUIRED'`, `responseChecksumValidation: 'WHEN_REQUIRED'`
    - `maxAttempts: 2`
    - `requestHandler: { connectionTimeout: 3000, requestTimeout: opts.timeoutMs ?? 15000, throwOnRequestTimeout: true }`

    `putImage`:
    1. `key = \`products/${newId()}${type.ext}\``.
    2. `PutObject { Bucket, Key, Body, ContentType: type.mime, ContentLength }`.
    3. Return `${publicUrl.replace(/\/+$/, '')}/${key}`.
    4. Any SDK error: log its name only (never the credentials or the endpoint), then throw `HttpError(502, R2_FAILED_DETAIL)`.
  - **`tools/ref/s3-stub.ts`:**
    - A `node:http` server on 127.0.0.1.
    - `PUT /<bucket>/<key>` stores the body and its Content-Type, increments `puts`, and answers 200 with an `ETag`.
    - `GET /<bucket>/<key>` serves a stored object.
    - Mode `error` answers 500 with an S3 XML error. Mode `hang` never answers.
    - As a CLI it listens on 8098.
  - **`tools/record/upload-fixtures.ts`:**
    - Tiny real images as base64 constants: 1×1 PNG, GIF and JPEG, a minimal WebP, and an AVIF `ftyp` header.
    - `heic`: an `ftypheic` header.
    - `svg`: `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`.
    - `text`: `hello`.
    - `html-as-jpeg`: `<html><script>alert(1)</script></html>`.
    - `jpeg-10mib`: the JPEG bytes zero-padded to exactly 10,485,760 bytes. `jpeg-10mib-plus-1`: one byte more.
- [ ] **Step 3: Write `upload.ts`**
  - Inside the plugin: `await app.register(multipart, { limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } })`. This scope only ([SCALE] 6).
  - **`POST /upload-image`** (`preValidation: auth.requireAdmin`). Python's order is kept, so the reference's answers match:
    1. `!req.isMultipart()`, or no first file part named `file` → 422 `{detail: [{type: 'missing', loc: ['body', 'file'], msg: 'Field required', input: null}]}`.
    2. `part.mimetype` does not start with `image/` → `part.file.resume()`, then 400 `NOT_AN_IMAGE_DETAIL`.
    3. `buf = await part.toBuffer()`. `RequestFileTooLargeError` → 400 `TOO_LARGE_DETAIL`. The buffer never exceeds 10 MiB.
    4. `type = sniffImage(buf)`. `null` → 400 `UNSUPPORTED_IMAGE_DETAIL` (I9).
    5. `url = await images.putImage(buf, type)`, which answers 503 or 502 as above.
    6. Reply `{url}`.
  - `app.ts`: `const images = createImageStore(config.r2)`, then register `productUploadRoutes` with `{ prefix: '/api/products', auth, images }`.
- [ ] **Step 4: Write the tests**
  - **`image-type.test.ts`:**
    - each of the five fixtures → its type and ext
    - `svg`, `text`, `html-as-jpeg`, `heic`, empty, and 3 bytes of JPEG magic padded to 11 → `null`
  - **`config.test.ts`:**
    - `"R2 all blank → null"`
    - `"all five → endpoint derived from the account"`
    - `"R2_ENDPOINT overrides"`
    - `"R2_ENDPOINT ftp:// → throws"`
    - `"half configured → throws naming the missing variables"`
  - **`test/integration/core/r2.test.ts`**, against `startS3Stub()`:
    - `"puts the bytes with the detected Content-Type under products/<32 hex><ext> and returns the public URL with one slash"`
    - `"stub error → 502 R2_FAILED_DETAIL, after two attempts"`
    - `"a hanging R2 is cut off at timeoutMs 300 → 502"`
    - `"not configured → 503"`
  - **`product-upload.test.ts`**, on `harness(r2Env(stub))`, unless a case says otherwise:
    - `"PNG → 200 {url: 'https://cdn.example.test/products/<32 hex>.png'}; the stub holds exactly the bytes, Content-Type image/png"` (port of `test_upload_returns_public_url_and_calls_put`).
    - `"the extension and type come from the bytes: a PNG named photo.exe and declared image/jpeg is stored as .png, image/png"` (I9; replaces `test_extension_falls_back_to_content_type`).
    - `"JPEG, GIF, WebP and AVIF each keep their own extension"`.
    - `"exactly 10 MiB → 200; 10 MiB + 1 → 400 'Image too large (max 10 MB)' with no PUT"` (Review Focus 4).
    - `"text/plain → 400 'File must be an image', no PUT"`.
    - `"SVG declared image/svg+xml, HTML declared image/jpeg, and HEIC declared image/heic → 400 UNSUPPORTED_IMAGE_DETAIL, no PUT (I9)"` (Review Focus 4).
    - `"R2 not configured → 503 only after the type and size checks"`, on a harness without R2: text → 400, too large → 400, PNG → 503 (port of `test_not_configured_raises_503`).
    - `"stub in error mode → 502 'R2 upload failed' with no other text"` (port of `test_put_failure_raises_502`).
    - `"no session → 401 and a cashier → 403; no PUT"`.
    - `"JSON instead of multipart, or the file under another field name → 422 missing at ['body', 'file']"`.
    - `"multipart is not accepted by other routes: a multipart POST /api/categories → 415"`.
- [ ] **Step 5: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/unit/core/image-type.test.ts test/unit/config.test.ts test/integration/core/r2.test.ts test/integration/routes/product-upload.test.ts`
  - Expected: all pass.
- [ ] **Step 6: Commit**
  - `git commit -m "feat(products): photo upload checked by bytes, limited while streaming, one R2 client (I9)"`

### Task 8: Coins and ounce bars, one module (I10)

**Files:**
- Create: `src/routes/catalog/unit-schemas.ts`, `src/routes/catalog/unit-types.ts`
- Modify: `src/app.ts`, `test/helpers/catalog.ts` (`addUnitType`)
- Test: `test/integration/routes/unit-types.test.ts`

**Interfaces:**
- Consumes:
  - Task 1: `intField`, `httpUrlField`, `parseKarat`, `queryInt`, `queryBool`, `pageOffset`, `readSnapshot`
  - Task 2: `priceUnit`
  - Task 3: `nextItemCode`
  - Task 5: `escapeLike`
  - Phase 4: `RateCache`, `currentRate`
  - Phase 3: `decimalString`, `fieldDiff`, `minChars`
- Produces:
  - `type UnitKind = { table: typeof coinTypes; codeKind: 'COIN' | 'OUNCE'; noun: 'Coin type' | 'Ounce type'; refType: 'coin_type' | 'ounce_type'; created: 'COIN_TYPE_CREATED' | 'OUNCE_TYPE_CREATED'; updated: 'COIN_TYPE_UPDATED' | 'OUNCE_TYPE_UPDATED' }`
  - `COIN_KIND`, `OUNCE_KIND`. `OUNCE_KIND.table` is `ounceTypes as unknown as typeof coinTypes`, with the comment `// shortcut: ounce_types has coin_types' exact columns (pinned by a test); the cast renames the type only`.
  - `parseMarginMode(raw: string): 'USD' | 'PERCENT'`, which throws 422 `Invalid margin_mode '…'`
  - `unitCreateBody`, `unitUpdateBody`, `unitOut(row)`, `unitPriceOut(row, rate, price)`
  - `unitTypeRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks; kind: UnitKind; rates: RateCache; gold: Config['gold'] }>`
  - Test helper `addUnitType(db, kind: 'COIN' | 'OUNCE', over?)`

- [ ] **Step 1: Write `unit-schemas.ts`**
  - **Create**, in Python's field order:
    - `code: z.string().nullable().optional()`
    - `name_en: minChars(1)`
    - `name_ar: z.string().default('')`
    - `karat: z.string()`
    - `weight_grams: (10,3) gt 0`
    - `markup_per_gram: (10,4)`, signed, default `'0'`
    - `margin_mode: z.string()`
    - `margin_value: (12,2) ge 0`, default `'0'`
    - `min_stock_qty: intField({ge: 0, le: INT4_MAX}).nullable()`, default `null`
    - `photo_url: httpUrlField.nullable()`, default `null`
  - **Update:** the same fields minus `code`, all optional, plus `is_active: z.boolean()`.
    - `null` is dropped for the NOT NULL fields: `name_en`, `name_ar`, `karat`, `weight_grams`, `markup_per_gram`, `margin_mode`, `margin_value`, `is_active`.
    - `null` clears `min_stock_qty` and `photo_url`.
    - The limits are the same as on create (I4; Python had none on update).
- [ ] **Step 2: Write `unit-types.ts`.** The handlers check karat, then margin mode, after the body, as in Python.
  - **`GET /`** (`no-slash`, `requireUser`):
    - Query: `search` (`''`), `is_active: queryBool(undefined)`, `page: queryInt(1, 1)`, `page_size: queryInt(50, 1, 200)`.
    - The search is `code ILIKE $p OR name_en ILIKE $p`, with `escapeLike`.
    - `readSnapshot` count and page, `ORDER BY created_at DESC, id DESC`.
  - **`GET /:id`**: 404 `${noun} not found`.
  - **`GET /:id/price`** (`requireUser`):
    1. `Promise.all([one PK select, rates.get()])` ([SCALE] 1).
    2. 404, then `currentRate(…, gold)` (503).
    3. `priceUnit(row, rate.rate24k)`.
    4. Reply `UnitPriceOut`, with `rate_source: rate.source` and `rate_is_stale: rate.isStale`.
  - **`POST /`** (`requireAdmin`), answers 201:
    1. `parseKarat`, then `parseMarginMode`.
    2. In one transaction, up to 3 attempts:
       - `code = body.code || await nextItemCode(tx, kind.codeKind, karat)`.
       - `insert … onConflictDoNothing({ target: table.code }).returning()`.
       - No row: a client code → 409 `${noun} with code '${code}' already exists`; an auto code → the next attempt, which skips a number a hand-picked code took. After 3 attempts → that 409.
    3. Ledger `created`.
  - **`PATCH /:id`** (`requireAdmin`):
    - `parseKarat` and `parseMarginMode` when present.
    - Then Task 5's pattern: lock, diff with the decimal keys by value, update only the changes, ledger `updated {diff}`. A no-op writes nothing.
  - **`DELETE /:id`** (`requireAdmin`), soft only:
    - `UPDATE … SET is_active = false WHERE id = $1 AND is_active RETURNING`.
    - A row came back: ledger `updated {diff: {is_active: {from: true, to: false}}, soft_delete: true}`.
    - No row: 404, or a no-op if the row exists.
  - Register twice in `app.ts`, at `/api/coins` with `COIN_KIND` and at `/api/ounces` with `OUNCE_KIND`, passing `db, auth, rates, gold: config.gold`.
- [ ] **Step 3: Write the tests**. The whole file runs as `describe.each([['coins', COIN_KIND], ['ounces', OUNCE_KIND]])`:
  - `"coin_types and ounce_types have identical columns"`: `getTableColumns` names and SQL types are equal. This guards the cast.
  - **Access:**
    - `"no session → 401"`
    - `"a cashier lists, reads and prices; writes → 403"`
  - **List:**
    - `"newest first"`
    - `"search on code or name, wildcards literal"`
    - `"is_active true and false filter; absent lists both"`
    - `"page_size 201 → 422"`
  - **Read:**
    - `"GET unknown → 404 'Coin type not found' / 'Ounce type not found'"`
  - **Create:**
    - `"auto code FN-COIN-22K-0001 / FN-OZ-24K-0001; blank code is auto"`
    - `"a client code is kept"`
    - `"a taken client code → 409 with the noun"`
    - `"an auto code a hand-picked code already took is skipped (…-0001 taken → …-0002)"`
    - `"race: two creates with one client code → one 201, one 409"`
    - `"karat K99 → 422 \"Invalid karat 'K99'\"; margin_mode FLAT → 422 \"Invalid margin_mode 'FLAT'\""`
    - `"ledger CREATED {code, karat, weight_grams '8.000', markup_per_gram '1.5000', margin_mode, margin_value '10.00'}"`
  - **`"I4 on create and update"`**, table-driven:
    - `weight_grams`: `'0'`, `'-5'`, `'1.2345'`
    - `min_stock_qty`: `-1`
    - `margin_value`: `'-1'`
    - `name_en`: `''` → `string_too_short`
    - `markup_per_gram` `'-3'` is accepted (signed)
  - **Update:**
    - `"diffed; a no-op writes nothing; null clears photo_url and min_stock_qty; null name_en is dropped; is_active toggles (UnitCatalog's switch)"`
  - **Delete:**
    - `"soft delete: inactive, one ledger row with soft_delete true; again → no second row; 404"`
  - **Price:**
    - `"the lira at 100 → effective '101.50', metal '812.00', margin '10.00', final '822.00', rate_source 'live', rate_is_stale false"`
    - `"the bar → '3172.51'"`
    - `"an override shows rate_source 'override'"`
    - `"a stale live rate shows rate_is_stale true"`
    - `"404 before 503; no rate → 503"`
  - **Chain:** `verifyInventoryChain` is ok at the end.
- [ ] **Step 4: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/routes/unit-types.test.ts`
  - Expected: all pass.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(catalog): coins and ounce bars from one module (I10), with limits on update (I4) and cached-rate prices"`

### Task 9: Gold lots and stock alerts

**Files:**
- Create:
  - `src/routes/lots/schemas.ts`, `src/routes/lots/routes.ts`
  - `src/routes/inventory/routes.ts`
- Modify: `src/app.ts`, `test/helpers/catalog.ts` (`addLot`)
- Test: `test/integration/routes/lots.test.ts`, `test/integration/routes/inventory-alerts.test.ts`

**Interfaces:**
- Consumes:
  - Task 1: `parseKarat`, `instantField`, `queryInt`, `queryBool`, `pageOffset`, `readSnapshot`
  - Phase 3: `decimalString`
  - `roundHalfEven`, `Dec`, `appendInventoryEvent`
- Produces:
  - `parseLotSource(raw: string): LotSource`, which throws 422 `Invalid source '…'`
  - `API_LOT_SOURCES = ['SEED', 'ADJUSTMENT']`
  - `lotCreateBody`, `lotUpdateBody`, `lotOut(row)`
  - `lotRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/lots`
  - `inventoryRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at `/api/inventory`. Phase 7 adds its reconcile routes here.
  - `ALERTS_SQL`
  - Test helper `addLot(db, over?)`

- [ ] **Step 1: Write the lots routes.** Every route is `requireAdmin`.
  - **`GET /`**:
    - Query: `karat`, `source` (`''`), `include_depleted: queryBool(false)`, `page: queryInt(1, 1)`, `page_size: queryInt(20, 1, 200)` (open point 2).
    - Non-empty filters go through `parseKarat` or `parseLotSource` (422).
    - `readSnapshot` count and page, `ORDER BY acquired_at DESC, id DESC`.
  - **`GET /totals`**:
    - One `GROUP BY karat ORDER BY karat` over non-depleted lots: `sum(weight_remaining_grams)`, `sum(weight_grams)`, `count(*)`, `sum(cost_basis_usd * weight_remaining_grams / NULLIF(weight_grams, 0))`.
    - The cost goes through `roundHalfEven(x, 2).toFixed(2)`.
    - `grand_total_remaining_grams` is `'0'` with no lots, else `Dec` sum `.toFixed(3)`. Python's `Decimal('0') + …` keeps scale 3.
  - **`GET /:id`**: 404 `Lot not found`.
  - **`POST /`**, answers 201:
    - Body, in Python's field order:
      - `karat: z.string()`
      - `weight_grams: (10,3) gt 0`
      - `source: z.string()`
      - `cost_basis_usd: (12,2) ge 0`, default `'0'`
      - `acquired_at: instantField.nullable().optional()`
      - `notes: z.string().nullable().optional()`
    - The handler runs `parseKarat`, then `parseLotSource`. A source outside `API_LOT_SOURCES` → 422 with Python's "cannot be created via this endpoint" text.
    - Insert with `weightRemainingGrams = weight_grams` and `isDepleted: false`. `acquired_at` is set only when given.
    - Ledger `LOT_CREATED`.
  - **`PATCH /:id`**:
    - Body `{ notes: z.string().nullable().optional() }`. Other keys are stripped, so weight cannot change here.
    - Absent notes → a read. Otherwise a lock and an update only when the notes differ, plus `updated_at`. No ledger row.
- [ ] **Step 2: Write the alerts route.** `GET /alerts` (`requireAdmin`) runs `ALERTS_SQL` ([SCALE] 5):
  ```sql
  SELECT 'COIN' AS kind, id, code, name_en, on_hand_qty, min_stock_qty, 1 AS k FROM coin_types
   WHERE is_active AND min_stock_qty IS NOT NULL AND on_hand_qty <= min_stock_qty
  UNION ALL
  SELECT 'OUNCE', id, code, name_en, on_hand_qty, min_stock_qty, 2 FROM ounce_types
   WHERE is_active AND min_stock_qty IS NOT NULL AND on_hand_qty <= min_stock_qty
  UNION ALL
  SELECT 'PRODUCT', id, code, name_en, on_hand_qty, min_stock_qty, 3 FROM products
   WHERE is_active AND min_stock_qty IS NOT NULL AND on_hand_qty <= min_stock_qty AND status NOT IN ('MELTED', 'INACTIVE')
  ORDER BY k, code
  ```
  It replies `{below_threshold: rows without k, total: rows.length}`.
  - Register both in `app.ts`.
- [ ] **Step 3: Write the tests**
  - **`lots.test.ts`:**
    - **Access:** `"no session → 401; a cashier → 403 on every lots route"`.
    - **List:**
      - `"non-depleted by default, newest acquired first"`
      - `"include_depleted=true"`
      - `"karat and source filters"`
      - `"karat=K99 and source=GIFT → 422 with Python's texts"`
      - `"page_size 200 → 200 (open point 2); 201 → 422"`
    - **Totals:**
      - `"per karat in karat order; depleted lots excluded"`
      - `"cost remaining is Σ cost × remaining / weight, half-even: 5000 × 80/100 → '4000.00'; 100 × 1/3 → '33.33'"`
      - `"grand total '0' with no lots, '83.000' with the seeded pair"`
    - **Read:** `"GET unknown → 404 'Lot not found'"`.
    - **Create:**
      - `"SEED and ADJUSTMENT → 201, remaining = weight, not depleted; LOT_CREATED {karat, weight_grams: '50.500', source, cost_basis_usd: '4000.00'}"`
      - `"BUYBACK, MELT, SUPPLIER → 422 with the exact 'cannot be created via this endpoint' text"`
      - `"GIFT → \"Invalid source 'GIFT'\"; K99 → \"Invalid karat 'K99'\""`
      - `"I4: weight '0', '1.2345', '10000000' and cost '-1' → 422 with Pydantic's types"`
      - `"acquired_at with Z or an offset is stored; zone-less is UTC; '2026-02-30' → 422"`
    - **Notes:**
      - `"PATCH notes: changes notes and updated_at, no ledger row"`
      - `"null clears"`
      - `"{} and the same notes → no write"`
      - `"weight_grams in the body is ignored"`
      - `"404"`
  - **`inventory-alerts.test.ts`:**
    - `"a coin, a bar and a product at or below their minimum, in kind then code order"` (port of `test_3_4_low_stock_alert_includes_products`)
    - `"inactive rows, a null minimum and products MELTED or INACTIVE are excluded"`
    - `"above the minimum is not an alert"`
    - `"empty → {below_threshold: [], total: 0}"`
    - `"cashier → 403"`
- [ ] **Step 4: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/routes/lots.test.ts test/integration/routes/inventory-alerts.test.ts`
  - Expected: all pass.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(lots,inventory): /api/lots with limits (I4), totals in one query, stock alerts in one query"`

### Task 10: Frontend — the edit form stops sending the quantity (I2)

This is the edit-form half of I2. Phase 7 adds product adjustments.

**Files** (repo `jewelry_frontend`, branch `node-backend`):
- Modify:
  - `src/components/admin/ProductForm.tsx`
  - `src/i18n/en.ts` (the type near line 1088, the value near line 2355), `src/i18n/ar.ts` (near line 1088)
- Test: `src/components/admin/ProductForm.test.tsx`

**Interfaces:** none.

- [ ] **Step 1: Edit**
  - Run `git -C jewelry_frontend switch node-backend`.
  - **When `initial` is set:**
    - Replace the `on_hand_qty` input with the current quantity as plain text under the same label.
    - Under it, show `p.qtyEditHint`:
      - en: `Quantity changes are recorded as stock adjustments.`
      - ar: `تُسجَّل تغييرات الكمية كتسويات مخزون.`
    - In the submit handler, omit `on_hand_qty` from the object passed to `onSave`.
  - **The new-product form is unchanged:** it still sends `on_hand_qty`.
- [ ] **Step 2: Write the tests**
  - `it("edit: the quantity is shown read-only and not sent (I2)")`:
    - Render with an `initial` product whose `on_hand_qty` is 5, and submit.
    - Expect `onSave`'s argument to have no `on_hand_qty` key.
    - Expect no number input labelled `qtyOnHand`.
    - Expect "5" and the hint to be visible.
  - `it("new: the quantity input is sent")`: type 3 and submit. `on_hand_qty` is 3.
- [ ] **Step 3: Run**
  - Run, in `jewelry_frontend`: `npx vitest run src/components/admin/ProductForm.test.tsx && npm run lint && npx tsc --noEmit`
  - Expected: all pass.
- [ ] **Step 4: Commit**
  - `git commit -m "fix(products): the edit form no longer sends on_hand_qty (I2)"`
  - Do not merge or push. The branch merges in Phase 14.

### Task 11: Phase-05 recording and replay

**Files:**
- Create:
  - `tools/ref/seed-catalog.sql`
  - `test/contract/phase-05/requests.json`, `test/contract/phase-05/catalog.contract.test.ts`
- Modify:
  - `tools/ref/README.md`
  - `tools/record/contract-types.ts`, `tools/record/record.ts`
  - `test/helpers/contract.ts`
  - `test/contract/phase-03/staff-settings.contract.test.ts`, `test/contract/phase-04/gold-price.contract.test.ts`
  - `test/tools/record.test.ts`
- Generate: `test/contract/phase-05/recording.json`

**Interfaces:**
- Consumes:
  - `uploadFixture`, `UploadFixture` (Task 7)
  - `buildApp` with Tasks 4–9
  - `recordPhase`, `replayRecording`, `PlannedDifferences`, `nullInputs`, `seedReferenceUsers`, `createTestDatabase`, `seedDatabase`, `testConfig`
  - `UNSUPPORTED_IMAGE_DETAIL`
- Produces:
  - `ContractRequest.upload?: { field: string; filename: string; contentType: string; fixture: UploadFixture }`
  - `multipartBody(u): { body: Buffer; contentType: string }`, with the fixed boundary `jewelry-contract-5f2c` and CRLF framing. `requestHeaders` uses its content type when `upload` is set.
  - `runSqlFile(url: string, path: string): Promise<void>`: a `pg.Client` simple query, so the file may hold several statements
  - `node422(field, type, msg, input, ctx?)`, moved from the phase-03 and phase-04 tests, which now import it

- [ ] **Step 1: Write `tools/ref/seed-catalog.sql`**
  - It is plain SQL statements, run after `reset-ref.sql`.
  - The header comment says it inserts fixed catalog rows for `jewelry_ref` or a test database only. It has no database-name guard, because Node's contract test runs it on a throwaway test database (as Phase 4's `seed-gold.sql`).
  - Every `created_at`, `updated_at` and `acquired_at` is fixed, so list orders are deterministic.
  - Seeded codes use a `REF-` prefix, so the first API create is FN-…-0001 in both apps.

  **Categories:**

  | id | name_en | name_ar | slug | active | created_at |
  |---|---|---|---|---|---|
  | `ref_cat_rings` | Rings | خواتم | rings | yes | 2026-01-01 00:00:01+00 |
  | `ref_cat_chains` | Chains | سلاسل | chains | yes | …00:02 |
  | `ref_cat_old` | Old Stock | '' | old-stock | no | …00:03 |
  | `ref_cat_spare` | Spare | '' | spare | yes | …00:04 |

  **Products.** All are active, with created_at = updated_at as given:

  | id | code | name_en / name_ar | category / category_id | karat | g | margin | making | qty / min | status | stones | created |
  |---|---|---|---|---|---|---|---|---|---|---|---|
  | `ref_prod_ring` | REF-RING-0001 | Diamond Ring / خاتم ألماس | Rings / ref_cat_rings | K24 | 5.000 | 10.00 | 5.55 | 2 / 2 | AVAILABLE | value 300.00, cost 150.00, 0.500 ct, 1, GIA-1 | 2026-01-02 |
  | `ref_prod_chain` | REF-CHAIN-0001 | Gold Chain / سلسلة ذهب | Chains / ref_cat_chains | K18 | 4.800 | 18.00 | 25.00 | 5 / null | AVAILABLE | none | 2026-01-03 |
  | `ref_prod_sold` | REF-SOLD-0001 | Sold Bracelet / '' | Rings / ref_cat_rings | K21 | 10.000 | 15.00 | 20.00 | 0 / null | SOLD | none | 2026-01-04 |
  | `ref_prod_melted` | REF-MELT-0001 | Melted Pendant / '' | Chains / ref_cat_chains | K21 | 3.000 | 15.00 | 20.00 | 1 / null | MELTED | none | 2026-01-05 |
  | `ref_prod_spare` | REF-SPARE-0001 | Spare Charm / '' | Misc / null | K18 | 1.200 | 15.00 | 10.00 | 1 / null | AVAILABLE | none | 2026-01-06 |

  - `ref_prod_ring.photos` is `[{"url":"https://cdn.example.test/products/ring-a.jpg","isHero":false,"order":0},{"url":"https://cdn.example.test/products/ring-b.jpg","isHero":true,"order":1}]`. The others have `[]`.

  **Coin types:** `ref_coin_lira`: `REF-COIN-LIRA`, Gold Lira / ليرة ذهب, K22, 8.000 g, markup 1.5000, USD, 10.00, on hand 3, min 5, active, 2026-01-01.

  **Ounce types:** `ref_oz_bar`: `REF-OZ-1`, 1 oz Bar / أونصة, K24, 31.103 g, markup 0.0000, PERCENT, 2.00, on hand 1, min 1, active, 2026-01-01.

  **Gold lots:**

  | id | karat | weight / remaining | source | source_ref | cost | acquired | notes | depleted |
  |---|---|---|---|---|---|---|---|---|
  | `ref_lot_seed` | K21 | 100.000 / 80.000 | SEED | — | 5000.00 | 2026-01-10 | opening | no |
  | `ref_lot_melt` | K21 | 3.000 / 3.000 | MELT | product / ref_prod_melted | 0.00 | 2026-01-08 | — | no |
  | `ref_lot_empty` | K18 | 10.000 / 0.000 | ADJUSTMENT | — | 0.00 | 2026-01-09 | — | yes |

  **Rate and markup:**
  - `gold_rate_overrides`: `ref_override_1`, 100.00, set_by `ref_admin_0000000000000000000001`, set_at `2026-01-01 00:00:00+00`, active.
  - `UPDATE settings SET markup_k18 = 1.50 WHERE id = 'singleton'`.

  `tools/ref/README.md`: after the reset, run `psql jewelry_ref -f tools/ref/seed-catalog.sql`.
- [ ] **Step 2: Teach the recorder and the replay to send uploads**
  - `record.ts` sends `multipartBody(...).body` with its content type.
  - `replayRecording` sends the same bytes as the inject `payload`.
  - Add to `test/tools/record.test.ts`: `"an upload step is sent as multipart with the fixture's bytes"`. A base server echoes the received content type and body length.
- [ ] **Step 3: Write `requests.json`**

  Use exactly these steps, in this order:
  - **Section A:** no session.
  - **Section B:** the cashier.
  - **Section C:** the admin, with Python and Node behaving alike.
  - **Section D:** both refuse.
  - **Section E:** Python answers 500, saves, or reads differently, while Node refuses or reads.
    - E starts with its read-only steps.
    - Nothing in C or D reads state that an E step changed.
    - E holds no step where Node writes something different from Python. Those cases are integration tests instead.

```json
[
  { "name": "categories-without-session", "method": "GET", "path": "/api/categories", "cookies": "none" },
  { "name": "products-without-session", "method": "GET", "path": "/api/products" },
  { "name": "lookup-without-session", "method": "GET", "path": "/api/products/lookup/REF-CHAIN-0001" },
  { "name": "coins-without-session", "method": "GET", "path": "/api/coins" },
  { "name": "ounce-price-without-session", "method": "GET", "path": "/api/ounces/ref_oz_bar/price" },
  { "name": "lots-without-session", "method": "GET", "path": "/api/lots" },
  { "name": "alerts-without-session", "method": "GET", "path": "/api/inventory/alerts" },
  { "name": "upload-without-session", "method": "POST", "path": "/api/products/upload-image", "upload": { "field": "file", "filename": "ring.png", "contentType": "image/png", "fixture": "png" } },

  { "name": "login-cashier", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.50" }, "body": { "email": "cashier@example.com", "password": "Reference-Pass-2026" } },
  { "name": "categories-as-cashier", "method": "GET", "path": "/api/categories" },
  { "name": "products-as-cashier", "method": "GET", "path": "/api/products" },
  { "name": "product-as-cashier", "method": "GET", "path": "/api/products/ref_prod_chain" },
  { "name": "lookup-chain", "method": "GET", "path": "/api/products/lookup/REF-CHAIN-0001" },
  { "name": "coins-as-cashier", "method": "GET", "path": "/api/coins" },
  { "name": "coin-as-cashier", "method": "GET", "path": "/api/coins/ref_coin_lira" },
  { "name": "coin-price", "method": "GET", "path": "/api/coins/ref_coin_lira/price" },
  { "name": "ounce-price", "method": "GET", "path": "/api/ounces/ref_oz_bar/price" },
  { "name": "category-create-as-cashier", "method": "POST", "path": "/api/categories", "body": { "name_en": "X", "name_ar": "", "slug": "x" } },
  { "name": "product-create-as-cashier", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "karat": "K18", "weight_grams": 1, "margin_percent": 10, "making_charge": 5 } },
  { "name": "product-status-as-cashier", "method": "PATCH", "path": "/api/products/ref_prod_chain/status" },
  { "name": "product-delete-as-cashier", "method": "DELETE", "path": "/api/products/ref_prod_spare?hard=true" },
  { "name": "coin-create-as-cashier", "method": "POST", "path": "/api/coins", "body": { "name_en": "X", "karat": "K22", "weight_grams": "4", "margin_mode": "USD" } },
  { "name": "lots-as-cashier", "method": "GET", "path": "/api/lots" },
  { "name": "lot-totals-as-cashier", "method": "GET", "path": "/api/lots/totals" },
  { "name": "lot-create-as-cashier", "method": "POST", "path": "/api/lots", "body": { "karat": "K21", "weight_grams": "1", "source": "SEED" } },
  { "name": "alerts-as-cashier", "method": "GET", "path": "/api/inventory/alerts" },
  { "name": "upload-as-cashier", "method": "POST", "path": "/api/products/upload-image", "upload": { "field": "file", "filename": "ring.png", "contentType": "image/png", "fixture": "png" } },

  { "name": "login-admin", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.51" }, "body": { "email": "owner@example.com", "password": "Reference-Pass-2026" } },
  { "name": "alerts", "method": "GET", "path": "/api/inventory/alerts" },
  { "name": "categories-all", "method": "GET", "path": "/api/categories?include_inactive=true" },
  { "name": "category-create", "method": "POST", "path": "/api/categories", "body": { "name_en": "Bracelets", "name_ar": "أساور", "slug": "bracelets" } },
  { "name": "category-create-auto-slug", "method": "POST", "path": "/api/categories", "body": { "name_en": "Ear Rings & Studs", "name_ar": "", "slug": "" } },
  { "name": "category-create-taken-slug", "method": "POST", "path": "/api/categories", "body": { "name_en": "Other Rings", "name_ar": "", "slug": "rings" } },
  { "name": "category-update", "method": "PATCH", "path": "/api/categories/ref_cat_chains", "body": { "name_ar": "سلاسل ذهب" } },
  { "name": "category-reactivate", "method": "PATCH", "path": "/api/categories/ref_cat_old", "body": { "is_active": true } },
  { "name": "category-update-unknown", "method": "PATCH", "path": "/api/categories/no-such-category", "body": { "name_ar": "x" } },
  { "name": "category-delete-soft", "method": "DELETE", "path": "/api/categories/ref_cat_old" },
  { "name": "category-hard-delete-in-use", "method": "DELETE", "path": "/api/categories/ref_cat_rings?hard=true" },
  { "name": "category-hard-delete", "method": "DELETE", "path": "/api/categories/ref_cat_spare?hard=true" },
  { "name": "category-delete-unknown", "method": "DELETE", "path": "/api/categories/no-such-category" },
  { "name": "categories-after", "method": "GET", "path": "/api/categories?include_inactive=true" },
  { "name": "products-page-2", "method": "GET", "path": "/api/products?page=2&page_size=2" },
  { "name": "products-search-name", "method": "GET", "path": "/api/products?search=chain" },
  { "name": "products-search-code", "method": "GET", "path": "/api/products?search=REF-RING" },
  { "name": "products-by-category-id", "method": "GET", "path": "/api/products?category_id=ref_cat_rings" },
  { "name": "products-by-category", "method": "GET", "path": "/api/products?category=Chains" },
  { "name": "products-by-karat", "method": "GET", "path": "/api/products?karat=K21" },
  { "name": "product-unknown", "method": "GET", "path": "/api/products/no-such-product" },
  { "name": "product-create", "method": "POST", "path": "/api/products", "body": { "name_en": "Plain Band", "name_ar": "محبس", "category": "Rings", "category_id": "ref_cat_rings", "karat": "K21", "weight_grams": 3.5, "margin_percent": 15, "making_charge": 20, "photos": [{ "url": "https://cdn.example.test/products/band.jpg", "isHero": true, "order": 0 }], "on_hand_qty": 4, "min_stock_qty": 1 } },
  { "name": "product-create-same-karat", "method": "POST", "path": "/api/products", "body": { "name_en": "Twist Band", "name_ar": "", "category": "Rings", "category_id": "ref_cat_rings", "karat": "K21", "weight_grams": 2.75, "margin_percent": 15, "making_charge": 20 } },
  { "name": "product-create-out-of-stock", "method": "POST", "path": "/api/products", "body": { "name_en": "Anklet", "name_ar": "", "category": "Chains", "category_id": "ref_cat_chains", "karat": "K18", "weight_grams": 6, "margin_percent": 15, "making_charge": 25, "on_hand_qty": 0 } },
  { "name": "product-create-form-shape", "method": "POST", "path": "/api/products", "body": { "name_en": "Sapphire Pendant", "name_ar": "", "category": "Chains", "category_id": "ref_cat_chains", "karat": "K24", "weight_grams": 2.2, "margin_percent": 12.5, "making_charge": 30, "on_hand_qty": 1, "min_stock_qty": null, "has_stones": true, "stone_value_usd": 450, "stone_cost_usd": 200, "stone_carats": 0.75, "stone_count": 1, "stone_cert": "GIA-2", "stone_note": null, "photos": [] } },
  { "name": "product-update", "method": "PATCH", "path": "/api/products/ref_prod_chain", "body": { "margin_percent": 20, "name_ar": "سلسلة" } },
  { "name": "product-update-unknown", "method": "PATCH", "path": "/api/products/no-such-product", "body": { "name_ar": "x" } },
  { "name": "product-status-off", "method": "PATCH", "path": "/api/products/ref_prod_chain/status" },
  { "name": "product-status-on", "method": "PATCH", "path": "/api/products/ref_prod_chain/status" },
  { "name": "product-delete-soft", "method": "DELETE", "path": "/api/products/ref_prod_sold" },
  { "name": "products-inactive", "method": "GET", "path": "/api/products?status=inactive" },
  { "name": "product-hard-delete", "method": "DELETE", "path": "/api/products/ref_prod_spare?hard=true" },
  { "name": "product-delete-unknown", "method": "DELETE", "path": "/api/products/no-such-product" },
  { "name": "lookup-sold", "method": "GET", "path": "/api/products/lookup/REF-SOLD-0001" },
  { "name": "lookup-unknown", "method": "GET", "path": "/api/products/lookup/NOPE-0001" },
  { "name": "lookup-new-band", "method": "GET", "path": "/api/products/lookup/FN-21K-0001" },
  { "name": "coins-list", "method": "GET", "path": "/api/coins" },
  { "name": "coins-search", "method": "GET", "path": "/api/coins?search=lira" },
  { "name": "coins-active", "method": "GET", "path": "/api/coins?is_active=true" },
  { "name": "coin-unknown", "method": "GET", "path": "/api/coins/no-such-coin" },
  { "name": "coin-create", "method": "POST", "path": "/api/coins", "body": { "name_en": "Half Lira", "name_ar": "نصف ليرة", "karat": "K22", "weight_grams": "4", "markup_per_gram": "1.5", "margin_mode": "USD", "margin_value": "5", "min_stock_qty": 2, "photo_url": null } },
  { "name": "coin-create-taken-code", "method": "POST", "path": "/api/coins", "body": { "code": "REF-COIN-LIRA", "name_en": "Dup", "karat": "K22", "weight_grams": "8", "margin_mode": "USD" } },
  { "name": "coin-update", "method": "PATCH", "path": "/api/coins/ref_coin_lira", "body": { "markup_per_gram": "2", "name_ar": "ليرة" } },
  { "name": "coin-deactivate", "method": "PATCH", "path": "/api/coins/ref_coin_lira", "body": { "is_active": false } },
  { "name": "coin-reactivate", "method": "PATCH", "path": "/api/coins/ref_coin_lira", "body": { "is_active": true } },
  { "name": "coin-price-unknown", "method": "GET", "path": "/api/coins/no-such-coin/price" },
  { "name": "ounces-list", "method": "GET", "path": "/api/ounces" },
  { "name": "ounce-create", "method": "POST", "path": "/api/ounces", "body": { "name_en": "10 g Bar", "name_ar": "", "karat": "K24", "weight_grams": "10", "markup_per_gram": "0", "margin_mode": "PERCENT", "margin_value": "3", "min_stock_qty": null, "photo_url": null } },
  { "name": "ounce-delete", "method": "DELETE", "path": "/api/ounces/ref_oz_bar" },
  { "name": "ounce-after-delete", "method": "GET", "path": "/api/ounces/ref_oz_bar" },
  { "name": "ounce-delete-unknown", "method": "DELETE", "path": "/api/ounces/no-such-bar" },
  { "name": "lots-list", "method": "GET", "path": "/api/lots" },
  { "name": "lots-with-depleted", "method": "GET", "path": "/api/lots?include_depleted=true" },
  { "name": "lots-by-karat", "method": "GET", "path": "/api/lots?karat=K21" },
  { "name": "lots-by-source", "method": "GET", "path": "/api/lots?source=SEED" },
  { "name": "lot-totals", "method": "GET", "path": "/api/lots/totals" },
  { "name": "lot", "method": "GET", "path": "/api/lots/ref_lot_seed" },
  { "name": "lot-unknown", "method": "GET", "path": "/api/lots/no-such-lot" },
  { "name": "lot-create", "method": "POST", "path": "/api/lots", "body": { "karat": "K24", "weight_grams": "50.5", "source": "SEED", "cost_basis_usd": "4000", "notes": "opening bar" } },
  { "name": "lot-update-notes", "method": "PATCH", "path": "/api/lots/ref_lot_seed", "body": { "notes": "counted" } },
  { "name": "lot-update-unknown", "method": "PATCH", "path": "/api/lots/no-such-lot", "body": { "notes": "x" } },
  { "name": "lot-totals-after", "method": "GET", "path": "/api/lots/totals" },
  { "name": "lots-list-final", "method": "GET", "path": "/api/lots" },
  { "name": "upload-not-multipart", "method": "POST", "path": "/api/products/upload-image", "body": {} },
  { "name": "upload-wrong-field", "method": "POST", "path": "/api/products/upload-image", "upload": { "field": "photo", "filename": "ring.png", "contentType": "image/png", "fixture": "png" } },
  { "name": "upload-text", "method": "POST", "path": "/api/products/upload-image", "upload": { "field": "file", "filename": "notes.txt", "contentType": "text/plain", "fixture": "text" } },
  { "name": "upload-too-large", "method": "POST", "path": "/api/products/upload-image", "upload": { "field": "file", "filename": "big.jpg", "contentType": "image/jpeg", "fixture": "jpeg-10mib-plus-1" } },
  { "name": "upload-png", "method": "POST", "path": "/api/products/upload-image", "upload": { "field": "file", "filename": "ring.png", "contentType": "image/png", "fixture": "png" } },

  { "name": "category-create-missing-name", "method": "POST", "path": "/api/categories", "body": {} },
  { "name": "product-create-missing-fields", "method": "POST", "path": "/api/products", "body": {} },
  { "name": "product-create-weight-text", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "karat": "K18", "weight_grams": "abc", "margin_percent": 10, "making_charge": 5 } },
  { "name": "coin-create-bad-karat", "method": "POST", "path": "/api/coins", "body": { "name_en": "X", "karat": "K99", "weight_grams": "4", "margin_mode": "USD" } },
  { "name": "coin-create-bad-mode", "method": "POST", "path": "/api/coins", "body": { "name_en": "X", "karat": "K22", "weight_grams": "4", "margin_mode": "FLAT" } },
  { "name": "coin-create-zero-weight", "method": "POST", "path": "/api/coins", "body": { "name_en": "X", "karat": "K22", "weight_grams": "0", "margin_mode": "USD" } },
  { "name": "coin-create-blank-name", "method": "POST", "path": "/api/coins", "body": { "name_en": "", "karat": "K22", "weight_grams": "4", "margin_mode": "USD" } },
  { "name": "lot-create-bad-karat", "method": "POST", "path": "/api/lots", "body": { "karat": "K99", "weight_grams": "1", "source": "SEED" } },
  { "name": "lot-create-bad-source", "method": "POST", "path": "/api/lots", "body": { "karat": "K21", "weight_grams": "1", "source": "GIFT" } },
  { "name": "lot-create-buyback-source", "method": "POST", "path": "/api/lots", "body": { "karat": "K21", "weight_grams": "1", "source": "BUYBACK" } },
  { "name": "lot-create-zero-weight", "method": "POST", "path": "/api/lots", "body": { "karat": "K21", "weight_grams": "0", "source": "SEED" } },
  { "name": "lot-create-negative-cost", "method": "POST", "path": "/api/lots", "body": { "karat": "K21", "weight_grams": "1", "source": "SEED", "cost_basis_usd": "-1" } },
  { "name": "products-page-size-101", "method": "GET", "path": "/api/products?page_size=101" },
  { "name": "products-page-0", "method": "GET", "path": "/api/products?page=0" },
  { "name": "coins-page-size-201", "method": "GET", "path": "/api/coins?page_size=201" },
  { "name": "categories-bad-bool", "method": "GET", "path": "/api/categories?include_inactive=maybe" },

  { "name": "lookup-ring", "method": "GET", "path": "/api/products/lookup/REF-RING-0001" },
  { "name": "products-search-wildcard", "method": "GET", "path": "/api/products?search=%25" },
  { "name": "products-bad-karat", "method": "GET", "path": "/api/products?karat=K99" },
  { "name": "lots-bad-karat", "method": "GET", "path": "/api/lots?karat=K99" },
  { "name": "lots-bad-source", "method": "GET", "path": "/api/lots?source=GIFT" },
  { "name": "lots-page-size-200", "method": "GET", "path": "/api/lots?page_size=200" },
  { "name": "product-create-bad-karat", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "karat": "K99", "weight_grams": 1, "margin_percent": 10, "making_charge": 5 } },
  { "name": "product-create-negative-weight", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "karat": "K18", "weight_grams": -5, "margin_percent": 10, "making_charge": 5 } },
  { "name": "product-create-four-places", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "karat": "K18", "weight_grams": "1.2345", "margin_percent": 10, "making_charge": 5 } },
  { "name": "product-create-negative-qty", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "karat": "K18", "weight_grams": 1, "margin_percent": 10, "making_charge": 5, "on_hand_qty": -1 } },
  { "name": "product-create-huge-qty", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "karat": "K18", "weight_grams": 1, "margin_percent": 10, "making_charge": 5, "on_hand_qty": 3000000000 } },
  { "name": "product-create-negative-margin", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "karat": "K18", "weight_grams": 1, "margin_percent": -5, "making_charge": 5 } },
  { "name": "product-create-unknown-category", "method": "POST", "path": "/api/products", "body": { "name_en": "X", "category": "Rings", "category_id": "no-such-category", "karat": "K18", "weight_grams": 1, "margin_percent": 10, "making_charge": 5 } },
  { "name": "product-update-quantity", "method": "PATCH", "path": "/api/products/ref_prod_chain", "body": { "on_hand_qty": 99 } },
  { "name": "product-update-null-weight", "method": "PATCH", "path": "/api/products/ref_prod_chain", "body": { "weight_grams": null } },
  { "name": "product-update-bad-karat", "method": "PATCH", "path": "/api/products/ref_prod_chain", "body": { "karat": "K99" } },
  { "name": "product-hard-delete-melted", "method": "DELETE", "path": "/api/products/ref_prod_melted?hard=true" },
  { "name": "category-create-taken-name", "method": "POST", "path": "/api/categories", "body": { "name_en": "Rings", "name_ar": "", "slug": "rings-2" } },
  { "name": "category-update-taken-slug", "method": "PATCH", "path": "/api/categories/ref_cat_chains", "body": { "slug": "rings" } },
  { "name": "category-update-null-name", "method": "PATCH", "path": "/api/categories/ref_cat_chains", "body": { "name_en": null } },
  { "name": "coin-update-negative-weight", "method": "PATCH", "path": "/api/coins/ref_coin_lira", "body": { "weight_grams": "-5" } },
  { "name": "coin-update-negative-min-stock", "method": "PATCH", "path": "/api/coins/ref_coin_lira", "body": { "min_stock_qty": -1 } },
  { "name": "lot-create-four-places", "method": "POST", "path": "/api/lots", "body": { "karat": "K21", "weight_grams": "1.2345", "source": "SEED" } },
  { "name": "upload-svg", "method": "POST", "path": "/api/products/upload-image", "upload": { "field": "file", "filename": "logo.svg", "contentType": "image/svg+xml", "fixture": "svg" } },
  { "name": "upload-html-as-jpeg", "method": "POST", "path": "/api/products/upload-image", "upload": { "field": "file", "filename": "photo.jpg", "contentType": "image/jpeg", "fixture": "html-as-jpeg" } }
]
```

- [ ] **Step 4: Write `catalog.contract.test.ts`**
  - **Set up Node like the reference:**
    1. `createTestDatabase()`, then `seedReferenceUsers(t.db)`, then `seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' })`.
    2. `runSqlFile(t.url, 'tools/ref/seed-catalog.sql')`.
    3. `buildApp` with `testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' })`. R2 stays blank, as in the reference.
  - **Planned differences.** Each names its finding. `step(name)` returns another recorded step's response. `node422` builds `{detail: [{type, loc: ['body', field], msg, input, ctx}]}`, with ctx as `decimalString`/`intField` write it.

    | Step | Why | Node's answer |
    |---|---|---|
    | `category-create-missing-name`, `product-create-missing-fields` | 422 redaction | `nullInputs` |
    | `lot-totals-after` | stable order | the recorded body with `by_karat` sorted K18 < K21 < K22 < K24 |
    | `lookup-ring` | **P1** | the recorded body with `final_price: '855.00'` (Python `'555.00'`) |
    | `products-search-wildcard` | search escapes `%` | 200 `{items: [], total: 0, page: 1, page_size: 20}` |
    | `products-bad-karat`, `lots-bad-karat`, `product-create-bad-karat`, `product-update-bad-karat` | I4; Python 500 | 422 `{detail: "Invalid karat 'K99'"}` |
    | `lots-bad-source` | Python 500 | 422 `{detail: "Invalid source 'GIFT'"}` |
    | `lots-page-size-200` | open point 2; Python 422 | 200, `step('lots-list-final').body` with `page_size: 200` |
    | `product-create-negative-weight` | I4; Python saves | `node422('weight_grams', 'greater_than', 'Input should be greater than 0', -5, {gt: 0})` |
    | `product-create-four-places` | I4; Python saves 1.235 | `decimal_max_places`, `{decimal_places: 3}` |
    | `product-create-negative-qty` | I4; Python saves −1 | `greater_than_equal`, `{ge: 0}` |
    | `product-create-huge-qty` | I4; Python 500 | `less_than_equal`, `{le: 2147483647}` |
    | `product-create-negative-margin` | I4; Python saves | `greater_than_equal`, `{ge: 0}` |
    | `product-create-unknown-category` | Python 500 | 422 `{detail: 'Category not found'}` |
    | `product-update-quantity` | **I2**; Python sets 99 | the recorded 200 with `on_hand_qty: 5` |
    | `product-update-null-weight` | nulls dropped; Python 500 | the same body as Node's `product-update-quantity` |
    | `product-hard-delete-melted` | **I11**; Python deletes | 409 with Python's product text |
    | `category-create-taken-name` | Python 500 | 409 `{detail: 'Category name already exists'}` |
    | `category-update-taken-slug` | Python 500 | 409 `{detail: 'Category slug already exists'}` |
    | `category-update-null-name` | nulls dropped; Python 500 | `step('category-update')` |
    | `coin-update-negative-weight` | I4; Python saves | `greater_than`, `{gt: 0}` |
    | `coin-update-negative-min-stock` | I4; Python saves | `greater_than_equal`, `{ge: 0}` |
    | `lot-create-four-places` | I4; Python saves | `decimal_max_places`, `{decimal_places: 3}` |
    | `upload-svg`, `upload-html-as-jpeg` | **I9**; Python 503 | 400 `{detail: UNSUPPORTED_IMAGE_DETAIL}` |

  - **Tests**, as in phases 02–04:
    - `"every planned difference names a recorded step"`
    - `"Node matches the FastAPI recording for phase 05, apart from the planned fixes"`
- [ ] **Step 5: Record**
  1. `tools/ref/run-ref.sh &`. Start it fresh, because slowapi counts logins in memory.
  2. Wait until `/health` answers.
  3. `psql jewelry_ref -f tools/ref/reset-ref.sql && psql jewelry_ref -f tools/ref/seed-catalog.sql && npm run record -- phase-05`.
  4. Stop uvicorn.
  5. Read `recording.json` and check:
     - `lookup-ring` is `'555.00'` and `lookup-chain` is `'458.30'`.
     - `coin-price` is `'822.00'` with `rate_source: 'override'`, and `ounce-price` is `'3172.51'`.
     - `product-create` holds `FN-21K-0001`, and `product-create-same-karat` holds `FN-21K-0002`.
     - `coin-create` holds `FN-COIN-22K-0001`.
     - `alerts` lists the lira, the bar and the ring, in that order.
     - `upload-png` is 503 and `upload-too-large` is 400.
     - `upload-not-multipart` and `upload-wrong-field` are 422 at `["body", "file"]`.
     - Every A–D step has the status this plan expects.

     If a Pydantic wording or `ctx` differs from Node's helpers, the recording wins. In that case fix the helper and its test, not the recording.
- [ ] **Step 6: Run and commit**
  - Run: `npx vitest run test/contract test/tools && npm run lint && npm run typecheck && npm test`
  - Expected: all pass.
  - `git commit -m "test(contract): phase-05 catalog recording with uploads, replayed with planned differences (P1, I2, I4, I9, I11)"`

### Task 12: Phase 5 close-out — coverage, mutation, metrics

**Files:**
- Create: `reports/phase-05.md` (generated)
- Modify: `reports/equivalent-mutants.json`, and tests in `test/` wherever mutants survive

- [ ] **Step 1: Run coverage and mutation**
  - Run `npm run test:coverage && npm run mutation`. Mutation runs incremental, on this phase's files.
  - Kill every survivor with a sharper test, or list it in `equivalent-mutants.json` with a reason.
  - Likely candidates:
    - the attempt bound in the unit-code retry
    - `padStart`'s width once codes pass 9999
    - log-only branches in `r2.ts`
  - Never lower a target or widen an exclude.
- [ ] **Step 2: Run the metrics gate**
  - Run: `npm run metrics -- phase-05`
  - Expected: exit 0. `src/core` meets 95/90/85, everything else meets 85/80/70, every function has complexity ≤ 10, and there are 0 `tsc`, ESLint or `any` errors.
- [ ] **Step 3: Commit**
  - `git commit -m "chore: phase 05 metrics report"`

**After Task 12, the controller runs:**
1. **Whole-branch review.** Run `superpowers:requesting-code-review` and `ponytail:ponytail-review` on `feat/phase-5-catalog`, plus the frontend `node-backend` commit.
2. **`security-audit`.** Uploads are in scope.
   - **Files:**
     - `src/routes/products/*`, `src/routes/categories/*`, `src/routes/catalog/*`, `src/routes/lots/*`, `src/routes/inventory/*`
     - `src/core/r2.ts`, `image-type.ts`, `item-code.ts`, `pricing.ts`, `pg-error.ts`, `fields.ts`
     - `src/config.ts`, migrations 0006–0007, `tools/ref/s3-stub.ts`
   - **Focus:**
     - the admin check runs before any upload byte is read
     - the size limit holds while streaming, with one file per request
     - the type comes from the bytes; SVG, HTML and polyglots are refused
     - the object key is server-made, and the filename never reaches the key
     - the stored Content-Type comes from the bytes
     - R2 credentials never reach a log, an error or a response, and the 502 says nothing more
     - the photo URL scheme
     - LIKE escaping, and SQL built only from parameters (the sequence names come from a constant map)
     - mass assignment through extra keys (`on_hand_qty`, `status`, `code`, `cost_basis_usd`, `is_used`)
     - authorisation on every route (cashier reads only; lots and alerts admin only)
     - DoS: the page caps and the multipart limits
3. **`zap-scan`** against `http://localhost:8001`, a local app the owner owns.
4. **`playwright-cli` click-through.**
   - **Setup:**
     - On `jewelry_dev`, run `npm run db:migrate && npm run db:seed`.
     - Run `npx tsx tools/ref/s3-stub.ts &`.
     - Start Node with `R2_ACCOUNT_ID=stub R2_ACCESS_KEY_ID=stub R2_SECRET_ACCESS_KEY=stub R2_BUCKET_NAME=photos R2_PUBLIC_URL=http://127.0.0.1:8098/photos R2_ENDPOINT=http://127.0.0.1:8098 npm run dev`.
     - Run the frontend `node-backend` branch on `:3000`.
     - Sign in as admin and set a gold override of 100 on `/admin/gold-price`.
   - **Admin:**
     1. **Categories:**
        - Add "Rings".
        - Add "Rings" again; the 409 text shows.
        - Edit the Arabic name.
        - Toggle it off and on.
        - Hard-delete a category in use; the 409 text shows.
        - Hard-delete an unused category.
     2. **Products → new:**
        - Upload a PNG. Expect the upload to answer 200. The thumbnail stays blank locally, because the CSP only allows the R2 host.
        - Upload an SVG; the error shows.
        - Upload a 12 MB JPEG; "Image too large" shows.
        - Save with stones. The list shows FN-21K-0001.
     3. **Products → edit:** the quantity is read-only with the hint. Change the margin and save; the list shows it.
     4. **Products list:** search, filter by category and karat, page, toggle status, soft-delete, and hard-delete an unused item.
     5. **Coins and ounces tabs:**
        - Add a coin (FN-COIN-22K-0001).
        - Open its price dialog.
        - Toggle it.
        - Edit it with a weight of 0; the 422 shows.
     6. **`/admin/inventory/lots`:** add a SEED lot. The totals update. Edit the notes.
     7. **`/admin/inventory/alerts`:** lists the item at its minimum.
     8. **`/admin/qr-labels`:** the new products and their codes are listed.
   - **Cashier, on `/pos`:**
     1. Type the stone product's code. The till shows the price including the stone value (P1).
     2. Add a coin through the unit dialog; its price shows.
     3. Type a sold item's code; "not found" shows.
   - Take screenshots, and fix anything that looks wrong.
5. **Chain check on the dev database:** `verifyInventoryChain` prints `ok: true` (the one-liner from the Phase 3 plan).
6. **`/graphify . --update`** from the project root.
7. **`superpowers:finishing-a-development-branch`** for `backend-new`. The frontend `node-backend` branch stays unmerged until Phase 14.

---

## Self-review

- **Spec coverage:**
  - **Routes:**
    - categories: Task 4
    - products: Task 5
    - lookup: Task 6
    - upload: Task 7
    - coins and ounces as one module: Task 8
    - lots and alerts: Task 9
    - all recorded and replayed: Task 11
  - **Fixes:**
    - P1: Tasks 2 and 6, including the lookup-equals-checkout test
    - P2 item-code half: Task 3 (sequences, race, 9999) and Task 5 (concurrent creates)
    - I2 edit-form half: Task 5 (backend) and Task 10 (frontend)
    - I4: Tasks 1, 5, 8 and 9
    - I9: Task 7
    - I10: Task 8
    - I11: Task 5 (hard-delete guard and toggle row)
  - **Other findings:**
    - duplicates and races as 409
    - nulls dropped
    - `category_id ''`
    - unknown filters as 422
    - LIKE escaping
    - the lots page-size mismatch (open point 2)
  - **[SCALE]:** each of the six decisions has a task and an EXPLAIN or race test (Tasks 3, 5, 6, 7, 8, 9).
  - **Side effects:** every row in the table is asserted in Tasks 4, 5, 8 and 9.
  - The close-out and post-steps are in Task 12.
- **Python tests ported:**
  - `test_pricing_stone`, `test_unit_pricing`: Task 2
  - `test_hard_delete`: Tasks 4 and 5
  - `test_ledger_category`: Task 4
  - `test_ledger_product`, `test_products_category_filter`, `test_products_stone_api`: Task 5
  - `test_product_lookup_photo`: Task 6
  - `test_r2_upload`: Task 7, recast for bytes-based types
  - `test_product_quantity` (its alert case): Task 9

  Its sale and zakat cases belong to Phases 10 and 7. `test_opening_metal` belongs to Phase 6.
- **Types.** These names are defined once and used with the same spelling everywhere:
  - `ProductPrice`, `UnitPrice`, `KaratMarkups`, `priceProduct`, `priceUnit`
  - `ItemKind`, `nextItemCode`
  - `ImageType`, `ImageStore`, `S3Stub`, `UploadFixture`
  - `UnitKind`, `COIN_KIND`, `OUNCE_KIND`
  - `queryBool`, `readSnapshot`, `pageOffset`, `intField`, `httpUrlField`, `instantField`, `parseKarat`, `parseLotSource`, `parseMarginMode`, `pgError`, `escapeLike`, `LOOKUP_SQL`, `ALERTS_SQL`

  Phase 2–4 names are used as their plans define them.
- **Proportion.** The code blocks are decisions only:
  - the three SQL statements (lookup, hard-delete guard, alerts)
  - `requests.json`

  The seed is given as tables. Everything else is signatures, values and test names.

## Owner decisions (2026-12-01)

The owner chose the recommendations for all six open points ("use recommendations for phase 5"). The tasks above already implement them, so nothing else changes:

1. **Item codes from Postgres sequences** (a failed create may leave a gap in the numbers; order numbers in Phase 10 keep the gap-free counter).
2. **Lots page size capped at 200** in Node, a planned difference, no frontend edit.
3. **Hard delete refused (409)** for a product that a manual adjustment points at, like melt lots (I11).
4. **`PRODUCT_CREATED` records `on_hand_qty`.**
5. **`pg_trgm` extension and the two GIN indexes** for product search.
6. **No product stock change between Phase 5 and Phase 7** is accepted; the edit form shows the hint pointing to adjustments.

## Open points as originally raised

1. **Item codes come from Postgres sequences, not the `gl_entry_sequence` locked counter named in design §9.**
   - Both fix P2.
   - Sequences take no lock, so creates never wait on each other. The cost is that a failed create leaves a gap: FN-18K-0004 may never exist.
   - The locked counter has no gaps, but holds every create of that karat until its transaction commits.
   - **Recommendation:** sequences. Item codes are shelf labels, not fiscal numbers, and order numbers (Phase 10) keep the gap-free counter.
2. **The supplier-purchase screen asks for `/lots?page_size=200`, but Python caps lots at 100.**
   - Today that request is a 422, so the gold-payment lot picker is always empty.
   - **Recommendation:** raise the Node cap to 200, matching coins and ounces. It is a one-number planned difference with no frontend edit. If you decline, Task 9 keeps 100 and the `lots-page-size-200` planned difference is dropped.
3. **Hard-deleting a product a manual adjustment points at.**
   - I11 names melt lots. An adjustment is the same kind of orphaned history.
   - **Recommendation:** refuse it too, with the same 409. It is one `EXISTS` clause.
4. **`PRODUCT_CREATED` records `on_hand_qty`.**
   - Python's payload leaves the opening quantity out, so the tamper-sealed ledger has no record of stock entering through a product create.
   - **Recommendation:** include it. It is one field, and Phase 7's reconcile can use it.
5. **A `pg_trgm` extension for product search.**
   - It makes the search box use an index instead of scanning every product. Neon supports it, and it is a "trusted" extension, so the normal database owner can install it.
   - **Recommendation:** add it. If you would rather not add an extension, drop the two GIN indexes. Plain scans are fine up to roughly 10,000 products.
6. **Between Phase 5 and Phase 7, product stock cannot be changed after creation.**
   - The edit form no longer sends a quantity (I2), and product adjustments arrive in Phase 7.
   - **Recommendation:** accept it. The shop is not live, and the edit form shows the hint pointing to adjustments.
