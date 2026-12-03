# Phase 3 (staff and settings): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-01-node-phase-3-staff-settings.md, "Owner decisions" and "Adjustments"). This file keeps the decisions the controller made on the owner's behalf while building, each with what it costs if wrong, so they outlive the build ledger.

## Decisions during the build

- Task 8 order (Adjustment 5, leaner close-out): (1) whole-branch review (opus: requesting-code-review + ponytail-review + security-audit lens, frontend c754e60 included, triage of deferred minors) → ONE fix wave (incl. the [worth fixing] minors) → one scoped re-review; (2) Task 8 implementer: coverage + one mutation run (incremental file seeded from backend-new, Ruling 21 — done 19:05) + survivors + metrics → reports/phase-03.md + followups "Done in Phase 3"; (3) ZAP + playwright click-through + chain checks. Ruling: the click-through and ZAP use a throwaway local database (not jewelry_dev) with env passed explicitly, as in Phase 2 — the worktree has no .env and the owner's dev data stays untouched — cost if wrong: the dev DB still needs `npm run db:migrate` for 0003/0004 later. (4) graphify --update, finish (squash merge, push).
- Ruling: NUL is refused at the field level with one shared `textField` (src/core/fields.ts) used by every free-text input incl. staffParams.id AND Phase 2's /api/auth-audit string query filters (same bug, same root cause); no DB-error (22021) backstop mapping — a backstop would hide which field is wrong and invents a 422 shape with no loc — cost if wrong: a future text field that skips textField can still 500.
- Ruling: the COLUMN map gets a pinning test (all 20 keys distinct, response + stored row); it is NOT re-derived from getTableColumns — smallest change, no refactor at the close — cost if wrong: ~18 lines of map stay.
- I2 residual window: a correct guess already queued on the user-row lock behind the 5th failure can acquire the lock between the main transaction's rollback and recordChangePasswordFailure's separate transaction, read the old tokenVersion and change the password; the in-lock check is also not deterministically pinned (force-logout test is sequential; concurrent probe asserts invariants only) — Ruling: real but bounded (needs a correct guess queued at that instant; 5/min per-account limiter), not load-bearing for any task; no second fix wave per the process; surface to the owner at finish with the recommended fix: record the failure (and the bump) inside the SAME locked transaction (return a result, commit, then throw 400) plus a deterministic test (hold the row lock in a test transaction, fire change-password, bump tokenVersion, commit → 401) — cost if wrong: until fixed, a stolen session can get ≤ 4 extra in-flight guesses in one burst.
- Ruling: un-park the I2 residual — real and load-bearing (blocks the gate) — fix in src: change-password records a wrong guess INSIDE the same locked transaction (the handler returns a "wrong" outcome, the transaction commits the failure row and any bump, then the route throws 400); recordChangePasswordFailure runs in that tx (re-taking the already-held row lock is harmless); fail-closed kept (a failed write throws → 500). Replace the racy probe test with a deterministic ordered test (hold the user row lock in a test transaction, queue the 5th wrong guess, then the correct one, release: 400 then 401, password unchanged, one "session ended" row) — the old "never a 200" invariant is not true in every ordering (a correct guess processed BEFORE the 5th failure legitimately succeeds) — cost if wrong: one more scoped re-review.
- Parked then un-parked: the change-password in-flight race (a correct guess queued behind the 5th failure). Fixed in a216998 by recording the failure inside the same locked transaction; pinned by a deterministic ordered test.

## Pre-flight rulings (all 25 adopted as proposed, 2026-12-02)


1. Ruling: **[Task 5, phase-02 contract] The phase-02 replay absorbs the change-password limit.** In the same commit as the Adjustment 3 code, add three planned differences to `test/contract/phase-02/auth.contract.test.ts`, each with the why "L3: a wrong current password is recorded (Python writes nothing)":
   - `audit-list`: insert one `PASSWORD_CHANGE_FAILED` item just after the newest `PASSWORD_CHANGED`, copying its `claimed_email`, `client_ip` and `user_agent`, with `detail` per R3, and set `total` to 19.
   - `audit-verify`: `total_rows` and `head_row_count` +1 (the hashes are masked already).
   - `audit-list-after-logouts`: compose with the existing A3 expect; insert the same item, so the net `total` is unchanged.

   In phase-03, list L3 under `NOT_IN_THE_RECORDING`, pinned by `change-password-limit.test.ts`, not under `planned`. — Recorded step 28 now writes a row Python never wrote, and phase-03 has no change-password step to name. — If wrong: the phase-02 contract is red from Task 5 until someone notices; an over-broad expect could hide a real audit-list regression, so insert exactly one item.
