import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/db.js';

const run = (env: Record<string, string>) =>
  spawnSync(`${process.cwd()}/node_modules/.bin/tsx`, ['tools/seed.ts'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', USER: process.env.USER ?? '', ...env } });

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

it('seeds a migrated database and is idempotent', async () => {
  const t = await createTestDatabase();
  try {
    const env = { DATABASE_URL: t.url, SEED_ADMIN_EMAIL: 'o@example.test', SEED_ADMIN_PASSWORD: 'pw-one-two' };
    expect(run(env)).toMatchObject({ status: 0, stdout: 'seeded: admin created\n' });
    expect(run(env)).toMatchObject({ status: 0, stdout: 'seeded: admin already existed\n' });
  } finally {
    await t.close();
  }
}, 30_000);
