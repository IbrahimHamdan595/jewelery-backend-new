# Sourced by run-ref.sh and gl-oracle.sh. Every field of app/config.py Settings is exported here, so nothing comes from
# jewelry_backend/.env (Neon, real keys). TZ is Render's zone.
export ENVIRONMENT=development
export DATABASE_URL=postgresql+asyncpg://localhost/jewelry_ref
export JWT_SECRET=reference-only-secret
export JWT_ALGORITHM=HS256
export JWT_EXPIRES_MINUTES=480
export JWT_PRIVATE_KEY=
export JWT_PUBLIC_KEY=
export JWT_ACCEPT_HS256=true
export CORS_ORIGINS=http://localhost:3000
export COOKIE_SECURE=false
export COOKIE_SAMESITE=lax
export AUTH_AUDIT_RETENTION_DAYS=540
export GOLD_API_KEY=reference-stub-key
export GOLD_API_URL=http://127.0.0.1:8099/goldapi/XAU/USD   # tools/ref/feed-stub.ts
# goldprice.org is hard-coded in Python: route https through a closed port, so the fallback always fails
export HTTPS_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9
unset HTTP_PROXY http_proxy ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
export GOLD_REFRESH_MINUTES=15
export GOLD_ALERT_FAILURE_THRESHOLD=3
export SEED_ADMIN_EMAIL=owner@example.test
export SEED_ADMIN_PASSWORD=Reference-Pass-2026
export CLOUDFLARE_ACCOUNT_ID=
export CLOUDFLARE_API_TOKEN=
export R2_ACCOUNT_ID=
export R2_ACCESS_KEY_ID=
export R2_SECRET_ACCESS_KEY=
export R2_BUCKET_NAME=
export R2_PUBLIC_URL=
export DASHBOARD_MAX_CONCURRENCY=4
export DASHBOARD_MAX_SESSIONS=6
export DISCORD_WEBHOOK_URL=
export DISCORD_ALERT_USER_ID=
export TZ=UTC
# WeasyPrint loads Pango and friends from Homebrew; set here because macOS strips DYLD_* from the environment of protected shells
export DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib
