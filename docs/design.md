# Design: rebuilding the backend in Node.js

Date: 2026-11-29. Status: approved by the owner on 2026-11-29.

Companion documents:
- [Feature guide](feature-guide.md): what each feature does today.
- [Audit](audit-2026-11-29.md): the bugs found, each with an ID such as `P1` or `G4`.

---

## 1. Intent

The owner wants the shop's backend rewritten in Node.js, with the Next.js frontend kept. Three conditions apply:

1. Build in small phases, one at a time.
2. Understand each feature before it is rebuilt.
3. Fix the existing bugs instead of copying them.

The system is **not in production yet**. There is no live shop and no real data to protect, only a dev/test database. So this is a clean rebuild, not a live handover. The owner has not said why they want Node.

## 2. Goals, non-goals, anti-goals

**Goals**
- A Node backend that serves every route the frontend uses, with the same request and response shapes, so the frontend works unchanged. The only exceptions are the few planned fixes that need a frontend edit.
- Every audit finding is fixed with a test, or written down as a decision not to fix.
- Each phase ends with working, tested routes and the screens that use them clicked through locally.
- The last phase sets up production: Render, the Neon database (emptied by the owner first) and Vercel. After that the old `jewelry_backend` folder is deleted.

**Non-goals**
- Redesigning the frontend, the database or the API.
- New features. For example, there is still no K22 markup setting unless the owner asks for one.
- Moving data out of the Python dev database. Node starts from an empty database with seed data.
- Unifying the two rounding rules (P10). Node keeps each place's current rule so its results can be compared with Python's. Unifying is a separate decision for later.

**Anti-goals.** These would make the rebuild a failure even if every route answered:
- A route that returns a different shape or amount from Python's without that being a planned, tested fix. The frontend would break in ways nobody notices.
- A fingerprint (hash) format that can change by accident. That would make every old row look tampered with.
- Money or grams handled as JavaScript floating-point numbers anywhere.

## 3. Constraints

- **The frontend contract.** The frontend relies on:
  - the `mz_token` HttpOnly cookie
  - JWT claims `sub`, `exp`, `role` and `ver`, checked by `src/middleware.ts` with jose (RS256 or HS256)
  - error bodies shaped like `{"detail": …}`: a string; an object for the stale-rate 409; or a list `[{type, loc, msg, input}]` for validation 422s
  - snake_case JSON
  - decimals as strings at the column's scale on most routes. The exact format differs per route, so we record what Python really returns and do not trust `types/api.ts`.
- **The frontend calls `/api/*`, which Next forwards to `BACKEND_API_URL`.** Its default is `http://localhost:8001/api`, so Node listens on port 8001 locally and the frontend needs no change.
- **Load:** one shop, a few tills, one server process.
- **Local machine:** Node 26 is installed. Docker and Postgres are not. Postgres is installed with Homebrew in Phase 0.

## 4. Approaches considered

| | Approach | What it trades off | Decision |
|---|---|---|---|
| A | **Gradual handover.** Node in front of FastAPI, sharing one database, one route at a time. | Keeps a live shop running, but Node must copy Python's hashes, locks and counters byte for byte. It also needs a proxy, a kill switch and staging. | Chosen first, then **dropped** once we learned the system isn't live: all of its costs remain and its main benefit is gone |
| B | **Build everything, then switch.** No phases. | Simple, but no phase-by-phase learning and nothing usable until the end | Rejected |
| C | **Redesign while moving.** New API and new schema. | Means rewriting the frontend too | Rejected |
| D | **Clean rebuild, phase by phase.** Node owns its own database and schema. Python is only a reference: before each phase, record what FastAPI returns, and Node must return the same apart from planned fixes. | No shared-database rules and every fix goes straight into Node. The cost: during the rebuild, only the features already rebuilt work end to end. | **Chosen by the owner** |

## 5. How it fits together

