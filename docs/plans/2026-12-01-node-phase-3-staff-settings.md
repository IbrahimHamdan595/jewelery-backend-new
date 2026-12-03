# Node Rebuild: Phase 3 (Staff and Settings) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve `/api/staff` (6 routes) and `/api/settings` (2 routes) from Node with Python's shapes and messages. The phase also fixes A1, A2, A5 and A9, and adds the shared strict decimal-string schema that every money, percent and grams input uses from now on.

**Architecture:**
- Two route folders, `src/routes/staff/` and `src/routes/settings/`, follow the pattern Phase 2 set in `src/routes/auth/`:
  - a Zod body schema
  - `preValidation` auth hooks
  - one transaction per write
  - house lock order: business row, then the inventory ledger head
- Small shared pieces go in `src/core/`:
  - `fields.ts`: the decimal, email and minimum-length schemas
  - `field-diff.ts`: Python's `field_diff`
  - `settings.ts`: the settings read path
  - `auto-post.ts`: the readiness check for switching auto-posting on
- Python's answers are recorded as the phase-03 contract and replayed. Every planned difference names its finding.
- Choices made for scalability and efficiency, rather than copied from Python, are marked **[SCALE]**.

**Tech Stack:** Fastify 5.12.8, TypeScript strict ESM, Zod 4.6.7, Drizzle 0.45.4 on Postgres 17, decimal.js 10.6.0, native bcrypt 6.0.0, Vitest, StrykerJS. **No new dependencies.**

**Spec:**
- `backend-new/docs/design.md`: §9 Phase 3, §§5–8, §11 and §11a.
- `backend-new/docs/feature-guide.md`: Phase 3.
- `backend-new/docs/audit-2026-11-29.md`: A1, A2, A5, A9, and A4/D2 for the chain checks.
- `backend-new/docs/plans/phase-0-1-followups.md`: the "Phase 3" item.
- Phase 2: `backend-new/docs/plans/2026-12-01-node-phase-2-login.md` and its code document `2026-12-01-phase-2-code.md`, for the interfaces.
- Python reference (read-only):
  - `jewelry_backend/app/api/staff.py`, `app/api/settings.py`, `app/schemas/settings.py`
  - `app/core/ledger.py` (`field_diff`), `app/core/security.py` (`revoke_sessions`), `app/core/login_lockout.py` (`record_unlock`)
  - `app/core/coa_seed.py` (`unusable_system_accounts`, `describe_unusable_accounts`, `SYSTEM_ACCOUNTS`)
- Frontend: `jewelry_frontend/src/app/admin/settings/page.tsx`.

**Prerequisite:** Phase 2 is merged into `main` of `backend-new`. Every Phase 2 name used below lands with Phase 2. This plan treats those names as given:
- `authHooks`, `AuthHooks`, `requireUser`, `requireAdmin`, `signedIn`, `User`
- `appendAuthEvent`, `AUTH_EVENT`, `appendChainRow`
- `recordFailedLogin`, `isLocked`
- `hashPassword`, `PasswordTooLongError`, `createJwt`
- `HttpError`, `pydanticParams`, `toPydantic`, `clientIp`, `pydanticJson`
- the `test/helpers/app.ts` harness (`harness`, `addUser`, `login`, `sessionOf`, `ADMIN`, `testConfig`, `freshIp`, `auditRows`)
- the cookie-aware `recordPhase` and `replayRecording(app, rec, planned)`

---

## Adjustments after Phase 2's fix wave (owner said "Start", 2026-12-02)

These override the tasks below where they differ.

1. **Migration number.** Phase 2 used `0003` (`0003_drop_redundant_claimed_email_index`). Phase 3's A1 constraint is generated as `0004_users_email_lower` (drizzle-kit numbers it; the name stays `users_email_lower`).
2. **Task 1 moves Phase 2's current field rules, not the originals.** `src/routes/auth/schemas.ts` now has, and `src/core/fields.ts` must keep exactly:
   - `emailField`: trim, lower-case, **at most 254 characters** (422 `value_error`, reason "The email address is too long."), then `z.email()`.
   - `minChars(n)`: unchanged.
   - **`passwordField`** (new export; today the local `newPassword`): `minChars(8)` plus the NUL refusal (422 `value_error`). Change-password's `new_password` **and** Task 4's staff-create `password` both use it, so a NUL never reaches `hashPassword` (which throws `RangeError` → 500).
