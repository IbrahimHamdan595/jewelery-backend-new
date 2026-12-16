import { count, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { consumeFromLot, lockLots } from '../../../src/core/lots.js';
import { goldLotConsumptions, goldLots, inventoryLedger } from '../../../src/db/schema.js';
import { adminCookie, harness, heldNoKeyUpdate, holdRowLock, ledgerRows, queued, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addLot, addProduct, firstUserId } from '../../helpers/catalog.js';
import { countQueries } from '../../helpers/gl.js';

let h: Harness;
let admin: string;
let actor: string;

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  actor = await firstUserId(h.db);
});
afterAll(() => h.close());

type Res = Awaited<ReturnType<Harness['app']['inject']>>;
const post = (url: string, payload: Record<string, unknown>): Promise<Res> => h.app.inject({ method: 'POST', url, headers: { cookie: admin }, payload });

const take = (lotId: string, grams: string) =>
  h.db.transaction((tx) => consumeFromLot(tx, { lotId, grams, refType: 'supplier_payment', refId: 'pay-1', actorId: actor }));
/** The outcome as {code, detail}: 200 when it wrote, the HttpError's status and text otherwise. */
const attempt = async (fn: () => Promise<unknown>): Promise<{ code: number; detail: unknown }> => {
  try {
    await fn();
    return { code: 200, detail: null };
  } catch (e) {
    if (e instanceof HttpError) return { code: e.status, detail: e.detail };
    throw e;
  }
};
const lotRow = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
const consumptions = (lotId: string) => h.db.select().from(goldLotConsumptions).where(eq(goldLotConsumptions.lotId, lotId));
const lotEvents = async (lotId: string) => (await ledgerRows(h.db)).filter((r) => r.refType === 'gold_lot' && r.refId === lotId);

