import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { migrateDatabase } from '../../src/db/migrate.js';
import { sweepStaleDatabases, urlFor, withAdmin } from './db.js';

// vitest does not read .env: take the test admin URL from it, and only that (the app's own settings stay out of the tests)
function adminUrlFromDotEnv(): void {
  if (process.env.TEST_DATABASE_ADMIN_URL || !existsSync('.env')) return;
  const url = parseEnv(readFileSync('.env', 'utf8')).TEST_DATABASE_ADMIN_URL;
  if (url) process.env.TEST_DATABASE_ADMIN_URL = url;
}

// migrateDatabase closes its pool, so the template has no open connections when test files clone it
export default async function setup(): Promise<() => Promise<void>> {
  adminUrlFromDotEnv();
  const template = `jewelry_test_template_${process.pid}`;
  process.env.JEWELRY_TEST_TEMPLATE = template;
  await withAdmin(async (c) => {
    await sweepStaleDatabases(c);
    await c.query(`DROP DATABASE IF EXISTS ${template} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${template}`);
  });
  await migrateDatabase(urlFor(template));
  return () => withAdmin(async (c) => void (await c.query(`DROP DATABASE IF EXISTS ${template} WITH (FORCE)`)));
}
