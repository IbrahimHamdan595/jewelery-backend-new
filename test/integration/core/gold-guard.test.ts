import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordStaleRateAck } from '../../../src/core/gold-guard.js';
import type { CurrentRate } from '../../../src/core/gold-rate.js';
import { verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import type { Db } from '../../../src/db/client.js';
import { users } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let actor: string;
const NOW = Date.parse('2026-12-01T10:00:00Z');
const ACK = { rate_fetched_at: '2026-12-01T09:00:00Z' };

const rate = (o: Partial<CurrentRate> = {}): CurrentRate => ({
  source: 'live',
  rate24k: '85.18',
  rate22k: '78.11',
  rate21k: '74.53',
  rate18k: '63.88',
  fetchedAt: '2026-12-01 09:00:00+00',
  isStale: true,
  marketClosed: true,
  ...o,
});
const args = (o: Partial<Parameters<typeof recordStaleRateAck>[1]> = {}) => ({
  actorUserId: actor,
  rate: rate(),
  refType: 'order',
  refId: 'o1',
  context: 'ORDER' as const,
  ack: ACK,
  nowMs: NOW,
  ...o,
});
const rows = async () => (await db.execute<{ event_type: string; ref_id: string; payload: unknown }>(sql`SELECT event_type, ref_id, payload FROM inventory_ledger WHERE event_type = 'SALE_ON_STALE_RATE_ACK'`)).rows;

beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await seedDatabase(db, { email: 'a@example.com', password: 'correct-horse-1' });
  actor = (await db.select({ id: users.id }).from(users))[0]!.id;
});
afterAll(() => t.close());

describe('recordStaleRateAck', () => {
  it('record is a no-op when no ack was required', async () => {
    await db.transaction(async (tx) => {
      await recordStaleRateAck(tx, args({ rate: rate({ marketClosed: false }) }));
      await recordStaleRateAck(tx, args({ rate: rate({ source: 'override' }) }));
    });
    expect(await rows()).toHaveLength(0);
  });

  it('record is a no-op without an ack', async () => {
    await db.transaction(async (tx) => {
      await recordStaleRateAck(tx, args({ ack: undefined }));
      await recordStaleRateAck(tx, args({ ack: null }));
    });
    expect(await rows()).toHaveLength(0);
  });

  it("the row rolls back with the caller's transaction", async () => {
    await expect(
      db.transaction(async (tx) => {
        await recordStaleRateAck(tx, args());
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await rows()).toHaveLength(0);
  });

  it('record writes one chained row and does not commit', async () => {
    await db.transaction(async (tx) => {
      await recordStaleRateAck(tx, args());
      // not visible to another connection until the caller commits
      expect(await rows()).toHaveLength(0);
    });
    const r = (await rows()).filter((x) => x.ref_id === 'o1');
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      ref_id: 'o1',
      payload: { rate_24k: '85.18', rate_fetched_at: '2026-12-01T09:00:00+00:00', age_minutes: 60, context: 'ORDER' },
    });
    expect((await verifyInventoryChain(db)).ok).toBe(true);
  });

  it('rate_24k is written as a money string: 85.1 → 85.10 (Python wrote 85.1)', async () => {
    await db.transaction((tx) => recordStaleRateAck(tx, args({ rate: rate({ rate24k: '85.1' }), refId: 'o-money' })));
    expect((await rows()).find((r) => r.ref_id === 'o-money')?.payload).toMatchObject({ rate_24k: '85.10' });
  });
});
