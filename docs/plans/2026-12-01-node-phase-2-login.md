# Node Rebuild — Phase 2 (Login and Sessions) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve `/api/auth/*` and `/api/auth-audit/*` from Node with the frontend contract intact, built to hold up when the backend runs as several instances, plus the Phase 2 follow-ups from Phase 1.

**Architecture:**
- The code document `docs/plans/2026-12-01-phase-2-code.md` (the "code doc") is the reviewed starting code for every file.
- This plan splits it into reviewable tasks and adds the owner-approved scalability and efficiency changes (marked **[SCALE]**).
- Where this plan and the code doc disagree, this plan wins.

**Tech Stack:** Fastify 5 + TypeScript strict ESM, Drizzle on Postgres 17, Zod 4, `jose`, `@fastify/cookie`, `@fastify/rate-limit`, `pg-connection-string`, native `bcrypt`, Vitest, StrykerJS.

**Spec:** `docs/design.md` (Phase 2 section and §§7–8), `docs/feature-guide.md` (Phase 2), `docs/audit-2026-11-29.md` (A1, A3, A10, D2), `docs/plans/phase-0-1-followups.md` (Phase 2 list), and the code doc above.

## Global Constraints

Everything from the Phase 1 plan's Global Constraints still holds (`docs/plans/2026-11-29-node-phase-0-1-foundation.md`), including:
- `src/` holds code only, `test/` holds tests only, `tools/` holds tooling.
- Owner's order: code → tests → mutation → metrics → review.
- Context7 before using any library. Exact pinned versions.
- Complexity ≤ 10. No explicit `any`.
- Numerics and timestamps stay strings.
- One transaction per request. The `auth_audit_chain_head` row is locked on its own.
- `newId()` for ids.
- Metrics targets: core 95/90/85, rest 85/80/70.

**Contract with the frontend** (read from Python, copied exactly):
- The cookie is `mz_token`: HttpOnly, `Max-Age=JWT_EXPIRES_MINUTES×60` (default 480 minutes), `Path=/`, and `Secure`/`SameSite` taken from config. Logout clears it.
- JWT claims are exactly `sub`, `exp`, `role`, `ver`.
- `POST /api/auth/login` returns `{access_token, token_type:"bearer", user:{id,email,name,role,is_active}}`.
- 401 detail messages are exactly: "Not authenticated", "Invalid token", "User not found or inactive", "Session expired", "Invalid credentials". 403 is "Account disabled". 400 is "Current password is incorrect".
- The lockout 429 detail is "Too many failed login attempts. Try again later." The rate-limit 429 body is `{"error":"Rate limit exceeded: 5 per 1 minute"}`.

**Owner decisions** (2026-12-01):
1. The reference users are `owner@example.com`, `cashier@example.com` and `disabled@example.com`.
2. Change-password and its audit row run in one transaction.
3. The change-password limit is 5 per minute per account.
4. `TRUST_PROXY` is off by default.
5. The README covers `JWT_SECRET`.
6. Pin the current library versions at install time.

**Planned differences from Python** are the list in the code doc's "Where Node differs from Python on purpose" section. They are recorded as planned differences in the contract test, never as silent mismatches.

**[SCALE] Owner instruction:** build for scalability and efficiency, not a copy of the Python code:
- Limits must hold across several instances.
- Hot queries must use indexes.
- No per-request work beyond one primary-key lookup.

## Review Focus

1. **Email case and spaces.** A login with `'  Owner@Example.COM '` finds the same user (A1). Test in Task 6.
2. **Stale tokens.** A token for a deactivated user gets 401 "User not found or inactive". A token whose `ver` is behind gets 401 "Session expired". Test in Task 5.
3. **Concurrent appends.** 20 audit appends running at once all commit, and the chain verifies intact. Test in Task 3.
4. **Limits across instances.** Two app instances share one database. The 6th login from one IP within a minute, split across them, gets 429. Test in Task 4.
5. **Body-less logout.** The frontend sends `Content-Type: application/json` with an empty body. That gets 204 and the cookie is cleared. Test in Task 6.

---

### Task 1: Config, tokens and password check

**Files:**
- Modify: `src/config.ts` (code doc §13), `src/core/password.ts` (§14), `package.json` (§25), `.env.example` (§26), `README.md`
- Create: `src/core/jwt.ts` (§1)
- Test: `test/unit/config.test.ts` (§36), `test/unit/core/jwt.test.ts` (§28), `test/unit/core/password.test.ts` (§29)

**Interfaces:**
- Produces:
  - `type JwtConfig`
  - `Config.jwt`, `Config.trustProxy`
  - `createJwt(c: JwtConfig): Promise<Jwt>`, where `Jwt = { issueToken(u: TokenUser): Promise<string>; verifyToken(t: string): Promise<TokenClaims> }`
  - `InvalidTokenError`
  - `verifyPassword(plain, hash): Promise<boolean>`
  - `DUMMY_PASSWORD_HASH`