describe('consumeFromLot', () => {
  it('takes 3.000 g of a 10.000 g lot costing 855.00: consumption 256.50, remaining 7.000, one LOT_CONSUMED with the exact payload', async () => {
    const lot = await addLot(h.db, { costBasisUsd: '855.00' });
    const c = await take(lot.id, '3.000');
    expect(c).toMatchObject({ lotId: lot.id, grams: '3.000', costBasisConsumedUsd: '256.50', refType: 'supplier_payment', refId: 'pay-1', createdByUserId: actor });
    expect(await lotRow(lot.id)).toMatchObject({ weightRemainingGrams: '7.000', isDepleted: false });
    const events = await lotEvents(lot.id);
    expect(events.map((e) => e.eventType)).toEqual([INVENTORY_EVENT.LOT_CONSUMED]);
    expect(events[0]!.actorUserId).toBe(actor);
    expect(events[0]!.payload).toEqual({
      consumption_id: c.id, grams: '3.000', cost_basis_consumed_usd: '256.50', remaining_after: '7.000',
      consumer_ref_type: 'supplier_payment', consumer_ref_id: 'pay-1',
    });
  });

  it('the cost share is half-even: 5.000 g of 10.000 g costing 1.25 → 0.62', async () => {
    const lot = await addLot(h.db, { costBasisUsd: '1.25' });
    expect((await take(lot.id, '5.000')).costBasisConsumedUsd).toBe('0.62');
  });

  it("a lot of weight 0 gives a cost share of '0.00'", async () => {
    const lot = await addLot(h.db, { weightGrams: '0.000', weightRemainingGrams: '1.000', costBasisUsd: '50.00' });
    expect((await take(lot.id, '1.000')).costBasisConsumedUsd).toBe('0.00');
  });

  it('the last 2.000 g: remaining 0.000, is_depleted, LOT_DEPLETED right after LOT_CONSUMED', async () => {
    const lot = await addLot(h.db, { weightRemainingGrams: '2.000' });
    const c = await take(lot.id, '2.000');
    expect(await lotRow(lot.id)).toMatchObject({ weightRemainingGrams: '0.000', isDepleted: true });
    const events = await lotEvents(lot.id);
    expect(events.map((e) => e.eventType)).toEqual([INVENTORY_EVENT.LOT_CONSUMED, INVENTORY_EVENT.LOT_DEPLETED]);
    expect(events[1]!.payload).toEqual({ depleted_at_consumption_id: c.id });
  });

  const refusals: Array<[string, () => Promise<{ lotId: string; grams: string }>, number, (id: string) => string]> = [
    ['0 g', async () => ({ lotId: (await addLot(h.db)).id, grams: '0.000' }), 422, () => 'grams must be positive'],
    ['an unknown lot', async () => ({ lotId: 'no-such-lot', grams: '1.000' }), 404, (id) => `Lot ${id} not found`],
    ['a depleted lot', async () => ({ lotId: (await addLot(h.db, { weightRemainingGrams: '0.000', isDepleted: true })).id, grams: '1.000' }), 422, (id) => `Lot ${id} is depleted`],
    ['7.001 g of 7.000 g', async () => ({ lotId: (await addLot(h.db, { weightRemainingGrams: '7.000' })).id, grams: '7.001' }), 422,
      (id) => `Insufficient grams in lot ${id}: requested 7.001, remaining 7.000`],
  ];
  it.each(refusals)('refuses %s with its exact text and writes nothing', async (_name, setup, status, text) => {
    const { lotId, grams } = await setup();
    const before = await lotRow(lotId).catch(() => undefined);
    const ledgerBefore = (await h.db.select({ n: count() }).from(inventoryLedger))[0]!.n;
    expect(await attempt(() => take(lotId, grams))).toEqual({ code: status, detail: text(lotId) });
    expect(await consumptions(lotId)).toEqual([]);
    expect((await h.db.select({ n: count() }).from(inventoryLedger))[0]!.n).toBe(ledgerBefore);
    expect(await lotRow(lotId).catch(() => undefined)).toEqual(before);
  });

  it('the lot is locked before the consumption is written', async () => {
    const lot = await addLot(h.db);
    const hold = await holdRowLock(h.url, 'gold_lots', lot.id);
    let pending: Promise<unknown>;
    try {
      pending = take(lot.id, '1.000');
      await waitForLockWaiters(h.url, 1, 'gold_lots');
      expect(await consumptions(lot.id)).toEqual([]);
    } finally {
      await hold.release();
    }
    await pending;
    expect(await consumptions(lot.id)).toHaveLength(1);
  });

  it('the lock is FOR NO KEY UPDATE', async () => {
    const lot = await addLot(h.db);
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let pending: Promise<unknown>;
    try {
      pending = take(lot.id, '1.000');
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'gold_lots', lot.id);
    } finally {
      await hold.release();
    }
    await pending;
  });
});

let n = 0;
/** Lots a and b, b inserted first so that heap order is b, a while id order is a, b. */
async function lotsBA() {
  const tag = `lk${++n}`;
  const b = await addLot(h.db, { id: `${tag}-b` });
  const a = await addLot(h.db, { id: `${tag}-a` });
  return { a, b };
}

describe('lockLots', () => {
  it("lockLots(['b','a','b']) is one statement and returns two rows", async () => {
    const { a, b } = await lotsBA();
    const { result, queries } = await h.db.transaction((tx) => countQueries(() => lockLots(tx, [b.id, a.id, b.id])));
    expect(queries).toBe(1);
    expect([...result.keys()].sort()).toEqual([a.id, b.id]);
    expect(result.get(a.id)).toMatchObject({ id: a.id, karat: 'K18' });
  });

  it('a missing id is absent from the map; an empty list sends no query', async () => {
    const { a } = await lotsBA();
    const map = await h.db.transaction((tx) => lockLots(tx, [a.id, 'ghost']));
    expect([...map.keys()]).toEqual([a.id]);
    const { result, queries } = await h.db.transaction((tx) => countQueries(() => lockLots(tx, [])));
    expect([result.size, queries]).toEqual([0, 0]);
  });

  it('locks in id order: while lot a is held, lockLots([b, a]) waits and lot b is still free', async () => {
    const { a, b } = await lotsBA();
    const hold = await holdRowLock(h.url, 'gold_lots', a.id);
    let pending: Promise<unknown>;
    try {
      pending = h.db.transaction((tx) => lockLots(tx, [b.id, a.id]));
      await waitForLockWaiters(h.url, 1, 'gold_lots');
      const probe = new pg.Client({ connectionString: h.url });
      await probe.connect();
      try {
        await probe.query('BEGIN');
        // unsorted, the waiter would already hold b and this fails with 55P03
        expect((await probe.query('SELECT 1 FROM gold_lots WHERE id = $1 FOR UPDATE NOWAIT', [b.id])).rowCount).toBe(1);
        await probe.query('ROLLBACK');
      } finally {
        await probe.end();
      }
    } finally {
      await hold.release();
    }
    await pending;
  });
});

