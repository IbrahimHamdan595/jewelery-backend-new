#!/usr/bin/env bash
# Runs the Python reference app against the local jewelry_ref database (never Neon).
set -euo pipefail
source "$(dirname "$0")/ref-env.sh"
cd "$(dirname "$0")/../../../jewelry_backend"

.venv/bin/alembic upgrade head
exec .venv/bin/uvicorn app.main:app --port 8000
