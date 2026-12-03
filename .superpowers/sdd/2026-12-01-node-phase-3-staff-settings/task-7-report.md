# Task 7 report: phase-03 recording and replay

Status: DONE. No unexplained differences.

## Implemented
- tools/ref/reset-ref.sql: explicit created_at for the three users (00, 01, 02 seconds).
- test/contract/phase-03/requests.json: the 69 brief steps, verbatim, in order.
- test/helpers/contract.ts: now exports nullInputs and noContentType (Ruling 10); phase-02 test imports both, its register (L3 etc.) untouched.
- test/contract/phase-03/staff-settings.contract.test.ts: replay, planned differences, own NOT_IN_THE_RECORDING register with the "pinned by a test that exists" check (Ruling 14, L3 entry included).
- test/contract/phase-03/recording.json generated.

## Reference run
Port 8000 was free. `tools/ref/run-ref.sh` started in the background (local jewelry_ref only; no .env read), /health answered, `psql jewelry_ref -f tools/ref/reset-ref.sql`, `npm run record -- phase-03` (69 steps), then the uvicorn pid (11481) was killed; port 8000 confirmed free. `grep -c eyJ recording.json` = 0.

## Recording summary
A (steps 1-10): 401, 401, 200, 200 (cashier reads settings), five 403, 200. B-C: staff 200/201/400/422/422, updates 200 (admin and unknown 404), deletes 204/204/404/404, unlock 204/204/404, audit 200, force-logout 204/404, settings 200s and 409. D: eight 422/refusals. E: Python 200 or 500 (text/plain) as the brief expects (settings-vat-too-big, margin-mode-unknown, store-name-null are 500; all five staff-create-* in E are 201; update password short/empty 200).
All five 204 steps were recorded with application/json, so all five keep the Ruling 10 difference.

## Planned differences (pinned in the recorded replay)
- staff-create-missing-fields: 422 redaction (nullInputs)
- staff-delete, -delete-again, -unlock, -unlock-admin, -force-logout: 204 without Content-Type (Ruling 10)
- settings-vat-negative, -vat-too-big (Python 500), -vat-exponent, -vat-three-places, -lbp-rate-zero, -making-charge-negative, -margin-mode-unknown (Python 500): A5 / strict decimals
- settings-store-name-null (Python 500), -store-name-blank: owner decision 1
- settings-percent-margin-over-100: owner decision 2, input '120.0000' (Ruling 12)
- settings-reset-margin, -blank-number, -refresh-minutes: unchanged() (Ruling 11; A5; A9)
- staff-create-mixed-case, -duplicate-other-case, -not-an-email: A1; staff-create-short/empty-password, staff-update-short/empty-password: A2

## Not in the recording (each pinnedBy file exists, checked by a test)
L3 -> test/integration/routes/change-password-limit.test.ts; strict is_active, 72-byte precedence, one bump, double delete, create race, unlock UA cap, /api/staff/ 404 -> test/integration/routes/staff.test.ts; Beirut month -> test/integration/core/auto-post.test.ts; bounds before digit counts -> test/unit/core/fields.test.ts; settings from==previous to, /api/settings/ 404 -> test/integration/routes/settings.test.ts.

## Tests
- `npx vitest run test/contract`: 3 files, 7 tests pass.
- `npm run lint`, `npm run typecheck`: clean.
- `npm test`: 49 files, 775 tests pass.

## Concerns
- The planned-difference expects for 422s hard-code Node's wording; they passed on first run with no change to fields.ts.
- The ctx wording for the unique unlock step etc. needed no fixes.