- [ ] **Step 1: Install the new dependencies**
  - Install with exact pins (`npm i -E`): `jose`, `@fastify/cookie`, `@fastify/rate-limit`, `pg-connection-string`. Check each one's current release with Context7 first.
  - Then write the code from §§1, 13, 14, 25 and 26.
  - **[SCALE]** Set `UV_THREADPOOL_SIZE=16` in the `dev` and `start` scripts. bcrypt runs on libuv's pool, which has 4 threads by default and would cap logins at about 16 per second per instance. Add one README line explaining this.
  - README: the quick start says to set `JWT_SECRET` (or `JWT_PRIVATE_KEY`), and explains that the server refuses to start without one.
- [ ] **Step 2: Write the tests from §§28, 29, 36**
  - Add to `jwt.test.ts`: `"a token signed with another secret → InvalidTokenError"`, and `"alg none → InvalidTokenError"`.
- [ ] **Step 3: Run the checks**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/unit/config.test.ts test/unit/core/jwt.test.ts test/unit/core/password.test.ts`
  - Expected: all pass.
- [ ] **Step 4: Commit**
  - `git commit -m "feat(auth): JWT issue/verify, password verify with decoy hash, auth config"`

### Task 2: Reference users, migration 0002, IP and time helpers

**Files:**
- Modify: `tools/ref/reset-ref.sql`
- Create:
  - `drizzle/0002_auth_scale.sql` (via `drizzle-kit generate`, plus a custom part if needed)
  - `src/core/client-ip.ts` (§6), `src/core/datetime-out.ts` (§7)
- Modify: `src/db/schema.ts` (the new indexes and table)
- Test:
  - `test/unit/core/client-ip.test.ts` (§30), `test/unit/core/datetime-out.test.ts` (§34)
  - `test/integration/db/auth-scale.test.ts` (new)

**Interfaces:**
- Produces:
  - `canonicalIp(raw)`, `clientIp(req)`
  - `isoformat(pgText)`, `pydanticJson(pgText)`
  - The table `rate_limit_hits(key text, window_start timestamptz, count int, primary key (key, window_start))`, declared `UNLOGGED`

- [ ] **Step 1: Write the code**
  - `reset-ref.sql`: replace the admin row with the three users from code doc "Assumptions" item 1. Keep the bcrypt hash of `Reference-Pass-2026`.
  - **[SCALE]** Migration 0002 adds:
    - an index on `auth_audit_log (claimed_email, occurred_at DESC)`, for the lockout query
    - an index on `auth_audit_log (occurred_at DESC, id DESC)`, for listing newest first
    - an index on `auth_audit_log (user_id)`, for the filter
    - the `rate_limit_hits` table above
  - Put the indexes in `schema.ts` so `npx drizzle-kit generate` reports no changes afterwards. If drizzle cannot express `UNLOGGED`, create the table with a custom migration.
  - Write §§6 and 7.
- [ ] **Step 2: Write the tests**
  - The tests from §§30 and 34.
  - `auth-scale.test.ts`, on a fresh test database:
    - `"lockout and list queries use the new indexes"`: `EXPLAIN (FORMAT JSON)` on the lockout query shape and the list query shape names `auth_audit_log_claimed_email_occurred_at_idx` and the `occurred_at` index. Use whatever index names the migration chose, and assert them exactly.
    - `"rate_limit_hits is unlogged"`: `relpersistence = 'u'` in `pg_class`.
- [ ] **Step 3: Run the checks**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/unit/core/client-ip.test.ts test/unit/core/datetime-out.test.ts test/integration/db`
  - Then `npx drizzle-kit generate` → "No schema changes".
- [ ] **Step 4: Commit**
  - `git commit -m "feat(db): auth indexes and shared rate-limit table; IP and datetime helpers; reference users"`

### Task 3: Shared chain append and the auth audit chain

**Files:**
- Create: `src/core/chain-append.ts` (§3), `src/core/auth-audit.ts` (§2)
- Modify: `src/core/inventory-ledger.ts` (§4), `src/core/chain.ts` (§16)
- Test:
  - `test/unit/core/chain-append.test.ts` (§32), `test/unit/core/chain.test.ts` (§33)
  - `test/integration/core/auth-audit.test.ts` (§40)
  - `test/integration/core/inventory-ledger.test.ts` (must still pass unchanged apart from imports)