```
During the rebuild (all local):

  Next.js frontend :3000 ──/api/*──► Node (Fastify) :8001 ──► local Postgres: jewelry_dev
                                                           (tests use throwaway copies)

  FastAPI :8000 ──► local Postgres: jewelry_ref   (reference only: used to record the
                                                   responses Node must match)

At the end (Phase 14):

  Vercel (Next.js) ──► Render (Node, Docker) ──► Neon (the existing database, emptied
                                                   by the owner, then built by Node's
                                                   migrations and seed)
```

**The Node repo.** A new git repo, `backend-new/`, sits next to `jewelry_backend/` and `jewelry_frontend/`.

Product code and tests live in separate top-level folders, as the owner asked. `src/` contains no test files, and `test/` contains no product code.

```
backend-new/
  src/                      product code only
    app.ts                  builds the Fastify server
    server.ts               starts it listening
    config.ts               settings read from environment variables
    core/                   shared logic: money, fingerprints and chains, the
                            accounting engine, pricing, inventory
    routes/<area>/          one folder per feature area: each route, its Zod
                            schemas and its handler
    db/schema.ts            the database schema
    db/seed.ts              the seed script
  drizzle/                  migrations (0000 is the baseline)
  test/                     tests only, mirroring src/
    unit/                   pure logic, no database
                            (test/unit/core/money.test.ts tests src/core/money.ts)
    integration/            routes and core logic against real Postgres,
                            including the race tests
    contract/<phase>/       recorded FastAPI requests and responses, plus the
                            tests that replay them against Node
    fixtures/               the seed data and hash-vectors.json
    helpers/                the test database, the app factory, masking
  reports/                  the metrics report for each phase
                            (reports/phase-05.md)
```

**Database ownership.** Node owns its schema from day one.
- **Baseline:** a `pg_dump --schema-only` of a database that Alembic migrated to head, committed as migration `0000`. That keeps the enums, triggers, the `audit_block_mutation()` function and the partial unique indexes exactly as they are today.
- **`schema.ts`:** comes from `drizzle-kit pull`.
- **Changes after that** are ordinary Drizzle migrations: `drizzle-kit generate` followed by `migrate`.
- **Seed data:** what Alembic used to insert lives in a Node seed script. That covers the settings row, the three chain heads (`GENESIS`), the chart of accounts, the tax codes, and the first admin, whose email and password come from environment variables. There is no hard-coded cashier (A2).

## 6. Technology

These are my picks. The owner has not objected. Exact versions are fixed at planning time, after checking current docs with Context7.

| Need | Choice | Why |
|---|---|---|
| Language and runtime | TypeScript on Node 26 | Types catch money and enum mistakes. Node 26 is what is installed. |
| HTTP server | Fastify 5, plus `@fastify/cookie`, `@fastify/cors`, `@fastify/multipart` and `@fastify/rate-limit` | Fast and schema-first. The upload size limit is enforced while the file is still streaming. |
| Validation | Zod via `fastify-type-provider-zod` | One schema gives both types and validation. A custom error handler turns Zod errors into FastAPI's 422 list. |
| Database | Drizzle ORM on `pg`, local Postgres 17 from Homebrew | Typed SQL with plain migrations |
| Money and grams | `decimal.js`, precision 28 | Matches Python's `Decimal`. The rounding mode is set explicitly at every rounding point, copying Python's rule for that place. |
| Tokens | `jose` | The frontend already uses it, and it supports RS256 and HS256 |
| Passwords | `bcrypt`, the native module, cost 12 | Runs off the main thread. `bcryptjs` would block the tills. |
| Gold-rate job | `setInterval` in the single process | One job doesn't need a scheduler library |
| File storage | `@aws-sdk/client-s3` pointed at Cloudflare R2 | Same storage as today |
| Excel and CSV | `exceljs` and `csv-parse` | Replace openpyxl and Python's csv module |
| PDF | Headless Chromium via `playwright-core`, using the existing HTML templates with Noto Naskh Arabic installed | Handles Arabic letter-joining and right-to-left text, which pdfkit and pdfmake don't |
| Tests | Vitest on real Postgres | The frontend already uses Vitest. Real Postgres is needed for triggers, locks, enums and rounding. |
| Coverage | `@vitest/coverage-v8` | Built into Vitest. It enforces the minimum targets in section 8. |
| Mutation testing | StrykerJS (`@stryker-mutator/core`, `@stryker-mutator/vitest-runner`, `@stryker-mutator/typescript-checker`) | The standard mutation tester for TypeScript. It runs the existing Vitest tests and has an incremental mode, so it only re-checks what changed. |
| Lint and complexity | ESLint with `typescript-eslint`, including the `complexity` and `no-explicit-any` rules, and `tsc --noEmit` | Supplies the complexity and type metrics without another tool |

