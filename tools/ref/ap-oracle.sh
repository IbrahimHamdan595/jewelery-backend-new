#!/usr/bin/env bash
# Records test/contract/phase-11/ap-oracle.json: Python's AP aging (grouped and per-supplier, asserted equal) and supplier
# statements over test/fixtures/ap-oracle-documents.json. The script runs on an in-memory SQLite database of its own
# (R31): it touches no database, no network, and never imports app.config, so jewelry_backend/.env is never read.
# python -I ignores PYTHONPATH, so the backend directory is passed as an argument.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/tools/ref/ref-env.sh"
BACKEND="$(cd "$ROOT/../jewelry_backend" && pwd)"
mkdir -p "$ROOT/test/contract/phase-11"
cd "$BACKEND"
exec .venv/bin/python -I "$ROOT/tools/ref/ap_oracle.py" \
  "$ROOT/test/fixtures/ap-oracle-documents.json" "$ROOT/test/contract/phase-11/ap-oracle.json" "$BACKEND"
