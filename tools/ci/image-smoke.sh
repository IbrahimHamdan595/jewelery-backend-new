#!/usr/bin/env bash
# CI-only: runs the built image against the CI Postgres. The admin and keys below are test values.
set -euo pipefail

PG=postgres://postgres:postgres@localhost:5432
EMAIL=ci-admin@example.test
PASSWORD=ci-admin-password-1
IMAGE=${IMAGE:-jewelry-backend}
NAME=jewelry-smoke
EMPTY=jewelry-smoke-empty
dir=$(mktemp -d)
trap 'docker rm -f "$NAME" "$EMPTY" >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT

fail() { echo "SMOKE FAIL: $*" >&2; docker logs "$NAME" 2>&1 | tail -n 40 >&2 || true; exit 1; }
wait_health() { for _ in $(seq 60); do [ "$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8080/health || true)" = 200 ] && return 0; sleep 1; done; return 1; }
createdb() { PGPASSWORD=postgres psql -h localhost -U postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$1\"" >/dev/null; }

# 1. RSA key pair
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$dir/priv.pem" 2>/dev/null
openssl pkey -in "$dir/priv.pem" -pubout -out "$dir/pub.pem"
PRIV=$(cat "$dir/priv.pem")

# 2. migrate and seed (ENVIRONMENT stays unset: production rules)
createdb jewelry_smoke
export DATABASE_URL="$PG/jewelry_smoke" JWT_ALGORITHM=RS256 JWT_PRIVATE_KEY="$PRIV" JWT_ACCEPT_HS256=false \
  SEED_ADMIN_EMAIL="$EMAIL" SEED_ADMIN_PASSWORD="$PASSWORD"
npm run db:migrate
npm run db:seed

# 3. run the image and wait for /health
docker run -d --name "$NAME" --network host \
  -e DATABASE_URL -e JWT_ALGORITHM -e JWT_PRIVATE_KEY -e JWT_ACCEPT_HS256 \
  -e PORT=8080 -e GOLD_POLLER_ENABLED=false -e TRUST_PROXY=1 "$IMAGE" >/dev/null
wait_health || fail "/health did not answer 200 within 60 s"

# 4. log in; the cookie is Secure, so send it as a header
headers=$(curl -si -X POST http://localhost:8080/api/auth/login -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}")
token=$(printf '%s' "$headers" | tr -d '\r' | sed -n '/^[Ss]et-[Cc]ookie: mz_token=/{s/^[^=]*=\([^;]*\).*/\1/p;q;}')
[ -n "$token" ] || fail "login set no mz_token cookie"

# 5. statement PDF with Arabic text: status, magic bytes, embedded font
url='http://localhost:8080/api/accounting/ar/customers/smoke/statement?from=2026-01-01&until=2026-01-31&format=pdf&lang=ar'
code=$(curl -s -o "$dir/st.pdf" -w '%{http_code}' -H "Cookie: mz_token=$token" "$url")
[ "$code" = 200 ] || fail "statement answered $code"
[ "$(head -c 5 "$dir/st.pdf")" = '%PDF-' ] || fail "statement is not a PDF"
[ "$(grep -ac NotoNaskhArabic "$dir/st.pdf")" -ge 1 ] || fail "PDF does not embed NotoNaskhArabic"

# 6. font, non-root user, tini as PID 1
# Capture first: grep -q exits early, and under pipefail a SIGPIPE'd writer would fail the pipeline (141).
fonts=$(docker exec "$NAME" fc-list : family)
grep -q "Noto Naskh Arabic" <<<"$fonts" || fail "Noto Naskh Arabic not installed"
[ "$(docker exec "$NAME" id -u)" != 0 ] || fail "runs as root"
[ "$(docker exec "$NAME" cat /proc/1/comm)" = tini ] || fail "PID 1 is not tini"

# 7. graceful stop exits 0
docker stop -t 20 "$NAME" >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$NAME")" = 0 ] || fail "stop did not exit 0"
docker rm "$NAME" >/dev/null

# 8. an empty database: exits 1 within 30 s, names the missing migrations table
createdb empty
docker run -d --name "$EMPTY" --network host \
  -e DATABASE_URL="$PG/empty" -e JWT_ALGORITHM -e JWT_PRIVATE_KEY -e JWT_ACCEPT_HS256 \
  -e PORT=8081 -e GOLD_POLLER_ENABLED=false -e TRUST_PROXY=1 "$IMAGE" >/dev/null
die() { docker logs "$EMPTY" >&2; echo "SMOKE FAIL: $*" >&2; exit 1; }
timeout 30 docker wait "$EMPTY" >/dev/null || die "empty-database run did not exit in 30 s"
[ "$(docker inspect -f '{{.State.ExitCode}}' "$EMPTY")" = 1 ] || die "empty-database exit code is not 1"
logs=$(docker logs "$EMPTY" 2>&1)
grep -q 'no migrations table' <<<"$logs" || die "log lacks 'no migrations table'"
echo "image smoke OK"
