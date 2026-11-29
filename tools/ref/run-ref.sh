#!/usr/bin/env bash
# Runs the Python reference app against the local jewelry_ref database (never Neon).
set -euo pipefail
cd "$(dirname "$0")/../../../jewelry_backend"

# Explicit variables override jewelry_backend/.env
export DATABASE_URL=postgresql+asyncpg://localhost/jewelry_ref
export ENVIRONMENT=development
export JWT_SECRET=reference-only-secret
export CORS_ORIGINS=http://localhost:3000
export COOKIE_SECURE=false
export COOKIE_SAMESITE=lax
export GOLD_API_KEY=
export DISCORD_WEBHOOK_URL=
export SEED_ADMIN_EMAIL=owner@example.test
export SEED_ADMIN_PASSWORD=Reference-Pass-2026

.venv/bin/alembic upgrade head
exec .venv/bin/uvicorn app.main:app --port 8000
