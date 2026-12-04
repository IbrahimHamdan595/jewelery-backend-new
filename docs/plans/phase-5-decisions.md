# Phase 5 (catalog): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-01-node-phase-5-catalog.md, "Owner decisions" and "Adjustments"). This file keeps the decisions the controller made on the owner's behalf while building, each with what it costs if wrong, so they outlive the build ledger.

## Decisions during the build

- Pre-flight scan (opus): 84 rows + 12-row task order, 30 findings → preflight.md. Ruling: adopt proposed Rulings 1–30 as written; each dispatch tells the implementer to apply the rulings naming its task — cost if wrong: rework on the named task. Order: NOW T1 → T4 → T7, T9, T10 (on Phase 3's tip); at R-A (rebase onto Phase 4 after its Tasks 2–6 are committed and reviewed) T2 → T3 → T5 → T6 → T8; at R-B (Phase 4 Task 7 done) T11, then T12. R25 resolved: Phase 3 fixed the change-password race in a216998 — rebasing onto it now.
- Task 1: complete (commits 4565571..8e24967, review clean). Minor (deferred → final wave): pgError accepts any 5-char code (plan-mandated; pin the boundary with a test); queryInt (carried from Phase 2) → Infinity past ~308 digits when le unset, no whitespace strip / "1.0" — Phase 5 lists reuse it, check the recording; intField without le accepts huge ints (callers pass INT4_MAX); queryInt test asserts success===false only; optional: hoist readSnapshot into src/db and re-export.
- Task 4: complete (commits 8e24967..fcb39fe, review clean). Minor (deferred → final wave): scratch FK table DDL in a shared DB (fine if per-file DBs); no named mass-assignment test (unknown keys stripped, create hardcodes is_active); slug/name variant tests ("Gold Rings" vs "gold  rings", empty slug for non-ASCII/punctuation names — Python parity); trailing-slash POST doesn't assert nothing written; NUL query test checks status only; casts in categoryChange; race test covers same-slug only. Accepted: the optional R9 hard-delete lock pin is not written (a lock-mode swap would survive mutation).
- Task 7: implementer DONE d68d331 (114 tests + app.test 13; @fastify/multipart 10.1.9, @aws-sdk/client-s3 3.1184.0). Carried to Task 11's register (R24): 413 limits, 400 malformed. Notes: oversize text field truncated, second file part ignored (bounded, not 413); no-boundary test asserts non-500 only.
- Task 7: review (opus + security-audit) → Needs fixes (code secure; tests weak): (I1a) "second file part never read" test never sends a second part (missing CRLF before the boundary) — files:1 unexercised; (I1b) no-boundary test accepts 400/415/422 — Ruling 8 requires 400 'There was an error parsing the body'; spec gap: plan [SCALE] 6 `// shortcut:` comment missing at upload.ts:43. Sent with cheap minors: hasContentTypeParser scoping assertion; auth-before-body tests (no session + oversize → 401, cashier + text → 403); pino redact busboyOptions.headers.cookie/authorization (trace-level header logging); R2_PUBLIC_URL http(s) check at start.
- Controller (Task 11 carry): correct the plan's [SCALE] 6 "at most 10 MiB is ever held" sentence and add Ruling 8's two behaviours (413 limits, 400 malformed) to the phase-05 NOT_IN_THE_RECORDING register (R24).
- Task 9: complete (commits 23ceb63..994c4cc, review clean). Minor (deferred → final wave): no cost over-scale/over-precision/-0 tests in I4 (shared decimalString covers them); NUL test on the `source` query missing (same textField); dead `r.cost ?? '0'`; list id DESC tie-break untested; /alerts unbounded (Python parity).
- Task 10: complete (jewelry_frontend node-backend b903ef4..bede18f, review clean). Minor (deferred): no ?? 0 fallback on the edit quantity display (column NOT NULL); loose getByText('5'); category text-input quirk (pre-existing; ticket only if typed categories are used); the hint points to stock adjustments, which arrive in Phase 7.
- R-A DONE: rebased onto feat/phase-4-gold-rate db79a14 → HEAD 8ef2d72 (4565571→a6a511d, 8e24967→9a8b37b, fcb39fe→b9a5ff7, d68d331→ec2a0ed, 23ceb63→d0c58f6, 994c4cc→8ef2d72). 8 mechanical conflicts in 7 files (karat.ts per R2, inventory-ledger.ts, fields.test.ts, config.ts, config.test.ts, .env.example, app.ts ×2); lockfile and drizzle/ unchanged; 336 tests in 14 files green. Minor (final wave): two http(s) URL checkers in config.ts (Phase 4 httpUrl, Phase 5 isHttpUrl) — dedupe to one; Phase 4 maxChars lacks plural() ("1 characters").
- Task 2: complete (commits 8ef2d72..575f802, review clean, opus: 27 hand-checked cases match Python to the cent, rounding order identical). Minor (deferred → final wave): [worth fixing] pin half-up ties on purityRate (84.30 K18 1 g → 63.23), marginAmount (K24 100 1 g 15% → 14.99 / 114.89) and priceUnit (100, 0.001 g, PERCENT 25 → 0.03 / 0.13); rename the "quantises half up" test (not a tie); report test count 11 vs 12; -0.00 effective rate prints 0.00 (unreachable; Task 8/11 register if anything).
- Task 3: complete (commits 575f802..28710fe, review clean). Minor (deferred → final wave): [worth fixing] nextItemCode tested for 5 of 12 kind/karat combinations (loop all 12, ~3 lines); concurrency test does not prove "never waits" (nextval atomic by definition); category-filtered page sorts (composite index follow-up only if Task 5 shows it matters); trigram helps only ≥3-char terms (note in Task 5); 0007_pg_trgm.sql lacks a "why custom" header comment.
- Task 5: Ruling: bound every free-text field that is btree-indexed (and the product/category names) with maxChars(255) on create and PATCH — category, category_id, name_en, name_ar (products), and categories' name_en / name_ar / slug (Task 4) — 255 code points × 4 bytes < 2704; one shared bounded text field (textField + maxChars) rather than repeated chains; Python has no limit (it 500s too) → register as a planned difference (R24) — cost if wrong: an over-long but valid name is refused with a clear 422. Carried to Task 8: coin/ounce code uses the same bounded field.
- Task 5: fix round 1 implementer DONE feae4dc (183 tests in products + categories + fields; shortTextField = textField.pipe(maxChars(255)) on products name_en/name_ar/category/category_id and categories name_en/name_ar/slug; pins: PATCH mass assignment, strict booleans, exact PATCH I4 bodies, adjustment survives refused hard delete; productChange unexported). Carried to Task 11's register: "255-character limit on names, slug, category and category_id (Python has none and 500s)", pinned by products.test.ts and categories.test.ts. Scoped re-review dispatched.
- Carried to Task 11's register: a code over 100 characters gets Fastify's 414 FST_ERR_MAX_PARAM_LENGTH (raw body, before auth) where Python answers 404 — applies to every :param route (frameworkErrors mapping is a combined-review question). Phase 10 note: the lookup reads the 1 s cached rate, checkout reads uncached — checkout must show the total it charges.
- Carried to Task 11's register: PATCH /nope {karat:'K99'} answers 422 (validation before the 404) where Python answers 404 (plan-mandated, same as products).
- R-B DONE: rebased onto feat/phase-4-gold-rate ec89d12 → HEAD 1f7980c (14 commits replayed, 0 conflicts; fields.ts, followups, README, contract-types.ts merged automatically and checked; 564 tests in 17 files green). Cosmetic: a doc comment between two imports in tools/record/contract-types.ts.
- Task 11: Ruling: seed-catalog.sql gets the same guard as seed-gold.sql (one DO block: only jewelry_ref or jewelry_test_*) despite the plan's "no guard" — test databases are already named jewelry_test_*, so it costs nothing and prevents a real overwrite — cost if wrong: none known.
- Task 11: complete (commits 1f7980c..92a6491, review clean after 1 round). Minor (deferred → final wave): jewelry_guardcheck_<pid> is not covered by sweepStaleDatabases (leaks only if the process dies between CREATE and DROP); the I1 pin does not assert nothing written (trivially true for an unknown id).
- Task 12 whole-branch review (opus) → ready after fixes; 0 Critical. Important: parseInstant accepted instants Postgres cannot store or print back (year 0 → 22008 500; 9999-12-31T23:59:59-01:00 commits then GET /api/lots 500s forever; also /api/auth-audit since/until). Confirmed with tsx. Ponytail: isHttpUrl duplicates httpUrl; queryDatetime duplicates instantField; categories schemas re-implement keep(); stale shortcut comment; 7 dead exports. Deferred minors triaged: FIX NOW = half-up tie pins (Task 2), import above doc comment (R-B), URL checkers (R-A); everything else LEAVE with reasons (unreachable 404s → equivalent mutants at Task 12: products/routes.ts, unit-types.ts:139, categories/routes.ts:57, lots/routes.ts:121).
- Ruling (fix wave item 1): bound instants to [0001-01-02Z, 9999-12-31Z) so Postgres prints a 4-digit AD year in any ±14 h zone; register as a planned difference pinned by lots.test.ts — cost if wrong: an admin typing a date in year 1 or 9999 gets a 422.
- Fix wave: re-review clean (all 8 addressed, no new breakage; commits 92a6491..fdb64c8). Controller ran pricing + fields test files and tsc: see below. Low (LEAVE): with both R2 URLs bad, the error now names R2_PUBLIC_URL first; contract-types.ts doc comment now detached (cosmetic).
- R-C DONE: rebased onto main 9378c2a → HEAD 61692cd (17 commits; 2 conflicts, both the fields.test.ts import line, union; main changed no src after ec89d12; tsc + lint clean; full npm test 78 files / 1453 tests green; drizzle-kit generate: no changes). Seven main equivalent-mutant keys may be off until re-keyed.
- CI on main fails since Phase 2 at metrics -- ci (19 surviving mutants not in equivalent-mutants.json after Phase 4; local timeouts under load counted as kills; a few env differences UTC/container). Owner decision 2026-12-03: fix CI on main right after Phase 5 merges (one pass: kill or document CI's survivors for Phases 2–5, then push and watch the run). Task 12 agent told to re-run Timeout mutants with a larger timeout under TZ=UTC.
- Task 12: DONE db3688f (metrics gate exit 0: src/core 99.9/98.1/97.8, rest 100/96.5/95.4; 1461 tests in 78 files; 40 equivalents added with reasons, 6 re-keyed; Timeout→Survived re-run under TZ=UTC with --timeoutMS 60000 --timeoutFactor 4 for Phase 5 files; r2.ts:21 killed by a new test; http-errors.ts:82/:128 documented). Concerns: non-Phase-5 Timeouts not re-run (main CI fix covers them); unit-types.ts:96 infinite loop and app.ts:132 remain Timeout kills; Stryker child SIGABRT ×4 (restarted).
- Live checks dispatched (sonnet): ZAP baseline incl. Phase 3 authenticated routes with tokens substituted into a temp plan; playwright click-through per plan step 4 (throwaway jewelry_p5check, dev mode, frontend :3105, feed stub, S3 stub); chain check.
- Live checks DONE (no code changed): ZAP 0 High/Medium/Low, 1 Info (noise); 44 requests carried real cookies, 35 authenticated 2xx incl. Phase 3's me/settings GET+PATCH/staff GET+POST/auth-audit verify, 8 cashier 403s as expected; click-through all pass (categories, products new/edit/list with uploads, coins, lots, alerts, QR, Adjust disabled on MELTED, cashier POS P1 stone price ); verifyInventoryChain ok (50 rows). Found (frontend, pre-existing): products list Live Price omits stone value and karat markup → fix dispatched on jewelry_frontend node-backend.

## Pre-flight rulings (adopted)

1. Ruling: **[Adjustment 1; Tasks 2, 3, 5, 6, 8, 11] Two rebase points, not "after Phase 4 Tasks 2–3".**
   - **R-A:** rebase onto Phase 4 once its Tasks 2–6 are committed and reviewed. That brings `karat.ts`, `gold-rate.ts`, 0005 and 0006, `maxChars`, `rates` in `app.ts`, `cashierCookie` and `/api/gold-price/override`.
   - **R-B:** Phase 4 Task 7, before Task 11. Phase 5's recording starts only after Phase 4's recording is done.
   - Before R-A, a test that needs a cashier builds the session inline (`addUser` + `login` + `sessionOf`) and adds no `cashierCookie` to `test/helpers/app.ts`.

   — `maxChars`, `rates`, `cashierCookie` and the override route land in Phase 4 Task 6, and 0006 lands in Phase 4 Task 5. Generating after Phase 4 Task 3 would number Phase 5's migrations 0006–0007, colliding with `0006_gold_poller_state` and contradicting Adjustment 2's 0007–0008. — Cost if wrong: NEEDS_CONTEXT stops on Tasks 5, 6 and 8, plus a second migration regeneration.
2. Ruling: **[Task 1; rebase R-A] Task 1 creates `src/core/karat.ts` itself.**
   - Its first line is exactly Phase 4's: `export type Karat = (typeof karatEnum.enumValues)[number];`.
   - It adds `KARATS` (`karatEnum.enumValues`), `KARAT_LABEL` and `parseKarat`.
   - At R-A, resolve the add/add conflict by taking Phase 4's file (with `KARAT_PURITY`) and appending Phase 5's three exports.

   — The file does not exist on d7f17b4, and Tasks 3 and 9 need the helpers. Creating it locally lets Tasks 1 and 9 run now. — Cost if wrong: one ~15-line conflict at the rebase. The alternative is to move the karat helpers to Task 2 and hold Task 9 until R-A.
3. Ruling: **[Tasks 1, 5] `httpUrlField` and its `fields.test.ts` cases move to Task 5 Step 1.** They are built on Phase 4's `maxChars(2048)` after R-A. Task 1 defines no `maxChars`. — Only Tasks 5 and 8 use `httpUrlField`, and both run after R-A. A second `maxChars` would duplicate Phase 4's and conflict in `fields.ts`. — Cost if wrong: a duplicate definition, or Task 1 stopping with NEEDS_CONTEXT.
4. Ruling: **[Tasks 5, 8] `httpUrlField` refuses control characters before `new URL`.**
   - Any character below U+0020, or U+007F, and any leading or trailing whitespace → 422 `value_error`, in `textField`'s wording.
   - Store the input exactly as sent.
   - Tests: a NUL inside, `'\u0000https://…'`, a leading space, and a tab inside each → 422, with nothing written. Do this for product `photos[].url` and unit `photo_url`.

   — Node 26's `URL` accepts `'https://a.test/a\0b'` (as `%00`), strips leading C0 characters and spaces, and drops tabs (checked). The value that passed is not the value stored, and a NUL in the varchar `photo_url` is a 22021 500. — Cost if wrong: a 500, and URLs with control characters reaching the frontend's `<img src>`.
5. Ruling: **[Task 1 (fields.ts); Tasks 8, 11] `minChars` pluralises with the module's `plural()`.** n = 1 says "String should have at least 1 character". Add unit cases for n = 1 and n = 8. — Pydantic's wording, and the recorded D step `coin-create-blank-name`, which would be red with "1 characters". Phase 3 avoided it only by giving `store_name` its own refine. — Cost if wrong: one red replay step.
6. Ruling: **[Task 11] Add `noContentType` (why: `NO_CT`, as in phase-03) to the five 204 steps.** They are `category-delete-soft`, `category-hard-delete`, `product-delete-soft`, `product-hard-delete` and `ounce-delete`. Drop any entry the recording shows without a content type (the recording wins). — Starlette labels an empty 204 `application/json`. Phases 02 and 03 needed the same entries, and the plan's table has none. — Cost if wrong: five red steps.
7. Ruling: **[Tasks 8, 9; any decimal with a default] Decimal defaults use `.prefault('0')`, not `.default('0')`.**
   - With `.prefault`, `decimalString` scales the value (`'0.0000'`, `'0.00'`).
   - Ledger payloads and diffs read the `RETURNING` row.

   — Zod 4.6.7's `.default()` returns the value without running the transform (checked). `LOT_CREATED.cost_basis_usd` and the unit payloads would carry `'0'` where design §7 says column scale. — Cost if wrong: unscaled decimals in hashed ledger rows.
8. Ruling: **[Task 7] Bound the multipart request and map parse errors.**
   - Register multipart with `limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 10, fieldSize: 1024, parts: 11 }`.
   - The limit errors keep their 413 (the existing client-error pass-through).
   - A malformed or truncated multipart body → 400 `There was an error parsing the body` (FastAPI's text), never a 500.
   - Tests: "11 text fields before the file → 413, no PUT" and "a truncated body → 400, no PUT".
   - Correct [SCALE] 6's "at most 10 MiB" sentence, and add both behaviours to R24's register.

   — Context7: `bodyLimit` is not applied to multipart, and fields default to 1 MiB each with up to 1000 parts, so about 1 GB of fields can be buffered before the file part. `fileSize` and `files` alone bound only the file. — Cost if wrong: security-audit flags an (admin-authenticated) memory DoS, and dropped uploads log 500s.
9. Ruling: **[Tasks 4, 5, 8, 9; refines Adjustment 4] Two lock modes.**
   - Edits lock `.for('no key update')`: category, product and unit PATCH, and lot notes.
   - Hard deletes (categories, products) lock `.for('update')`, the mode their own DELETE needs, before the guard and the ledger append.
   - Status toggles and soft deletes stay single `UPDATE` statements.
   - Optional pin: hold an uncommitted `order_items` insert for the product in a test transaction, fire the hard delete, commit, then expect 409.

   — Taking NO KEY UPDATE and then deleting means upgrading the lock after the ledger head is held. A concurrent FK insert that holds KEY SHARE and waits for the head closes a cycle: 40P01, a 500. FOR UPDATE blocks the KEY SHARE before the head is taken. — Cost if wrong: a latent deadlock on a rare admin path, or PATCHes needlessly blocking checkouts.
10. Ruling: **[Task 6] `LOOKUP_SQL` aliases every column in camelCase.** For example `p.weight_grams AS "weightGrams"`, `p.stone_value_usd AS "stoneValueUsd"`, `COALESCE(s.markup_k18, 0) AS "markupK18"`. It runs as a bound statement, and the route maps to `ProductLookupOut` explicitly. — `priceProduct(row, rate, row)` needs `PricedProduct` and `KaratMarkups` keys. The SQL as written returns snake_case, so `tsc` fails, or a cast prices with `undefined`. — Cost if wrong: a type error found at once, or a cast that hides wrong keys.
11. Ruling: **[Tasks 3, 6] Drop the redundant index and make the EXPLAIN tests deterministic.**
   - `catalog_scale` also drops the redundant `ix_products_code`; `products_code_key` serves every equality lookup (Phase 2's 0003 precedent). The lookup EXPLAIN then has one index to name.
   - In `catalog-scale.test.ts`, run the `ORDER BY created_at DESC, id DESC` assertion first. Then `SET LOCAL enable_indexscan = off` and `enable_indexonlyscan = off` for the ILIKE and `category_id` assertions, so only bitmap paths compete with the disabled sequential scan.

   — Two identical btree indexes on `code` leave the pick to the planner's tie-break. On a near-empty table, a full btree index scan with a filter can beat the GIN bitmap scan when only seqscan is disabled. — Cost if wrong: flaky EXPLAIN tests, and an extra index maintained on every product insert.
12. Ruling: **[Tasks 6, 8] Change rates in tests only in ways the cache sees.**
   - Use one harness per file.
   - After the first price read, change rates only through `POST`/`DELETE /api/gold-price/override`; both invalidate the cache.
   - Insert live rows with `seedRate` only before the first read, or follow the insert with a `DELETE /override`.
   - Run the 503 cases on their own harness, or first, before any rate exists.
   - No sleeps.

   — The 1 s cache is per app and not exposed. "Each test seeds its rate first" therefore serves the previous test's rate within the second. — Cost if wrong: tests whose results depend on order and timing.
13. Ruling: **[Tasks 4, 5, 8] Pin each PATCH route's column map.** Add "every writable key reaches its own column": PATCH all keys with distinct values, then check the response and the Drizzle row. — Phase 3's M3 again: `tsc` catches a missing map entry, not a swapped one. — Cost if wrong: a swapped column ships.
14. Ruling: **[Tasks 5, 6, 8, 9] Make these tests able to fail.**
   - Set `category_id`, `min_stock_qty` and `stone_value_usd` before "null clears…".
   - Set `photo_url` and `min_stock_qty` before the unit "null clears…".
   - Set `notes` before the lot "null clears".
   - "K22 takes no markup" first sets `markup_k18/21/24` to distinct non-zero values.

   — The helpers' defaults are null and the seeded markups are 0, so the plan's versions pass even when null is ignored or K22 picks up a markup. — Cost if wrong: tests that pin nothing.
15. Ruling: **[Tasks 5, 8] Soft deletes of products, coins and ounces set `updated_at = now()` in the same UPDATE.** The tests check that it moves, and that the second (no-op) delete leaves it unchanged. — Python's `onupdate` moves it, and the plan's own status toggle sets it. — Cost if wrong: a stale `updated_at`, and a parity gap the review files.
16. Ruling: **[Tasks 4, 5] Keep the 23503 → 409 backstop on hard deletes, and pin it.**
   - The test creates a scratch table with an FK to `products(id)` (and one to `categories(id)`), references the row, and hard-deletes it. Expect 409, nothing deleted, no ledger row.
   - Extend the `// shortcut: unindexed EXISTS…` comment to the `gold_lots` clause.

   — With FOR UPDATE and the EXISTS guard, the branch is unreachable with today's FKs: an untested line and a mutation survivor. Its value is a future FK the guard misses. — Cost if wrong: an uncovered branch at Task 12, or dead code.
17. Ruling: **[Task 1] `pageOffset(page, size)` keeps Phase 2's clamp.** It returns `Math.min((page − 1) * size, Number.MAX_SAFE_INTEGER)`, and `listAuthAudit` now uses `pageOffset` and `readSnapshot`. — `queryInt` accepts any integer string, and without the clamp `page=1e20` overflows OFFSET (a 500) in four lists. Two copies of the snapshot options would drift. — Cost if wrong: a 500 on huge page numbers.
18. Ruling: **[Tasks 1, 5, 8] `escapeLike` lives in `src/routes/query.ts` (Task 1), with a unit test.** Products and units both import it from there. — Otherwise Task 8 imports from `routes/products`. — Cost if wrong: a cross-route import flagged in review.
19. Ruling: **[Task 2] Export only `priceProduct`, `priceUnit`, `karatMarkup` and the types.** `productPrice` and `unitPrice` stay unexported, and the ported tests call `priceProduct` and `priceUnit` with literal rows. — Near-identical names for one calculation invite Phase 10 to call the inner one, which defeats P1's single entry point. — Cost if wrong: a later caller re-derives a price.
20. Ruling: **[Task 7] Make `sniffImage` table-driven.** Use one table of `{mime, ext, checks: [offset, bytes][]}` and one matcher. — Written as an if-chain, every `&&` counts toward ESLint complexity, which passes 10. — Cost if wrong: rework at Task 12.
21. Ruling: **[Tasks 7, 11] Task 7 creates `tools/record/upload-fixtures.ts` and `multipartBody(u)` in `tools/record/contract-types.ts`.** Its own tests use them. Task 11 only teaches `record.ts` and `replayRecording` to send them. — Task 7's tests need multipart bodies three tasks before Task 11. — Cost if wrong: two multipart builders.
22. Ruling: **[Task 7] No `testConfig` edit; R2 is parsed in `parseR2(env)`.**
   - Drop the `test/helpers/app.ts` change: `loadConfig(env)` reads only the env that `testConfig` passes, so R2 is already null.
   - Parse R2 in its own `parseR2(env)`, called from `loadConfig`.

   — The edit does nothing and conflicts with Phase 4's `testConfig` edit at R-A. `loadConfig` is near the complexity cap. — Cost if wrong: a pointless rebase conflict, or a metrics failure.
23. Ruling: **[Task 8] Pin the 3-attempt bound.** Add "hand-picked FN-COIN-22K-0001…0003 → an auto create answers 409 after 3 attempts", next to the planned "0001 taken → 0002". List it in R24's register: Python's max+1 skips any number of taken codes. — The bound is named as a likely mutant in Task 12, and no test pins it. — Cost if wrong: a survivor and an undocumented difference.
24. Ruling: **[Task 11] Phase-05 gets a `NOT_IN_THE_RECORDING` register, each entry pinned by a file that exists:**

    | Difference | Pinned by |
    |---|---|
    | Strict integers and booleans; photo keys dropped; photo and unit `photo_url` must be http(s) (Python takes any string); `on_hand_qty` ignored on PATCH; `category_id ''` → null; unknown `category_id` 422 | `test/integration/routes/products.test.ts`, `unit-types.test.ts` |
    | A NUL in ids, queries and text → 422; `/api/<root>/` → 404 | each route test (R29) |
    | P2: distinct concurrent codes, 9999 → 10000, a rollback leaves a gap | `test/integration/core/item-code.test.ts` |
    | An auto unit code skips a taken one, up to 3 attempts | `unit-types.test.ts` |
    | I11: the toggle writes a row; an adjustment reference blocks a hard delete | `products.test.ts` |
    | A double soft delete or a no-op writes nothing; an omitted slug comes from the name; a duplicate name is 409; create races are 409 | `categories.test.ts`, `products.test.ts` |
    | I9: type and extension from the bytes; 10 MiB checked while streaming; the 502 text; multipart limits and malformed bodies (R8) | `product-upload.test.ts`, `test/integration/core/r2.test.ts` |
    | R2 half configured fails the start | `test/unit/config.test.ts` |
    | P1 lookup equals checkout; no rate → 503 | `product-lookup.test.ts`, `unit-types.test.ts` |
    | Stable alert and `by_karat` order; `acquired_at` text rules (Pydantic words an impossible day as "day value is outside expected range", Node as "invalid datetime") | `inventory-alerts.test.ts`, `lots.test.ts` |

    — Adjustment 6 requires the register, and Task 11 specifies only `planned`. — Cost if wrong: Phase 2's F16 review finding returns.
25. Ruling: **[Setup, all tasks] Treat the one known red test as pre-existing.** It is `change-password-limit.test.ts` "in-flight guesses after the 5th failure…", red at d7f17b4 (Phase 3 Task 8 BLOCKED, owned by Phase 3).
   - Implementers do not touch `src/routes/auth`.
   - The Setup's "expected green" excludes that test.
   - The fix arrives with the rebase onto `main` after Phase 3 merges.

   — Phase 3's task-8 report shows it failing 3 of 3 at this base. — Cost if wrong: a task spent on Phase 3's race, or false red reports.
26. Ruling: **[Phase 4 controller; Phase 5 after R-A] Phase 4 fixes `migrate.test.ts`.** Tell Phase 4's controller to change `test/integration/db/migrate.test.ts:17` from 46 to 47 in its Task 5, next to `baseline.test.ts`. Phase 5 does not patch it. — Phase 4's plan updates only `baseline.test.ts`, so the table count in `migrate.test.ts` goes red when `gold_poller_state` lands. — Cost if wrong: a red test after R-A blamed on Phase 5.
27. Ruling: **[Task 12; Phase 14 follow-ups] Click-through on a throwaway database, and a Phase 14 note on the sequences.**
   - Run the click-through on a throwaway local database with the environment passed explicitly (Phase 3 precedent), not `jewelry_dev`.
   - Add to `docs/plans/phase-0-1-followups.md` under Phase 14: "an import that brings FN- coded items must `setval` each `item_code_*` sequence past the highest code of its prefix".

   — The sequences start at 1, and products have no retry, so an existing FN-21K-0001 makes the first create a 23505 500 (units give 409 after 3 tries). Neon is emptied before launch (design §14), but launch data may be imported (design open point 4). — Cost if wrong: a 500 in the click-through or at launch.
28. Ruling: **[Tasks 1, 3] Run lines name files, not directories.**
   - Task 1: `test/unit/core/{fields,karat,field-diff,pg-error}.test.ts`, `test/unit/routes/query.test.ts`, `auth-audit.test.ts`.
   - Task 3: `item-code.test.ts`, `catalog-scale.test.ts`, `migrate.test.ts`.

   — Adjustment 9 allows only single files while another phase's mutation run owns the CPU. — Cost if wrong: CPU contention with the running mutation campaign.
29. Ruling: **[Tasks 4, 5, 6, 7, 8, 9] Each task names its trailing-slash and NUL tests.**
   - Trailing slash: `GET` and `POST` on `/api/{categories,products,coins,ounces,lots}/` → 404.
   - NUL: a NUL in `:id` (`:code` for the lookup), in one query string, and in one body text field → 422 `value_error`, nothing written.

   — Adjustments 3 and 5 state the rule, but no task's test list names a case. This is Phase 3's I1 and F24 again. — Cost if wrong: a route that answers 500 on a NUL, or serves the slash form.
30. Ruling: **[Task 11] One way to load a seed file.** In the same commit that edits phase-04's contract test for `node422`, load `seed-gold.sql` through `runSqlFile` as well. — Phase 4 uses `db.execute(sql.raw())`, which limits the file to one statement; two loaders for the same job get flagged. — Cost if wrong: duplication noted in review.

---
Skills and tools used: no skill loaded (a read-only scan). Read and Bash (git, grep, sed, cat) over the plan, both worktrees, the Phase 3 SDD folder, the Python reference (no `.env` read) and the frontend; two `node` probes (WHATWG URL; Zod `.default` vs `.prefault`, run from a scratch file that was deleted); Context7 for `@fastify/multipart` limits and `toBuffer`.
Not checked: no test suite, `tsc` or drizzle-kit was run (CPU owned by the mutation campaign). The S3 SDK options (`throwOnRequestTimeout`, checksum settings) and Fastify's 415 path were not verified against Context7. Python's exact 422 wording for an impossible `acquired_at` day is from memory of pydantic-core, not from a recording. Postgres's tie-break between two identical indexes (R11) is reasoned, not observed.