2. Ruling: **[Task 5] Count under the user-row lock, then append once.** Put the logic in `recordChangePasswordFailure(tx, user, who, now = Date.now())` in `src/core/login-lockout.ts`:
   1. Lock the user row (`for('no key update')`, R8).
   2. Read the prior failures with `lockoutQuery(tx, email, [PASSWORD_CHANGE_FAILED], before(now, WINDOW_MS), 4)`.
   3. `end = prior.length + 1 >= 5`.
   4. Append one row with its final `detail`.
   5. If `end`, set `token_version + 1, updated_at = now()`.

   The route catches only the 400, runs this in a new transaction, and rethrows the 400. — The detail is hashed into the chain row, so it must be known before the append. Every `PASSWORD_CHANGE_FAILED` for that email is written under the user-row lock, so counting before the head lock is race-free (two racing guesses count 4 and 5). The `now` parameter lets the "older than 15 minutes" test run without a clock, as `login-lockout.test.ts` does. — If wrong: taking the Adjustment literally means rewriting a chained row (which breaks verify) or adding a second event row (which changes the audit list and R1).
3. Ruling: **[Task 5] End the session at ≥ 5 in the window, with no reset.** The 5th wrong guess, and every later one within the same 15 minutes, ends the sessions. Failures 1–4 get `detail: 'wrong current password'`. Pin this with a test: "a 6th within the window ends the new session too". — This is the smallest code (one bounded query), it fails closed, and a stolen cookie can never reset its own count. — If wrong: if the owner wants a reset on a successful change or login, it is a one-line change to the event list, as `consecutiveFailures` already does.
4. Ruling: **[Task 5] Adjustment 3 becomes its own step and commit.**
   - Files: `src/core/auth-audit.ts` (`AUTH_EVENT.PASSWORD_CHANGE_FAILED`), `src/core/login-lockout.ts` (export `WINDOW_MS`, the failure window, not `DURATION_MS`; plus `CHANGE_PASSWORD_MAX_FAILURES` and R2's function), `src/routes/auth/routes.ts`, the phase-02 contract (R1), and a new `test/integration/routes/change-password-limit.test.ts`. Keep `auth-hardening.test.ts` for F1–F9.
   - Run those plus `test/integration/core/login-lockout.test.ts`, `auth.test.ts`, `auth-edges.test.ts` and `test/contract/phase-02`.

   — Task 5's Files, Run, Commit and the Change list name none of this. — If wrong: one commit mixes staff routes with auth changes, and a red phase-02 replay goes unseen.
5. Ruling: **[Tasks 1, 4] `passwordField` on staff update too.** Use `staffUpdateBody.password = passwordField.nullable().optional()`, and add "a NUL in the password → 422 `value_error`, input null" for create and update in `staff.test.ts`. — Adjustment 2 names create only, and `hashPassword` throws `RangeError` on a NUL. — If wrong: an admin route answers 500.
6. Ruling: **[Task 1] Run the moved rules' pins and unit-test them in core.** Step 4 also runs `auth-edges.test.ts`, `auth-hardening.test.ts` and `test/contract/phase-02` (single files, which Adjustment 6 allows). `fields.test.ts` adds "255 characters → `value_error` 'The email address is too long.'; 254 accepted" and "`passwordField` refuses a NUL". — The rules now live in `src/core` (95/90/85 targets), and their only pins are integration files that Task 1 does not run. — If wrong: an F8 regression surfaces only at the first full run.
7. Ruling: **[Global Constraints] Correct the change-password sentence; do not refactor Phase 2.** Reword it as "except change-password, which verifies and hashes under the user-row lock on purpose (two racing changes check the same current hash in turn)". Phase 3's new failure transaction runs no bcrypt. — `routes.ts:121–126` contradicts the sentence. — If wrong: a reviewer files the mismatch as a bug, or an implementer moves bcrypt out of the lock and reopens the race.
8. Ruling: **[Tasks 4, 5] User-row locks use `FOR NO KEY UPDATE`.** Use `.for('no key update')` for the staff PATCH lock and Adjustment 3's lock. Optionally change the existing `.for('update')` at `routes.ts:123` the same way. The Global Constraints lock order stays (business row, then ledger head). — Each `inventory_ledger` append takes `FOR KEY SHARE` on its actor's `users` row through the FK while it holds the ledger head. `FOR UPDATE` blocks that, so "PATCH holds the cashier row and waits for the head" plus "the cashier's own sale holds the head and waits for key-share" deadlocks (40P01 → 500). `NO KEY UPDATE` still serialises every edit of the row. Drizzle 0.45's `LockStrength` has `'no key update'`. — If wrong: nothing in Phase 3 changes; skipping it leaves a latent deadlock for the sales phases.
9. Ruling: **[Task 5] One capped `who()` for every auth-audit row.** Move `who(req, claimedEmail)` and `MAX_USER_AGENT` out of `src/routes/auth/routes.ts` into `src/core/auth-audit.ts`, typed on `{ ip, socket, headers }` like `clientIp`. Use it in the auth routes, to build unlock's `from`, and for the L3 row. — Task 5's `req.headers['user-agent'] ?? null` undoes F4 for `ACCOUNT_UNLOCKED`, and a copy would duplicate the cap. — If wrong: uncapped UA rows, and duplicate code flagged in review.
10. Ruling: **[Task 7] Five 204 steps get the Content-Type difference.** Move `noContentType` beside `nullInputs` in `test/helpers/contract.ts`. Add `staff-delete`, `staff-delete-again`, `staff-unlock`, `staff-unlock-admin` and `staff-force-logout` to phase-03 `planned`, with why "a 204 carries no Content-Type in Node (Starlette labels the empty body application/json)". Drop any entry the recording shows without a content type (the recording wins). — Python's routes use `status_code=204` like logout, whose recording carries `application/json`. — If wrong: five red replay steps.
11. Ruling: **[Task 7] `settings-reset-margin` expects `unchanged()`.** — The recorded body carries Python's accumulated section-E state (VAT 11.01, LBP 0.00, making −5.00, store name "  "), while its margin fields already equal Node's. Node's PATCH there is a no-op on unchanged settings. The plan's "differs only in the margin fields" is backwards. — If wrong: a red step, or an expect function that rebuilds Python's state.
12. Ruling: **[Tasks 3, 7] The cross-field 422 echoes the normalised or stored string.** The input is `'120.0000'` when sent and `'150.0000'` when stored. Change Task 7's `settings-percent-margin-over-100` row from `'120'` to `'120.0000'`, and write Task 3's tests to match. — The validator replaces `req.body` with Zod's output before the handler runs. Keeping the raw `'120'` needs a hook that stashes the body. — If wrong: a cosmetic echo difference in one 422.
13. Ruling: **[Task 3] Widen `HttpError.detail` to accept `ValidationDetail[]`.** This is a type-only change in `src/core/http-errors.ts`, and `ownAnswer` already sends `{detail}`. Throw `new HttpError(422, [{ type: 'less_than', loc: ['body', 'default_buyback_margin_value'], msg, input, ctx: { lt: 100 } }])`. — The current type names no list, so the handler would need a cast or a new error class. — If wrong: a cast that hides a malformed 422.
14. Ruling: **[Task 7] Phase-03 gets its own `NOT_IN_THE_RECORDING` register.** Copy the phase-02 pattern and its "pinned by a test that exists" check. List each difference with its `pinnedBy` file:

    | Difference | Pinned by |
    |---|---|
    | L3 change-password limit | `change-password-limit.test.ts` |
    | Strict `is_active`, 72-byte precedence, one bump per request, double-delete one row, create race 400, unlock UA cap, `/api/staff/` 404 | `staff.test.ts` |
    | Beirut month | `test/integration/core/auto-post.test.ts` |
    | Bounds checked before digit counts | `test/unit/core/fields.test.ts` |
    | Settings `from` equals the previous `to`; `/api/settings/` 404 | `settings.test.ts` |

    — Global Constraints says every planned difference "is recorded or tested, naming its finding", but Task 7 specifies only the recorded half. — If wrong: Phase 2's F16 review finding comes back.
15. Ruling: **[Task 4] Three missing staff tests.** Add to `staff.test.ts`:
    - "`is_active` `'yes'`, `1`, `'true'` → 422 `bool_type`, nothing changed"
    - "a 73-byte password on an unknown id → 422 (Python 404) and on a duplicate email → 422 (Python 400)"
    - "password plus `is_active: false` in one PATCH → `token_version` +1 once, one `STAFF_UPDATED`"

    — These are planned differences with no test: `z.coerce.boolean()` or a double bump would pass. — If wrong: three unpinned behaviours.
16. Ruling: **[Task 3] Make the no-op tests able to fail.**
    - Flag tests: seed the chart, switch the flag on, then PATCH without it, or with `null` plus `receipt_footer`. Assert the flag is still `true`.
    - Address: set it to `'Hamra'`, then send `''` and expect `''`.
    - Unknown keys: send `id: 'other'`, `gold_refresh_minutes: 30`, `updated_at: '2000-01-01T00:00:00Z'` and `foo: 1`. Assert `singleton`, `15`, and an unmoved `updated_at`.

    — From the seeded `false` or `''`, the plan's versions pass even when null or absent writes `false`, or when `''` is dropped. — If wrong: tests that pin nothing.
17. Ruling: **[Tasks 1, 4] Split along the spec's own steps.**
    - `decimalString` = `readDecimal(input)` (type, look-alikes, −0) + `boundIssue(d, rule)` + `digitIssue(d, rule)`, with the output via `money.ts`'s `toScale`.
    - Staff PATCH = a pure `staffChange(row, body, hash) → { diff, set, revoke }` plus a thin handler.

    — As one function each, they run to about 12 and 11 decision points, and the metrics gate fails at 11. — If wrong: rework at Task 8.
18. Ruling: **[Task 2] `seedSystemAccounts` passes `id: newId()`.** — `gl_accounts.id` is NOT NULL with no default, and the plan's column list omits it. — If wrong: a `tsc` error, caught at once.
19. Ruling: **[Task 3] Settings schema shape.**
    - Every key is `.optional()`.
    - Two preprocess helpers: `dropNull` (the flag, `address`, `phone`) and `dropBlank` (null or trimmed `''`: the decimals and the mode).
    - `store_name` gets its own trimmed length-1 refine, with the singular "String should have at least 1 character" and ctx `{min_length: 1}`.

    — Read literally, the table's `z.string().nullable()` answers "Field required" on every save that omits `store_name_ar` (Zod 4.6.7), one preprocess would drop a `''` flag instead of refusing it, and `minChars(1)` prints "1 characters". — If wrong: whole-form saves from other tabs fail with 422.
20. Ruling: **[Task 1] `decimalString(undefined)` answers `missing`.** That is `{type: 'missing', msg: 'Field required'}`: one line plus one unit case. — No Phase 3 field is affected (all are optional), but a required money field in a later phase would answer `decimal_type`. — If wrong: a later phase's 422 wording drifts from FastAPI's (or it is deferred to that phase, at the same cost).
21. Ruling: **[Task 8] Seed Stryker's incremental file before the single run.** After Phase 2's run ends, copy `backend-new/reports/mutation/stryker-incremental.json` to `backend-new-phase-3/reports/mutation/`. — The file is gitignored and missing here, so "incremental" would mutate all of `src/`, Phases 1–2 included. — If wrong: hours of CPU for a full run.
22. Ruling: **[Task 4, rebase] Regenerate 0004 on a journal conflict.** If `main` gains a migration before the rebase, drop Phase 3's `0004_*` SQL, snapshot and journal entry, rebase, and re-run `npx drizzle-kit generate --name users_email_lower`. Never hand-merge `_journal.json`. — Today's numbering is right, but Phase 2 is not merged yet. — If wrong: two idx-4 migrations, and `db:migrate` fails.
23. Ruling: **[Task 5] "for any role" means the target.** Unlock and force-logout keep `preValidation: auth.requireAdmin` and look the target up with no role filter, as Python does. — Read as the caller, it would open two session-ending routes to every signed-in user. Task 5's own "cashier → 403" tests show the intended reading. — If wrong: privilege escalation (low risk, since the tests pin it).
24. Ruling: **[Tasks 3, 4] `prefixTrailingSlash: 'no-slash'` on every `/` route.** That covers GET and PATCH `/api/settings`, and GET and POST `/api/staff`. Add "`/api/settings/` and `/api/staff/` → 404" tests. — Fastify's default `'both'` registers the slash form for PATCH and POST, against the inherited "trailing slash → 404". — If wrong: two routes drift from the register (FastAPI answers 307).
25. Ruling: **[Plan-wide, Task 3] Owner decision 1 wins over the stale A5 bullets.** Edit the planned-differences list (and the controller's `global-constraints.md`) to say:
    - a blank decimal or mode is dropped, and `null` for `address`, `phone`, a decimal or the flag is dropped;
    - a blank or null `store_name` is refused with 422 (owner decision 1);
    - a PERCENT buyback margin ≥ 100 is refused (owner decision 2).

    — The binding constraints file still says a blank `store_name` is dropped, which contradicts Tasks 3 and 7. — If wrong: an implementer following the "binds every task" file drops blanks, and Task 3's tests and Task 7's planned rows fail.

---
Skills and tools used: none loaded (this is a read-only scan). I used Read and Bash (git, grep, sed, cat, ls, plus two small Python scripts run in isolated mode) over the plan, the worktree, the Python reference, the installed FastAPI and Zod sources, Drizzle's types and the frontend file.
Not checked: no tests, `tsc` or drizzle-kit were run (the CPU is owned by Phase 2's mutation run). I did not check the Zod and Drizzle behaviour cited above against Context7; it was read from `node_modules` (4.6.7 and 0.45.4). The section-E Python state in R11 is inferred from Python's schema and code, not from a recording, because phase-03 is not recorded yet.
