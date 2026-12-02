import { expect, it } from 'vitest';
import { adminUrl, createTestDatabase, sweepStaleDatabases, withAdmin } from '../../helpers/db.js';

const DEAD = 2147483646; // no such process
const exists = (name: string) =>
  withAdmin(async (c) => (await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1);

it('refuses an admin URL that is not on this machine, however the host is named', () => {
  const saved = { url: process.env.TEST_DATABASE_ADMIN_URL, pghost: process.env.PGHOST };
  const use = (url: string, pghost?: string) => {
    process.env.TEST_DATABASE_ADMIN_URL = url;
    if (pghost === undefined) delete process.env.PGHOST;
    else process.env.PGHOST = pghost;
  };
  try {
    const remote: [string, string?][] = [
      ['postgres://db.example.com/postgres'],
      ['postgres://localhost/postgres?host=db.example.com'],
      ['postgres:///postgres', 'db.example.com'],
    ];
    for (const [url, pghost] of remote) {
      use(url, pghost);
      expect(() => adminUrl()).toThrow(/localhost/);
    }
    const local: [string, string?][] = [
      ['postgres://localhost/postgres'],
      ['postgres://u:p@127.0.0.1:5432/postgres'],
      ['postgres://[::1]/postgres'],
      ['postgres:///postgres'],
      ['postgres:///postgres', 'localhost'],
      ['postgres:///postgres?host=/tmp'],
    ];
    for (const [url, pghost] of local) {
      use(url, pghost);
      expect(adminUrl()).toBe(url);
    }
  } finally {
    if (saved.url === undefined) delete process.env.TEST_DATABASE_ADMIN_URL;
    else process.env.TEST_DATABASE_ADMIN_URL = saved.url;
    if (saved.pghost === undefined) delete process.env.PGHOST;
    else process.env.PGHOST = saved.pghost;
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
    // only this test's own names: never another live worker's database
    const mine = new Set([...gone, ...kept]);
    const dropped = await withAdmin((c) => sweepStaleDatabases(c, (n) => mine.has(n)));
    expect(dropped.sort()).toEqual([...gone].sort());
    for (const name of kept) expect(dropped).not.toContain(name);
    for (const name of gone) expect(await exists(name)).toBe(false);
    for (const name of kept) expect(await exists(name)).toBe(true);
  } finally {
    await withAdmin(async (c) => {
      for (const name of [...gone, ...kept]) await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    });
  }
});
