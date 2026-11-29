# src/db

`schema.ts` and `relations.ts` were generated with `drizzle-kit pull` from the Alembic head schema, then edited by hand
twice. A later `drizzle-kit pull` overwrites both edits, so re-apply them:

1. `schema.ts`: add `.default("")` to the four columns the database declares with `server_default ''` but that `pull`
   emits without a default: `name_ar` (three tables: lines 61, 93, 548) and `karat` (line 1060). Without it an insert
   that omits them fails type-checking even though Postgres would fill them in.
2. `relations.ts`: change the import `from "./schema"` to `from "./schema.js"`. The project is ESM with NodeNext
   resolution, which requires the `.js` extension.

Everything else is regenerated as-is. Excluded from coverage and mutation for that reason.