**Database rules in Node**
- `pg` returns `numeric` as a string. Keep it that way, and never turn money into a JS number.
- Read `timestamptz` and `date` as raw strings (parsers for OIDs 1184 and 1082).
- Set `updated_at` on every update, because the database has no trigger for it.
- Lock rows with `SELECT … FOR UPDATE` in one fixed order:
  1. business rows, sorted by id
  2. the inventory ledger head
  3. the accounting journal head
  4. the `gl_entry_sequence` row

  The login audit head is locked on its own.
- One transaction per request.

## 7. Fingerprints (the tamper-evident chains)

Node no longer has to copy Python's text format, so it uses one simple format of its own. It is written down here and pinned by a test file, so it can never drift by accident. *(My call.)*

- **Canonical text.** JSON with:
  - keys sorted by code point at every level
  - no whitespace
  - strings escaped as `JSON.stringify` escapes them
  - decimals as strings at their column's scale (`"10.000"`, `"89500.00"`)
  - dates as `YYYY-MM-DD`
  - datetimes as UTC ISO 8601 with exactly 3 fractional digits and `Z` (`2026-11-29T10:00:00.123Z`)
  - `null` for missing values
  - integers allowed; any non-integer JS number is an error
- **Row hash.** `sha256` of the canonical text of the row's fields plus `"__prev": <previous hash>`. The first row's previous hash is `"GENESIS"`.
- **Time.** `occurred_at` is stamped by Node with millisecond precision after it takes the chain-head lock, and stored as written. When read back, the database text is normalised to the same 3-digit form before hashing.
- **Verify by links, not by time (D2).** Start at `GENESIS` and follow each row's hash to the row that names it as its previous hash. Then compare the end of the chain with the head row. All rows are loaded in one query, never one query per row (G6).
- **Golden vectors (D1).** `test/fixtures/hash-vectors.json` holds inputs with Arabic text, decimals, dates and nested objects, together with their expected hashes. Changing the format breaks this test on purpose.
- **Clean payloads.** Ledger payloads are real JSON values. Python's stringified diffs, like `"None"`, `"True"` and `"Karat.K22"`, are not copied. *(My call. `GET /ledger` responses differ from Python's here as a planned change.)*

## 8. How each phase is built

Every phase starts the same way.

**Before any code**
1. **Explain.** Walk the owner through that phase's section of the feature guide, and confirm its fixes and any decisions it needs. Use the project graph (`graphify-out/`, built with `/graphify`) to trace how the Python feature connects to the rest of the system.
2. **Plan.** Use `superpowers:writing-plans` to write a plan for this phase only.
3. **Record.** Run the recorder script (built in Phase 0) against the local FastAPI for this phase's routes. It seeds fixed data, sends a fixed list of requests, and saves each request and response as JSON in `test/contract/<phase>/`.

Then comes the owner's pipeline, in this order: **code → unit tests → mutation tests → metrics → review**.

4. **Code.** Write the phase's code in `src/`.
   - Fetch the docs from Context7 before any code uses a library.
   - Each audit fix for this phase goes in here, marked by its finding ID in the commit message.
5. **Unit tests.** Write the tests in `test/`.
   - **Unit tests** (`test/unit/`) cover the pure logic: every branch of money, pricing, posting and validation code.
   - **Integration tests** (`test/integration/`) cover each route against real Postgres, including the race tests.
   - **Contract tests** (`test/contract/`) replay the recordings against Node, with generated ids and timestamps masked out.
   - Each audit fix gets a test that pins the corrected behaviour. Its recording is updated on purpose, with a note naming the finding ID.
