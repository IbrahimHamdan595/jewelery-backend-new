import { migrateDatabase } from '../../src/db/migrate.js';
import { TEMPLATE, urlFor, withAdmin } from './db.js';

// migrateDatabase closes its pool, so the template has no open connections when test files clone it
export default async function setup(): Promise<void> {
  await withAdmin(async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${TEMPLATE}`);
  });
  await migrateDatabase(urlFor(TEMPLATE));
}
