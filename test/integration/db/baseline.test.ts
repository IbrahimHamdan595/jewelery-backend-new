import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => {
  t = await createTestDatabase();
  await t.db.execute(sql`insert into users (id, email, name, password_hash, role, is_active)
    values ('u1', 'a@example.test', 'A', 'x', 'ADMIN', true)`);
  await t.db.execute(sql`insert into inventory_ledger
    (id, event_type, actor_user_id, ref_type, ref_id, prev_hash, entry_hash)
    values ('l1', 'E', 'u1', 'r', 'r1', 'GENESIS', 'h1')`);
});
afterAll(async () => {
  await t?.close();
});

const code = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'no error',
    (e: { code?: string; cause?: { code?: string } }) => e.cause?.code ?? e.code,
  );

describe('baseline', () => {
  it('baseline creates the 45 tables', async () => {
    const r = await t.db.execute<{ n: number }>(sql`
      select count(*)::int as n from information_schema.tables
      where table_schema='public' and table_type='BASE TABLE'`);
    expect(r.rows[0]?.n).toBe(45);
  });

  it('audit triggers block UPDATE and DELETE on inventory_ledger', async () => {
    expect(await code(t.db.execute(sql`update inventory_ledger set event_type='X'`))).toBe('P0001');
    expect(await code(t.db.execute(sql`delete from inventory_ledger`))).toBe('P0001');
  });

  it('maintenance flag lets an UPDATE through', async () => {
    await t.db.transaction(async (tx) => {
      await tx.execute(sql`set local app.ledger_maintenance='on'`);
      await tx.execute(sql`update inventory_ledger set event_type='X'`);
    });
    const r = await t.db.execute<{ event_type: string }>(sql`select event_type from inventory_ledger`);
    expect(r.rows[0]?.event_type).toBe('X');
  });

  it.each([
    'inventory_ledger',
    'auth_audit_log',
    'gl_journal_entries',
    'gl_journal_lines',
    'zakat_snapshots',
    'inventory_ledger_chain_head',
    'auth_audit_chain_head',
    'gl_journal_chain_head',
  ])('TRUNCATE %s is blocked', async (table) => {
    expect(await code(t.db.execute(sql.raw(`truncate ${table} cascade`)))).toBe('P0001');
  });

  it('TRUNCATE passes under the maintenance flag, like UPDATE and DELETE do', async () => {
    const own = await createTestDatabase();
    try {
      await own.db.transaction(async (tx) => {
        await tx.execute(sql`set local app.ledger_maintenance='on'`);
        await tx.execute(sql`truncate inventory_ledger`);
      });
    } finally {
      await own.close();
    }
  });

  it('a second row with an existing prev_hash is rejected', async () => {
    const dup = sql`insert into inventory_ledger (id, event_type, actor_user_id, ref_type, ref_id, prev_hash, entry_hash)
      values ('l2', 'E', 'u1', 'r', 'r2', 'GENESIS', 'h2')`;
    expect(await code(t.db.execute(dup))).toBe('23505');
  });

  it('numeric comes back as a string with its scale', async () => {
    const r = await t.db.execute<{ v: string }>(sql`select 11::numeric(5,2) as v`);
    expect(r.rows[0]?.v).toBe('11.00');
  });

  it('timestamptz and date come back as raw strings', async () => {
    const r = await t.db.execute<{ t: unknown; d: unknown }>(
      sql`select now()::timestamptz as t, current_date as d`,
    );
    expect(typeof r.rows[0]?.t).toBe('string');
    expect(typeof r.rows[0]?.d).toBe('string');
  });
});
