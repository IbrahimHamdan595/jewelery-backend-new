# Phase 4 (gold rate): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-01-node-phase-4-gold-rate.md, "Owner decisions" and "Adjustments"). This file keeps the decisions the controller made on the owner's behalf while building, each with what it costs if wrong, so they outlive the build ledger.

## Decisions during the build

- Pre-flight scan (opus): 72 rows, 26 findings → preflight.md; 2 reproduced plan bugs (R2 DISTINCT ON 42P10; R3 ?range=toString → 500). Ruling: adopt proposed Rulings 1–26 of preflight.md as written (R8 narrows Adjustment 2: textField on `reason` only — no history query string reaches SQL); each dispatch tells the implementer to apply the rulings naming its task — cost if wrong: rework on the named task.
- Task 1: complete (commits 63e9ffe..0741683, review clean). Minor (deferred → final wave): shortcut comment sits in the catch (:80) not at the quoting (:51); no 0–99 month/year or end-side test, no month/year range across the March DST change; dead .padStart(10,'0') (:56); bad tz → misleading 422 (theoretical).
- Carried from Phase 5's pre-flight (its R26): the task that adds the gold_poller_state table (Task 5) must update test/integration/db/migrate.test.ts's table count (46 → 47), or the migrate test goes red.
- Carried to Task 6: reuse the single `rates` cache from app.ts (routes and poller invalidate it); never create a second cache.
- Task 3: implementer DONE c993a32 (48 tests in 3 files; lastLiveRate in gold-rate.ts; createGoldFeed opts {timeoutMs, backoffMs, reference, log}). Carried to Task 5: wire reference: () => lastLiveRate(db) and log: app.log. Note: invalid-JSON branch untested.
- Task 3: complete (commits f1ed142..c993a32, review clean). Minor (deferred → final wave): [worth fixing] invalid-JSON branch untested (stub raw string body mode) + 'unexpected error' branch; [worth fixing, security] fetch follows redirects carrying x-access-token cross-origin — add redirect: 'error'; [worth fixing] cancel unread non-OK bodies (res.body?.cancel()); reference() has no timeout; worst-case ~16 s latency with defaults (Task 6 refresh must know); "connection refused" test exact text may flake in sandboxes; stub 5 s timers not cleared on close.
- Task 4: complete (commits c993a32..8053b3f, review clean). Minor (deferred → final wave): [worth fixing] calendar-invalid ack timestamps pass (epochMicros uses Date.UTC rollover; add a round-trip check — Pydantic would 422); no test pins money() formatting of rate_24k (use '85.1'); `null as never` cast in a test; recordStaleRateAck default clock untested.
- Task 6: complete (commits b69e0ec..db79a14 + frontend b903ef4, review clean, opus + security-audit). Minor (deferred → final wave): [worth fixing] route Beirut-day test not discriminating (seed 80.03 at 2025-03-10T22:30Z); [worth fixing] refresh 502 logs no cause (req.log.warn before mapping); override set_at/cleared_at use now() (tx start) — use clock_timestamp(); cashier + invalid body → 403 test (pins auth before validation); clear-lock test should assert override still active while waiting; frontend serverRefresh has no error handling for the A8 502 (pre-existing → follow-up ticket).
- Carried to Task 7: register "repeated query keys (?range=7d&range=30d) → 422 string_type; FastAPI keeps the last value" as a planned difference (or ignore — frontend never repeats keys).
- Task 7: complete (commits db79a14..35c31e7, review clean). Minor (deferred → final wave): [worth fixing] register entry "rate_24k is written as a money string" cites gold-guard.test.ts but no test pins it (Task 4 review's minor 2 — add the '85.1' case); NOT_IN_THE_RECORDING checks only that pinnedBy files exist (upgrade: grep a key phrase); history-year expectation depends on the recording's fetched_at format.
- Task 8: DONE 4a8fc96 (metrics exit 0: src/core lines 99.8 branches 98.2 mutation 97.9; rest 100/97/98.3; complexity ≤ 10; 0 lint/tsc/any; 62 files / 1059 tests; 13 equivalents added + app.ts:65 re-keyed :77; no src change). First mutation run 113 min under load; stale survivors cleared and re-run twice.
- Live checks: ZAP baseline + playwright click-through + chain check dispatched (throwaway jewelry_p4check, dev mode, frontend :3105 with the same JWT_SECRET, feed stub :8099).
- Live checks (2026-12-03): ZAP baseline on a throwaway database, 0 alerts over 100 requests (authenticated with real admin and cashier sessions); click-through of /admin/gold-price and /pos all pass (override banner, 422 on 4500.125, stale notice at ~1 min and market-closed banner at ~2 min with the feed down, cashier refresh 403, recovery within a minute); verifyInventoryChain ok. Note: ZAP's ${ENV} substitution does not work in request headers, so Phase 3's authenticated ZAP run sent no valid cookie; Phase 5's ZAP run re-covers Phase 3's authenticated routes.

## Pre-flight rulings (all adopted, 2026-12-01)

1. Ruling: **[Setup, before Task 1; again before Task 8] Rebase now onto Phase 3's d7f17b4, and again onto Phase 3's final tip after its Task 8.**
   - Do it now: `git rebase d7f17b4` (or `--onto` the same). The plan commit touches only `docs/`.
   - Before Phase 4's Task 8, rebase onto Phase 3's final tip. Merge `reports/equivalent-mutants.json` by hand, as a JSON array union.

   — The fix wave is already committed (0f05dc2, cddb272, d7f17b4), and Task 6 and Adjustment 2 need `textField`. Rebasing before Task 1 costs nothing. Phase 3's Task 8 will rewrite `equivalent-mutants.json` and `reports/`. — If wrong: Task 6 has no `textField`, and a late rebase conflicts in `fields.ts`, the phase-03 contract test and the reports.
2. Ruling: **[Task 2] `historyDailyCloses` binds the zone once.** Write it as:
   ```sql
   SELECT DISTINCT ON (day) <six point columns>
   FROM (
     SELECT …, (fetched_at AT TIME ZONE ${BEIRUT_TZ})::date AS day
     FROM gold_rate_history
     WHERE fetched_at >= $start AND fetched_at < $end
   ) h
   ORDER BY day, fetched_at DESC
   ```
   Alternatively, a single-level select with the `day` alias in both DISTINCT ON and ORDER BY works too. Keep it a parameter, not `sql.raw`.

   — Drizzle numbers each interpolation separately, and Postgres refuses `$1` vs `$3` with 42P10 (reproduced on 17.12). — If wrong: Task 2's integration test fails at once, and an implementer may splice the zone in as raw SQL.
3. Ruling: **[Task 6] Look up `RANGE_HOURS` by own key only.** Use `const RANGE_HOURS = new Map([['24h', 24], ['7d', 168], ['30d', 720]])`, and pick with `RANGE_HOURS.get(range ?? '24h') ?? 24`. Add `?range=toString` and `?range=__proto__` → 200, the same rows as 24h, to the history test.

   — On a plain object, those keys return Object.prototype members; pg then sends a function's text as `hours`, and the route answers 22P02 → 500. Python's `dict.get` has no prototype. — If wrong: a 500 any signed-in user can trigger, and a security-audit finding.
4. Ruling: **[Tasks 2, 6] Route tests drive the rate cache explicitly.**
   - In `buildApp`, `app.decorate('goldRates', rates)`, typed in a `declare module 'fastify'` block; Phase 5's price lookup can reuse it.
   - Every route test that seeds or deletes rates straight in the database then calls `h.app.goldRates.invalidate()`.
   - The tests that claim invalidation (refresh, set, clear) first GET to prime the cache, then write, then GET straight after.

   — The 1 s cache keeps `null` (503) and old rows. The plan's 503 → seed → 200 and the 10/20/50-minute ages run inside one second, and an unprimed "shows it straight after" passes with `invalidate` deleted. — If wrong: route tests that fail or flake, or invalidation tests that pin nothing.
5. Ruling: **[Task 6] Pin the override lock deterministically.** Keep the `Promise.all` races, since they pin invariants. Add "set and clear wait for `GOLD_OVERRIDE_LOCK_KEY`":
   1. In a separate transaction, take `pg_advisory_xact_lock(key)`.
   2. Start the POST.
   3. Poll `pg_locks` until there is one `advisory` row with `granted = false`.
   4. Commit.
   5. Assert 200 and exactly one active row.

   Do the same for DELETE.

   — The plain race passes with the lock removed whenever the two injects do not overlap, so a Stryker mutant that drops the lock can survive. Polling `pg_locks` needs no sleeps. — If wrong: the lock that Review Focus 3 is about stays unpinned.
6. Ruling: **[Task 2; Adjustment 1] 0005 deactivates duplicates before the unique index, and drizzle-kit runs with a dummy URL.**
   - Run `DATABASE_URL=postgres://unused/x npx drizzle-kit generate --name gold_override_one_active`.
   - Hand-add this above the `CREATE UNIQUE INDEX`, with a one-line comment as `src/db/README.md` asks for hand additions:
     ```sql
     UPDATE gold_rate_overrides SET is_active = false, cleared_at = now()
     WHERE is_active AND id <> (
       SELECT id FROM gold_rate_overrides WHERE is_active ORDER BY set_at DESC, id DESC LIMIT 1
     );--> statement-breakpoint
     ```
   - Re-apply the hand edit whenever Adjustment 1 forces a regenerate.

   — The plan itself says Python can leave two active overrides, and `CREATE UNIQUE INDEX` then fails on Neon at cutover. `drizzle.config.ts` throws without `DATABASE_URL`, and this worktree has no `.env`. — If wrong: the Phase 14 migration stops on a duplicate key until someone fixes the data by hand.
7. Ruling: **[Task 7] Phase-04 gets an enumerated `NOT_IN_THE_RECORDING` register (Adjustment 5).** Each entry names its `pinnedBy` file, which must exist:

   | Difference | Pinned by |
   |---|---|
   | • No rate → 503.<br>• A 502 writes no history row and no ledger row.<br>• Reason trimmed, whitespace-only refused (decision 4).<br>• NUL in `reason` → 422 (Python saves it).<br>• Exponent and hex rates refused.<br>• The refresh payload holds the stored rate (84.33, not 84.325).<br>• Clear writes a row only when an override was active (decision 1).<br>• `/api/gold-price/` → 404 (Python 307). | `test/integration/routes/gold-price.test.ts` |
   | One active override (unique index) | `test/integration/core/gold-rate.test.ts` |
   | Feed values checked, and plausibility (decision 3) | `test/integration/core/gold-feed.test.ts` |
   | One poll per interval, a shared failure count, the recovered message quoting the stored rate | `test/integration/jobs/gold-poller.test.ts` |
   | `allowed_mentions: {parse: []}` | `test/unit/core/notify.test.ts` |
   | `YYYY-MM-DD` only | `test/unit/core/daterange.test.ts` |
   | Zone-less ack refused, `rate_24k` written as a money string | `test/unit/core/gold-guard.test.ts` |

   Correct owner decision 4's "a planned difference in Task 7" to "registered, not recorded". Its "stored" means the ledger payload: there is no `reason` column.

   — Global Constraints says "recorded or tested", but Task 7 lists only the recorded half, and decision 4 has no step. — If wrong: Phase 2's F16 finding (unregistered differences) comes back.
8. Ruling: **[Task 6, narrowing Adjustment 2] `textField` on `reason` only.** The history parameters stay `z.string().optional()`. Pin it with one test:
   - `?granularity=day&date=%00` → 422 `"Invalid date '\u0000'; expected YYYY-MM-DD"`.
   - `?range=%00` → 200, the 24h rows.

   — None of them reaches SQL. `date` must match `^\d{4}-\d{2}-\d{2}$` before any query, `granularity` is only compared, and `range` is a map key (R3). `textField` would replace Python's string 422 and its 24h fallback with a list-shaped `value_error`, which would then need registering. On `reason`, keep `textField` by choice: the `json` payload stores a NUL without a 500, so it goes in the R7 register. — If wrong: nothing breaks either way (there is no 500 path); you get one more registered difference.
9. Ruling: **[Task 6] The frontend commit is an explicit Step 6 of Task 6.**
   - Repo and branch: `jewelry_frontend`, branch `node-backend` (c754e60, checked out).
   - `src/components/shared/GoldRateCard.tsx` hides **both** stale Refresh buttons (compact and full) unless the user is an admin, using the existing `src/lib/access.ts`.
   - One test in `GoldRateCard.test.tsx`: "the Refresh button is hidden for a cashier and shown for an admin".
   - Run that file, plus the frontend lint (warning limit) and `tsc`. Make it its own commit.

   — The Change list and decision 2 put this in Task 6, but Task 6's Files, Steps, Run and Commit never mention it. — If wrong: decision 2 is skipped silently, and the Task 8 click-through contradicts it.
10. Ruling: **[Task 8 post-steps] The click-through runs on a throwaway database and checks decision 2.**
    - Use a throwaway local database, with `DATABASE_URL`, `JWT_SECRET`, `ENVIRONMENT=development` and the `GOLD_*` variables passed explicitly (Phase 3's ruling), not `jewelry_dev`.
    - The chain check runs on that same database.
    - POS step 3 becomes: "the stale Refresh button is absent for the cashier and present for the admin".

    — `npm run dev` here has no `.env`. A 1-minute poller against the stub would write fake 85.18 rows into the owner's dev history. Decision 2 removed the button that the 403 check expects. — If wrong: polluted dev data, and a click-through step that fails by design.
11. Ruling: **[Tasks 3, 5] Timing tests carry wide margins.**
    - "a slow feed is cut off": `delayMs: 5000`, timeout 200, backoff 10; assert `FeedsDownError` within 2500 ms. Without the timeout it would take at least 20 s.
    - "a hanging webhook": the stub never answers and `timeoutMs` is 100. Assert that `alert()` returns `undefined` synchronously and that `flush()` resolves within 2000 ms. The timeout is proven by `flush` resolving at all.
    - Each stub's `close()` calls `closeAllConnections()`.

    — 0.83 s against 1 s is flaky under load, and "within `timeoutMs`" can never pass. — If wrong: red runs during other phases' mutation runs.
12. Ruling: **[Task 5] Poller tests use a fast feed.** Build it with `createGoldFeed({ apiUrl: stub.goldapiUrl, apiKey: 'k', goldpriceUrl: stub.goldpriceUrl }, { timeoutMs: 500, backoffMs: 10 })`. The app-level "polls once on ready" test keeps the app's own feed.

    — With the defaults, each failing tick waits 1–1.5 s, and the 3-failure / 4th / recovery test alone waits about 6–8 s, multiplied under Stryker. — If wrong: a slow suite and a slow mutation run.
13. Ruling: **[Tasks 3, 5, 6] `FeedStub.mode(m)` also resets the counters.** It clears `hits`, `headers` and any `failTimes` left over, and every test starts with `stub.mode('up')`.

    — The plan asserts exact hit counts against one stub per file, so the counts accumulate. `/__mode` resetting counters is harmless to the recorder. — If wrong: the counts are off, and the tests get rewritten to deltas.
14. Ruling: **[Task 3] The bounds apply to the value that will be stored.**
    - GoldAPI: refuse unless `0 < roundHalfUp(v, 2) < 100000000`.
    - goldprice: refuse unless the half-even gram value is in the same range.
    - Add `0.004` → `FeedValueError` to "parseGoldapi refuses nonsense".

    — The plan checks the raw `v > 0`, so 0.004 passes and is stored as 0.00. With no plausibility reference (the first poll, or 24 h with no live row), every price would then be 0. — If wrong: a zero rate on a rare feed glitch.
15. Ruling: **[Tasks 3, 5] The feed gets a logger, and `lastLiveRate` lives with the history queries.**
    - `createGoldFeed` options gain `log?: Pick<FastifyBaseLogger, 'warn'>`, used only when `reference()` throws; `app.ts` passes `app.log`.
    - `lastLiveRate` goes in `src/core/gold-rate.ts`, and its test in `test/integration/core/gold-rate.test.ts`. `gold-feed.ts` stays HTTP-only.

    — The plan says a `reference()` error "is logged", but the interface carries no logger. `lastLiveRate` is the same kind of `gold_rate_history` probe as Task 2's queries. — If wrong: a silent swallow, or a stray `console` call, and a database import in the HTTP client.
16. Ruling: **[Task 5] `test/integration/app.test.ts` passes `GOLD_POLLER_ENABLED: 'false'` in its `loadConfig` calls.** Add the file to Task 5's Files.

    — It bypasses `testConfig`, so the default `true` starts a poller on the first inject. Its claim fails on `postgres://invalid:1/none`, and `preClose` then waits for that tick. No real feed is reached, because the claim fails first. — If wrong: a slower, noisier `app.test.ts`, and possibly a hook timeout.
17. Ruling: **[Task 5] Test the discord config.** Add to `test/unit/config.test.ts`:
    - Both variables default to `''`.
    - `DISCORD_WEBHOOK_URL=ftp://x` throws, naming the variable.

    Run that file in Task 5's Step 3.

    — Task 5 changes `src/config.ts` but tests and runs nothing for it, and branches in `src/config.ts` count toward the 85/80 targets. — If wrong: the new branches surface as uncovered at Task 8.
18. Ruling: **[Task 5] One unit test covers the interval path.** In `test/unit/jobs/gold-poller.test.ts`:
    - Use `vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })` and a fake `Db` whose first `execute` stays pending.
    - Advance `refreshMinutes × 60_000`: no second claim while the first runs.
    - Resolve, then advance again: a second claim.
    - `stop()`: the interval is cleared.

    — The integration tests use 60 s intervals, so the timer callback and its skip branch never run. — If wrong: coverage and mutation gaps in `src/jobs` found late, or a dead branch.
19. Ruling: **[Tasks 2, 3] Split the two functions that would pass complexity 10.**
    - `fetchFeed` = `attempt(url, headers, parse)`, which returns a value or a classified failure (`retry` or `final`), plus a 2-attempt loop. Plausibility stays a separate `checkPlausible(v, ref)` that uses `Dec`, so exactly 20.00% passes.
    - The gold config uses two helpers, `wholeAtLeast1(name, raw, fallback)` and `httpUrl(name, raw, fallback)`. Empty means unset, as the house rule says.

    — As single functions they reach about 11–13 decision points, and the metrics gate fails at 11. — If wrong: rework at Task 8.
20. Ruling: **[Tasks 2, 4] One age helper, and the exports for later phases get exercised.**
    - Export `ageMicros(fetchedAt, nowMs)` from `gold-rate.ts`; `rateFlags` and `ageMinutes` both use it.
    - Give `staleRateAckField` one unit case: undefined, null and a zoned value pass; a zone-less value fails.

    — The arithmetic would otherwise be written twice, and Phase 3's review made it drop exports that no test used (M5). — If wrong: a review comment and a small fix-up.
21. Ruling: **[Task 7] `seed-gold.sql` is a single guarded `DO $$ … $$` statement.**
    - It raises unless `current_database() = 'jewelry_ref' OR current_database() LIKE 'jewelry\_test\_%'`, then runs the INSERT inside the same block.
    - It stays one statement, so `db.execute(sql.raw(…))` still runs it, and psql cannot run the INSERT after a failed guard.

    — The plan guards it with a comment only. Without `ON_ERROR_STOP`, psql runs a separate INSERT even after a failed check. — If wrong: a slip against `jewelry_dev` or Neon plants fake rates in history for good.
22. Ruling: **[Task 7] Move `node422` into `test/helpers/contract.ts`** beside `nullInputs` and `noContentType`. Phase-03 imports it in the same commit as `seedReferenceUsers`.

    — Otherwise phase-04 would carry a second copy of a helper that already exists. — If wrong: duplicated test code gets flagged in review.
23. Ruling: **[Task 1] Build calendar dates with `setUTCFullYear`, not `Date.UTC`.**
    - One helper: `new Date(0)`, then `.setUTCFullYear(y, m - 1, d)`. Use it in the round-trip check, in `localMidnightUtc` and in the `resolveRange` arithmetic.
    - `offsetMinutes` parses `±HH:MM`.
    - Add: day `0050-01-01` starts at `0049-12-31T21:38:00.000Z`, which matches Python 3.12.

    — `Date.UTC` maps years 0–99 to 1900–1999, so `0050-01-01` would answer 422 where Python answers 200. `daterange` is shared with Phases 5+. — If wrong: a harmless divergence on absurd dates, carried into later phases.
24. Ruling: **[Task 8; Adjustment 6] Seed Stryker from the newest incremental file.** After Phase 3's Task 8 mutation run, copy `backend-new-phase-3/reports/mutation/stryker-incremental.json`. Use `backend-new`'s copy only if Phase 3's run has not happened yet.

    — Today both copies predate Phase 3's code, so seeding from the main checkout re-mutates Phase 3's files. — If wrong: extra CPU hours while other phases need the machine.
25. Ruling: **[Task 5] Accept the restart gap, and write it down.** Add one README line under "Gold rate": "After a restart inside the interval, the next poll can come up to one interval late; the rate may show `is_stale` meanwhile (`market_closed` is not reached)."

    — Python polls on every start. The claim skips a start inside the interval. On a single instance, a deploy can leave the rate up to about 29 minutes old, which turns the "stale" badge yellow for a while. Fixing it needs a due-time timer (more code). Ticking more often would keep Neon from scaling to zero. — If wrong: the owner sees a yellow badge after deploys and asks for the due-time timer.
26. Ruling: **[Tasks 2, 6] Test hygiene.**
    - "unknown keys are ignored" sends `{rate_24k: '85', reason: 'feed check', is_active: false, set_by: 'x', id: 'y'}`. It asserts that the stored row's `set_by` is the admin, `is_active` is true, and `id` is not `'y'`.
    - The cashier cookie is made once per file, in `beforeAll` (bcrypt).
    - Seeded live rates stay within 20% of the stub's 85.18. Otherwise the refresh tests get a plausibility 502 (decision 3).
    - `seedRate` ages rows on the database clock (`now() - make_interval(mins => n)`), the same clock as `historySince`.

    — Otherwise these are vacuous, slow, or produce confusing 502s. — If wrong: weak tests, or time lost debugging a 502.

---
Skills and tools used: none loaded; this was a read-only scan. I used Read and Bash: git, grep and cat over the plan, the worktree, Phase 3's worktree and SDD folder, the Python reference and the frontend. I also ran four checks:
- The reference venv (Python 3.12.16) for date errors and Beirut midnights.
- `psql` against local Postgres 17.12, with PREPARE and a TEMP table in a rolled-back transaction, for DISTINCT ON and the partial unique index.
- One-liners in Node 26.13 for `Date.UTC`, the Intl offsets and the plain-object lookups.

Not checked: no test suite, `tsc` or drizzle-kit was run (the CPU belongs to other work). I did not check Fastify's `preClose`/`onReady` order, undici's handling of a body read under `AbortSignal.timeout`, or Zod 4's ordering of `.refine().trim()` against Context7. Pydantic's `ctx` form for `gt` on a `Decimal` is inferred, and the recording decides it in Task 7.
