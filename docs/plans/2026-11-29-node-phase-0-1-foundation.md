# Node Rebuild — Phase 0 (Reference and Tools) and Phase 1 (Foundation) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the local Python reference server and the `backend-new` Node foundation. When this plan is done, the foundation can do six things:
- Serve `/health`.
- Build its own database from a baseline migration and seed it.
- Return errors in FastAPI's exact shapes.
- Handle money exactly.
- Write and verify a tamper-evident chain.
- Prove its answers match FastAPI's.

Every one of these is measured by the owner's quality pipeline.

**Architecture:**
- A new repo, `backend-new/`, sits next to `jewelry_backend/`: Fastify 5 + TypeScript + Drizzle on a local Postgres 17.
- The Python backend runs untouched on port 8000 against its own database, `jewelry_ref`. Its only job is to be recorded.
- Node runs on port 8001 against `jewelry_dev`. Tests clone a migrated template database for each test file.

**Tech Stack:** Node 26, TypeScript (strict, ESM), Fastify 5, `fastify-type-provider-zod`, Zod, Drizzle ORM + drizzle-kit, `pg`, decimal.js, native `bcrypt`, Vitest + `@vitest/coverage-v8`, StrykerJS (vitest runner + typescript checker), ESLint + typescript-eslint, `tsx` for scripts, Homebrew `postgresql@17`, `uv` (Python 3.12 for the reference).

**Spec:** `jewelry_backend/docs/superpowers/specs/2026-11-29-node-migration-design.md`. It is copied to `backend-new/docs/` in Task 2. Also read the feature guide and the audit in `jewelry_backend/docs/migration/`.

## Global Constraints

**Folders**
- `src/` holds product code only. `test/` holds tests only and mirrors `src/`: `test/unit/core/money.test.ts` tests `src/core/money.ts`.
- Tooling lives in `tools/`, and its tests in `test/tools/`.

