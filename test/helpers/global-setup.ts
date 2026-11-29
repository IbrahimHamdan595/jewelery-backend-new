import { migrateDatabase } from '../../src/db/migrate.js';
import { sweepStaleDatabases, urlFor, withAdmin } from './db.js';

// migrateDatabase closes its pool, so the template has no open connections when test files clone it
export default async function setup(): Promise<() => Promise<void>> {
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
