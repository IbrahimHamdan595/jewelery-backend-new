# Python reference server

The old FastAPI app in `../jewelry_backend` is a read-only reference. It runs against the local `jewelry_ref` database only.

1. One-time setup: `cd ../jewelry_backend && uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt`
2. `createdb jewelry_ref`, start the gold feed stub with `npx tsx tools/ref/feed-stub.ts &`, then `tools/ref/run-ref.sh` (migrates, serves on :8000). The script exports every field of the app's `Settings`, so `jewelry_backend/.env` (Neon) is never read.
3. `psql jewelry_ref -f tools/ref/reset-ref.sql` returns the database to the Node seed state (admin `owner@example.test`).
4. `schema-dump.sql` is the pg_dump of the Alembic head schema; it now lives in drizzle/0000_baseline.sql.
5. For phase 04, after the reset run `psql jewelry_ref -f tools/ref/seed-gold.sql` (fake gold rates; it refuses any other database). Python's poller fires once at startup against the stub; the reset removes that row and its next tick is 15 minutes away. The proxy block in `run-ref.sh` makes the goldprice.org fallback always fail.
6. For phase 05, after the reset run `psql jewelry_ref -f tools/ref/seed-catalog.sql` (fixed categories, products, a coin, a bar, three lots, an override rate of 100 and `markup_k18` 1.50; it refuses any database but jewelry_ref or jewelry_test_*; Node's contract test loads the same file with `runSqlFile`). The recorder also needs the S3 stub (`startS3Stub`, tools/ref/s3-stub.ts) only if you point R2 at it; the recorded run leaves R2 blank, so the upload steps record Python's 503.