6. **Mutation tests.** Run StrykerJS on the files this phase added or changed (incremental mode).
   - Each surviving mutant gets a new or sharper test.
   - Or it is written down in the phase report as an equivalent mutant: a change that doesn't alter behaviour, with the reason.
7. **Metrics.** Write `reports/phase-NN.md`, covering:
   - coverage per folder
   - mutation score
   - the most complex functions
   - lint and type-check results
   - test count and runtime

   CI fails a phase that misses any of these targets *(my call)*:

   | Metric | `src/core/` (money, accounting, pricing, chains) | `src/routes/` and the rest |
   |---|---|---|
   | Line coverage | ≥ 95% | ≥ 85% |
   | Branch coverage | ≥ 90% | ≥ 80% |
   | Mutation score | ≥ 85% | ≥ 70% |
   | Cyclomatic complexity per function | ≤ 10 | ≤ 10 |
   | `tsc` errors, ESLint errors, explicit `any` | 0 | 0 |

8. **Review.**
   - `superpowers:requesting-code-review` on the phase's changes.
   - `security-audit` on every phase that touches logins, money, uploads, user input or SQL, which is nearly all of them.
   - Then a click-through: run the frontend against Node on port 8001 and use `playwright-cli` to walk every screen the phase's routes serve, including the ones that write. Take screenshots and fix anything that looks wrong. Routes with no screen are covered by their integration tests.
9. **Done when:**
   - the pipeline is green and the metrics meet their targets
   - the chain checks pass on the dev database
   - the owner has seen the screens working
   - `/graphify . --update` has been run, so the project graph includes the new Node code

## 9. Phases

Phases follow the order of the feature guide. Each one depends only on the phases before it.

### Phase 0 — Reference and tools

- Install Postgres 17 with Homebrew.
- Run the Python backend locally against `jewelry_ref`, migrated by Alembic to head.
- Write the recorder script: seed data, a request list per phase, and JSON output.
- Produce the schema baseline (`pg_dump --schema-only`).
- Nothing in Python changes.

### Phase 1 — Node foundation

Builds:
- the repo, config from environment variables, logging (pino), `GET /health` (no database, `{"status":"ok"}`), and production hiding of the API docs, all matching `tests/test_api_surface.py`
- the baseline migration, `schema.ts`, and the seed script
- FastAPI-style error bodies
- money helpers
- the fingerprint and chain module, with its golden vectors
- the Vitest harness in `test/`, where each test file gets a fresh database copied from a migrated template
- the quality pipeline: coverage thresholds, the StrykerJS config (incremental mode, aimed at `src/`), ESLint with the complexity rule, and a script that writes `reports/phase-NN.md`
- GitHub Actions CI with a Postgres service, running lint, type check, tests with coverage, and mutation tests on the changed files

### Phase 2 — Login and sessions

Routes:
- `/auth/login`, `/auth/me`, `/auth/logout`, `/auth/change-password`
- `/auth-audit`, `/auth-audit/verify`

Kept from today:
- cookie flags
- JWT signed with RS256 when a private key is set, otherwise HS256
- the dummy hash for unknown emails, so timing doesn't reveal which accounts exist
- 5 logins per minute per IP
- the 10-failure lockout

Fixes: A1 (lower-cased emails), A3, A10.

### Phase 3 — Staff and settings

Routes: `/staff` (6 routes) and `/settings` (2 routes).

Fixes:
- **A1:** the add-cashier email box in the frontend becomes `type="email"`.
- **A2:** password of at least 8 characters.
- **A5:** limits that match the columns, and unknown keys are dropped because the frontend sends back the whole form.
- **A9:** the unused refresh-minutes field is removed.

### Phase 4 — Gold rate

Routes: `/gold-price`, `/history`, `/refresh`, `/override` (set and clear).

Also moved: the poller with its Discord alerts, and the stale-rate guard, built as shared code for sales and buybacks.

Fixes: A6, A7, A8.

### Phase 5 — Catalog

Routes:
- categories
- products, including lookup, status toggle and photo upload
- coins and ounces, as one shared catalog module (I10)
- lots
- stock alerts

