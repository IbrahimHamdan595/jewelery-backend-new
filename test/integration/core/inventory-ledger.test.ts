import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { entryHash, formatTimestamp } from '../../../src/core/canonical.js';
import { appendInventoryEvent, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import type { Db } from '../../../src/db/client.js';
import { inventoryLedger, inventoryLedgerChainHead, users } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { createTestDatabase } from '../../helpers/db.js';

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
    const raw = await db.execute<{ occurred_at: string }>(sql`select occurred_at::text from inventory_ledger where id = ${res.id}`);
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

  it('an unseeded database has no head: verify fails, append refuses', async () => {
    const bare = await createTestDatabase();
    try {
      expect(await verifyInventoryChain(bare.db)).toEqual({ ok: false, reason: 'head_mismatch' });
      await expect(bare.db.transaction((tx) => appendInventoryEvent(tx, ev(1)))).rejects.toThrow(/chain_head/);
    } finally {
      await bare.close();
    }
  });
});
