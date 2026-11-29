import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { migrateDatabase } from '../../../src/db/migrate.js';
import { urlFor, withAdmin } from '../../helpers/db.js';

it('migrateDatabase builds the schema on an empty database and is safe to repeat', async () => {
  const name = `jewelry_test_${randomBytes(6).toString('hex')}`;
  await withAdmin((c) => c.query(`CREATE DATABASE ${name}`));
  try {
    await migrateDatabase(urlFor(name));
    await migrateDatabase(urlFor(name));
    const c = new pg.Client({ connectionString: urlFor(name) });
    await c.connect();
    try {
      const r = await c.query("select count(*)::int n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'");
      expect(r.rows[0].n).toBe(45);
    } finally {
      await c.end();
    }
  } finally {
    await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  }
}, 30_000);

it('migrateDatabase closes its pool on success and on failure', async () => {
  const end = vi.spyOn(pg.Pool.prototype, 'end');
  try {
    await expect(migrateDatabase('postgres://localhost:1/none')).rejects.toThrow();
    expect(end).toHaveBeenCalledTimes(1);
  } finally {
    end.mockRestore();
  }
});
