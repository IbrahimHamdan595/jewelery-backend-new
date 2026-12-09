import { afterAll, beforeAll, expect, it } from 'vitest';
import type pg from 'pg';
import { createDb } from '../../../src/db/client.js';
import { ledgerPage } from '../../../src/routes/ledger/routes.js';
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
    return r.rows.map((row) => row['QUERY PLAN']).join('\n');
  } finally {
    await c.query('ROLLBACK').catch(() => undefined); // an EXPLAIN error must not return a connection mid-transaction
    c.release();
  }
}

it("the ledger page, as the route builds it, walks ix_inventory_ledger_occurred_at backward with no sort", async () => {
  const q = { event_type: '', ref_type: '', ref_id: '', since: undefined, until: undefined, page: 1, page_size: 50 };
  const { sql, params } = ledgerPage(db, q).toSQL();
  const plan = await planOf(sql, params);
  expect(plan).toContain('Index Scan Backward using ix_inventory_ledger_occurred_at');
  expect(plan).not.toMatch(/\bSort\b/);
});

it('a since/until window, paged deep, walks the same index without a sort', async () => {
  const q = { event_type: '', ref_type: '', ref_id: '', since: '2026-12-01T00:00:00Z', until: '2026-12-31T00:00:00Z', page: 3, page_size: 50 };
  const { sql, params } = ledgerPage(db, q).toSQL();
  const plan = await planOf(sql, params);
  expect(plan).toContain('Index Scan Backward using ix_inventory_ledger_occurred_at');
  expect(plan).not.toMatch(/\bSort\b/);
});
