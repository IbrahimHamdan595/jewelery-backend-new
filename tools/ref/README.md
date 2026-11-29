# Python reference server

The old FastAPI app in `../jewelry_backend` is a read-only reference. It runs against the local `jewelry_ref` database only.

1. One-time setup: `cd ../jewelry_backend && uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python -r requirements.txt`
2. `createdb jewelry_ref`, then `tools/ref/run-ref.sh` (migrates, serves on :8000). The script exports every field of the app's `Settings`, so `jewelry_backend/.env` (Neon) is never read.
3. `psql jewelry_ref -f tools/ref/reset-ref.sql` returns the database to the Node seed state (admin `owner@example.test`).
4. `schema-dump.sql` is the pg_dump of the Alembic head schema; it now lives in drizzle/0000_baseline.sql.