**Order of work (the owner's pipeline)**
- Inside every task: write the code first, then the tests, then run them, then commit.
- Mutation tests, metrics and review run once per phase, in Task 10.

**Libraries**
- Fetch the current docs from Context7 before writing code that uses any library. Pin the exact versions you install in `package.json` (no `^`).

**Server**
- Node listens on `PORT`, default `8001`.
- `GET /health` returns `200 {"status":"ok"}` and never touches the database.
- No API docs routes exist: `/docs`, `/redoc` and `/openapi.json` return 404.

**Environment**
- `ENVIRONMENT` counts as non-production only for `development`, `dev`, `local` or `test` (trimmed, case-insensitive). An unset value, an empty one or a typo means production.

**Postgres type handling**
- `numeric` (OID 1700) stays a string.
- `timestamptz` (OID 1184) and `date` (OID 1082) are read as raw strings.
- Never convert money or grams to a JS `number`.

**Database writes**
- Set `updated_at` on every `UPDATE`.
- One transaction per request.
- Lock order:
  1. business rows, sorted by id
  2. `inventory_ledger_chain_head`
  3. `gl_journal_chain_head`
  4. the `gl_entry_sequence` row

  `auth_audit_chain_head` is locked on its own.

**Values**
- **Ids:** 32 lowercase hex characters (a UUID v4 without dashes).
- **Passwords:** native `bcrypt`, cost 12, `$2b$`. Refuse passwords longer than 72 UTF-8 bytes.
- **Decimals:** decimal.js with precision 28. Rounding mode is always passed explicitly. HALF_UP and HALF_EVEN are both used, as the spec says.

**Fingerprint format** (spec §7). Canonical JSON:
- keys sorted by Unicode code point at every level
- no whitespace
- strings escaped as `JSON.stringify` escapes them
- decimals as strings at their column scale
- dates `YYYY-MM-DD`
- datetimes UTC `YYYY-MM-DDTHH:MM:SS.mmmZ`, exactly 3 fractional digits
- `null`; integers only, so any non-integer `number` throws
- row hash = `sha256(canonical({...fields, "__prev": prevHash}))` in lowercase hex
- the first row's prev is `"GENESIS"`
- verify walks the links, never sorts by time, and loads rows in one query

**Error bodies**
- Handled errors: `{"detail": <string|object>}`.
- Validation: `422 {"detail":[{"type","loc","msg","input"}]}`, where `loc` starts with `"body"`, `"query"` or `"path"`.
- Unknown route: `404 {"detail":"Not Found"}`.
- Uncaught error: `500`, `text/plain`, `Internal Server Error`.

**CORS**
- An exact allowlist from `CORS_ORIGINS` (comma-separated), with credentials.
- A preflight from an origin not on the list gets `400` with no `access-control-allow-origin` header.

**Seed**
- The admin comes from `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD`, with the name `Store Owner`.
- There is no hard-coded cashier.

**Metrics targets (CI fails below them)**

| Metric | `src/core/**` | Everything else in `src/` |
|---|---|---|
| Lines | ≥ 95% | ≥ 85% |
| Branches | ≥ 90% | ≥ 80% |
| Mutation score | ≥ 85% | ≥ 70% |
| Complexity per function | ≤ 10 | ≤ 10 |

Errors from `tsc`, ESLint and explicit `any` must all be 0.

**Python stays unchanged.** Nothing in `jewelry_backend/app` or `jewelry_backend/alembic` changes. The frontend is unchanged in these phases.

**Commits:** only in the local `backend-new` repo. Nothing is pushed.

## Review Focus

These are failure modes no task's main tests exercise yet. Each one has its test added to the task that owns it:

1. **Running the seed twice, or on a database that is already seeded.** It must not create a second admin and must not throw (Task 5).
2. **Two writers appending to the inventory chain at the same moment.** Both commit, `row_count` becomes 2, and verify passes (Task 8).
3. **Starting the server with `DATABASE_URL` missing.** It must fail fast, with an error that names the variable (Task 2).
4. **A ledger row changed directly in SQL under the maintenance flag.** Verify must report that row's id (Task 8).
5. **A request body that isn't valid JSON.** It gets a 422 with a `detail` list whose `loc` starts with `"body"`, not a 500 (Task 6).

---

## Phase 0 and Phase 1 tasks

### Task 1: Local Postgres, uv and PDF libraries

**Files:** none. This task installs machine tools.

- [ ] **Step 1: Install the tools**

Run: `brew install postgresql@17 uv pango && brew services start postgresql@17`

Expected: `postgresql@17` is listed as `started` in `brew services list`. `pango` is needed because the Python reference imports WeasyPrint when it starts.

- [ ] **Step 2: Put the Postgres 17 binaries first on `PATH` and create the databases**

Run:
```bash
echo 'export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"' >> ~/.zshrc && export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"
createdb jewelry_ref && createdb jewelry_dev
```

Expected: `psql -lqt | cut -d'|' -f1 | grep -E 'jewelry_(ref|dev)'` lists both databases, and `pg_dump --version` prints 17.x.

### Task 2: `backend-new` repo, toolchain, config, app factory, `/health`, CORS

**Files:**
- Create the repo: `backend-new/` (sibling of `jewelry_backend/`), `git init`.
- Create:
  - `package.json`, `tsconfig.json`, `eslint.config.js`, `vitest.config.ts`
  - `.gitignore` (node_modules, coverage, reports/mutation, .env, .stryker-tmp)
  - `.env.example`, `README.md`
- Create: `src/config.ts`, `src/app.ts`, `src/server.ts`, `src/routes/health.ts`
- Copy into `docs/`:
  - `docs/design.md`: the spec
  - `docs/feature-guide.md`
  - `docs/audit-2026-11-29.md`
  - `docs/plans/2026-11-29-node-phase-0-1-foundation.md`: this plan
  - From here on, every new plan and doc is written straight into `backend-new/docs/`. The old `jewelry_backend/` is deleted in Phase 14.
- Test: `test/unit/config.test.ts`, `test/integration/app.test.ts`

**Interfaces:**
- Produces:
  - `loadConfig(env?: NodeJS.ProcessEnv): Config` in `src/config.ts`, where:
    ```ts
    type Config = {
      port: number; databaseUrl: string; environment: string; isProduction: boolean;
      corsOrigins: string[]; cookieSecure: boolean; cookieSameSite: 'lax' | 'strict' | 'none';
      seedAdmin: { email: string; password: string } | null
    }
    ```
  - `buildApp(opts: { config: Config }): Promise<FastifyInstance>` in `src/app.ts`. It registers CORS, error handling (Task 6 adds it) and the routes.
  - `npm` scripts: `dev` (tsx watch src/server.ts), `start`, `build`, `typecheck`, `lint`, `test`, `test:coverage`, `mutation`, `metrics`, `record`, `db:migrate`, `db:seed`.

- [ ] **Step 1: Write the code**

Initialise the repo, with `"type": "module"`, `"engines": {"node": ">=26"}` and strict `tsconfig` (`noUncheckedIndexedAccess: true`). Then write:

- **`eslint.config.js`:** typescript-eslint recommended, with `complexity: ['error', 10]` and `@typescript-eslint/no-explicit-any: 'error'`.
- **`vitest.config.ts`:**
  - `test.include: ['test/**/*.test.ts']`
  - coverage provider `v8`, `include: ['src/**']`, `exclude: ['src/server.ts','src/db/schema.ts','src/db/relations.ts']`
  - thresholds `{ 'src/core/**': { lines: 95, branches: 90 }, 'src/**': { lines: 85, branches: 80 } }`
  - reporters `['text','json-summary']`
- **`loadConfig`:**
  - Requires `DATABASE_URL` and throws `Error('Missing required environment variable DATABASE_URL')`.
  - `PORT` defaults to 8001.
  - `CORS_ORIGINS` is split on commas, each entry trimmed, empty entries dropped.
  - `COOKIE_SECURE` is `'true'` → true.
  - `COOKIE_SAMESITE` defaults to `lax`.
  - `seedAdmin` is set only when both `SEED_ADMIN_*` variables are present.
- **`buildApp`:** creates Fastify with its built-in pino logger (level from `LOG_LEVEL`, default `info`; `silent` when `ENVIRONMENT=test`). It then registers `@fastify/cors` with the exact allowlist and `credentials: true`, then `GET /health`. A preflight from an unlisted origin answers 400 with no ACAO header (match FastAPI's CORSMiddleware).
- **`server.ts`:** `loadConfig()`, `buildApp`, then `listen({ port, host: '0.0.0.0' })`.

`.env.example`:
```
DATABASE_URL=postgres://localhost/jewelry_dev
ENVIRONMENT=development
CORS_ORIGINS=http://localhost:3000
COOKIE_SECURE=false
COOKIE_SAMESITE=lax
SEED_ADMIN_EMAIL=owner@example.test
SEED_ADMIN_PASSWORD=Reference-Pass-2026
TEST_DATABASE_ADMIN_URL=postgres://localhost/postgres
```

- [ ] **Step 2: Write the tests**

`test/unit/config.test.ts`:
- `"treats only development/dev/local/test as non-production"`: `' Dev '`, `'LOCAL'`, `'test'` and `'development'` give `isProduction === false`. `''`, `'prod'`, `'staging'`, `'devv'` and an unset value give `true`.
- `"refuses to load without DATABASE_URL"`: `expect(() => loadConfig({})).toThrow(/DATABASE_URL/)`. This is Review Focus 3.
- `"parses CORS origins and defaults"`: `CORS_ORIGINS=' http://a , ,http://b'` gives `['http://a','http://b']`. Also: `port === 8001`, `cookieSameSite === 'lax'`, and `seedAdmin === null` when only the email is set.

`test/integration/app.test.ts`, using `app.inject`:
- `"GET /health → 200 {status:'ok'}"`, built with `databaseUrl: 'postgres://invalid:1/none'` to prove it never touches the database.
- `"docs routes are absent"`: `/docs`, `/redoc` and `/openapi.json` all return 404.
- `"CORS allows a listed origin with credentials"`: an OPTIONS preflight from `http://localhost:3000` gives `access-control-allow-origin: http://localhost:3000` and `access-control-allow-credentials: true`.
- `"CORS preflight from an unlisted origin → 400 without allow-origin"`.

- [ ] **Step 3: Run the checks**

Run: `npm run lint && npm run typecheck && npx vitest run test/unit/config.test.ts test/integration/app.test.ts`

Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "chore: backend-new foundation — toolchain, config, /health, CORS"
```

### Task 3: Python reference server and schema baseline dump

**Files:**
- Create: `tools/ref/run-ref.sh`, `tools/ref/reset-ref.sql`, `tools/ref/README.md`
- Create: `drizzle/0000_baseline.sql`. This is the cleaned dump; Task 4 wires it into Drizzle's journal.

- [ ] **Step 1: Write the code**

**Set up the Python environment.** In `jewelry_backend/`, run `uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt`. This is the setup the README documents; no Python files change.

**`tools/ref/run-ref.sh`:**
1. `cd ../jewelry_backend`.
2. Export the reference environment:
   ```
   DATABASE_URL=postgresql+asyncpg://localhost/jewelry_ref
   ENVIRONMENT=development
   JWT_SECRET=reference-only-secret
   CORS_ORIGINS=http://localhost:3000
   COOKIE_SECURE=false
   COOKIE_SAMESITE=lax
   GOLD_API_KEY=
   DISCORD_WEBHOOK_URL=
   SEED_ADMIN_EMAIL=owner@example.test
   SEED_ADMIN_PASSWORD=Reference-Pass-2026
   ```
   Explicit variables override `jewelry_backend/.env`, so Neon is never touched.
3. `.venv/bin/alembic upgrade head`.
4. `exec .venv/bin/uvicorn app.main:app --port 8000`.

**`tools/ref/reset-ref.sql`.** Run it with `psql jewelry_ref -f` while the server is up. It brings the reference database back to the same starting state as Node's seed:
1. `TRUNCATE` every table in `public` except `alembic_version`, `CASCADE`.
2. Insert the three chain heads `(1,'GENESIS',0)`.
3. Insert the settings row `'singleton'` with the model defaults:
   - `store_name 'Fawaz El Namel'`, `address ''`, `phone ''`
   - `default_margin_pct 15`, `default_making_charge 25`
   - `markup_k18/k21/k24 0`
   - `vat_percent 11`, `lbp_exchange_rate 89500`, `max_discount_percent 0`
   - `gold_refresh_minutes 15`, `nisab_grams 85.000`
   - `default_buyback_margin_mode 'USD_PER_GRAM'`, `default_buyback_margin_value 2`, `buyback_rate_drift_pct_max 2`
   - `accounting_auto_post_enabled false`
4. Insert the admin `('ref_admin_0000000000000000000001', 'owner@example.test', 'Store Owner', <bcrypt hash>, 'ADMIN', true, 0)`. Generate the bcrypt hash of `Reference-Pass-2026` once, at cost 12, with `.venv/bin/python -c "import bcrypt;print(bcrypt.hashpw(b'Reference-Pass-2026', bcrypt.gensalt(12)).decode())"`, and paste it in.

**`drizzle/0000_baseline.sql`.** Run `pg_dump --schema-only --no-owner --no-privileges --exclude-table=alembic_version jewelry_ref > drizzle/0000_baseline.sql` after the server has migrated. Then delete the `SELECT pg_catalog.set_config('search_path', '', false);` line, which would break later migrations in the same session, and the `\restrict` meta-commands if any are present.

- [ ] **Step 2: Verify**

Run: `tools/ref/run-ref.sh &`, then `psql jewelry_ref -f tools/ref/reset-ref.sql`, then `curl -s localhost:8000/health`.

Expected:
- `{"status":"ok"}`.
- `grep -c 'CREATE TABLE' drizzle/0000_baseline.sql` prints `45`.
- `grep -c 'CREATE TRIGGER' drizzle/0000_baseline.sql` prints `13`.

- [ ] **Step 3: Commit**

```bash
git add tools/ref drizzle/0000_baseline.sql && git commit -m "chore: Python reference server scripts and schema baseline dump"
```

### Task 4: Database layer — Drizzle baseline, typed client, migrate, test databases

**Files:**
- Create: `drizzle.config.ts`, `drizzle/meta/*` (generated), `src/db/schema.ts` + `src/db/relations.ts` (from `drizzle-kit pull`)
- Create: `src/db/client.ts`, `src/db/migrate.ts`
- Create: `test/helpers/db.ts`, `test/helpers/global-setup.ts`
- Modify: `vitest.config.ts`, to add `globalSetup`
- Test: `test/integration/db/baseline.test.ts`

**Interfaces:**
- Produces:
  - `type Db = NodePgDatabase<typeof schema>`
  - `createDb(url: string): { db: Db; pool: pg.Pool }`, with the type parsers for OIDs 1184 and 1082 registered as raw text
  - `migrateDatabase(url: string): Promise<void>`, which applies `drizzle/` with drizzle-orm's node-postgres migrator
  - Test helpers:
    - `createTestDatabase(): Promise<{ url: string; db: Db; close(): Promise<void> }>`, which runs `CREATE DATABASE jewelry_test_<random> TEMPLATE jewelry_test_template`
    - the global setup drops and recreates `jewelry_test_template` once per run and migrates it
    - both connect through `TEST_DATABASE_ADMIN_URL`

- [ ] **Step 1: Write the code**

1. Run `drizzle-kit pull` against `jewelry_ref`, which writes `src/db/schema.ts` and `src/db/relations.ts`.
2. Run `drizzle-kit generate --custom --name=baseline`. That creates a custom migration with a snapshot of the pulled schema.
3. Replace its empty SQL with the contents of `drizzle/0000_baseline.sql`, keeping the file name Drizzle chose. Remove the duplicate raw dump file.
4. Write `client.ts`, `migrate.ts` and the test helpers to the interfaces above. `npm run db:migrate` migrates `DATABASE_URL`.

- [ ] **Step 2: Write the tests**

`test/integration/db/baseline.test.ts`, on a fresh test database:
- `"baseline creates the 45 tables"`: counting `information_schema.tables` where `table_schema='public'` and excluding Drizzle's own migrations table gives 45.
- `"audit triggers block UPDATE and DELETE on inventory_ledger"`: insert a user and one ledger row with raw SQL. Then `UPDATE inventory_ledger SET event_type='X'` rejects with Postgres error code `P0001`, and so does `DELETE`.
- `"maintenance flag lets an UPDATE through"`: inside a transaction, `SET LOCAL app.ledger_maintenance='on'` followed by the UPDATE succeeds.
- `"numeric comes back as a string with its scale"`: `select 11::numeric(5,2) as v` returns `'11.00'`.
- `"timestamptz and date come back as raw strings"`: `select now()::timestamptz as t, current_date as d` gives a `typeof` of `'string'` for both.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/integration/db`

Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat(db): Drizzle baseline from the Alembic head schema, typed client, test databases"
```

### Task 5: Seed — settings, chain heads, admin

**Files:**
- Create: `src/core/ids.ts`, `src/core/password.ts`, `src/db/seed.ts`, `tools/seed.ts` (CLI: `loadConfig`, `createDb`, `seedDatabase`)
- Test: `test/unit/core/ids.test.ts`, `test/unit/core/password.test.ts`, `test/integration/db/seed.test.ts`

**Interfaces:**
- Produces:
  - `newId(): string`, which returns 32 lowercase hex characters
  - `hashPassword(plain: string): Promise<string>`, cost 12, throwing `PasswordTooLongError` when the password is longer than 72 UTF-8 bytes
  - `class PasswordTooLongError extends Error`
  - `seedDatabase(db: Db, admin: { email: string; password: string }): Promise<{ adminCreated: boolean }>`, idempotent
- Consumes: `Db` and `createTestDatabase` from Task 4.

- [ ] **Step 1: Write the code**

`seedDatabase` runs in one transaction:
1. Insert the three chain heads `(1,'GENESIS',0)`, skipping any that exist.
2. Insert the settings row `'singleton'` with exactly the defaults listed in Task 3 (`reset-ref.sql`), if it is missing.
3. Insert the admin if no user has that email: `name 'Store Owner'`, `role 'ADMIN'`, `is_active true`, `token_version 0`, and a lower-cased, trimmed email (audit A1).

- [ ] **Step 2: Write the tests**

- `ids.test.ts`: `"newId is 32 lowercase hex and unique"`. 1,000 ids all match `/^[0-9a-f]{32}$/`, and the set has 1,000 members.
- `password.test.ts`:
  - `"hash is bcrypt $2b$ cost 12"`: matches `/^\$2b\$12\$/`.
  - `"72-byte limit counts UTF-8 bytes"`: 72 ASCII characters are accepted. `'é'.repeat(37)`, which is 74 bytes, rejects with `PasswordTooLongError`.
- `seed.test.ts`:
  - `"seeds settings defaults, three GENESIS heads and the admin"`:
    - `vat_percent === '11.00'`, `lbp_exchange_rate === '89500.00'`, `nisab_grams === '85.000'`, `default_buyback_margin_mode === 'USD_PER_GRAM'`, `accounting_auto_post_enabled === false`
    - each head has `latest_entry_hash 'GENESIS'` and `row_count 0`
    - the admin email is stored lower-cased when seeded with `' Owner@Example.TEST '`
  - `"running the seed twice changes nothing"`: the second call returns `{ adminCreated: false }`. There is still 1 user, 1 settings row and 3 heads. This is Review Focus 1.
  - `"never creates a cashier"`: `select count(*) from users where role='CASHIER'` is `0`.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/unit/core/ids.test.ts test/unit/core/password.test.ts test/integration/db/seed.test.ts`

Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat(db): idempotent seed — settings, chain heads, admin from env (A1, A2)"
```

### Task 6: FastAPI-style errors

**Files:**
- Create: `src/core/http-errors.ts`
- Modify: `src/app.ts`, to call `registerErrorHandling(app)` and set the Zod validator and serializer compilers
- Test: `test/integration/core/http-errors.test.ts`. The test routes are registered on an app instance inside the test file.

**Interfaces:**
- Produces:
  - `class HttpError extends Error { constructor(status: number, detail: string | Record<string, unknown>) }`
  - `registerErrorHandling(app: FastifyInstance): void`
  - `type ValidationDetail = { type: string; loc: (string | number)[]; msg: string; input: unknown }`

- [ ] **Step 1: Write the code**

The error handler works in this order:
1. `HttpError` → `{detail}` with its status.
2. Fastify or Zod validation errors → 422, with a `detail: ValidationDetail[]` list. Validation contexts map as `body`→`"body"`, `querystring`→`"query"`, `params`→`"path"`.
3. A malformed JSON body → 422 `[{type:'json_invalid', loc:['body'], msg:<parser message>, input:null}]`.
4. Not found → `404 {"detail":"Not Found"}`.
5. Anything else → log it and reply `500` `text/plain` `Internal Server Error`.

- [ ] **Step 2: Write the tests**

- `"HttpError with a string detail"`: a route throws `new HttpError(409, 'Already closed')`, and the response is `409 {detail:'Already closed'}`.
- `"HttpError with an object detail"`: `new HttpError(409, { code: 'STALE_RATE_ACK_REQUIRED', message: 'm' })` gives that exact object as `detail`.
- `"Zod body validation → 422 list"`: a body schema `z.object({ new_password: z.string().min(8) })` is sent `{new_password:'x'}`. The result is 422 with `detail[0].loc` equal to `['body','new_password']`, a string `msg`, and `detail[0].input === 'x'`.
- `"query validation uses loc 'query'"`: `detail[0].loc[0] === 'query'`.
- `"malformed JSON body → 422 with loc ['body']"`: send `'{bad'` with `content-type: application/json`. This is Review Focus 5.
- `"unknown route → 404 {detail:'Not Found'}"`.
- `"uncaught error → 500 text/plain"`: the body is exactly `Internal Server Error`, and `content-type` starts with `text/plain`.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/integration/core/http-errors.test.ts`

Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat(core): FastAPI-compatible error bodies"
```

### Task 7: Money helpers

**Files:**
- Create: `src/core/money.ts`
- Test: `test/unit/core/money.test.ts`

**Interfaces:**
- Produces:
  - `Dec`: a `Decimal.clone({ precision: 28 })` constructor, which every module uses for decimals
  - `roundHalfUp(x: Decimal.Value, places: number): Decimal`
  - `roundHalfEven(x: Decimal.Value, places: number): Decimal`
  - `toScale(x: Decimal.Value, scale: number): string`, a fixed-point string that throws `RangeError` if `x` has more decimals than `scale`. Callers round first.
  - `money(x: Decimal.Value): string`, which rounds HALF_UP to 2 places and never returns `"-0.00"`

- [ ] **Step 1: Write the code** to the interfaces above.

- [ ] **Step 2: Write the tests**

- `"half-up vs half-even"`:
  - `roundHalfUp('2.345',2)` is `2.35`; `roundHalfEven('2.345',2)` is `2.34`
  - `roundHalfEven('12.385',2)` is `12.38`
  - `roundHalfEven(Dec('75.42').mul('0.750'),2)` is `56.56`, and `roundHalfUp` of the same is `56.57`
- `"negative halves"`: `roundHalfUp('-2.345',2)` is `-2.35` (away from zero, like Python's `ROUND_HALF_UP`); `roundHalfEven('-2.345',2)` is `-2.34`.
- `"28 significant digits"`: `Dec(1).div(3).toString()` has exactly 28 digits after `0.`.
- `"toScale keeps trailing zeros and refuses extra digits"`: `toScale('10',3)` is `'10.000'`; `toScale('1.2345',3)` throws `RangeError`.
- `"money never prints -0.00"`: `money('-0.001')` is `'0.00'`; `money('1235.505')` is `'1235.51'`.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/unit/core/money.test.ts`

Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat(core): exact money helpers with explicit rounding modes"
```

### Task 8: Canonical JSON, fingerprints and the inventory chain

**Files:**
- Create: `src/core/canonical.ts`, `src/core/chain.ts`, `src/core/inventory-ledger.ts`
- Create: `test/fixtures/hash-vectors.json`
- Test: `test/unit/core/canonical.test.ts`, `test/unit/core/chain.test.ts`, `test/integration/core/inventory-ledger.test.ts`

**Interfaces:**
- Produces:
  - `type CanonicalValue = null | boolean | string | number | CanonicalValue[] | { [k: string]: CanonicalValue }`
  - `canonicalJson(v: CanonicalValue): string`, which throws `TypeError` on non-integer numbers, `undefined`, `Date`, `Decimal` and other class instances
  - `formatTimestamp(t: Date | string): string`, which returns `YYYY-MM-DDTHH:MM:SS.mmmZ`. It accepts a `Date` or Postgres text such as `2026-11-29 10:00:00.123+00`, and throws `RangeError` if the value has non-zero digits below the millisecond.
  - `GENESIS = 'GENESIS'`
  - `entryHash(fields: Record<string, CanonicalValue>, prevHash: string): string`
  - `type ChainRow = { id: string; prevHash: string; entryHash: string; fields: Record<string, CanonicalValue> }`
  - `type ChainHead = { latestEntryHash: string; rowCount: number }`
  - `type VerifyResult = { ok: true; count: number } | { ok: false; reason: 'hash_mismatch' | 'broken_link' | 'fork' | 'head_mismatch' | 'count_mismatch'; rowId?: string }`
  - `verifyByLinks(rows: ChainRow[], head: ChainHead): VerifyResult` (pure)
  - `appendInventoryEvent(tx: Db, e: { eventType: string; actorUserId: string; refType: string; refId: string; payload: Record<string, CanonicalValue> }): Promise<{ id: string; entryHash: string; occurredAt: string }>`
  - `verifyInventoryChain(db: Db): Promise<VerifyResult>`
- Consumes: `Db`, `newId`, `createTestDatabase`, `seedDatabase`.

- [ ] **Step 1: Write the code**

**Canonical key order.** Sort keys by Unicode code point. JavaScript's default string sort compares UTF-16 code units, which differs for characters outside the Basic Multilingual Plane, so compare `[...a]` against `[...b]` code point by code point.

**`verifyByLinks`:**
1. Build a map from `prevHash` to row. Two rows with the same `prevHash` → `fork`.
2. Start from `GENESIS` and follow the links.
3. Recompute every row's hash. A mismatch → `hash_mismatch` with that `rowId`.
4. A row never reached → `broken_link`.
5. The last hash doesn't equal the head's → `head_mismatch`.
6. The number of rows walked doesn't equal `row_count` → `count_mismatch`.

**`appendInventoryEvent`:**
1. `SELECT … FROM inventory_ledger_chain_head WHERE id=1 FOR UPDATE`.
2. Stamp `occurredAt = formatTimestamp(new Date())` **after** taking the lock.
3. Build `fields = { event_type, actor_user_id, occurred_at, ref_type, ref_id, payload }`.
4. Insert the row.
5. Update the head: `latest_entry_hash`, `row_count + 1`, `updated_at = now()`.

The caller supplies the transaction.

**`verifyInventoryChain`:** load every row and the head in **one** query each, then call `verifyByLinks`.

**`hash-vectors.json`.** Write at least 5 entries of the form `{name, fields, prev, canonical, sha256}`:
- `ascii` (flat fields)
- `nested` (nested objects and arrays, with keys out of order)
- `arabic` (`name_ar: "فواز"` plus an emoji)
- `decimals_and_dates` (`"10.000"`, `"-0.50"`, `"2026-11-29"`, `"2026-11-29T10:00:00.123Z"`)
- `null_and_bool`

Write each `canonical` string **by hand** from the format rules in the Global Constraints. Compute each `sha256` with `printf '%s' '<canonical>' | shasum -a 256`, never with the code under test.

- [ ] **Step 2: Write the tests**

`canonical.test.ts`:
- `"matches every golden vector"`: for each vector, `canonicalJson({...fields, __prev: prev}) === canonical` and `entryHash(fields, prev) === sha256`.
- `"rejects non-integer numbers, undefined, Date and Decimal"`.
- `"formatTimestamp normalises Postgres text"`: `'2026-11-29 10:00:00.123+00'` becomes `'2026-11-29T10:00:00.123Z'`, and `'2026-11-29 12:00:00+02'` becomes `'2026-11-29T10:00:00.000Z'`.
- `"formatTimestamp refuses sub-millisecond digits"`: `'2026-11-29 10:00:00.123456+00'` throws `RangeError`.

`chain.test.ts`, building a 3-row chain in memory with `entryHash`:
- `"intact chain verifies"`: `{ok:true,count:3}`, even when the rows are passed in reverse order. That proves no time sort is involved.
- `"edited payload → hash_mismatch at that row"`.
- `"two rows with the same prev → fork"`.
- `"head hash differs → head_mismatch"`.
- `"row_count differs → count_mismatch"`.

`inventory-ledger.test.ts`, on a seeded test database:
- `"append then verify"`: append 3 events in separate transactions. Verify gives `{ok:true,count:3}`, and the head row has `row_count 3`.
- `"stored occurred_at re-hashes to the same value"`: read the row back as text, normalise it with `formatTimestamp`, recompute the hash, and it equals the stored `entry_hash`.
- `"concurrent appends both commit and the chain verifies"`: two `db.transaction` calls run with `Promise.all`, each appending one event. Then `row_count === 2` and verify gives `ok: true`. This is Review Focus 2.
- `"a row edited under the maintenance flag is reported"`: append 2 events, then run `SET LOCAL app.ledger_maintenance='on'; UPDATE inventory_ledger SET payload='{"x":1}' WHERE id=<first>`. Verify gives `{ok:false, reason:'hash_mismatch', rowId:<first>}`. This is Review Focus 4.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/unit/core/canonical.test.ts test/unit/core/chain.test.ts test/integration/core/inventory-ledger.test.ts`

Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat(core): canonical fingerprints, verify-by-links, inventory chain append (D1, D2)"
```

### Task 9: Contract recorder and replay

**Files:**
- Create: `tools/record/record.ts` (CLI: `npm run record -- phase-01`)
- Create: `test/helpers/contract.ts`
- Create: `test/contract/phase-01/requests.json`, `test/contract/phase-01/recording.json` (generated)
- Test: `test/tools/record.test.ts`, `test/unit/helpers/contract.test.ts`, `test/contract/phase-01/health.contract.test.ts`

**Interfaces:**
- Produces:
  - ```ts
    type ContractRequest = { name: string; method: 'GET'|'POST'|'PATCH'|'PUT'|'DELETE'; path: string; body?: unknown }
    type RecordedStep = { name: string; request: ContractRequest; response: { status: number; contentType: string; body: unknown } }
    type Recording = { phase: string; recordedAt: string; steps: RecordedStep[] }
    ```
  - `recordPhase(phase: string, baseUrl?: string): Promise<Recording>`. The default `baseUrl` is `http://localhost:8000`. It reads `test/contract/<phase>/requests.json`, sends the requests in order, and writes `recording.json`. `body` is the parsed JSON when the content type is JSON, otherwise text. `contentType` is the media type only, without `; charset`.
  - `maskVolatile(v: unknown): unknown`. It replaces the values of keys matching `/^id$|_id$|_at$|hash$|^access_token$/` with `'<masked>'`, recursively.
  - `replayRecording(app: FastifyInstance, rec: Recording): Promise<{ name: string; ok: boolean; diff?: string }[]>`. It runs each request with `app.inject` and compares the status, the media type and `maskVolatile(body)`.
- Login and cookie handling are added in Phase 2's plan. Phase 1 steps are anonymous.

- [ ] **Step 1: Write the code**

Write `record.ts` and `contract.ts` to the interfaces above. `requests.json` for phase 01 is `[{"name":"health","method":"GET","path":"/health"}]`.

- [ ] **Step 2: Write the tests**

`record.test.ts`:
- `"records status, media type and parsed body"`: start a throwaway Fastify server on port 0 inside the test with one JSON route and one text route. Run `recordPhase` against it using a temporary `requests.json`. The recording has the right status, `contentType` without the charset, the parsed JSON body, and the text body as a string.

`contract.test.ts`:
- `"maskVolatile masks id, *_id, *_at, *hash, access_token at any depth and leaves other keys"`: `{id:'a', user:{actor_user_id:'b', created_at:'c', name:'n'}, entry_hash:'h', items:[{id:'x'}]}` becomes `{id:'<masked>', user:{actor_user_id:'<masked>', created_at:'<masked>', name:'n'}, entry_hash:'<masked>', items:[{id:'<masked>'}]}`.

`health.contract.test.ts`:
- `"Node matches the FastAPI recording for phase 01"`: every result from `replayRecording(app, recording)` has `ok === true`.

- [ ] **Step 3: Record and run**

Run:
```bash
tools/ref/run-ref.sh &
psql jewelry_ref -f tools/ref/reset-ref.sql && npm run record -- phase-01
npx vitest run test/tools test/unit/helpers test/contract/phase-01
```

Expected: `recording.json` contains `{"status":200,…,"body":{"status":"ok"}}`, and all tests pass.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "feat(tools): contract recorder against FastAPI and replay helper; phase-01 recording"
```

### Task 10: Quality pipeline — mutation, metrics, CI

**Files:**
- Create: `stryker.config.json`, `tools/metrics/report.ts`, `.github/workflows/ci.yml`
- Test: `test/tools/metrics.test.ts`

**Interfaces:**
- Produces:
  - ```ts
    type FolderMetrics = { lines: number; branches: number; mutationScore: number | null }
    type MetricsInput = {
      phase: string;
      core: FolderMetrics;
      other: FolderMetrics;
      complexity: { file: string; fn: string; value: number }[];
      lintErrors: number;
      typeErrors: number;
      anyCount: number;
      tests: { count: number; durationMs: number };
      survivors: { file: string; line: number; mutator: string }[]
    }
    ```
  - `buildReport(input: MetricsInput): { markdown: string; failures: string[] }` (pure)
  - CLI `npm run metrics -- phase-01`, which gathers the inputs:
    1. reads `coverage/coverage-summary.json`, splitting `src/core/**` from the rest
    2. reads `reports/mutation/mutation.json`, the per-folder mutation score
    3. runs ESLint programmatically with `complexity: ['warn', 1]` to collect every function's complexity, and keeps the top 10
    4. runs `tsc --noEmit` and counts errors
    5. writes `reports/phase-NN.md`
    6. exits 1 when there are `failures`

**`stryker.config.json`:**
- `testRunner: "vitest"`, `checkers: ["typescript"]`
- `mutate: ["src/**/*.ts", "!src/server.ts", "!src/db/schema.ts", "!src/db/relations.ts"]`
- `coverageAnalysis: "perTest"`, `incremental: true`, `incrementalFile: "reports/mutation/stryker-incremental.json"`
- `reporters: ["clear-text", "html", "json"]`, with `jsonReporter.fileName: "reports/mutation/mutation.json"`

**`ci.yml`:**
- A `postgres:17` service with `TEST_DATABASE_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres`.
- Steps:
  1. `npm ci`
  2. `npm run lint`
  3. `npm run typecheck`
  4. `npm run test:coverage`
  5. `npm run mutation`, restoring and saving `reports/mutation/stryker-incremental.json` with `actions/cache`
  6. `npm run metrics -- ci`

- [ ] **Step 1: Write the code** to the interfaces and config above.

- [ ] **Step 2: Write the tests**

`metrics.test.ts`:
- `"passes when every target is met"`: core `{95,90,85}` and other `{85,80,70}`, complexity max 10, zeros elsewhere. The result has `failures` equal to `[]`, and the markdown contains `| src/core | 95` and the phase name.
- `"fails each target independently"`, one failure for each of: core lines 94.9, core branches 89, core mutation 84, other lines 84, other branches 79, other mutation 69, one function at complexity 11, `lintErrors` 1, `typeErrors` 1, `anyCount` 1. Each failure message names the metric and the target.
- `"lists survivors with file:line and mutator"`.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/tools/metrics.test.ts`

Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "chore(quality): Stryker incremental config, metrics report, CI pipeline"
```

### Task 11: Phase 1 close-out — mutation, metrics, review

**Files:**
- Create: `reports/phase-01.md` (generated)
- Modify: tests in `test/`, wherever mutants survive

- [ ] **Step 1: Mutation tests**

Run: `npm run test:coverage && npm run mutation`

Expected: the mutation report is written. For each survivor, either add or sharpen a test in `test/` and re-run, or record it in `reports/phase-01.md` as an equivalent mutant, with one line saying why.

- [ ] **Step 2: Metrics**

Run: `npm run metrics -- phase-01`

Expected: exit 0, and `reports/phase-01.md` shows every target met.

- [ ] **Step 3: Review**

1. Run `superpowers:requesting-code-review` on the whole `backend-new` history. Fix the real issues it finds.
2. Run `security-audit` on `src/config.ts`, `src/core/password.ts`, `src/db/seed.ts`, `src/core/http-errors.ts` and `tools/ref/*`.
3. Run `/graphify . --update` from `/Users/admin/Desktop/nexlor/projects/jewelry`.
4. Start Node with `npm run dev` and the frontend with `BACKEND_API_URL` pointing at `localhost:8001`. With `playwright-cli`, open the login page and confirm it renders. Login itself arrives in Phase 2.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "chore: phase 01 metrics report and review fixes"
```
