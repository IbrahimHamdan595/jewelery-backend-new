#!/usr/bin/env bash
# Records test/contract/phase-06/gl-oracle.json: Python's posting mappers and line-by-line trial balance over
# test/fixtures/gl-oracle-documents.json. The script runs on an in-memory SQLite database of its own (R31): it touches
# no database, no network, and never imports app.config, so jewelry_backend/.env is never read.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# Defense in depth only: TZ does not affect the oracle (every instant is UTC-aware; voids and refunds pass their date).
source "$ROOT/tools/ref/ref-env.sh"
cd "$ROOT/../jewelry_backend"
PYTHONPATH="$PWD" exec .venv/bin/python "$ROOT/tools/ref/gl_oracle.py" \
  "$ROOT/test/fixtures/gl-oracle-documents.json" "$ROOT/test/contract/phase-06/gl-oracle.json"