**Interfaces:**
- Produces:
  - `appendChainRow(...)`, `nextStamp(now?)`, `type ChainStamp`
  - `AUTH_EVENT`
  - `appendAuthEvent(tx: Tx, e: AuthEvent): Promise<ChainStamp>`
  - `verifyAuthAuditChain(db: Db): Promise<AuthChainReport>`

- [ ] **Step 1: Write the code from §§2, 3, 4, 16**
  - **[SCALE]** `verifyAuthAuditChain` and `verifyInventoryChain` stay one-snapshot reads that load all rows into memory. Add the comment `// shortcut: loads every row into memory; fine to ~1M rows, stream by prev_hash index beyond that` on both.
- [ ] **Step 2: Write the tests from §§32, 33, 40**
  - Add `"20 concurrent appendAuthEvent calls all commit and verify intact"` (Review Focus 3).
- [ ] **Step 3: Run the checks**
  - Run: `npx vitest run test/unit/core/chain-append.test.ts test/unit/core/chain.test.ts test/integration/core`
- [ ] **Step 4: Commit**
  - `git commit -m "feat(audit): shared chain append; auth audit chain with Python's verify shape"`

### Task 4: Lockout and limits shared across instances

**Files:**
- Create: `src/core/login-lockout.ts` (§5), `src/core/rate-limit-store.ts`
- Test:
  - `test/integration/core/login-lockout.test.ts` (§41)
  - `test/integration/core/rate-limit-store.test.ts` (new)

**Interfaces:**
- Consumes: `appendAuthEvent`, `AUTH_EVENT` (Task 3); `rate_limit_hits` (Task 2).
- Produces:
  - `LOCKOUT_THRESHOLD`, `LOCKOUT_DETAIL`
  - `isLocked(db, email, now?)`, `recordFailedLogin(tx, who, now?)`
  - `pgRateLimitStore(db: Db)`, a store object accepted by `@fastify/rate-limit`'s `store` option

- [ ] **Step 1: Write the code**
  - Write §5.
  - **[SCALE]** `isLocked` reads at most the last `LOCKOUT_THRESHOLD + 1` events for that email in the 15-minute window, newest first, with one indexed query, so its cost doesn't grow with history.
  - **[SCALE]** `rate-limit-store.ts` implements `@fastify/rate-limit`'s custom-store contract (check its exact shape with Context7) on `rate_limit_hits`:
    - One statement per hit: `INSERT … ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limit_hits.count + 1 RETURNING count`, where `window_start` is the minute bucket.
    - Return the count and the time left in the window.
    - Old windows are deleted at most once a minute, best effort, as part of a hit.
- [ ] **Step 2: Write the tests**
  - The tests from §41.
  - `rate-limit-store.test.ts`:
    - `"counts hits per key within a window"`
    - `"a new window starts at 1"`
    - `"two stores on the same database share one count"`: two `pgRateLimitStore(db)` instances, 3 hits each, give a count of 6 (Review Focus 4, at store level)
    - `"expired windows are cleaned up"`
- [ ] **Step 3: Run the checks**
  - Run: `npx vitest run test/integration/core/login-lockout.test.ts test/integration/core/rate-limit-store.test.ts`
- [ ] **Step 4: Commit**
  - `git commit -m "feat(auth): indexed lockout; Postgres-backed rate-limit store shared by all instances"`

### Task 5: Session guard and error-body changes

**Files:**
- Create: `src/plugins/auth.ts` (§8)
- Modify: `src/core/http-errors.ts` (§15)
- Test:
  - `test/unit/plugins/auth.test.ts` (§35), `test/unit/core/http-errors.test.ts` (§31)
  - `test/integration/core/http-errors.test.ts` (§42)

**Interfaces:**
- Consumes: `Jwt` (Task 1).
- Produces:
  - `AUTH_COOKIE`, `type User`, `bearerToken(header)`
  - `authHooks(db, jwt): AuthHooks`, with `requireUser` and `requireAdmin` preHandlers
  - `signedIn(req): User`

- [ ] **Step 1: Write the code from §§8, 15**
  - **[SCALE]** The guard does exactly one primary-key lookup per request and selects only the columns it needs.
- [ ] **Step 2: Write the tests from §§31, 35, 42**
  - Add, in the integration test, against a throwaway protected route:
    - `"token of a user deactivated after issue → 401 'User not found or inactive'"`
    - `"token with ver behind token_version → 401 'Session expired'"` (Review Focus 2)
- [ ] **Step 3: Run the checks**
  - Run: `npx vitest run test/unit/plugins test/unit/core/http-errors.test.ts test/integration/core/http-errors.test.ts`
- [ ] **Step 4: Commit**
  - `git commit -m "feat(auth): session guard; redaction at every key, Pydantic messages, password-too-long 422"`

### Task 6: Routes and app wiring

