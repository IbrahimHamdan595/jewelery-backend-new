import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { entryHash, formatTimestamp } from '../../../src/core/canonical.js';
import { appendInventoryEvent, inventoryChainReport, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import type { Db } from '../../../src/db/client.js';
import { inventoryLedger, inventoryLedgerChainHead, users } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { createTestDatabase } from '../../helpers/db.js';
import { countQueries } from '../../helpers/gl.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let actor: string;

const ev = (n: number) => ({ eventType: 'ADD', actorUserId: actor, refType: 'item', refId: `i${n}`, payload: { qty: n, note: 'فواز' } });
const append = (n: number) => db.transaction((tx) => appendInventoryEvent(tx, ev(n)));
const headRow = async () => (await db.select().from(inventoryLedgerChainHead))[0]!;

beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await seedDatabase(db, { email: 'a@example.com', password: 'correct-horse-1' });
  actor = (await db.select({ id: users.id }).from(users))[0]!.id;
});
afterAll(() => t.close());

describe('inventory ledger chain', () => {
  it('append then verify', async () => {
    for (const n of [1, 2, 3]) await append(n);
    expect(await verifyInventoryChain(db)).toEqual({ ok: true, count: 3 });
    expect((await headRow()).rowCount).toBe(3);
  });

  it('stored occurred_at re-hashes to the same value', async () => {
    const res = await append(4);
    // the text form depends on the session zone, so read it in one far from UTC
    const raw = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL TIME ZONE 'Asia/Kathmandu'`);
      return tx.execute<{ occurred_at: string }>(sql`select occurred_at::text from inventory_ledger where id = ${res.id}`);
    });
    expect(raw.rows[0]!.occurred_at).toMatch(/\+05:45$/);
    const [row] = await db.select().from(inventoryLedger).where(eq(inventoryLedger.id, res.id));
    const stamp = formatTimestamp(raw.rows[0]!.occurred_at);
    expect(stamp).toBe(res.occurredAt);
    const fields = {
      event_type: row!.eventType,
      actor_user_id: row!.actorUserId,
      occurred_at: stamp,
      ref_type: row!.refType,
      ref_id: row!.refId,
      payload: row!.payload as Record<string, never>,
    };
    expect(entryHash(fields, row!.prevHash)).toBe(row!.entryHash);
  });

  it('concurrent appends both commit and the chain verifies', async () => {
    const before = (await headRow()).rowCount;
    await Promise.all([append(10), append(11)]);
    expect((await headRow()).rowCount).toBe(before + 2);
    expect((await verifyInventoryChain(db)).ok).toBe(true);
  });

  it('verify during concurrent appends always sees one snapshot', async () => {
    for (let round = 0; round < 4; round++) {
      const [v] = await Promise.all([verifyInventoryChain(db), ...[20, 21, 22, 23, 24].map(append)]);
      expect(v.ok).toBe(true);
    }
  });

  it('appendInventoryEvent refuses a pooled Db at compile time', () => {
    // never invoked: only the type check matters
    const misuse = () =>
      // @ts-expect-error a bare Db has no rollback, so the head lock would not hold
      appendInventoryEvent(db, ev(99));
    expect(misuse).toBeTypeOf('function');
  });

  it('a row edited under the maintenance flag is reported', async () => {
    const [first] = await db.select().from(inventoryLedger).where(eq(inventoryLedger.prevHash, 'GENESIS'));
    await expect(db.execute(sql`update inventory_ledger set payload='{"x":0}' where id = ${first!.id}`)).rejects.toThrow();
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL app.ledger_maintenance='on'`);
      await tx.execute(sql`UPDATE inventory_ledger SET payload='{"x":1}' WHERE id = ${first!.id}`);
    });
    expect(await verifyInventoryChain(db)).toEqual({ ok: false, reason: 'hash_mismatch', rowId: first!.id });
  });

  it('verify reads inside one repeatable-read, read-only transaction', async () => {
    const spy = vi.spyOn(db, 'transaction');
    try {
      await verifyInventoryChain(db);
      expect(spy).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    } finally {
      spy.mockRestore();
    }
  });

  it('a repeatable-read snapshot keeps rows and head in agreement, two plain reads do not', async () => {
    // own database: the rows below carry made-up hashes and must not leak into the other tests
    let race: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
    let reader: pg.Client | undefined;
    let writer: pg.Client | undefined;
    const appendOn = async (c: pg.Client, actorId: string, n: number): Promise<void> => {
      await c.query('begin');
      await c.query('select 1 from inventory_ledger_chain_head where id = 1 for update');
      await c.query(
        `insert into inventory_ledger (id, event_type, actor_user_id, ref_type, ref_id, prev_hash, entry_hash)
         values ($1, 'E', $2, 'r', 'r', $3, $3)`,
        [`race${n}`, actorId, `race-hash-${n}`],
      );
      await c.query('update inventory_ledger_chain_head set row_count = row_count + 1 where id = 1');
      await c.query('commit');
    };
    const rowCount = async (c: pg.Client): Promise<number> => Number((await c.query('select count(*) n from inventory_ledger')).rows[0].n);
    const headCount = async (c: pg.Client): Promise<number> =>
      Number((await c.query('select row_count n from inventory_ledger_chain_head where id = 1')).rows[0].n);
    try {
      // own database: the rows below carry made-up hashes and must not leak into the other tests
      race = await createTestDatabase();
      await seedDatabase(race.db, { email: 'race@example.com', password: 'correct-horse-1' });
      const raceActor = (await race.db.select({ id: users.id }).from(users))[0]!.id;
      reader = new pg.Client({ connectionString: race.url });
      writer = new pg.Client({ connectionString: race.url });
      await Promise.all([reader.connect(), writer.connect()]);
      await reader.query('begin isolation level repeatable read read only');
      const snapRows = await rowCount(reader);
      await appendOn(writer, raceActor, 1); // commits between the two reads
      expect(await headCount(reader)).toBe(snapRows);

      await reader.query('commit');

      // control: plain reads see the commit between them, which is the race the snapshot closes
      const plainRows = await rowCount(reader);
      await appendOn(writer, raceActor, 2);
      expect(await headCount(reader)).toBe(plainRows + 1);
    } finally {
      await Promise.all([reader?.end(), writer?.end()]);
      await race?.close();
    }
  });

  it('an unseeded database has no head: verify fails, append refuses', async () => {
    const bare = await createTestDatabase();
    try {
      expect(await verifyInventoryChain(bare.db)).toEqual({ ok: false, reason: 'head_mismatch' });
      await expect(bare.db.transaction((tx) => appendInventoryEvent(tx, ev(1)))).rejects.toThrow(/chain_head/);
    } finally {
      await bare.close();
    }
  });

  it.each([
    ['a non-integer payload number', `payload = '{"x":1.5}'`],
    ['a sub-millisecond timestamp', `occurred_at = occurred_at + interval '1 microsecond'`],
    ['a NULL timestamp', `occurred_at = NULL`],
  ])('tampering with %s is reported, not thrown', async (_n, setClause) => {
    const own = await createTestDatabase();
    try {
      await seedDatabase(own.db, { email: 'tamper@example.com', password: 'correct-horse-1' });
      const who = (await own.db.select({ id: users.id }).from(users))[0]!.id;
      const res = await own.db.transaction((tx) => appendInventoryEvent(tx, { ...ev(1), actorUserId: who }));
      await own.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL app.ledger_maintenance='on'`);
        await tx.execute(sql.raw(`UPDATE inventory_ledger SET ${setClause} WHERE id = '${res.id}'`));
      });
      expect(await verifyInventoryChain(own.db)).toEqual({ ok: false, reason: 'hash_mismatch', rowId: res.id });
    } finally {
      await own.close();
    }
  });
});

describe('inventoryChainReport', () => {
  // each test gets its own database: the others edit and delete rows
  async function withLedger(rows: number, fn: (own: Db, ids: string[]) => Promise<void>): Promise<void> {
    const own = await createTestDatabase();
    try {
      await seedDatabase(own.db, { email: 'report@example.com', password: 'correct-horse-1' });
      const who = (await own.db.select({ id: users.id }).from(users))[0]!.id;
      const ids: string[] = [];
      for (let n = 1; n <= rows; n++) {
        ids.push((await own.db.transaction((tx) => appendInventoryEvent(tx, { ...ev(n), actorUserId: who }))).id);
      }
      await fn(own.db, ids);
    } finally {
      await own.close();
    }
  }
  const maintenance = (d: Db, statement: string) =>
    d.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL app.ledger_maintenance='on'`);
      await tx.execute(sql.raw(statement));
    });

  it("empty → status 'empty', total_rows 0, head_matches true", () =>
    withLedger(0, async (d) => {
      expect(await inventoryChainReport(d)).toEqual({
        status: 'empty',
        total_rows: 0,
        first_break: null,
        head_row_count: 0,
        head_latest_hash: 'GENESIS',
        computed_latest_hash: 'GENESIS',
        head_matches: true,
      });
    }));

  it('three rows → intact, total_rows 3, first_break null', () =>
    withLedger(3, async (d) => {
      const last = (await d.select().from(inventoryLedger).orderBy(inventoryLedger.occurredAt)).at(-1)!;
      expect(await inventoryChainReport(d)).toEqual({
        status: 'intact',
        total_rows: 3,
        first_break: null,
        head_row_count: 3,
        head_latest_hash: last.entryHash,
        computed_latest_hash: last.entryHash,
        head_matches: true,
      });
    }));

  it('a payload edited under app.ledger_maintenance → broken, first_break.id names that row', () =>
    withLedger(3, async (d, ids) => {
      await maintenance(d, `UPDATE inventory_ledger SET payload='{"x":1}' WHERE id = '${ids[1]}'`);
      const r = await inventoryChainReport(d);
      expect(r.status).toBe('broken');
      expect(r.first_break).toMatchObject({ id: ids[1] });
      expect(r.first_break!.expected_entry_hash).not.toBe(r.first_break!.actual_entry_hash);
    }));

  it('a deleted middle row → broken link at the row after it', () =>
    withLedger(3, async (d, ids) => {
      await maintenance(d, `DELETE FROM inventory_ledger WHERE id = '${ids[1]}'`);
      const r = await inventoryChainReport(d);
      expect(r).toMatchObject({ status: 'broken', total_rows: 2, head_row_count: 3, head_matches: false });
      expect(r.first_break).toMatchObject({ id: ids[2] });
      expect(r.first_break!.expected_prev_hash).toBe(r.computed_latest_hash);
    }));

  it('a deleted tail row → chain intact, but the head no longer matches', () =>
    withLedger(3, async (d, ids) => {
      const [, second] = await d.select().from(inventoryLedger).orderBy(inventoryLedger.occurredAt);
      await maintenance(d, `DELETE FROM inventory_ledger WHERE id = '${ids[2]}'`);
      const r = await inventoryChainReport(d);
      expect(r).toMatchObject({ status: 'intact', total_rows: 2, first_break: null, head_row_count: 3, head_matches: false });
      expect(r.computed_latest_hash).toBe(second!.entryHash);
      expect(r.computed_latest_hash).not.toBe(r.head_latest_hash);
    }));

  it('an unseeded database has no head: the report throws', async () => {
    const bare = await createTestDatabase();
    try {
      await expect(inventoryChainReport(bare.db)).rejects.toThrow(/run the seed/);
    } finally {
      await bare.close();
    }
  });

  it('verify makes the same number of queries for 3 rows and for 60', () =>
    withLedger(3, async (d) => {
      const three = await countQueries(() => inventoryChainReport(d));
      const who = (await d.select({ id: users.id }).from(users))[0]!.id;
      for (let n = 4; n <= 60; n++) await d.transaction((tx) => appendInventoryEvent(tx, { ...ev(n), actorUserId: who }));
      const sixty = await countQueries(() => inventoryChainReport(d));
      expect(three.result.total_rows).toBe(3);
      expect(sixty.result.total_rows).toBe(60);
      expect(three.queries).toBeGreaterThan(0);
      expect(sixty.queries).toBe(three.queries);
    }));
});
