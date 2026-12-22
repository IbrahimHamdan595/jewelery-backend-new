#!/usr/bin/env bash
# Records test/contract/phase-13/dashboard-oracle.json: Python's frozen legacy_dashboard and its updated copy (P8, P9,
# open point 1) over Python's test shop and the audit case. The script runs on in-memory SQLite databases of its own
# (R31): it touches no database server, no network, and app.config is a stub, so jewelry_backend/.env is never read.
# python -I ignores PYTHONPATH, so the backend directory is passed as an argument.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/tools/ref/ref-env.sh"
BACKEND="$(cd "$ROOT/../jewelry_backend" && pwd)"
mkdir -p "$ROOT/test/contract/phase-13"
cd "$BACKEND"
exec .venv/bin/python -I "$ROOT/tools/ref/dash_oracle.py" "$ROOT/test/contract/phase-13/dashboard-oracle.json" "$BACKEND"
