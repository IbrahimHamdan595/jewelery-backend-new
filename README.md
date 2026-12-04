# Jewelry backend (Node)

Fastify 5 + TypeScript + Drizzle on Postgres 17. Rebuild of the FastAPI backend; see `docs/design.md`.

Quick start:

    createdb jewelry_dev                 # local Postgres 17
    cp .env.example .env                 # then fill it in; set SEED_ADMIN_PASSWORD (12+ characters) to your own,
                                         # and JWT_SECRET (or JWT_PRIVATE_KEY): the server refuses to start without one
    npm install
    npm run db:migrate && npm run db:seed
    npm run dev                          # http://localhost:8001/health
    npm run lint && npm run typecheck && npm test

The npm scripts `dev`, `start`, `db:migrate` and `db:seed` load `.env` themselves. `dev` and `start` set `UV_THREADPOOL_SIZE=16`: bcrypt runs on libuv's thread pool (4 threads by default), and a pool that bcrypt has filled would also hold up DNS and file work. It is not a throughput multiplier: on 1-2 vCPUs the CPU, not the pool, caps logins.

## Photos

`POST /api/products/upload-image` (admin) stores a product photo in Cloudflare R2 and answers `{url}`. The type comes from the file's first bytes (JPEG, PNG, GIF, WebP or AVIF), never from the name or the declared content type; the limit is 10 MiB.

Set all five of `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` and `R2_PUBLIC_URL`, or none: with none an upload answers 503, with some the server refuses to start and names what is missing. `R2_ENDPOINT` is optional (default `https://<account id>.r2.cloudflarestorage.com`; it must be http(s)).

To try it without a bucket, run `npx tsx tools/ref/s3-stub.ts` (port 8098, bucket `photos`) and set `R2_ENDPOINT=http://127.0.0.1:8098`, `R2_BUCKET_NAME=photos` and any values for the other four.

## Configuration notes

- `JWT_SECRET`: in production (any `ENVIRONMENT` other than development, dev, local or test, including unset) it must be at least 32 bytes and not blank whenever HMAC signs sessions (no `JWT_PRIVATE_KEY`) or a secret is set while `JWT_ACCEPT_HS256` is true. With `JWT_PRIVATE_KEY` set, leave the secret empty (or set `JWT_ACCEPT_HS256=false`) once the HS256 cutover window is over. The server refuses to start otherwise.
- `JWT_ALGORITHM` must be `HS256`, `HS384`, `HS512` or `RS256` in every environment (empty means `HS256`); anything else (a typo) stops the start. RS256 is switched on by `JWT_PRIVATE_KEY`, not by this variable.
- `TRUST_PROXY` (default `false`) decides whose `X-Forwarded-For` the app believes, which is the client address used for the login limit and the audit log:
  - `false` or `0`: nobody; the socket address is the client.
  - a whole number `n` (`1`, `2`, ...): the `n` nearest hops are trusted, so the client is the `n`-th `X-Forwarded-For` entry from the right (the address your outermost proxy saw). Use the number of proxies you run in front of the app, and only when the app can be reached through those proxies alone: a client that connects directly can forge the header. Otherwise list the proxies' addresses (below).
  - `true`: every hop is trusted, so the client is the leftmost `X-Forwarded-For` entry, which a client can forge unless your ingress overwrites the header.
  - an IP/CIDR list (`10.0.0.0/8, 192.0.2.1`): those proxies only.

## Gold rate

- Variables (all optional, see `.env.example`): `GOLD_API_URL`, `GOLD_API_KEY`, `GOLDPRICE_URL`, `GOLD_REFRESH_MINUTES` (15), `GOLD_ALERT_FAILURE_THRESHOLD` (3), `GOLD_POLLER_ENABLED` (true), `DISCORD_WEBHOOK_URL`, `DISCORD_ALERT_USER_ID`. Secrets (the key, the webhook URL) are never logged.
- `GOLD_POLLER_ENABLED=false` turns the poller off, as the tests do.
- On an "implausible" alert, the owner sets an override; the feed resumes once a fetched value is within 20% of the last live rate or that rate is 24 h old.
- Local development without the real feeds: `npx tsx tools/ref/feed-stub.ts`, then point `GOLD_API_URL` and `GOLDPRICE_URL` at the URLs it prints.
- One poll per interval across Node instances: a lease row in `gold_poller_state` (database clock, 30 s slack). Exactly one service polls a database. The lease only coordinates Node instances, so the Python service must be stopped before Node first runs against a database Python ever used (Phase 14: Neon). Locally, Python writes only to `jewelry_ref`, through the stub.
- During a sustained database outage the poller cannot claim its lease, so no Discord alert is sent (Python alerted after N failures, quoting the database error).
- After a restart inside the interval, the next poll can come up to one interval late; the rate may show `is_stale` meanwhile (`market_closed` is not reached).

## Opening balances

- `POST /api/accounting/opening-balances` (admin) posts one OPENING entry from what is on hand: lots at the cost of the grams left, products at their tracked cost, and coins, ounces and untracked products at `gold_rate_24k` (required in the body when any are on hand). A second one answers 409 until the first is reversed.
- A supplier credit (a negative supplier balance) is booked on the debit side of AP or Metal AP.
- Cash lines refuse negative amounts, so an overdrawn bank at opening is posted as a manual entry after the OPENING.
- To correct an opening, reverse it (dated today) and post a new one; a re-opening dated before the reversal counts both openings for the days in between.

Tests need a
Postgres server at `TEST_DATABASE_ADMIN_URL` (local host only); they create and drop throwaway databases.
