import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { entriesPage } from '../../../src/routes/accounting/journal.js';
import { createDb } from '../../../src/db/client.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: pg.Pool;
let db: ReturnType<typeof createDb>['db'];
beforeAll(async () => {
  t = await createTestDatabase();
  ({ db, pool } = createDb(t.url));
});
afterAll(async () => {
  await pool.end();
  await t.close();
});

// seq scans off: the test proves the index is usable, not that the planner prefers it on an empty table
async function planOf(sql: string, params: unknown[]): Promise<string> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL enable_seqscan = off');
    const r = await c.query<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${sql}`, params);
    await c.query('ROLLBACK');
    return JSON.stringify(r.rows[0]!['QUERY PLAN']);
  } finally {
    c.release();
  }
}

it("the journal list's page query walks ix_gl_entries_occurred_at backward, with no sort", async () => {
  // the REAL query the route runs, not a copy of it
  const { sql, params } = entriesPage(db, 50, 0).toSQL();
  const plan = await planOf(sql, params);
  // the order itself, not the planner: (occurred_at DESC, id DESC) as the query prints it
  expect(sql).toMatch(/order by "gl_journal_entries"\."occurred_at" desc, "gl_journal_entries"\."id" desc/i);
  expect(plan).toContain('"Node Type":"Index Scan"');
  expect(plan).toContain('"Scan Direction":"Backward"');
  expect(plan).toContain('"Index Name":"ix_gl_entries_occurred_at"');
  expect(plan).not.toMatch(/"Node Type":"(Incremental )?Sort"/);
});
