# Jewelry backend (Node)

Fastify 5 + TypeScript + Drizzle on Postgres 17. Rebuild of the FastAPI backend; see `docs/design.md`.

Quick start:

    createdb jewelry_dev                 # local Postgres 17
    cp .env.example .env                 # then fill it in; set SEED_ADMIN_PASSWORD (12+ characters) to your own
    npm install
    npm run db:migrate && npm run db:seed
    npm run dev                          # http://localhost:8001/health
    npm run lint && npm run typecheck && npm test

The npm scripts `dev`, `start`, `db:migrate` and `db:seed` load `.env` themselves. Tests need a
Postgres server at `TEST_DATABASE_ADMIN_URL` (local host only); they create and drop throwaway databases.
