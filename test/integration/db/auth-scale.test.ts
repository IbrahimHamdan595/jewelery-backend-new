import { afterAll, beforeAll, expect, it } from 'vitest';
import type pg from 'pg';
import { AUTH_EVENT } from '../../../src/core/auth-audit.js';
import { lockoutQuery } from '../../../src/core/login-lockout.js';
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
async function planOf(sql: string, params: unknown[] = []): Promise<string> {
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

it('lockout and list queries use the new indexes', async () => {
  // the REAL lockout queries (the isLocked and the failure-count shapes), not a copy of them
  const since = '2026-12-01T00:00:00Z';
  const shapes = [
    lockoutQuery(db, 'a@example.com', [AUTH_EVENT.ACCOUNT_LOCKED, AUTH_EVENT.ACCOUNT_UNLOCKED], since, 1),
    lockoutQuery(db, 'a@example.com', [AUTH_EVENT.LOGIN_FAILED, AUTH_EVENT.LOGIN_SUCCESS, AUTH_EVENT.ACCOUNT_LOCKED, AUTH_EVENT.ACCOUNT_UNLOCKED], since, 10),
  ];
  for (const q of shapes) {
    const { sql, params } = q.toSQL();
    const plan = await planOf(sql, params);
    expect(plan).toContain('"Index Name":"auth_audit_log_claimed_email_occurred_at_idx"');
    expect(plan).not.toMatch(/"Node Type":"(Incremental )?Sort"/);
  }

  const list = await planOf('SELECT * FROM auth_audit_log ORDER BY occurred_at DESC, id DESC LIMIT 50 OFFSET 0');
  expect(list).toContain('"Index Name":"auth_audit_log_occurred_at_id_idx"');
  expect(list).not.toMatch(/"Node Type":"(Incremental )?Sort"/);

  const byUser = await planOf('SELECT * FROM auth_audit_log WHERE user_id = $1', ['u1']);
  expect(byUser).toContain('"Index Name":"ix_auth_audit_log_user_id"'); // already in the baseline, reused
});

it('rate_limit_hits is unlogged', async () => {
  const r = await pool.query<{ relpersistence: string }>(
    "SELECT relpersistence FROM pg_class WHERE relname = 'rate_limit_hits' AND relkind = 'r'",
  );
  expect(r.rows).toEqual([{ relpersistence: 'u' }]);
});

it('the claimed_email index that the composite index already covers is gone (F13)', async () => {
  const r = await pool.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE tablename = 'auth_audit_log' AND indexname LIKE '%claimed_email%'");
  expect(r.rows.map((x) => x.indexname)).toEqual(['auth_audit_log_claimed_email_occurred_at_idx']);
});
