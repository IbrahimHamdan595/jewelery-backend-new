import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { checkSchema } from '../../../src/db/schema-guard.js';
import { authAuditChainHead, inventoryLedgerChainHead } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { ADMIN } from '../../helpers/app.js';
import { createTestDatabase, urlFor, withAdmin } from '../../helpers/db.js';

// read from the journal, so a new migration needs no edit here
const entries = (JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as { entries: { tag: string; when: number }[] }).entries;
const last = entries.at(-1)!;
const previous = entries.at(-2)!;
const MIGRATE = 'Database has no migrations table; run npm run db:migrate against this database first.';

/** A migrated database (the template), seeded unless `seed` is false; `fn` gets its URL and its Db. */
async function onDatabase(fn: (t: Awaited<ReturnType<typeof createTestDatabase>>) => Promise<void>, seed = true): Promise<void> {
  const t = await createTestDatabase();
  try {
    if (seed) await seedDatabase(t.db, ADMIN);
    await fn(t);
  } finally {
    await t.close();
  }
}

it('a migrated, seeded database → current, and the check closes its one connection', () =>
  onDatabase(async (t) => {
    const end = vi.spyOn(pg.Client.prototype, 'end');
    try {
      expect(await checkSchema(t.url)).toEqual({ state: 'current', refuse: false, message: `Database schema is current (${last.tag}).` });
      expect(end).toHaveBeenCalledTimes(1);
    } finally {
      end.mockRestore();
    }
  }));

it('a journal with no migrations → throws before connecting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  try {
    writeFileSync(join(dir, '_journal.json'), JSON.stringify({ entries: [] }));
    await expect(checkSchema('postgres://127.0.0.1:1/none', pathToFileURL(join(dir, '_journal.json')))).rejects.toThrow('The drizzle journal has no migrations');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('behind on an unseeded database → behind (the migration verdict), not the seed message', () =>
  onDatabase(async (t) => {
    await t.db.execute(sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)`);
    expect(await checkSchema(t.url)).toMatchObject({ state: 'behind', refuse: true });
  }, false));

it("the newest migration row deleted → behind, refuse, naming the journal's last two tags", () =>
  onDatabase(async (t) => {
    await t.db.execute(sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)`);
    expect(await checkSchema(t.url)).toEqual({
      state: 'behind',
      refuse: true,
      message: `Database schema is behind this build: the database's last migration is ${previous.tag}, this build expects ${last.tag}. Run npm run db:migrate against this database first.`,
    });
  }));

it('a row newer than the journal → ahead, no refusal', () =>
  onDatabase(async (t) => {
    await t.db.execute(sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('from-a-newer-build', ${last.when + 1})`);
    expect(await checkSchema(t.url)).toEqual({
      state: 'ahead',
      refuse: false,
      message: `Database schema is ahead of this build (${last.when + 1} > ${last.tag}); starting anyway (an older build during a deploy).`,
    });
  }));

it('an empty database → missing, refuse', async () => {
  const name = `jewelry_test_${process.pid}_${randomBytes(6).toString('hex')}`;
  await withAdmin((c) => c.query(`CREATE DATABASE ${name}`));
  try {
    expect(await checkSchema(urlFor(name))).toEqual({ state: 'missing', refuse: true, message: MIGRATE });
  } finally {
    await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  }
});

it('an empty migrations table → missing, refuse', () =>
  onDatabase(async (t) => {
    await t.db.execute(sql`DELETE FROM drizzle.__drizzle_migrations`);
    expect(await checkSchema(t.url)).toEqual({ state: 'missing', refuse: true, message: MIGRATE });
  }));

it('a migrated, unseeded database → missing, refuse, naming db:seed', () =>
  onDatabase(async (t) => {
    expect(await checkSchema(t.url)).toEqual({ state: 'missing', refuse: true, message: 'Database is not seeded; run npm run db:seed against this database first.' });
  }, false));

it('two of the three chain heads → missing, refuse', () =>
  onDatabase(async (t) => {
    for (const table of [inventoryLedgerChainHead, authAuditChainHead]) await t.db.insert(table).values({ id: 1, latestEntryHash: 'GENESIS', rowCount: 0 });
    expect(await checkSchema(t.url)).toMatchObject({ state: 'missing', refuse: true });
  }, false));

it('an unknown database name → error, refuse, naming 3D000', async () => {
  const name = `jewelry_test_absent_${randomBytes(6).toString('hex')}`;
  expect(await checkSchema(urlFor(name))).toEqual({
    state: 'error',
    refuse: true,
    message: `Database refused the schema check (3D000: database "${name}" does not exist); check DATABASE_URL.`,
  });
});

it('a closed port → unreachable, no refusal', async () => {
  expect(await checkSchema('postgres://127.0.0.1:1/none')).toEqual({
    state: 'unreachable',
    refuse: false,
    message: 'Could not check the database schema (connect ECONNREFUSED 127.0.0.1:1); starting anyway.',
  });
});

it('a closed port on localhost (both address families refuse: an AggregateError with no message) → unreachable, naming its code', async () => {
  expect(await checkSchema('postgres://localhost:1/none')).toEqual({
    state: 'unreachable',
    refuse: false,
    message: 'Could not check the database schema (ECONNREFUSED); starting anyway.',
  });
});
