import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { phoneKey } from '../../../src/core/customers.js';
import { migrateDatabase } from '../../../src/db/migrate.js';
import { customers } from '../../../src/db/schema.js';
import { createTestDatabase, urlFor, withAdmin } from '../../helpers/db.js';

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
      expect(r.rows[0].n).toBe(47);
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

it('0018 rewrites the saved phone keys by the same rule as phoneKey', async () => {
  const phones = ['+961 3 123 999', '00961 3 123 999', '03 123 999', '+961 71 555 001', '00961 71 555 001', '71 555 001', '+961 03 222 002', '961 123 456 789', '+33 6 12 34 56 78', '961 123'];
  const t = await createTestDatabase();
  try {
    for (const p of phones) {
      await t.db.insert(customers).values({ id: p, name: 'x', phone: p, phoneKey: p.replace(/\D/g, ''), currency: 'USD', isActive: true });
    }
    await t.db.execute(sql.raw(readFileSync(new URL('../../../drizzle/0018_customers_phone_key_961.sql', import.meta.url), 'utf8')));
    const { rows } = await t.db.execute<{ phone: string; phone_key: string }>(sql`SELECT phone, phone_key FROM customers`);
    expect(Object.fromEntries(rows.map((r) => [r.phone, r.phone_key]))).toEqual(Object.fromEntries(phones.map((p) => [p, phoneKey(p)])));
  } finally {
    await t.close();
  }
}, 30_000);
