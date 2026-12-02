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

## Configuration notes

- `JWT_SECRET`: in production (any `ENVIRONMENT` other than development, dev, local or test, including unset) it must be at least 32 bytes and not blank whenever HMAC signs sessions (no `JWT_PRIVATE_KEY`) or a secret is set while `JWT_ACCEPT_HS256` is true. With `JWT_PRIVATE_KEY` set, leave the secret empty (or set `JWT_ACCEPT_HS256=false`) once the HS256 cutover window is over. The server refuses to start otherwise.
- `JWT_ALGORITHM` must be `HS256`, `HS384`, `HS512` or `RS256` in every environment (empty means `HS256`); anything else (a typo) stops the start. RS256 is switched on by `JWT_PRIVATE_KEY`, not by this variable.
- `TRUST_PROXY` (default `false`) decides whose `X-Forwarded-For` the app believes, which is the client address used for the login limit and the audit log:
  - `false` or `0`: nobody; the socket address is the client.
  - a whole number `n` (`1`, `2`, ...): the `n` nearest hops are trusted, so the client is the `n`-th `X-Forwarded-For` entry from the right (the address your outermost proxy saw). Use the number of proxies you run in front of the app, and only when the app can be reached through those proxies alone: a client that connects directly can forge the header. Otherwise list the proxies' addresses (below).
  - `true`: every hop is trusted, so the client is the leftmost `X-Forwarded-For` entry, which a client can forge unless your ingress overwrites the header.
  - an IP/CIDR list (`10.0.0.0/8, 192.0.2.1`): those proxies only.

Tests need a
Postgres server at `TEST_DATABASE_ADMIN_URL` (local host only); they create and drop throwaway databases.