3. **Task 5 gains the Phase 2 deferral (security review L3): repeated wrong current passwords end the session.**
   - Today a wrong `current_password` on `POST /api/auth/change-password` answers 400 inside a rolled-back transaction, so nothing is recorded, and a stolen 8-hour session can guess at 5/min.
   - New: on a wrong current password, in **its own transaction** after the rollback, with lock order **user row (`FOR UPDATE`) → chain head**, the same order as the success path (no deadlock with a racing correct change):
     1. append `AUTH_EVENT.PASSWORD_CHANGE_FAILED` (new constant; `event_type` is varchar, no migration) with `userId`, `claimedEmail = user.email`, `clientIp`, `userAgent`;
     2. count that user's `PASSWORD_CHANGE_FAILED` rows in the last 15 minutes **after** taking the head lock (as `recordFailedLogin` counts), using the `auth_audit_log_claimed_email_occurred_at_idx` shape (`claimed_email = $1 AND occurred_at > $2`, newest first);
     3. at the **5th** within 15 minutes: `UPDATE users SET token_version = token_version + 1` (every session of that user ends, the stolen one included) and write the failure row's `detail` as `'session ended after 5 wrong current passwords'`.
   - The answer stays 400 "Current password is incorrect" (Python's text). The next request with that cookie gets 401 "Session expired".
   - The failure write is **not** best-effort (same rule as Phase 2's F3): if it cannot be written the request answers 500.
   - Constants: `CHANGE_PASSWORD_MAX_FAILURES = 5`, window 15 minutes (reuse the lockout's duration constant if it is exported; otherwise export it).
   - Tests (`test/integration/routes/auth-hardening.test.ts` or a new `change-password-limit.test.ts`): wrong current password writes one `PASSWORD_CHANGE_FAILED` row; the 5th within 15 min ends the session (that cookie → 401 "Session expired" on `/api/auth/me`) and the user can sign in again with the unchanged password; 4 failures then a correct change → 200 (no session ended); failures older than 15 min do not count; a write failure → 500; `verifyAuthAuditChain` intact after.
   - Register it in the phase-03 contract test's planned differences (Python writes no row and never ends the session).
4. **The phase-02 contract test file** already holds the planned-differences register (Phase 2 F16); Task 7's move of `nullInputs` must keep it intact.
5. **Leaner close-out (owner, 2026-12-02).** Task 8 order: one combined review (code + `security-audit` + ponytail, opus) of the whole branch, fixes, **then** one mutation run, then metrics. No mutation run before the review fixes land. Small review fixes may be made by the controller directly.
6. **While Phase 2's mutation run is still going** (main checkout), run only single test files; the first full `npm test` waits until it ends.

## Change list (read this first)

**backend-new**, branch `feat/phase-3-staff-settings`, cut from the Phase 2 tip `e429b1f` (worktree `backend-new-phase-3`; rebased onto `main` after the Phase 2 squash merge):

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-01-node-phase-3-staff-settings.md` | new | A copy of this plan, so it lives with the other plans (design §9 Phase 14) |
| `src/core/fields.ts` | new | `decimalString(rule)`: the strict, scale-aware decimal schema (Phase 3 follow-up). Also `emailField` and `minChars(n)`, moved here from `routes/auth/schemas.ts` |
| `src/core/field-diff.ts` | new | `fieldDiff(before, after, byValue)`: Python's `field_diff`, with decimals compared by value |
| `src/core/settings.ts` | new | **[SCALE]** `getSettings(db)`: one primary-key read with no cache. Also `settingsOut(row)`: Python's `SettingsOut` |
| `src/core/auto-post.ts` | new | The 67 system-account keys in chart order, `unusableSystemAccounts`, `describeUnusableAccounts`, `beirutMonth` and `assertReadyForAutoPost`, which answers 409 with Python's text |
| `src/core/inventory-ledger.ts` | changed | Adds `INVENTORY_EVENT` with `STAFF_CREATED`, `STAFF_UPDATED`, `STAFF_FORCE_LOGOUT` and `SETTINGS_CHANGED` |
| `src/core/login-lockout.ts` | changed | Adds `recordUnlock(tx, user, actorId, from)`, which writes `ACCOUNT_UNLOCKED` |
| `src/core/http-errors.ts` | changed | Adds Pydantic's wording for booleans (`bool_type`) and enums (`enum`) |
| `src/routes/auth/schemas.ts` | changed | Imports `emailField` and `minChars` from `core/fields.ts` |
| `src/routes/settings/schemas.ts` | new | `SETTINGS_DECIMALS` (the limits table) and `settingsPatchBody`: A5 limits, blanks and nulls dropped, unknown keys dropped (A5, A9) |
| `src/routes/settings/routes.ts` | new | `GET /api/settings` (any signed-in user) and `PATCH /api/settings` (admin) |
| `src/routes/staff/schemas.ts` | new | `staffCreateBody` (A1, A2), `staffUpdateBody` (A2), `staffOut` |
| `src/routes/staff/routes.ts` | new | `GET` and `POST /api/staff`, `PATCH` and `DELETE /api/staff/:id`, `POST /api/staff/:id/unlock`, `POST /api/staff/:id/force-logout` |
| `src/app.ts` | changed | Registers `staffRoutes` and `settingsRoutes` |
| `src/db/schema.ts` | changed | Adds the `users_email_lower` CHECK constraint (A1) |
| `drizzle/0004_users_email_lower.sql` and `drizzle/meta/*` | new (generated) | The A1 CHECK constraint |
| `tools/ref/reset-ref.sql` | changed | Fixed `created_at` values for the three reference users, so the staff list order is deterministic |
| `test/helpers/app.ts` | changed | Adds `adminCookie(app)`, `ledgerRows(db, eventType?)` and `seedSystemAccounts(db, opts?)` |
| `test/helpers/contract.ts` | changed | Moves `nullInputs` here from the phase-02 contract test, which then imports it |
| `test/unit/core/fields.test.ts`, `field-diff.test.ts`, `auto-post.test.ts` | new | Pure-logic tests. The field-diff tests are ported from `tests/test_field_diff.py` |
| `test/unit/core/http-errors.test.ts` | changed | Tests for the boolean and enum wording |
| `test/integration/core/auto-post.test.ts`, `settings.test.ts` | new | The readiness check and the read path, run against Postgres |
| `test/integration/core/login-lockout.test.ts` | changed | `recordUnlock` |
| `test/integration/db/users-email.test.ts` | new | The CHECK constraint refuses mixed-case and padded emails |
| `test/integration/routes/settings.test.ts`, `staff.test.ts` | new | Every route, every fix, the side effects and the race tests |
| `test/contract/phase-03/requests.json`, `recording.json`, `staff-settings.contract.test.ts` | new | The recorded Python answers and their replay with planned differences |
| `test/contract/phase-02/auth.contract.test.ts` | changed | Imports `nullInputs` from the helpers |
| `docs/plans/phase-0-1-followups.md` | changed | Marks the Phase 3 item done |
| `reports/phase-03.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |

**jewelry_frontend**, on branch `node-backend` (design §11a.3; created here, because this is the first frontend edit):

| File | New / changed | What goes in it |
|---|---|---|
| `src/app/admin/settings/page.tsx` | changed | The add-cashier email box becomes `type="email"` (A1) |
| `src/app/admin/settings/page.test.tsx` | changed | A test that pins the field type |

**Not changed, and why:**
- **A9 needs no frontend edit.** The settings form never showed `gold_refresh_minutes`. It only sends the field back because the whole form round-trips. `GET` still returns it, because the column stays and the frontend type expects it.
- **The second half of A2 is already done.** The Node seed has never created a cashier.
- **No new indexes. [SCALE]**
  - `users` holds tens of rows, and the staff list is admin-only.
  - Settings is read by primary key.
  - The readiness check uses the existing indexes `gl_accounts_system_key_key` and `uq_gl_periods_year_period`.

## Global Constraints

Everything in the Global Constraints of the Phase 1 and Phase 2 plans still holds:
- `src/` holds code only and `test/` holds tests only.
- Complexity ≤ 10 per function, and no explicit `any`.
- Numerics and timestamps stay strings.
- One transaction per request, and `newId()` for ids.
- Metrics targets (line coverage %, branch coverage %, mutation score %): `src/core` 95/90/85, everything else 85/80/70.
- Context7 before using any library API. Nothing new is installed.

**Owner's pipeline (overrides TDD order).** Inside each task: write the code, then the tests, then run them, then commit. Mutation testing, metrics and review run once, in the close-out task (Task 8) and the controller's post-steps.

**Lock order** (design §6): the business row (`settings` or `users`, `FOR UPDATE`), then the inventory ledger head through `appendInventoryEvent`. `unlock` writes only to the auth chain, whose head is locked on its own.

**[SCALE] bcrypt runs before the transaction opens.** No pooled connection or row lock waits on a 250 ms hash. Phase 2's change-password follows the same rule.

**Contract with the frontend.** These are copied exactly from Python:
- `StaffOut` is `{id, email, name, role, is_active, created_at}`.
- `SettingsOut` has these keys, in this order: `id, store_name, store_name_ar, logo_url, address, phone, vat_number, default_margin_pct, default_making_charge, markup_k18, markup_k21, markup_k24, vat_percent, lbp_exchange_rate, receipt_footer, gold_refresh_minutes, default_buyback_margin_mode, default_buyback_margin_value, buyback_rate_drift_pct_max, nisab_grams, max_discount_percent, accounting_auto_post_enabled, updated_at`.
- Decimals are strings at the column's scale. Timestamps go through `pydanticJson`.
- Status codes:
  - `POST /staff` answers 201.
  - `PATCH` answers 200.
  - `DELETE`, `unlock` and `force-logout` answer 204 with no body.
- Messages:
  - 404 "Staff not found"
  - 400 "Email already in use"
  - 404 "Settings not found"
  - 403 "Admin access required"
  - Phase 2's 401 messages
- The two auto-post 409 messages, character for character, including `›` and `…`:
  - `The chart of accounts is not ready: {describe}. Seed or reactivate them under Accounting › Chart of accounts before turning auto-posting on.`
  - `The accounting period {YYYY}-{MM} is CLOSED, so the next sale could not be posted. Reopen it under Accounting › Periods before turning auto-posting on.`

**Side effects** (Python's, with Node's clean payloads per design §7):

| Action | Row written | Payload |
|---|---|---|
| Create | `inventory_ledger` `STAFF_CREATED`, ref `user`/id | `{email, name, role: "CASHIER", is_active: true}`, with no hash |
| Update | `STAFF_UPDATED`, only when something changed | `{diff}`. A password change shows as `password_hash: {from: "***", to: "***"}` |
| Delete | `STAFF_UPDATED`, only when the account was active | `{diff: {is_active: {from: true, to: false}}}` |
| Force-logout | `STAFF_FORCE_LOGOUT` | `{email, token_version: {from, to}}` |
| Settings | `SETTINGS_CHANGED`, ref `settings`/`singleton`, only when the diff is non-empty | `{diff}`. Decimals compared by value; `from`/`to` as strings at the column's scale |
| Unlock | `auth_audit_log` `ACCOUNT_UNLOCKED`: `user_id` = the target, `claimed_email` = the target's email | `detail` = `unlocked by admin {actorId}` |

`token_version + 1` (in SQL) signs the user out everywhere. It happens on:
- a password reset
- active → inactive
- delete
- force-logout

**Planned differences from Python.** Each is recorded or tested, naming its finding:
- **A1:**
  - The create email is trimmed and lower-cased, and must be a valid address (Phase 2's `emailField`). Python stored any string, as typed.
  - A duplicate in any case answers 400.
- **A2:** a password under 8 characters answers 422 on create and on update.
- **A5:** limits match the columns (table in Task 3).
  - An unknown margin mode answers 422 instead of 500.
  - `null` for a NOT NULL field is dropped instead of a 500.
  - A blank decimal, enum or `store_name` is dropped.
  - Unknown keys are dropped.
- **A9:** `gold_refresh_minutes` is ignored on PATCH.
- **Follow-up (strict decimals):** these are refused:
  - exponents, hex, `NaN`/`Infinity`, spaces, a leading `+`, and non-ASCII digits (Python accepts `"١١"`)
  - more decimals than the column holds (Python let Postgres round them)
  - JSON numbers with more than 15 significant digits
- **Strict booleans:** `is_active` takes only `true`/`false`. Python's lax bool accepted `"yes"` and `1`.
- **Precedence:**
  - A password over 72 bytes answers 422 even when the target is unknown or a duplicate, because it is hashed before the lookup. Python answers 404 or 400 there.
  - The auto-post period check uses the **Beirut** month (G9, the owner's decision for journal dates). Python uses the UTC month.
- **Races:**
  - A double delete writes one row.
  - A create race answers 400, not 500.
  - One request bumps `token_version` once. Python bumped twice for a password reset plus deactivation; the count is visible nowhere.
- **Inherited from Phase 2:** 422 redaction, and a trailing slash answers 404 where Python answers 307.

## Review Focus

1. **The settings screen's whole-form save.** The frontend sends `id`, `updated_at`, `gold_refresh_minutes`, unchanged decimals such as `"15.00"`, and `""` from a cleared number box. The save answers 200, and the diff lists only real changes. Test in Task 3.
2. **Decimal look-alikes.** These must be refused: `"1e2"`, `"0x10"`, `" 11"`, `"١١"`, `"Infinity"` and a 16-digit JSON number. These must be accepted and normalised: `"-0"` becomes `"0.00"`, and `"11.500"` fits scale 2. Test in Task 1.
3. **Two admins saving at once** (two tabs or two instances). Every `from` equals the previous `to`, nothing is lost, and the chain verifies intact. Tests in Tasks 3, 4 and 5.
4. **Sessions after staff changes.**
   - Re-enabling a cashier does not revive old tokens.
   - A password reset and a force-logout end every session.
   - An edit without a password keeps sessions.
   
   Tests in Tasks 4 and 5.
5. **Case and spaces in a new cashier's email.** A cashier added as `"  Sara@Gmail.com "` signs in as `sara@gmail.com`, and `"SARA@gmail.com"` cannot be added again. Test in Task 4.

---

## Setup (controller, before Task 1)

- [x] Owner decision (2026-12-02): start before the Phase 2 merge. Worktree `/Users/admin/Desktop/nexlor/projects/jewelry/backend-new-phase-3`, branch `feat/phase-3-staff-settings` cut from `e429b1f` (Phase 2 tip). After Phase 2's squash merge the controller runs `git rebase --onto main e429b1f feat/phase-3-staff-settings`.
- [ ] Copy this file to `backend-new/docs/plans/2026-12-01-node-phase-3-staff-settings.md`.
- [ ] Run `npm ci && npm run lint && npm run typecheck && npm test`. Expected: green.
- [ ] Commit with `git commit -m "docs: Phase 3 plan"`.

### Task 1: Shared field schemas: strict decimals, email, minimum length

**Files:**
- Create: `src/core/fields.ts`
- Modify:
  - `src/routes/auth/schemas.ts`: delete the local `email` and `minChars`, and import them from `core/fields.ts`
  - `src/core/http-errors.ts`
- Test: `test/unit/core/fields.test.ts` (new), `test/unit/core/http-errors.test.ts`

**Interfaces:**
- Consumes: `pydanticParams(type, ctx?)` and `IssueInfo`/`toPydantic` (Phase 2, `src/core/http-errors.ts`); `Dec` (`src/core/money.ts`).
- Produces:
  - `type DecimalRule = { precision: number; scale: number; gt?: number; ge?: number; le?: number }`
  - `decimalString(rule: DecimalRule): z.ZodType<string>`. Its output is always `toFixed(rule.scale)`.
  - `emailField: z.ZodType<string>`: trimmed, lower-cased, `z.email()`. This is the Phase 2 schema, moved.
  - `minChars(n: number): z.ZodType<string>`: Pydantic's `string_too_short`, counted in code points. This is the Phase 2 schema, moved.

- [ ] **Step 1: Write `decimalString` in `src/core/fields.ts`**

  Build it as a Zod 4 transform over unknown input. It reports issues by pushing a `custom` issue with `params: pydanticParams(type, ctx)` and returning `z.NEVER`. Check the 4.6.7 API with Context7. It returns the first failing check, in this order:

  1. **The input's type.**
     - A string must match `^-?(?:\d+(?:\.\d*)?|\.\d+)$`, ASCII digits only. Otherwise answer `decimal_parsing`, "Input should be a valid decimal".
     - A number is accepted when `Number.isFinite(n)` and `new Dec(n).sd() <= 15`. Otherwise answer `decimal_parsing`.
       `// shortcut: JSON.parse has already read the number; at ≤15 significant digits that read is exact. Upgrade only if a client needs more.` The till sends `discount_percent` as a number (Phase 10).
     - Any other type answers `decimal_type`, "Decimal input should be an integer, float, string or Decimal object".
  2. **Negative zero.** `d = new Dec(input)`. A zero loses its sign, so `"-0"` becomes `"0.00"`. decimal.js would print `-0.00`.
  3. **Bounds** (before digit counts, so `"1000"` for VAT reads "less than or equal to 100"):
     - `gt`: `greater_than`, "Input should be greater than {gt}", ctx `{gt}`
     - `ge`: `greater_than_equal`, "Input should be greater than or equal to {ge}", ctx `{ge}`
     - `le`: `less_than_equal`, "Input should be less than or equal to {le}", ctx `{le}`
     
     The ctx values are JSON numbers, as FastAPI writes them. If the recording in Task 7 shows otherwise, the recording wins.
  4. **Decimal places.** If `d.decimalPlaces() > scale`, answer `decimal_max_places`, "Decimal input should have no more than {scale} decimal place{s}", ctx `{decimal_places: scale}`. decimal.js ignores trailing zeros, as Pydantic does after normalising.
  5. **Whole digits.** If the integer part has more than `precision - scale` digits, answer `decimal_whole_digits`, "Decimal input should have no more than {n} digit{s} before the decimal point", ctx `{whole_digits: n}`.

  Then move `email` (renamed `emailField`) and `minChars` from `routes/auth/schemas.ts`, unchanged.

- [ ] **Step 2: Add the boolean and enum wording to `toPydantic` in `src/core/http-errors.ts`**
  - `invalid_type` with `expected: 'boolean'` (and input present) answers `{type: 'bool_type', msg: 'Input should be a valid boolean'}`.
  - `invalid_value` with `values` answers `{type: 'enum', msg: 'Input should be ' + expected, ctx: {expected}}`.
    - `expected` quotes each value and joins them as `'A' or 'B'`, or `'A', 'B' or 'C'`.
    - `IssueInfo` gains `values?: readonly unknown[]`.

- [ ] **Step 3: Write the tests**

  `fields.test.ts`, table-driven through `schema.safeParse`. Assert the output, or the issue's `params.pydantic` and `message`.
  - `"accepts and normalises"`, with `(precision 5, scale 2, ge 0, le 100)` unless stated:
    - `"11"`→`"11.00"`
    - `"11.5"`→`"11.50"`
    - `"11.500"`→`"11.50"`
    - `".5"`→`"0.50"`
    - `"5."`→`"5.00"`
    - `"-0"`→`"0.00"`
    - `"100"`→`"100.00"`
    - `12.5`→`"12.50"`
    - at `(18, 2, gt 0)`: `90000`→`"90000.00"`
    - at `(10, 2)`: `"99999999.99"` is kept
  - `"refuses look-alikes as decimal_parsing"`:
    - `""`, `" 11"`, `"11 "`, `"+1"`, `"1e3"`, `"1E3"`, `"0x10"`, `"NaN"`, `"Infinity"`, `"-Infinity"`, `"1_000"`, `"1,5"`, `"١١"`, `"--1"`, `"."`, `"-"`
    - the number `0.1234567890123456`
  - `"refuses other types as decimal_type"`: `true`, `{}`, `[]`.
  - `"bounds come first"`:
    - `"1000"` (le 100) → `less_than_equal` `{le: 100}`
    - `"-0.01"` (ge 0) → `greater_than_equal` `{ge: 0}`
    - `"0"` and `"-0"` (gt 0) → `greater_than` `{gt: 0}`
  - `"too many places"`: `"11.005"` → `decimal_max_places`, "Decimal input should have no more than 2 decimal places", `{decimal_places: 2}`.
  - `"too many whole digits"`: `"100000000"` at `(10, 2)` → `decimal_whole_digits`, "Decimal input should have no more than 8 digits before the decimal point".
  - `"emailField trims and lower-cases"`: `"  Sara@Gmail.COM "` → `"sara@gmail.com"`. `"owner@example.test"` is accepted.
  - `"minChars counts code points"`: eight `"😀"` pass. `"short"` → `string_too_short` `{min_length: 8}`.
  
  `http-errors.test.ts`:
  - `"boolean type issue reads bool_type"`
  - `"enum issue lists the values the Pydantic way"`, with the two-value and three-value cases

- [ ] **Step 4: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/unit/core/fields.test.ts test/unit/core/http-errors.test.ts test/integration/routes/auth.test.ts`
  - Expected: all pass. The auth routes are unchanged after the move.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(core): strict scale-aware decimal schema; shared email and min-length fields (Phase 3 follow-up)"`

### Task 2: Core: field diff, ledger events, settings read path, auto-post readiness

**Files:**
- Create: `src/core/field-diff.ts`, `src/core/settings.ts`, `src/core/auto-post.ts`
- Modify: `src/core/inventory-ledger.ts`, `test/helpers/app.ts`
- Test:
  - `test/unit/core/field-diff.test.ts`, `test/unit/core/auto-post.test.ts`
  - `test/integration/core/auto-post.test.ts`, `test/integration/core/settings.test.ts`

**Interfaces:**
- Consumes: `HttpError`; `Dec`; `DbOrTx`; `settings`, `glAccounts` and `glPeriods` from `schema.ts`; `pydanticJson`.
- Produces:
  - `type DiffValue = string | boolean | null`
  - `type FieldChange = { from: DiffValue; to: DiffValue }`
  - `fieldDiff(before: Record<string, DiffValue>, after: Record<string, DiffValue>, byValue?: ReadonlySet<string>): Record<string, FieldChange>`
  - `INVENTORY_EVENT = { STAFF_CREATED, STAFF_UPDATED, STAFF_FORCE_LOGOUT, SETTINGS_CHANGED } as const`. The values equal the names.
  - `type SettingsRow = typeof settings.$inferSelect`
  - `getSettings(db: DbOrTx): Promise<SettingsRow | undefined>`
  - `settingsOut(row: SettingsRow): SettingsOut`, in the contract's key order
  - `SYSTEM_ACCOUNT_KEYS: readonly string[]`
  - `unusableSystemAccounts(db: DbOrTx): Promise<Record<string, 'MISSING' | 'INACTIVE'>>`, in chart order
  - `describeUnusableAccounts(problems, show = 5): string`
  - `beirutMonth(now: Date): { year: number; month: number }`
  - `assertReadyForAutoPost(db: DbOrTx, now = new Date()): Promise<void>`
  - Test helper: `seedSystemAccounts(db: Db, opts?: { skip?: string[]; inactive?: string[] }): Promise<void>`

- [ ] **Step 1: Write the code**
  - **`fieldDiff`.** The union of keys, as Python does it. A missing key counts as `null`. Keys in `byValue` compare with `Dec.eq`, and null equals only null. Other keys compare with `===`. Values are returned as given.
  - **`settings.ts`, [SCALE].**
    - `getSettings` is one primary-key `SELECT` on `id = 'singleton'`.
    - It deliberately has **no in-process cache.** With several instances, a cache would serve the old VAT after a PATCH on another instance, and the primary-key read costs under a millisecond.
    - Later phases (pricing, checkout) call it inside their own transaction.
  - **`auto-post.ts`.**
    - `SYSTEM_ACCOUNT_KEYS` holds the 67 `system_key` values of Python's `SYSTEM_ACCOUNTS`, in file order (`CASH, CASH_LBP, BANK, AR, METAL_INVENTORY, …, FA_DISPOSAL_NBV`). Add the comment `// Phase 6 extends these to the full chart rows for the seed`.
    - `unusableSystemAccounts` is **one query [SCALE]:** `SELECT system_key, is_active FROM gl_accounts WHERE system_key = ANY($keys)`, which uses the unique index.
    - `describeUnusableAccounts` copies Python's text: `"2 missing (CASH, AR), 1 inactive (BANK)"`, naming the first `show` keys of each status, then `", …"`.
    - `beirutMonth` reads the year and month of `now` with `Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Beirut' })`.
    - `assertReadyForAutoPost`:
      1. If there are problems, throw a 409 with the chart text.
      2. Otherwise, look up `gl_periods` by `(year, period_no) = beirutMonth(now)`.
      3. If the period exists and its status is not `'OPEN'`, throw a 409 with the period text, the month two-digit (G9).
  - **`seedSystemAccounts`.** One row per key, minus `skip`:
    - `code = String(900000 + i)`, `name = key`, `systemKey = key`
    - `type 'ASSET'`, `denomination 'MONEY'`, `normalBalance 'DEBIT'`
    - `isActive` false for the keys in `inactive`

- [ ] **Step 2: Write the tests**
  - **`field-diff.test.ts`**, ported from `tests/test_field_diff.py` without the datetime and custom-type cases, which have no Node inputs:
    - `"returns only changed fields"`
    - `"empty when nothing changed"`
    - `"key added is from null"`
    - `"key removed is to null"`
    - `"decimals compared by value: '11' vs '11.00' is no change"`
    - `"a changed decimal keeps both strings"`
    - `"null to value"`
    - `"bool flip"`
    - `"multiple changes aggregated"`
    - `"a byValue key: null vs '0.00' is a change"`
  - **`auto-post.test.ts`** (unit):
    - `"67 keys, unique, chart order"`: the first five are `CASH, CASH_LBP, BANK, AR, METAL_INVENTORY`.
    - `describe`:
      - `{}` → `""`
      - all missing → `"67 missing (CASH, CASH_LBP, BANK, AR, METAL_INVENTORY, …)"`
      - `{CASH: 'INACTIVE', SALES_REVENUE: 'MISSING'}` → `"1 missing (SALES_REVENUE), 1 inactive (CASH)"`
      - exactly five → no `…`
    - `beirutMonth`:
      - `2026-11-30T22:30:00Z` → `{2026, 12}`
      - `2026-07-31T20:59:59Z` → `{2026, 7}`
      - `2026-07-31T21:00:00Z` → `{2026, 8}`
  - **`test/integration/core/auto-post.test.ts`:**
    - `"empty chart: all 67 MISSING"`
    - `"seeded chart: none"`
    - `"one inactive and one missing, in chart order"`
    - `"assertReadyForAutoPost: empty chart → 409 with the exact chart text"`
    - `"a CLOSED period for the Beirut month → 409 'The accounting period 2026-12 is CLOSED, …'"`, with `now = 2026-11-30T22:30:00Z`
    - `"a CLOSED UTC month that is not the Beirut month passes (G9)"`, with the same `now` and 2026-11 CLOSED
    - `"an OPEN or missing period passes"`
  - **`test/integration/core/settings.test.ts`:**
    - `"getSettings returns the seed row"`
    - `"settingsOut gives the contract keys in order with column-scale strings"`: `'15.00'`, `'85.000'`, `'2.0000'`, `gold_refresh_minutes: 15`, `updated_at` ending in `Z`.

- [ ] **Step 3: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/unit/core/field-diff.test.ts test/unit/core/auto-post.test.ts test/integration/core/auto-post.test.ts test/integration/core/settings.test.ts`
  - Expected: all pass.
- [ ] **Step 4: Commit**
  - `git commit -m "feat(core): field diff, settings read path, auto-post readiness on the Beirut month (G9)"`

### Task 3: Settings routes (A5, A9)

**Files:**
- Create: `src/routes/settings/schemas.ts`, `src/routes/settings/routes.ts`
- Modify: `src/app.ts`, `test/helpers/app.ts`
- Test: `test/integration/routes/settings.test.ts`

**Interfaces:**
- Consumes:
  - `decimalString`, `DecimalRule` (Task 1)
  - `fieldDiff`, `getSettings`, `settingsOut`, `assertReadyForAutoPost`, `INVENTORY_EVENT` (Task 2)
  - `AuthHooks`, `signedIn`, `HttpError`, `appendInventoryEvent` (Phase 1 and 2)
- Produces:
  - `SETTINGS_DECIMALS: Record<string, DecimalRule>`
  - `settingsPatchBody` (Zod object; unknown keys stripped, never `.strict()`)
  - `settingsRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>`, registered at prefix `/api/settings`
  - Test helpers:
    - `adminCookie(app): Promise<string>`: `sessionOf(await login(app, ADMIN.email, ADMIN.password))`
    - `ledgerRows(db, eventType?)`: inventory ledger rows, oldest first

- [ ] **Step 1: Write `schemas.ts`**

  The field table below is the A5 fix. Decimal fields use `decimalString`.

  | Field | Rule |
  |---|---|
  | `vat_percent`, `buyback_rate_drift_pct_max`, `max_discount_percent` | (5,2), `ge 0`, `le 100` |
  | `default_margin_pct` | (5,2), `ge 0`. Owner decision 2: no 100 cap (a sales margin can exceed 100%); the column's own limit, 999.99, applies |
  | `default_making_charge`, `markup_k18`, `markup_k21`, `markup_k24` | (10,2), `ge 0` |
  | `lbp_exchange_rate` | (18,2), `gt 0` |
  | `default_buyback_margin_value` | (12,4), `ge 0`; plus the cross-field rule in Step 2 (owner decision 2) |
  | `nisab_grams` | (10,3), `gt 0` |
  | `default_buyback_margin_mode` | `z.enum(['USD_PER_GRAM', 'PERCENT'])` |
  | `accounting_auto_post_enabled` | `z.boolean()`, so strings and numbers are refused |
  | `store_name`, `address`, `phone` | `z.string()`. These are NOT NULL columns. |
  | `store_name_ar`, `logo_url`, `vat_number`, `receipt_footer` | `z.string().nullable()`. `null` clears the field and `""` is kept, as in Python. |

  Blanks and nulls:
  - Through one `z.preprocess`, `null` or a blank string (after trim) becomes `undefined`, meaning "leave unchanged". This applies to:
    - every decimal field and the mode (a cleared number box sends `""`)
    - `accounting_auto_post_enabled` (`null` only, as in Python)
  - `store_name` is NOT preprocessed (owner decision 1): a blank (after trim) is refused with 422 `string_too_short`, msg "String should have at least 1 character", ctx `{min_length: 1}`; `null` is refused with 422 `string_type`, msg "Input should be a valid string".
  - `address` and `phone` drop `null` only, because `""` is the seeded value.
  - Every field is optional.
  
  Anything else is stripped: `id`, `updated_at`, `gold_refresh_minutes` (A9) and stray keys. The key set for `fieldDiff`'s `byValue` is `new Set(Object.keys(SETTINGS_DECIMALS))`.

- [ ] **Step 2: Write `routes.ts`**
  - **`GET /`** with `prefixTrailingSlash: 'no-slash'` and `preValidation: auth.requireUser`. It returns `settingsOut(await getSettings(db))`, or 404 "Settings not found".
  - **`PATCH /`** with `preValidation: auth.requireAdmin` and body `settingsPatchBody`:
    1. `patch` = the body's entries whose value is not `undefined`.
       - **[SCALE]** An empty patch is a plain `getSettings` read. There is no transaction, lock or write.
    2. In `db.transaction`, lock the row: `select().from(settings).where(eq(settings.id, 'singleton')).for('update')`, or 404.
       - **[SCALE]** Two admins saving at once queue on this lock, so every `from` is the value the other one wrote.
    3. Auto-post: if `patch.accounting_auto_post_enabled === true` and the row has it off, call `assertReadyForAutoPost(tx)`. Its 409 rolls back the whole request. Switching it off is never checked.
    3a. Buyback margin (owner decision 2): the effective mode is `patch.default_buyback_margin_mode ?? row.mode` and the effective value is `patch.default_buyback_margin_value ?? row.value`. If the mode is `PERCENT` and the value is `≥ 100`, answer 422 `{detail: [{type: 'less_than', loc: ['body', 'default_buyback_margin_value'], msg: 'Input should be less than 100', input: <the effective value as sent or stored>, ctx: {lt: 100}}]}` and write nothing. This catches all three ways in: a new value, a new mode, or both. A value ≥ 100 in `USD_PER_GRAM` mode is fine.
    4. `diff = fieldDiff(pick(settingsOut(row), keys), patch, byValue)`. An empty diff returns the row, with no UPDATE and no ledger row, so `updated_at` stays as it was.
    5. **[SCALE]** `update(settings).set(<only the diff's columns>, updatedAt: sql\`now()\`).returning()`.
       - A typed map from API name to Drizzle column key, so a missing field fails `tsc`.
       - The response comes from `RETURNING`, with no re-read. Python refreshes, which costs one more query.
    6. `appendInventoryEvent(tx, { eventType: 'SETTINGS_CHANGED', actorUserId: signedIn(req).id, refType: 'settings', refId: 'singleton', payload: { diff } })`.
    7. Reply with `settingsOut(updated)`.
  - Keep each function at complexity ≤ 10: parse, diff and write are separate helpers.
  - Register in `app.ts`: `await app.register(settingsRoutes, { prefix: '/api/settings', db, auth })`.

- [ ] **Step 3: Write `test/integration/routes/settings.test.ts`**, on `harness()`:
  - **Access:**
    - `"GET without a session → 401 'Not authenticated'"`
    - `"GET as a cashier → 200 with the contract keys"`
    - `"PATCH as a cashier → 403 'Admin access required', nothing written"`
  - **Whole-form save (Review Focus 1):**
    - Take the GET body, delete `accounting_auto_post_enabled`, and set `vat_percent: '11.5'`, `store_name_ar: 'متجر'`, `gold_refresh_minutes: 30` and `markup_k21: ''`.
    - Expect 200 with `vat_percent '11.50'`, `gold_refresh_minutes 15` (A9) and `markup_k21 '0.00'`.
    - Expect one `SETTINGS_CHANGED` row whose diff is exactly `{vat_percent: {from: '11.00', to: '11.50'}, store_name_ar: {from: null, to: 'متجر'}}`.
    - `verifyInventoryChain` is ok.
  - **No-ops:**
    - `"same values in another notation ('11', 11) → no ledger row and updated_at unchanged"`
    - `"a real change moves updated_at"`
  - **`"A5 limits"`**, table-driven. Each case answers 422 with the exact `{type, loc: ['body', field], msg, input, ctx}`, and no ledger row is written:
    - `vat_percent` `"-11"`, `"1000"`, `"11.005"`
    - `max_discount_percent` `"150"`
    - `default_margin_pct` `"1000"` (over the column's 999.99); and `"150"` is accepted (owner decision 2)
    - `buyback_rate_drift_pct_max` `"-1"`
    - `default_making_charge` `"-5"`
    - `markup_k18` `"-0.01"`
    - `lbp_exchange_rate` `"0"`
    - `nisab_grams` `"0"`, `"1.0001"`
    - `default_buyback_margin_value` `"-1"`, `"1.00001"`
    - `default_buyback_margin_mode` `"FLAT"` → `enum`
    - `store_name` `5` → `string_type`
  - **Blanks and nulls:**
    - `"null for address, phone and every decimal is dropped"`: 200, values unchanged.
    - `"a blank store_name → 422 string_too_short, nothing written"` and `"null store_name → 422 string_type"` (owner decision 1)
  - **Buyback margin (owner decision 2):**
    - `"PERCENT with value '100' → 422 less_than {lt: 100}"`
    - `"stored mode PERCENT, patch value '120' only → 422"`
    - `"stored value 150 (USD_PER_GRAM), patch mode PERCENT only → 422 naming default_buyback_margin_value"`
    - `"USD_PER_GRAM with value '150' → 200"`; `"PERCENT with value '99.9999' → 200"`
    - `"null clears store_name_ar, logo_url, vat_number and receipt_footer"`
    - `"'' is kept for address"`
  - **Unknown keys:** `"id, updated_at, gold_refresh_minutes and foo are ignored"`. The stored `id` is still `singleton` and `gold_refresh_minutes` is still 15.
  - **Auto-post**, ported from `tests/test_settings_auto_post_flag.py`:
    - `"only a real boolean moves the flag"`: `"true"`, `"off"`, `1`, `0` and `"yes"` each answer 422 `bool_type`.
    - `"null leaves it unchanged and the rest of the save applies"`
    - `"absent leaves it unchanged"`
    - `"turning it on without a chart → 409 with the exact 67-missing text; receipt_footer in the same PATCH is not saved"`
    - `"one missing and one inactive account are both named"`
    - `"a CLOSED period for the current Beirut month → 409"`
    - `"with the chart seeded and no period, it turns on; the ledger diff is {accounting_auto_post_enabled: {from: false, to: true}}"`
    - `"turning it off is never blocked, even with the chart gone and the period closed"`
  - **`"race: two PATCHes at once (vat 12 and 13)"` (Review Focus 3):**
    - Both answer 200.
    - Two ledger rows, where the second row's `from` equals the first row's `to`.
    - The final stored VAT equals the second row's `to`.
    - `verifyInventoryChain` is ok.

- [ ] **Step 4: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/routes/settings.test.ts`
  - Expected: all pass.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(settings): GET/PATCH /api/settings with column limits, blanks and unknown keys dropped (A5, A9)"`

### Task 4: Staff list, create, update and delete (A1, A2)

**Files:**
- Create:
  - `src/routes/staff/schemas.ts`, `src/routes/staff/routes.ts` (this task adds four of the six routes)
  - `drizzle/0004_users_email_lower.sql` (generated)
- Modify: `src/db/schema.ts`, `src/app.ts`
- Test: `test/integration/routes/staff.test.ts`, `test/integration/db/users-email.test.ts`

**Interfaces:**
- Consumes:
  - `emailField`, `minChars` (Task 1)
  - `fieldDiff`, `INVENTORY_EVENT` (Task 2)
  - `hashPassword`, `PasswordTooLongError`, `appendInventoryEvent`, `AuthHooks`, `signedIn`, `HttpError`, `pydanticJson`
  - Test helpers: `harness`, `addUser`, `login`, `sessionOf`, `adminCookie`, `ledgerRows`
- Produces:
  - `staffCreateBody = z.object({ email: emailField, name: z.string(), password: minChars(8) })`
  - `staffUpdateBody = z.object({ name: z.string().nullable().optional(), password: minChars(8).nullable().optional(), is_active: z.boolean().nullable().optional() })`
  - `staffOut(u): StaffOut`
  - `staffRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>` at prefix `/api/staff`. Every route uses `preValidation: auth.requireAdmin`.
  - The CHECK constraint `users_email_lower`

- [ ] **Step 1: Write the migration (A1)**
  - In `schema.ts`, add `check('users_email_lower', sql\`${table.email} = lower(btrim(${table.email}))\`)` to the `users` table's extra config.
  - Run `npx drizzle-kit generate --name users_email_lower` to produce `drizzle/0004_users_email_lower.sql`. Running `npx drizzle-kit generate` again must report "No schema changes".
  - Node starts empty, so no backfill is needed. The seed and `emailField` already lower-case.
  - **On the dev database:** `npm run db:migrate` fails loudly if a stored email is not lower-case. Fix that row by hand; this is dev only.

- [ ] **Step 2: Write the four routes**
  - **`GET /`** (`prefixTrailingSlash: 'no-slash'`).
    - **[SCALE]** Select only `id, email, name, role, isActive, createdAt`; the hash never leaves the database layer.
    - `WHERE role = 'CASHIER' ORDER BY created_at DESC, id DESC`. The `id` tie-break makes the order deterministic.
  - **`POST /`** answers 201.
    - `passwordHash = await hashPassword(password)`, before the transaction.
    - **[SCALE]** One race-safe statement: `insert(users).values({id: newId(), email, name, passwordHash, role: 'CASHIER', isActive: true, tokenVersion: 0}).onConflictDoNothing({ target: users.email }).returning(<the six columns>)`. With no row back, answer 400 "Email already in use".
    - Then write `STAFF_CREATED`, with ref `user` and the new id. Reply with `staffOut`.
  - **`PATCH /:id`**:
    1. Treat a `null` field as absent.
    2. `hash = password ? await hashPassword(password) : null`, before the transaction.
    3. In the transaction, `SELECT … WHERE id = $id AND role = 'CASHIER' FOR UPDATE`, or 404 "Staff not found".
       - **[SCALE]** The lock keeps `from`/`to` exact under concurrent edits.
    4. `diff = fieldDiff({name, is_active} from the row, the values after the edit)`. Add `password_hash: {from: '***', to: '***'}` when `hash` is set.
    5. `revoke = hash !== null || (row.isActive && is_active === false)`.
    6. If the diff is empty, return the row with no write.
    7. Otherwise, one UPDATE: the changed columns, `tokenVersion: sql\`token_version + 1\`` when `revoke`, and `updatedAt: sql\`now()\``, then `.returning()`.
    8. Write `STAFF_UPDATED {diff}`. Reply with `staffOut`.
  - **`DELETE /:id`** answers 204.
    - **[SCALE]** One conditional statement: `UPDATE users SET is_active = false, token_version = token_version + 1, updated_at = now() WHERE id = $id AND role = 'CASHIER' AND is_active RETURNING id`.
    - When a row comes back, write `STAFF_UPDATED {diff: {is_active: {from: true, to: false}}}`.
    - Otherwise, if `SELECT 1 … WHERE id AND role = 'CASHIER'` finds nothing, answer 404. A second concurrent delete re-checks `is_active` after the first one's lock, so it writes no row.
  - Register in `app.ts`: `await app.register(staffRoutes, { prefix: '/api/staff', db, auth })`.

- [ ] **Step 3: Write the tests**
  - **`users-email.test.ts`:**
    - `"the CHECK refuses 'Sara@x.com' and ' sara@x.com' with 23514"`
    - `"it accepts 'sara@x.com'"`
  - **`staff.test.ts`**, ported from `tests/test_session_integrity.py` and `tests/test_password_limits.py` where they apply:
    - **Access:**
      - `"each of the four routes: no session → 401, cashier → 403"`
    - **List:**
      - `"lists only cashiers, newest first, without hashes"`: the keys are exactly the `StaffOut` keys.
    - **Create:**
      - `"201 StaffOut; STAFF_CREATED payload is exactly {email, name, role: 'CASHIER', is_active: true}"`
      - `"duplicate → 400 'Email already in use'"`
      - `"A1: '  Sara@Gmail.com ' is stored as 'sara@gmail.com' and signs in as 'SARA@gmail.com'"` (Review Focus 5)
      - `"A1: 'SARA@gmail.com' after 'sara@gmail.com' → 400"`
      - `"A1: 'sara' → 422 value_error with email-validator's reason"`
      - `"A2: '' and 'short' → 422 string_too_short {min_length: 8}, input null, no user created"`
      - `"a password of 73 bytes → 422 with PasswordTooLongError's message"`
      - `"a password of exactly 72 bytes is accepted"`
      - `"role: 'ADMIN', token_version and is_active: false in the body are ignored"`: the new user is an active CASHIER.
    - **Update:**
      - `"name change → STAFF_UPDATED {diff: {name}}; sessions survive"`
      - `"password reset → diff password_hash '***'; the cashier's old cookie gets 401 'Session expired'; the new password signs in"`
      - `"A2: '' and 'short' → 422, nothing changed"`
      - `"73-byte password → 422 and the name in the same body is not applied"`
      - `"deactivate → sessions end; reactivate does not revive the old token; reactivating does not itself end new sessions"` (Review Focus 4)
      - `"deactivating an already inactive user writes no row and does not bump"`
      - `"all-null body → 200, no row"`
      - `"admin id or unknown id → 404 'Staff not found'"`
      - `"email, role, token_version and password_hash in the body change nothing"`
    - **Delete:**
      - `"204; is_active false; session ends; one STAFF_UPDATED row"`
      - `"second delete → 204, no new row, no extra bump"`
      - `"admin id or unknown id → 404"`
    - **Races** (Review Focus 3):
      - `"two POSTs with one email → one 201, one 400, one STAFF_CREATED"`
      - `"two DELETEs → both 204, one row, token_version 1"`
      - `"two PATCHes (name A and B) → two rows, the second's from equals the first's to"`
      - In each race, `verifyInventoryChain` is ok.

- [ ] **Step 4: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/routes/staff.test.ts test/integration/db`
  - Then run `npx drizzle-kit generate` and expect "No schema changes".
- [ ] **Step 5: Commit**
  - `git commit -m "feat(staff): list, create, update, delete with lower-cased emails and 8-char passwords (A1, A2)"`

### Task 5: Unlock and force-logout

**Files:**
- Modify: `src/core/login-lockout.ts`, `src/routes/staff/routes.ts`
- Test: `test/integration/core/login-lockout.test.ts`, `test/integration/routes/staff.test.ts`

**Interfaces:**
- Consumes:
  - `appendAuthEvent`, `AUTH_EVENT`, `isLocked`, `recordFailedLogin`, `verifyAuthAuditChain`, `clientIp` (Phase 2)
  - `INVENTORY_EVENT` (Task 2)
- Produces: `recordUnlock(tx: Tx, user: { id: string; email: string }, actorId: string, from: { clientIp: string | null; userAgent: string | null }): Promise<void>`. It appends `ACCOUNT_UNLOCKED` with `userId: user.id`, `claimedEmail: user.email` and `detail: \`unlocked by admin ${actorId}\``. It is not best-effort: the row *is* the unlock.

- [ ] **Step 1: Write the code**
  - **`POST /:id/unlock`** answers 204, for any role, as in Python.
    - In one transaction, `SELECT id, email … WHERE id = $id`, or 404 "Staff not found".
    - Then `recordUnlock(tx, user, signedIn(req).id, { clientIp: clientIp(req), userAgent: req.headers['user-agent'] ?? null })`.
    - Only the auth chain head is locked.
  - **`POST /:id/force-logout`** answers 204, for any role, including yourself, as in Python.
    - **[SCALE]** One statement: `UPDATE users SET token_version = token_version + 1, updated_at = now() WHERE id = $id RETURNING email, token_version`, or 404.
    - Then write `STAFF_FORCE_LOGOUT { email, token_version: { from: tv - 1, to: tv } }` with ref `user`.
    - The `from`/`to` pair comes from the same statement, so it is exact under races.

- [ ] **Step 2: Write the tests**
  - **`login-lockout.test.ts`:**
    - `"recordUnlock writes ACCOUNT_UNLOCKED naming the target and the admin, and releases a lock"`: lock with 10 `recordFailedLogin` calls first.
  - **`staff.test.ts`**, ported from `tests/test_login_throttling.py` and `tests/test_session_integrity.py`:
    - **Unlock:**
      - `"unlock releases a locked cashier at once: login then succeeds"`
      - `"unlock resets the count but is not an exemption: ten more failures lock again"`
      - `"unlock works on the admin's own email"`
      - `"unlocking an account that is not locked → 204, one ACCOUNT_UNLOCKED row"`
      - `"unknown id → 404; cashier → 403; no session → 401"`
      - `"verifyAuthAuditChain is intact after unlocks"`
    - **Force-logout:**
      - `"the cashier's cookie then gets 401 'Session expired' on /api/auth/me; the cashier can sign straight back in"`
      - `"it reaches every role (ADMIN, ACCOUNTANT, MANAGER)"`
      - `"payload {email, token_version: {from: 0, to: 1}}"`
      - `"unknown → 404; cashier → 403"`
      - `"race: two at once → token_version 2, rows 0→1 and 1→2 in chain order"`

- [ ] **Step 3: Run**
  - Run: `npm run lint && npm run typecheck && npx vitest run test/integration/core/login-lockout.test.ts test/integration/routes/staff.test.ts`
  - Expected: all pass.
- [ ] **Step 4: Commit**
  - `git commit -m "feat(staff): unlock (ACCOUNT_UNLOCKED on the auth chain) and force-logout (token_version bump)"`

### Task 6: Frontend: the add-cashier email box is `type="email"` (A1)

This is a one-attribute fix, with no design work.

**Files** (repo `jewelry_frontend`):
- Modify: `src/app/admin/settings/page.tsx`, the input at about line 398
- Test: `src/app/admin/settings/page.test.tsx`

**Interfaces:** none.

- [ ] **Step 1: Branch and edit**
  - Run `git -C jewelry_frontend switch -c node-backend main`. Use `switch node-backend` if the branch already exists.
  - Set `type={f === "password" ? "password" : f === "email" ? "email" : "text"}`. A browser trims an email input's value, and the backend lower-cases it.
- [ ] **Step 2: Write the test**
  - Add `it("the add-cashier email box is an email field (A1)")`:
    - Render as the existing tests do.
    - Open the Staff tab and click Add Cashier.
    - Expect `getByLabelText(<the staffFields.email label>)` to have `type="email"`.
- [ ] **Step 3: Run**
  - Run, in `jewelry_frontend`: `npx vitest run src/app/admin/settings && npm run lint && npx tsc --noEmit`
  - Expected: all pass.
- [ ] **Step 4: Commit**
  - `git commit -m "fix(settings): add-cashier email box is type=email (A1)"`
  - Do not merge or push. The branch merges in Phase 14 (design §11a.3).

### Task 7: Phase-03 recording and replay

**Files:**
- Modify:
  - `tools/ref/reset-ref.sql`
  - `test/helpers/contract.ts`: export `nullInputs`, moved from the phase-02 test
  - `test/contract/phase-02/auth.contract.test.ts`: import `nullInputs`
- Create: `test/contract/phase-03/requests.json`, `test/contract/phase-03/staff-settings.contract.test.ts`
- Generate: `test/contract/phase-03/recording.json`

**Interfaces:**
- Consumes: `recordPhase`, `replayRecording`, `PlannedDifferences`, `testConfig`, `createTestDatabase`, `seedDatabase`, `hashPassword`, and `buildApp`, which now carries Tasks 3–5.

- [ ] **Step 1: Make the reference deterministic**
  - In `reset-ref.sql`, give the three users explicit `created_at` values:
    - admin `'2026-01-01 00:00:00+00'`
    - `cashier@example.com` `'2026-01-01 00:00:01+00'`
    - `disabled@example.com` `'2026-01-01 00:00:02+00'`
  - Otherwise one `now()` ties them, and the staff list order is up to Postgres.

- [ ] **Step 2: Write `requests.json`**

  Use exactly these steps, in this order. The ids are the reference's. The order is load-bearing:
  - Sections A–C share one behaviour.
  - Section D holds steps where Python and Node both refuse.
  - Section E holds steps where Python accepts or fails with a 500 and Node does otherwise. Nothing reads settings or the staff list after E, so Python's changed state never reaches a step that must match.

```json
[
  { "name": "settings-without-session", "method": "GET", "path": "/api/settings", "cookies": "none" },
  { "name": "staff-without-session", "method": "GET", "path": "/api/staff" },
  { "name": "login-cashier", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.10" }, "body": { "email": "cashier@example.com", "password": "Reference-Pass-2026" } },
  { "name": "settings-as-cashier", "method": "GET", "path": "/api/settings" },
  { "name": "staff-list-as-cashier", "method": "GET", "path": "/api/staff" },
  { "name": "staff-create-as-cashier", "method": "POST", "path": "/api/staff", "body": { "email": "x@example.com", "name": "X", "password": "Long-Enough-2026" } },
  { "name": "settings-patch-as-cashier", "method": "PATCH", "path": "/api/settings", "body": { "vat_percent": "12" } },
  { "name": "unlock-as-cashier", "method": "POST", "path": "/api/staff/ref_cashier_000000000000000000001/unlock" },
  { "name": "force-logout-as-cashier", "method": "POST", "path": "/api/staff/ref_cashier_000000000000000000001/force-logout" },
  { "name": "login-admin", "method": "POST", "path": "/api/auth/login", "headers": { "x-forwarded-for": "192.0.2.11" }, "body": { "email": "owner@example.com", "password": "Reference-Pass-2026" } },

  { "name": "staff-list", "method": "GET", "path": "/api/staff" },
  { "name": "staff-create", "method": "POST", "path": "/api/staff", "body": { "email": "new.cashier@example.com", "name": "New Cashier", "password": "New-Cashier-2026" } },
  { "name": "staff-create-duplicate", "method": "POST", "path": "/api/staff", "body": { "email": "new.cashier@example.com", "name": "Again", "password": "New-Cashier-2026" } },
  { "name": "staff-create-missing-fields", "method": "POST", "path": "/api/staff", "body": {} },
  { "name": "staff-create-name-not-a-string", "method": "POST", "path": "/api/staff", "body": { "email": "x2@example.com", "name": 5, "password": "Long-Enough-2026" } },
  { "name": "staff-list-after-create", "method": "GET", "path": "/api/staff" },
  { "name": "staff-update-name", "method": "PATCH", "path": "/api/staff/ref_cashier_000000000000000000001", "body": { "name": "Sara" } },
  { "name": "staff-update-nulls", "method": "PATCH", "path": "/api/staff/ref_cashier_000000000000000000001", "body": { "name": null, "password": null, "is_active": null } },
  { "name": "staff-update-password", "method": "PATCH", "path": "/api/staff/ref_cashier_000000000000000000001", "body": { "password": "Cashier-Reset-2026" } },
  { "name": "staff-update-deactivate", "method": "PATCH", "path": "/api/staff/ref_cashier_000000000000000000001", "body": { "is_active": false } },
  { "name": "staff-update-reactivate", "method": "PATCH", "path": "/api/staff/ref_cashier_000000000000000000001", "body": { "is_active": true } },
  { "name": "staff-update-admin", "method": "PATCH", "path": "/api/staff/ref_admin_0000000000000000000001", "body": { "name": "X" } },
  { "name": "staff-update-unknown", "method": "PATCH", "path": "/api/staff/no-such-user", "body": { "name": "X" } },
  { "name": "staff-delete", "method": "DELETE", "path": "/api/staff/ref_cashier_000000000000000000001" },
  { "name": "staff-delete-again", "method": "DELETE", "path": "/api/staff/ref_cashier_000000000000000000001" },
  { "name": "staff-delete-admin", "method": "DELETE", "path": "/api/staff/ref_admin_0000000000000000000001" },
  { "name": "staff-delete-unknown", "method": "DELETE", "path": "/api/staff/no-such-user" },
  { "name": "staff-list-after-delete", "method": "GET", "path": "/api/staff" },
  { "name": "staff-unlock", "method": "POST", "path": "/api/staff/ref_cashier_000000000000000000001/unlock" },
  { "name": "staff-unlock-admin", "method": "POST", "path": "/api/staff/ref_admin_0000000000000000000001/unlock" },
  { "name": "staff-unlock-unknown", "method": "POST", "path": "/api/staff/no-such-user/unlock" },
  { "name": "audit-unlocks", "method": "GET", "path": "/api/auth-audit?event_type=ACCOUNT_UNLOCKED" },
  { "name": "staff-force-logout", "method": "POST", "path": "/api/staff/ref_cashier_000000000000000000002/force-logout" },
  { "name": "staff-force-logout-unknown", "method": "POST", "path": "/api/staff/no-such-user/force-logout" },

  { "name": "settings-get", "method": "GET", "path": "/api/settings" },
  { "name": "settings-save-whole-form", "method": "PATCH", "path": "/api/settings", "body": { "id": "singleton", "store_name": "Contract Shop", "store_name_ar": "متجر", "logo_url": null, "address": "Hamra Street", "phone": "+961 1 000000", "vat_number": null, "default_margin_pct": "15.00", "default_making_charge": "25.00", "markup_k18": "0.00", "markup_k21": "0.00", "markup_k24": "0.00", "vat_percent": "11.5", "lbp_exchange_rate": "89500.00", "receipt_footer": "Thank you", "gold_refresh_minutes": 15, "default_buyback_margin_mode": "USD_PER_GRAM", "default_buyback_margin_value": "2.0000", "buyback_rate_drift_pct_max": "2.00", "nisab_grams": "85.000", "max_discount_percent": "0.00", "updated_at": "2026-01-01T00:00:00Z" } },
  { "name": "settings-number-input", "method": "PATCH", "path": "/api/settings", "body": { "lbp_exchange_rate": 90000, "markup_k21": 1.5 } },
  { "name": "settings-auto-post-null", "method": "PATCH", "path": "/api/settings", "body": { "accounting_auto_post_enabled": null, "receipt_footer": "Merci" } },
  { "name": "settings-auto-post-off", "method": "PATCH", "path": "/api/settings", "body": { "accounting_auto_post_enabled": false } },
  { "name": "settings-auto-post-on-without-chart", "method": "PATCH", "path": "/api/settings", "body": { "accounting_auto_post_enabled": true, "receipt_footer": "x" } },
  { "name": "settings-get-after-409", "method": "GET", "path": "/api/settings" },

  { "name": "settings-auto-post-string", "method": "PATCH", "path": "/api/settings", "body": { "accounting_auto_post_enabled": "yes" } },
  { "name": "settings-auto-post-number", "method": "PATCH", "path": "/api/settings", "body": { "accounting_auto_post_enabled": 1 } },
  { "name": "settings-vat-not-a-number", "method": "PATCH", "path": "/api/settings", "body": { "vat_percent": "abc" } },
  { "name": "settings-vat-hex", "method": "PATCH", "path": "/api/settings", "body": { "vat_percent": "0x10" } },
  { "name": "settings-nisab-zero", "method": "PATCH", "path": "/api/settings", "body": { "nisab_grams": "0" } },
  { "name": "settings-max-discount-too-big", "method": "PATCH", "path": "/api/settings", "body": { "max_discount_percent": "150" } },
  { "name": "settings-max-discount-negative", "method": "PATCH", "path": "/api/settings", "body": { "max_discount_percent": "-1" } },
  { "name": "settings-store-name-not-a-string", "method": "PATCH", "path": "/api/settings", "body": { "store_name": 5 } },

  { "name": "settings-vat-negative", "method": "PATCH", "path": "/api/settings", "body": { "vat_percent": "-11" } },
  { "name": "settings-vat-too-big", "method": "PATCH", "path": "/api/settings", "body": { "vat_percent": "1000" } },
  { "name": "settings-vat-exponent", "method": "PATCH", "path": "/api/settings", "body": { "vat_percent": "1e1" } },
  { "name": "settings-vat-three-places", "method": "PATCH", "path": "/api/settings", "body": { "vat_percent": "11.005" } },
  { "name": "settings-lbp-rate-zero", "method": "PATCH", "path": "/api/settings", "body": { "lbp_exchange_rate": "0" } },
  { "name": "settings-making-charge-negative", "method": "PATCH", "path": "/api/settings", "body": { "default_making_charge": "-5" } },
  { "name": "settings-margin-mode-unknown", "method": "PATCH", "path": "/api/settings", "body": { "default_buyback_margin_mode": "FLAT" } },
  { "name": "settings-store-name-null", "method": "PATCH", "path": "/api/settings", "body": { "store_name": null } },
  { "name": "settings-store-name-blank", "method": "PATCH", "path": "/api/settings", "body": { "store_name": "  " } },
  { "name": "settings-percent-margin-over-100", "method": "PATCH", "path": "/api/settings", "body": { "default_buyback_margin_mode": "PERCENT", "default_buyback_margin_value": "120" } },
  { "name": "settings-reset-margin", "method": "PATCH", "path": "/api/settings", "body": { "default_buyback_margin_mode": "USD_PER_GRAM", "default_buyback_margin_value": "2" } },
  { "name": "settings-blank-number", "method": "PATCH", "path": "/api/settings", "body": { "vat_percent": "" } },
  { "name": "settings-refresh-minutes", "method": "PATCH", "path": "/api/settings", "body": { "gold_refresh_minutes": 30 } },
  { "name": "staff-create-mixed-case", "method": "POST", "path": "/api/staff", "body": { "email": "  Mixed.Case@Example.COM ", "name": "Mixed", "password": "Mixed-Case-2026" } },
  { "name": "staff-create-duplicate-other-case", "method": "POST", "path": "/api/staff", "body": { "email": "NEW.CASHIER@example.com", "name": "Again", "password": "New-Cashier-2026" } },
  { "name": "staff-create-short-password", "method": "POST", "path": "/api/staff", "body": { "email": "short@example.com", "name": "Short", "password": "short" } },
  { "name": "staff-create-empty-password", "method": "POST", "path": "/api/staff", "body": { "email": "empty@example.com", "name": "Empty", "password": "" } },
  { "name": "staff-create-not-an-email", "method": "POST", "path": "/api/staff", "body": { "email": "sara", "name": "Sara", "password": "Long-Enough-2026" } },
  { "name": "staff-update-short-password", "method": "PATCH", "path": "/api/staff/ref_cashier_000000000000000000002", "body": { "password": "short" } },
  { "name": "staff-update-empty-password", "method": "PATCH", "path": "/api/staff/ref_cashier_000000000000000000002", "body": { "password": "" } }
]
```

- [ ] **Step 3: Write `staff-settings.contract.test.ts`**
  - **Set up Node with the reference's own users**, so `detail` "unlocked by admin ref_admin_…" and the paths match:
    - Insert the three users with the reference ids, emails, names, roles, `isActive` and `created_at` from `reset-ref.sql`. The hash is `hashPassword('Reference-Pass-2026')`.
    - Then call `seedDatabase(t.db, { email: 'owner@example.com', password })`. The admin already exists, so this only seeds the heads and settings, which equal the reference's.
    - Use Phase 2's config: `TRUST_PROXY: 'true'`, `COOKIE_SECURE: 'false'`, `COOKIE_SAMESITE: 'lax'`, `JWT_EXPIRES_MINUTES: '480'`.
  - **Planned differences.** Each names its finding. `node422(field, type, msg, input, ctx?)` builds Node's `{detail: [{type, loc: ['body', field], msg, input, ctx}]}`, and `unchanged()` returns the recorded `settings-get-after-409` response.

    | Step | Why | Node's answer |
    |---|---|---|
    | `staff-create-missing-fields` | 422 redaction | `nullInputs` |
    | `settings-vat-negative` | A5 | `node422('vat_percent', 'greater_than_equal', …, '-11', {ge: 0})` |
    | `settings-vat-too-big` | A5; Python answers 500 | `less_than_equal` `{le: 100}` |
    | `settings-vat-exponent` | strict decimals | `decimal_parsing` |
    | `settings-vat-three-places` | A5 / strict decimals | `decimal_max_places` `{decimal_places: 2}` |
    | `settings-lbp-rate-zero` | A5 | `greater_than` `{gt: 0}` |
    | `settings-making-charge-negative` | A5 | `greater_than_equal` `{ge: 0}` |
    | `settings-margin-mode-unknown` | A5; Python answers 500 | `enum`, ctx `{expected: "'USD_PER_GRAM' or 'PERCENT'"}` |
    | `settings-store-name-null` | A5 + owner decision 1; Python answers 500 | `node422('store_name', 'string_type', 'Input should be a valid string', null)` |
    | `settings-store-name-blank` | owner decision 1; Python saves the blank | `node422('store_name', 'string_too_short', 'String should have at least 1 character', '  ', {min_length: 1})` |
    | `settings-percent-margin-over-100` | owner decision 2; Python saves it and buybacks fail later | `node422('default_buyback_margin_value', 'less_than', 'Input should be less than 100', '120', {lt: 100})` |
    | `settings-reset-margin` | follows the step above: in Node nothing changed, so the reset is a no-op | Node's 200 with the seeded margin; the recorded body differs only in the margin fields Python had saved |
    | `settings-blank-number` | A5 (blank dropped) | `unchanged()` |
    | `settings-refresh-minutes` | A9 | `unchanged()` |
    | `staff-create-mixed-case` | A1 | the recorded 201 with `email: 'mixed.case@example.com'` |
    | `staff-create-duplicate-other-case` | A1 | 400 `{detail: 'Email already in use'}` |
    | `staff-create-short-password`, `-empty-password` | A2 | `string_too_short`, `{min_length: 8}`, input `null` |
    | `staff-create-not-an-email` | A1 | `value_error`, "value is not a valid email address: An email address must have an @-sign.", ctx `{reason}` |
    | `staff-update-short-password`, `-empty-password` | A2 | as for create |

  - Tests: `"every planned difference names a recorded step"`, and `"Node matches the FastAPI recording for phase 03, apart from the planned fixes"`, as in phase 02.

- [ ] **Step 4: Record**
  1. Start `tools/ref/run-ref.sh &` fresh, because slowapi counts in memory.
  2. Wait until `/health` answers.
  3. Run `psql jewelry_ref -f tools/ref/reset-ref.sql && npm run record -- phase-03`.
  4. Stop uvicorn.
  5. Read `recording.json` and check that each step in sections A–D got the status this plan expects.
     - If a Pydantic `ctx` form or message differs from Task 1's wording, the recording wins.
     - In that case, fix `fields.ts` and its test, not the recording.
- [ ] **Step 5: Run and commit**
  - Run: `npx vitest run test/contract && npm run lint && npm run typecheck && npm test`
  - Expected: all pass.
  - `git commit -m "test(contract): phase-03 recording and replay with planned differences (A1, A2, A5, A9)"`

### Task 8: Phase 3 close-out: coverage, mutation, metrics

**Files:**
- Create: `reports/phase-03.md` (generated)
- Modify:
  - `reports/equivalent-mutants.json`
  - `docs/plans/phase-0-1-followups.md`: mark the Phase 3 item "Done in Phase 3: `src/core/fields.ts`"
  - tests in `test/` wherever mutants survive

- [ ] **Step 1: Run coverage and mutation**
  - Run `npm run test:coverage && npm run mutation`. Mutation runs incremental, on the files this phase added or changed.
  - Kill every survivor with a sharper test, or list it in `equivalent-mutants.json` with a reason.
  - Never lower a target or widen an exclude.
- [ ] **Step 2: Run the metrics gate**
  - Run: `npm run metrics -- phase-03`
  - Expected: exit 0. `src/core` meets 95/90/85, `src/routes` meets 85/80/70, every function has complexity ≤ 10, and there are 0 `tsc`, ESLint or `any` errors.
- [ ] **Step 3: Commit**
  - `git commit -m "chore: phase 03 metrics report"`

**After Task 8, the controller runs:**
1. **Whole-branch review.**
   - Run `superpowers:requesting-code-review` and `ponytail:ponytail-review` on `feat/phase-3-staff-settings`, plus the frontend `node-backend` commit.
2. **`security-audit`** on the changed files: `src/routes/staff/*`, `src/routes/settings/*`, `src/core/fields.ts`, `src/core/login-lockout.ts`, `src/core/auto-post.ts`, migration 0004, and the frontend `page.tsx`. Focus on:
   - authorisation on every route
   - no hash in any response or ledger row
   - mass assignment through extra body keys
   - 422 echoes
3. **`zap-scan`** against `http://localhost:8001`, a local app the owner owns.
4. **`playwright-cli` click-through.**
   - **Setup:** run `npm run db:migrate && npm run db:seed` on `jewelry_dev`, then `npm run dev`. Run the frontend `node-backend` branch on `:3000`.
   - **Steps:**
     1. Sign in as admin.
     2. **Store tab:** save an Arabic store name.
     3. **Pricing tab:**
        - Save VAT `11.5`.
        - VAT `150` shows "… vat_percent: Input should be less than or equal to 100".
        - Clearing a number box and saving keeps its value.
     4. **Receipt tab:** save the footer.
     5. **Accounting tab:** the toggle's enable prompt shows the 409 "chart of accounts is not ready" text. `/accounting/ledger/verify` answers 404 until Phase 6; that is expected.
     6. **Staff tab:**
        - Add a cashier with a short password; the error is shown.
        - Add `Sara@Example.COM` with a valid password; the list shows `sara@example.com`.
     7. Sign out, and sign in as `sara@example.com`.
   - Take screenshots, and fix anything that looks wrong.
5. **Chain checks on the dev database.**
   - `GET /api/auth-audit/verify` answers `intact`.
   - `npx tsx --env-file=.env -e "const {createDb}=await import('./src/db/client.ts');const {verifyInventoryChain}=await import('./src/core/inventory-ledger.ts');const {db,pool}=createDb(process.env.DATABASE_URL);console.log(await verifyInventoryChain(db));await pool.end()"` prints `ok: true`.
6. **`/graphify . --update`** from the project root.
7. **`superpowers:finishing-a-development-branch`** for `backend-new`. The frontend `node-backend` branch stays unmerged until Phase 14.

---

## Self-review

- **Spec coverage:**
  - The 8 routes are in Tasks 3–5.
  - A1: the backend in Task 4, the frontend in Task 6.
  - A2 and A5 are in Tasks 3–4. A9 is in Task 3.
  - The decimal follow-up is in Task 1.
  - The side effects are in Tasks 3–5.
  - D2 (verify by links) is checked after every race.
  - The contract is in Task 7, the close-out and post-steps in Task 8.
  - Python's tests for these features (`test_field_diff`, `test_settings_auto_post_flag`, `test_session_integrity`, `test_password_limits`, and the unlock half of `test_login_throttling`) are ported to the tasks named.
  - The A2 seed half was already done in Phase 1.
- **Types:**
  - `DecimalRule`, `decimalString`, `fieldDiff`, `SettingsRow`, `INVENTORY_EVENT`, `recordUnlock`, `seedSystemAccounts`, `adminCookie` and `ledgerRows` are defined once and used with the same names.
  - Phase 2 names are used as its plan and code document define them.
- **Proportion:** the code blocks are only `requests.json` and the decimal rules, which are decisions. All other steps give signatures, values and test names.

## Owner decisions (2026-12-01)

The owner chose the controller's recommendations for all four open points below:

1. **Blank store name → refused** with a 422 the form shows (`store_name: String should have at least 1 character`); `null` is refused too. Tasks 3 and 7 carry it.
2. **Percentages:** VAT, maximum discount and buyback drift stay capped at 100. The **default sales margin is not capped at 100** (only the column's 999.99). A **PERCENT buyback margin of 100 or more is refused when Settings is saved**, whichever of mode or value changes. Tasks 3 and 7 carry it.
3. **JSON numbers** up to 15 significant digits are accepted by the decimal schema; longer ones are refused. No frontend change. Task 1 carries it, as written.
4. **Staff edit, disable, unlock and force-logout stay API-only** in Phase 3. Buttons for them in the Settings screen are a small follow-up after the rebuild (real day-to-day needs: unlocking a locked cashier, disabling someone who left).

## Open points as originally raised

1. **Blank store name.**
   - The audit's fix says "ignore blanks", so a cleared store name is silently kept as it was.
   - The alternative is a 422 that the form would show as "store_name: …".
   - Default in this plan: **ignored**.
2. **Percentage caps.**
   - All four percentages are capped at 100, including the default margin (A5 says "percentages 0–100").
   - A `PERCENT` buyback margin value is not capped. It is not a column limit and not in the audit.
   - Above 100, a `PERCENT` margin would price a buyback below zero.
   - Should a `PERCENT` margin above 100 be refused? Default: **not added**.
3. **JSON numbers in the decimal schema.** The follow-up says "decimal-string", but the till sends `discount_percent` as a JSON number (Phase 10).
   - Default: accept numbers up to 15 significant digits, which are exact. Refuse anything longer.
   - Strings-only would need a frontend change in Phase 10.
4. **Four staff routes have no screen.** PATCH, DELETE, unlock and force-logout are API-only today. The settings screen only lists and adds cashiers.
   - They are covered by integration tests. Adding buttons would be a new feature, which is a design non-goal.
   - Say if you want them added in a later phase.