const melted = async () => {
  const p = await addProduct(h.db, { code: `CONS-${++n}`, karat: 'K21', weightGrams: '4.800', costBasisUsd: '120.00', onHandQty: 5 });
  const res = await post('/api/melts', { product_id: p.id, quantity: 2 });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
};
const undo = async (lotId: string) => {
  const res = await post(`/api/melts/${lotId}/undo`, { reason: 'melted by mistake' });
  return { code: res.statusCode, detail: res.statusCode === 200 ? null : res.json().detail };
};
const loss = async (lotId: string, delta: string) => {
  const res = await post('/api/adjustments', { target_type: 'LOT', target_id: lotId, delta, reason: 'LOSS', notes: 'scale check' });
  return { code: res.statusCode === 201 ? 200 : res.statusCode, detail: null };
};

describe('carry (b): an undo-melt and a consumption queue on one melted lot', () => {
  it("the consumption first → it writes; the undo 409 'used since the melt'; the chain verifies", async () => {
    const lotId = await melted();
    const [c, u] = await queued(h, 'gold_lots', lotId, () => attempt(() => take(lotId, '3.000')), () => undo(lotId));
    expect(c).toEqual({ code: 200, detail: null });
    expect(u).toEqual({ code: 409, detail: `Lot ${lotId} has been used since the melt; correct it with an adjustment instead.` });
    expect(await lotRow(lotId)).toMatchObject({ weightRemainingGrams: '6.600', isDepleted: false });
    expect(await consumptions(lotId)).toHaveLength(1);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("the undo first → it writes; the consumption 422 'is depleted'; the chain verifies", async () => {
    const lotId = await melted();
    const [u, c] = await queued(h, 'gold_lots', lotId, () => undo(lotId), () => attempt(() => take(lotId, '3.000')));
    expect(u).toEqual({ code: 200, detail: null });
    expect(c).toEqual({ code: 422, detail: `Lot ${lotId} is depleted` });
    expect(await lotRow(lotId)).toMatchObject({ weightRemainingGrams: '0.000', isDepleted: true });
    expect(await consumptions(lotId)).toEqual([]);
    expect((await lotEvents(lotId)).map((e) => e.eventType)).toEqual([INVENTORY_EVENT.LOT_CREATED, INVENTORY_EVENT.MELT_UNDONE]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });
});

describe('a lot adjustment and a consumption on one lot', () => {
  it.each(['adjustment first', 'consumption first'] as const)('queue and both apply (%s): 10.000 − 1.000 − 3.000 = 6.000', async (order) => {
    const lot = await addLot(h.db);
    const adjust = () => loss(lot.id, '-1.000');
    const consume = () => attempt(() => take(lot.id, '3.000'));
    const results = order === 'adjustment first' ? await queued(h, 'gold_lots', lot.id, adjust, consume) : await queued(h, 'gold_lots', lot.id, consume, adjust);
    expect(results).toEqual([{ code: 200, detail: null }, { code: 200, detail: null }]);
    expect(await lotRow(lot.id)).toMatchObject({ weightRemainingGrams: '6.000', isDepleted: false });
    expect(await consumptions(lot.id)).toHaveLength(1);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });
});
