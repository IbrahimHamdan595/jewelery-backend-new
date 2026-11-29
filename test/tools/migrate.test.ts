import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { createTestDatabase } from '../helpers/db.js';

const run = (env: Record<string, string>) =>
  spawnSync(`${process.cwd()}/node_modules/.bin/tsx`, ['tools/migrate.ts'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', USER: process.env.USER ?? '', ...env },
  });

it('missing DATABASE_URL: one line on stderr, exit 1', () => {
  const r = run({});
  expect(r.status).toBe(1);
  expect(r.stderr.trim().split('\n')).toEqual(['Missing required environment variable DATABASE_URL']);
});

it('migrates the database named by DATABASE_URL', async () => {
  const t = await createTestDatabase();
  try {
    expect(run({ DATABASE_URL: t.url })).toMatchObject({ status: 0, stdout: 'migrations applied\n' });
  } finally {
    await t.close();
  }
}, 30_000);
