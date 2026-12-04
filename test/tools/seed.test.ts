import { spawnSync } from 'node:child_process';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/db.js';

// loadConfig also checks the JWT variables, and production (the default environment) needs a real secret
const run = (env: Record<string, string>) =>
  spawnSync(`${process.cwd()}/node_modules/.bin/tsx`, ['tools/seed.ts'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', USER: process.env.USER ?? '', JWT_SECRET: 'x'.repeat(32), ...env } });

it('missing DATABASE_URL: one line on stderr, exit 1, no stack', () => {
  const r = run({});
  expect(r.status).toBe(1);
  expect(r.stderr.trim().split('\n')).toEqual(['Missing required environment variable DATABASE_URL']);
});

it('missing admin variables: one line on stderr, exit 1, no stack', () => {
  const r = run({ DATABASE_URL: 'postgres://localhost/none' });
  expect(r.status).toBe(1);
  expect(r.stderr.trim().split('\n')).toEqual(['SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are required to seed']);
});

const good = { SEED_ADMIN_EMAIL: 'o@example.test', SEED_ADMIN_PASSWORD: 'a-long-password-1' };

it.each([
  ['a remote host', { DATABASE_URL: 'postgres://db.example.com/x' }, /non-local/],
  ['a remote host via the host parameter', { DATABASE_URL: 'postgres:///x?host=db.example.com' }, /non-local/],
  ['a remote host via the host parameter beside localhost', { DATABASE_URL: 'postgres://localhost/x?host=db.example.com' }, /non-local/],
  ['an empty host with PGHOST naming a remote server', { DATABASE_URL: 'postgres:///x', PGHOST: 'db.example.com' }, /non-local/],
  ['a short password', { DATABASE_URL: 'postgres://localhost/none', SEED_ADMIN_PASSWORD: 'short-11-ch' }, /at least 12/],
  ['the reference password', { DATABASE_URL: 'postgres://localhost/none', SEED_ADMIN_PASSWORD: 'Reference-Pass-2026' }, /reference password/],
])('refuses %s with one line and exit 1', (_n, env, re) => {
  const r = run({ ...good, ...env });
  expect(r.status).toBe(1);
  expect(r.stderr.trim().split('\n')).toHaveLength(1);
  expect(r.stderr).toMatch(re);
});

it('a socket directory counts as local', () => {
  const r = run({ ...good, DATABASE_URL: 'postgres:///none?host=/tmp' });
  expect(r.stderr).not.toMatch(/non-local/);
});

it('refuses an email that is blank after trimming', () => {
  const r = run({ DATABASE_URL: 'postgres://localhost/none', SEED_ADMIN_EMAIL: '   ', SEED_ADMIN_PASSWORD: 'a-long-password-1' });
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/SEED_ADMIN_EMAIL/);
});

it('ALLOW_REMOTE_SEED=1 lifts only the host check', () => {
  const r = run({ ...good, DATABASE_URL: 'postgres://db.invalid/x', ALLOW_REMOTE_SEED: '1' });
  expect(r.stderr).not.toMatch(/non-local|at least 12/);
});

it('seeds a migrated database and is idempotent', async () => {
  const t = await createTestDatabase();
  try {
    const env = { DATABASE_URL: t.url, SEED_ADMIN_EMAIL: 'o@example.test', SEED_ADMIN_PASSWORD: 'a-long-password-1' };
    expect(run(env)).toMatchObject({ status: 0, stdout: 'seeded: admin created\nchart: 67 new accounts, tax codes: 3 new\n' });
    expect(run(env)).toMatchObject({ status: 0, stdout: 'seeded: admin already existed\nchart: 0 new accounts, tax codes: 0 new\n' });
  } finally {
    await t.close();
  }
}, 30_000);

it('db:seed loads 67 accounts and 3 tax codes, and a second run adds none', async () => {
  const t = await createTestDatabase();
  try {
    const env = { DATABASE_URL: t.url, SEED_ADMIN_EMAIL: 'o@example.test', SEED_ADMIN_PASSWORD: 'a-long-password-1' };
    const counts = async () => (await t.db.execute<{ a: number; c: number }>(sql`SELECT (SELECT count(*) FROM gl_accounts)::int AS a, (SELECT count(*) FROM tax_codes)::int AS c`)).rows[0];
    expect(await counts()).toEqual({ a: 0, c: 0 });
    expect(run(env).status).toBe(0);
    expect(await counts()).toEqual({ a: 67, c: 3 });
    expect(run(env).status).toBe(0);
    expect(await counts()).toEqual({ a: 67, c: 3 });
  } finally {
    await t.close();
  }
}, 30_000);

it('a chart code held by another account: one line on stderr, exit 1, no stack, nothing seeded', async () => {
  const t = await createTestDatabase();
  try {
    await t.db.execute(sql`INSERT INTO gl_accounts (id, code, name, type, denomination, normal_balance, is_active) VALUES ('x1', '530001', 'Mine', 'ASSET', 'MONEY', 'DEBIT', true)`);
    const r = run({ DATABASE_URL: t.url, SEED_ADMIN_EMAIL: 'o@example.test', SEED_ADMIN_PASSWORD: 'a-long-password-1' });
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split('\n')).toEqual(['The chart seed cannot add CASH: account code 530001 is already used by another account.']);
    const n = await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM gl_accounts`);
    expect(n.rows[0]!.n).toBe(1);
  } finally {
    await t.close();
  }
}, 30_000);