**Files:**
- Create: `src/routes/auth/schemas.ts` (§9), `src/routes/auth/routes.ts` (§10), `src/routes/auth-audit/routes.ts` (§11), `test/helpers/app.ts` (§27)
- Modify: `src/app.ts` (§12)
- Test:
  - `test/integration/routes/auth.test.ts` (§38), `test/integration/routes/auth-audit.test.ts` (§39)
  - `test/integration/app.test.ts` (§43)

**Interfaces:**
- Consumes: everything from Tasks 1–5.
- Produces: `authRoutes`, `authAuditRoutes`, `buildApp({ config })` now wiring cookie, rate-limit (with `pgRateLimitStore`), `trustProxy`, the auth hooks, and the routes under `/api`. Test helpers: `TEST_JWT_SECRET`, `ADMIN`, `testConfig`, `Harness`.

- [ ] **Step 1: Write the code from §§9–12, 27**
  - **[SCALE]** The login rate limit (5 per minute per IP) and the change-password limit (5 per minute per account) both use `pgRateLimitStore`.
  - **[SCALE]** The audit list runs one `count(*)` and one page query, both on the indexes from Task 2.
- [ ] **Step 2: Write the tests from §§38, 39, 43**
  - Add `"login with '  Owner@Example.COM ' signs in the seeded admin"` (Review Focus 1).
  - Add `"logout with content-type json and an empty body → 204 and the cookie cleared"` (Review Focus 5).
  - Add `"two app instances on one database share the login limit"`: build two apps from the same test database, make 3 logins on each from the same `X-Forwarded-For` with `TRUST_PROXY` on, and expect the 6th to get 429 with the exact body (Review Focus 4).
- [ ] **Step 3: Run the checks**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/routes test/integration/app.test.ts`
- [ ] **Step 4: Commit**
  - `git commit -m "feat(auth): /api/auth and /api/auth-audit routes on the shared limiter"`

### Task 7: Recorder with cookies, the Phase 2 recording, and the follow-ups

**Files:**
- Create: `tools/record/contract-types.ts` (§17), `reports/equivalent-mutants.json` (§21), `test/contract/phase-02/requests.json` (§44), `test/contract/phase-02/auth.contract.test.ts` (§45)
- Modify:
  - `tools/record/record.ts` (§18), `test/helpers/contract.ts` (§19), `tools/metrics/report.ts` (§20)
  - `test/helpers/db.ts` (§22), `test/helpers/global-setup.ts` (§23), `tools/seed.ts` (§24)
  - the test files in §§37, 46–52
- Generate: `test/contract/phase-02/recording.json`

**Interfaces:**
- Consumes: `buildApp` (Task 6).
- Produces: `recordPhase(phase, baseUrl?, rootDir?)` with login-first steps and a cookie jar; `replayRecording(app, rec, planned?)`; the checked-in equivalent-mutant list read by the metrics gate.

- [ ] **Step 1: Write the code from §§17–24**
- [ ] **Step 2: Write the tests from §§37, 44–52**
- [ ] **Step 3: Record**
  - `tools/ref/run-ref.sh &`
  - Wait until `/health` answers.
  - `psql jewelry_ref -f tools/ref/reset-ref.sql && npm run record -- phase-02`
  - Stop uvicorn.
  - Then run `npx vitest run test/contract test/tools test/unit/helpers test/integration/helpers test/integration/db`.
  - Expected: all pass. Every difference from the recording is listed as planned, with its reason.
- [ ] **Step 4: Run the full suite and commit**
  - `npm run lint && npm run typecheck && npm test`
  - `git commit -m "feat(tools): cookie-aware recorder, phase-02 recording and replay, metrics equivalent-mutant list, URL guards"`

### Task 8: Phase 2 close-out — mutation and metrics

**Files:**
- Create: `reports/phase-02.md` (generated)
- Modify: tests in `test/` wherever mutants survive; `reports/equivalent-mutants.json`

- [ ] **Step 1: Run coverage and mutation**
  - `npm run test:coverage && npm run mutation`
  - Kill every survivor with a test, or list it in `reports/equivalent-mutants.json` with a reason.
  - Never lower targets or widen excludes.
- [ ] **Step 2: Run the metrics gate**
  - `npm run metrics -- phase-02`
  - Expected: exit 0.
- [ ] **Step 3: Commit**
  - `git commit -m "chore: phase 02 metrics report"`

After Task 8, the controller runs:
- the whole-branch review: `superpowers:requesting-code-review` and `ponytail:ponytail-review`
- `security-audit` on the auth code
- a `zap-scan` of the running Node app on localhost
- a `playwright-cli` click-through of login, `me`, logout and change-password with the real frontend against Node
- `/graphify . --update`
- `superpowers:finishing-a-development-branch`
