# src/db

`schema.ts` and `relations.ts` were first generated with `drizzle-kit pull` from the Alembic head schema and edited by
hand twice. From migration 0001 on, Node owns the schema: edit `schema.ts` by hand, then run `npx drizzle-kit generate`
(needs `DATABASE_URL`; the connection is not used) to write the next migration. Add anything Drizzle cannot express
(triggers, functions) to the generated SQL by hand, separating statements with `--> statement-breakpoint`.
Never run `drizzle-kit pull` again: it would overwrite the two original hand edits, which are:

1. `schema.ts`: `.default("")` on the four columns the database declares with `server_default ''` but that `pull`
   emitted without a default: `name_ar` (three tables) and `karat`. Without it an insert that omits them fails
   type-checking even though Postgres would fill them in.
2. `relations.ts`: the import is `from "./schema.js"`. The project is ESM with NodeNext resolution, which requires the
   `.js` extension.

Both files are excluded from coverage and mutation because most of them is generated.

Never run `drizzle-kit push` or `pull` against a real database either: `rate_limit_hits` (an UNLOGGED table Drizzle cannot
express) lives only in the hand-written part of migration 0002 and is not in `schema.ts`, so `push` would drop it as
an unknown table, and `pull` would not bring it back. Apply schema changes with `drizzle-kit generate` and `npm run db:migrate`.