Fixes:
- **P1:** the lookup price includes the stone value.
- **I2, edit-form half:** no quantity in product edits, with the frontend form changed to match.
- **I4.**
- **I9:** only known image types; the extension comes from the type; the 10 MB limit is checked while streaming.
- **I11.**
- **P2, item-code half:** codes come from the locked counter.

### Phase 6 — Accounting core

Routes:
- accounts and chart-of-accounts seed
- periods, close readiness, year close
- journal entries and reversal
- trial balance, general ledger, verify
- opening balances
- tax codes

Also built: the posting functions later phases call (sale, item refund, buyback, melt, adjustment, supplier purchase and payment), checked against Python's history-replay oracle `tests/gl_replay_oracle.py`.

Fixes:
- **G3**
- **G4:** lock first, then check, then 409.
- **G6**
- **G9:** journal dates, and the day part of every number, use the **Beirut day**, as the owner decided.
- **G10**
- Negative and `-0.00` amounts are refused.

Excel output for the trial balance waits until Phase 13.

### Phase 7 — Stock movements and zakat

Routes:
- the inventory ledger list and verify
- adjustments
- stock-take (9 routes)
- the two reconcile reports
- zakat

Fixes:
- **I2, adjustment half:** a product adjustment changes the quantity, like coins.
- **I1:** a race test, two consumers on one lot.
- **I5**
- **I6**
- **I7:** the zakat fingerprint uses the canonical format, so read and write always agree.

### Phase 8 — Melt, polish and buybacks

Fixes: I3 (quantity on melt) and I8.

Kept: the 2% rate-drift check and the stale-rate guard.

### Phase 9 — Customers who owe the shop (AR)

All routes except the two PDFs, which come in Phase 14.

Fixes: S1 (the shared allocation check), S3 (AR side), S8 (AR side).

AR comes before the tills because a credit sale creates an AR invoice.

### Phase 10 — Point of sale

Routes: checkout, list, detail, receipt, CSV export, void, item refund.

Dropped: the whole-order refund (P4).

Fixes:
- **P2:** order numbers come from the locked counter.
- **P3**
- **P5** *(my call)*: a credit sale can be voided only while no payment has been applied to its invoice. The void also sets the invoice to VOID. Item refunds on credit sales are refused with a 409. The till never offers credit sales, so this only affects direct API calls.
- **P6:** the receipt carries its status and refunded quantities. The frontend receipt page shows a VOID or REFUNDED banner.

Race tests:
- two tills checking out at once
- the same product appearing twice in one cart

### Phase 11 — Suppliers and money the shop owes (AP)

Fixes:
- **G2:** posting rule from the owner's accountant, decision 1 below.
- **S3, S8:** AP side.
- **S9**
- **S11:** one lock order, and `INSERT … ON CONFLICT` for balance rows.

### Phase 12 — Expenses, bank and VAT return

All routes except the bill PDF.

Fixes:
- **S2**
- **S4:** plus a partial unique index and a new unmatch route.
- **S6:** decision 2 below.
- **S7**
- **S10**
- **G5**
- **G8**

### Phase 13 — Reports, dashboard and Excel

Routes: income statement, balance sheet, cash flow, account statement, KPIs, the dashboard, and every Excel export.

Fixes: G7, P8, P9. The dashboard's comparison file (`tests/dashboard_oracle.py`) is updated on purpose.

### Phase 14 — PDFs, production setup, retiring Python

**PDFs.** Rendered by headless Chromium from the same HTML, outside the request thread (P7). This covers:
- the AR statement and invoice
- the bill
- the financial statements

