import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb } from '../../../src/db/client.js';
import { buybackPage } from '../../../src/routes/buybacks/routes.js';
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
    const r = await c.query<{ 'QUERY PLAN': string[] }>(`EXPLAIN ${sql}`, params);
    await c.query('ROLLBACK');
    return r.rows.map((row) => row['QUERY PLAN']).join('\n');
  } finally {
    c.release();
  }
}

it('the buyback page, as the route builds it, walks ix_walkin_buybacks_occurred_at backward', async () => {
  const { sql, params } = buybackPage(db, { kind: null, cashier_id: '', range: null, page: 1, page_size: 20 }).toSQL();
  const plan = await planOf(sql, params);
  expect(plan).toContain('Index Scan Backward using ix_walkin_buybacks_occurred_at');
  expect(plan).toContain('Incremental Sort');
});

it('the page with a Beirut day range still walks the same index', async () => {
  const range = { start: '2026-07-14T21:00:00.000Z', end: '2026-07-15T21:00:00.000Z' };
  const { sql, params } = buybackPage(db, { kind: null, cashier_id: '', range, page: 1, page_size: 20 }).toSQL();
  expect(await planOf(sql, params)).toContain('Index Scan Backward using ix_walkin_buybacks_occurred_at');
});
