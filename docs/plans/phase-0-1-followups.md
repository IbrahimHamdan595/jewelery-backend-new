# Phase 0–1: decisions made and follow-ups

This is the record of decisions made while building Phase 0 (reference and tools) and Phase 1 (foundation). It also lists what was deliberately left for later phases. Read it before planning Phase 2.

## Decisions made during the build

Each entry gives the decision, the reason, and what it costs if the decision turns out wrong.

1. **Machine setup done directly.** Homebrew Postgres 17, uv, pango and the two local databases were set up by hand, without a subagent or review, because it changes no repo files. *If wrong:* nothing.
2. **Schema dump file location.** The schema dump went to `tools/ref/schema-dump.sql` first, then into Drizzle's custom baseline migration, because drizzle-kit would clash on the file name. *If wrong:* one file move.
3. **The dump is the source of truth for table counts.** It has 45 tables and 13 triggers, matching the audit. *If wrong:* one test constant.
4. **Recorder signature.** `recordPhase(phase, baseUrl = 'http://localhost:8000', rootDir = process.cwd())`, so tests can record into a temporary folder. *If wrong:* a signature tweak.
5. **Branch.** Work is on `feat/phase-0-1-foundation` in the new repo; `main` has one empty commit. *If wrong:* nothing.
6. **Fastify's own 4xx errors keep their status.** A wrong content type answers 415, not FastAPI's 422. The frontend always sends JSON, so only misuse of the API sees 415. *If wrong:* one status code.
7. **Writing to the chain requires a transaction.** `appendInventoryEvent` accepts only a transaction (`Tx`). Read-only verification accepts the database or a transaction (`DbOrTx`). *If wrong:* callers wrap their writes in `db.transaction`.
8. **21 minor review findings fixed in the Task 11 quality pass.** These were money hardening, a metrics false-pass, and tests the coverage targets needed. *If wrong:* a larger diff.
9. **Separate database roles deferred to Phase 14.** Running the app under a low-privilege role, separate from the migration role, comes with deployment. So does exporting the chain head hash somewhere outside the database. *If wrong:* until then, anyone using the app's own database role can bypass the audit triggers. This is local development only; nothing is deployed.
10. **Keyed (HMAC) fingerprints parked.** This would change the fingerprint format the owner approved, and it needs key management. **This is the owner's decision.** *If wrong:* until the role split lands, someone with write access to the database could recompute the hashes.
11. **One final fix pass.** It covered 6 Important review findings, 11 security findings, the test-database leak sweep and a handful of small items. *If wrong:* a larger diff.

## Follow-ups by phase

### Phase 2 (login and sessions)

Start of the phase:
- **Database URL guards.** The test helpers' "local database only" check can be bypassed with a `?host=` parameter in the URL. The seed guard can be bypassed with an empty host plus `PGHOST`. Parse the URL with pg-connection-string instead.
- **Equivalent mutants.** Let the metrics tool read a checked-in list of equivalent mutants (`file:line:mutator` plus a reason) and fail on any survivor not on the list. Today that list is hand-appended to `reports/phase-01.md`.

Before the login route:
- **422 redaction.** Check every key in the path, not just the last one. Return `input: null` for errors at the root or container level. Today, an element of an array with a secret-sounding name, or a root-level error, still echoes its input. Two tests pin that behaviour and must change.
- **Validation messages.** Translate Zod's issue `type`/`msg` into Pydantic's wording (for example `string_too_short`, "String should have at least 8 characters"). The frontend shows the message word for word.
- **Long passwords.** A password over 72 bytes should answer 422 `{detail}` with Python's message.

During the phase:
- **Timestamps.** Choose one output format, a shared converter from Postgres text to FastAPI's ISO format. Or set the session TimeZone to UTC in a migration.
- **Recorder.** Record the important response headers, with the `set-cookie` value masked but its attributes kept. Use a cookie jar for both recording and replay. Move the recorder's types and `readBody` out of `test/helpers` into `tools/record`.
- **Login rate limit.** Configure `trustProxy`, because the per-IP login limit depends on it.

Test housekeeping:
- **Pin each TRUNCATE trigger on its own.** Look each one up in `pg_trigger`. Today the `gl_journal_entries` case passes through a cascade.
- **Database sweep test.** Assert with `arrayContaining`.
- **Pool timeout.** Pin `connectionTimeoutMillis`.
- **Chain hash check.** Narrow the catch-all in `hashMatches` to TypeError and RangeError, or log the cause, so a real bug and real tampering stay distinguishable.
- **Body-stream errors.** Fastify reports these as 400 with no `FST_` code, so they now become 500s. Treat them as client errors.
- **Test database URL.** `TEST_DATABASE_ADMIN_URL` in `.env` is ignored by vitest. Document that, or load it.

### Phase 3
- A strict decimal-string Zod schema for every money and grams input. Today `new Dec('0x10')` is 16. Done in Phase 3: `src/core/fields.ts`.

### Phase 8
- Ack timestamps for stale-rate sales: add a round-trip check (calendar-invalid dates such as 2025-02-30 must be refused and years 1–99 parsed as written, not rolled over by `Date.UTC`; year 0 is a 422 with Pydantic's wording (corrected at Phase 8 start: Pydantic accepts years 1–99, which then fail the rate match with 409)) and record the 422 step against Python (carried from Phase 4's final review).

### Phase 14 (going live)
- An import that brings FN- coded items must `setval` each `item_code_*` sequence past the highest code of its prefix (the sequences start at 1; an existing FN-21K-0001 would make the first product create a 23505).
- The `start` script runs compiled JavaScript (`node dist/server.js`) instead of tsx.
- A low-privilege runtime database role.
- Export of the chain head hash to somewhere outside the database.
- Graceful shutdown on SIGTERM.
- A startup check that the schema is current.
- Before applying migration 0001 to an existing database, check for duplicate `prev_hash` values. Make sure leftover enum types are gone after the Neon database is emptied.
- Step 1 of the cutover runbook: stop the Python service on Neon before Node starts writing (Phase 4 owner decision 5), so two pollers and two writers never run at once.
- The frontend middleware verifies session tokens itself: set the frontend's `JWT_SECRET` (or `JWT_PUBLIC_KEY` for RS256) to match Node's, or every page redirects to `/login` (found in the Phase 2 click-through).
- `TRUST_PROXY`: check on staging what Render and Vercel put in `X-Forwarded-For` (two clients through Vercel, one hitting the onrender.com URL directly with a forged header), then set a hop count or the proxies' CIDRs. A bare `true` trusts a forgeable leftmost entry (Phase 2 security review M3).
- Production cookies are `Secure`: browsers drop them on plain `http://localhost`, so local checks run with `ENVIRONMENT=development`; staging and production must be HTTPS.
- Ship the staff unlock route (Phase 3) before cutover: anyone can re-lock a known staff email every 15 minutes (Phase 2 security review L5).
- If `COOKIE_SAMESITE=none` is ever used, the body-less POSTs (logout, staff unlock, force-logout) become CSRF-able because they are CORS simple requests: keep `/api/*` same-site through the frontend proxy, or add an Origin check (Phase 3 final review).
- After migration 0005, check which gold-rate override is active: the dedupe keeps the newest active override, while Python served an arbitrary one, so the shop's price can change at cutover.