**Production setup** *(owner runs it, from written step-by-step notes; my call, since there's no production access today)*:
- a Render web service running the Node Docker image, with Chromium and Noto Naskh Arabic installed
- the existing Neon database: the owner empties it first, then Node's `db:migrate` and `db:seed` build it from scratch. Alembic must never run on it again.
- `BACKEND_API_URL` on Vercel pointing at Render
- the frontend's `node-backend` branch merged
- `zap-scan` against the deployed app
- a `playwright-cli` walk-through
- a PDF request in flight when a deploy lands answers 503 (the renderer closes on `preClose`, before the drain), and the client retries

**Removing the old backend.**
- **When:** only once every phase has been recorded and Node is live, because until then the old backend is the reference that recordings are taken from.
- **Before deleting:** confirm that the design, the feature guide, the audit and every plan are already in `backend-new/docs/`.
- **Then:**
  1. The owner confirms the deletion.
  2. Delete the `jewelry_backend/` folder.
  3. Drop the local `jewelry_ref` database.
  4. Re-run `/graphify .` so the project map no longer shows the Python code.

## 10. Testing

- **Where tests live.** All tests are in `test/`, split into `unit/`, `integration/` and `contract/`. None sit inside `src/`.
- **Contract recordings** (section 8). These prove Node answers the way FastAPI did, apart from the planned fixes.
- **Mutation testing** (section 8, step 6). This checks that the tests would actually catch a wrong `>` or a missing rounding step, not just that they run the code.
- **Pure-logic tests.** Python tests that need no database move to Vitest one-for-one:
  - `test_audit_chain`, rewritten for the new format
  - `test_gl_validate`, `test_money`, `test_daterange`, `test_field_diff`
  - the pricing, zakat and receipt tests
  - `test_gold_guard`
- **Comparison oracles.** The GL replay, dashboard and AP aging oracles are each run on the same seed in both apps, and the outputs are compared.
- **Race tests on real Postgres.** These were never possible on SQLite:
  - two checkouts at once
  - two payments drawing on the same lot
  - a double-clicked year close and opening balances
  - two appends to the same chain at once
- **Golden fingerprint vectors** (section 7).

## 11. Decisions that are the owner's

All the owner's decisions are made:
- **Approach:** clean rebuild (D).
- **G9:** journal dates and the dates in numbers use the Beirut day.
- **Staging:** none. Everything stays local until Phase 14.
- **G2, mixed cash-and-gold supplier purchases** (Phase 11): use the default rule. Debit METAL_INVENTORY with each item's karat and grams, keeping the stone share. Split the credit between the cash paid now and the amount still owed to the supplier (AP).
- **S6, bank reconciliation** (Phase 12): it cannot be completed while any difference remains.
- **Folders:** product code in `src/`, tests in a separate `test/` (section 5).
- **Build order inside each phase:** code → unit tests → mutation tests → metrics → review (section 8).
- **Graphify:** run `/graphify` before the work starts, and update the graph after each phase.
- **Folders and the end state:**
  - The new backend lives in `backend-new/`, next to `jewelry_frontend/`.
  - The frontend is connected to it.
  - The old `jewelry_backend/` is deleted at the end (Phase 14).
  - The owner empties the Neon database before Node's first deploy.

## 11a. Assumptions the owner can correct

1. **The shop opens only after Phase 14, on Node.** If it has to open earlier, data would be written by Python with Python's fingerprint format. The plan would then need to put the selling path first, or add a data-move phase.
2. **Hosting is one long-running Node process on Render**, like today's backend. The gold-rate job, the in-memory login limiter and the Chromium PDFs all rely on this. Serverless hosting, such as Vercel functions, would change Phases 1, 4 and 14.
3. **Frontend edits stay on a `node-backend` branch** of `jewelry_frontend` until Phase 14. That covers A1, I2, A9 and P6. The branch merges only when Node goes live, so the deployed site never mixes old and new.
4. **Launch data, decided before Phase 14.** How opening stock, supplier debts and cash reach the fresh production database is settled before Phase 14: through the existing screens plus the opening-balances route, or through a one-off import. Nothing in Phases 0–13 depends on it.

## 12. Left to the builder

- Exact package versions, checked with Context7.
- How recordings mask ids and timestamps.
- The exact Zod-to-422 mapping, as long as it matches the recorded FastAPI bodies.
- Folder layout inside `src/routes`.
- The per-test database strategy, as long as triggers and locks are real.
- Any column or index change a fix needs, done as a Drizzle migration in that fix's phase.
