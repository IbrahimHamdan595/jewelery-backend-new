import { expect, it } from 'vitest';
import { adminUrl, createTestDatabase, sweepStaleDatabases, withAdmin } from '../../helpers/db.js';

const DEAD = 2147483646; // no such process
const exists = (name: string) =>
  withAdmin(async (c) => (await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1);

it('refuses an admin URL that is not on this machine', () => {
  const saved = process.env.TEST_DATABASE_ADMIN_URL;
  try {
    process.env.TEST_DATABASE_ADMIN_URL = 'postgres://db.example.com/postgres';
    expect(() => adminUrl()).toThrow(/localhost/);
    for (const ok of ['postgres://localhost/postgres', 'postgres://u:p@127.0.0.1:5432/postgres', 'postgres://[::1]/postgres']) {
      process.env.TEST_DATABASE_ADMIN_URL = ok;
      expect(adminUrl()).toBe(ok);
    }
  } finally {
    if (saved === undefined) delete process.env.TEST_DATABASE_ADMIN_URL;
    else process.env.TEST_DATABASE_ADMIN_URL = saved;
  }
});

it('clone names carry the owner pid', async () => {
  const t = await createTestDatabase();
  try {
    expect(new URL(t.url).pathname).toMatch(new RegExp(`^/jewelry_test_${process.pid}_[0-9a-f]{12}$`));
  } finally {
    await t.close();
  }
});

it('the sweep drops databases of dead owners and old-style names, and keeps the rest', async () => {
  const gone = [`jewelry_test_${DEAD}_abc123`, `jewelry_test_template_${DEAD}`, 'jewelry_test_0123456789ab'];
  const kept = [`jewelry_test_${process.pid}_abc123`, 'jewelry_test_other_thing'];
  await withAdmin(async (c) => {
    for (const name of [...gone, ...kept]) await c.query(`CREATE DATABASE ${name}`);
  });
  try {
    const dropped = await withAdmin((c) => sweepStaleDatabases(c));
    expect(dropped.sort()).toEqual([...gone].sort());
    for (const name of gone) expect(await exists(name)).toBe(false);
    for (const name of kept) expect(await exists(name)).toBe(true);
  } finally {
    await withAdmin(async (c) => {
      for (const name of [...gone, ...kept]) await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    });
  }
});
