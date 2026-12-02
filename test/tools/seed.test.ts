import { spawnSync } from 'node:child_process';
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
    expect(run(env)).toMatchObject({ status: 0, stdout: 'seeded: admin created\n' });
    expect(run(env)).toMatchObject({ status: 0, stdout: 'seeded: admin already existed\n' });
  } finally {
    await t.close();
  }
}, 30_000);
