import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? 'postgres://localhost/jewelry_ref' },
  // alembic_version is the old app's bookkeeping, not part of our schema
  tablesFilter: ['!alembic_version'],
});
