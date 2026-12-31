import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { unitDrifts } from '../../../src/core/reconcile.js';
import { coinTypes, glEntrySequence, goldRateHistory, goldRateOverrides, orderItems, orders, products, settings } from '../../../src/db/schema.js';
import {
  adminCookie, cashierCookie, childInsert, harness, heldNoKeyUpdate, holdRowLock, ledgerRows, orderLineSql, queued, race, waitForLockWaiters, type Harness,
} from '../../helpers/app.js';
import { addProduct, addUnitType, firstUserId } from '../../helpers/catalog.js';
import { addOrder } from '../../helpers/stock.js';

let h: Harness;
let cashier: string;
let admin: string;
beforeAll(async () => {
  h = await harness();
  cashier = await cashierCookie(h.app, h.db);
  admin = await adminCookie(h.app);
});
afterAll(() => h.close());

beforeEach(async () => {
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
  h.app.goldRates.invalidate();
  await h.db.update(settings).set({ vatPercent: '11', lbpExchangeRate: '89500', maxDiscountPercent: '10', accountingAutoPostEnabled: false }).where(eq(settings.id, 'singleton'));
});

type Line = { item_kind: string; quantity: number };
// at rate 100.00 every piece here is 750.00 and every coin 466.80 (4.000 g × 91.70 + 100), plus 11% VAT
const shown = (items: Line[]) => (Math.round(items.reduce((s, l) => s + (l.item_kind === 'COIN' ? 466.8 : 750) * l.quantity, 0) * 111) / 100).toFixed(2);
const post = (items: Line[]) =>
  h.app.inject({ method: 'POST', url: '/api/orders', headers: { cookie: cashier }, payload: { items, payment_method: 'CASH', expected_total_usd: shown(items) } });
const prodLine = (id: string, quantity = 1) => ({ item_kind: 'PRODUCT', product_id: id, quantity });
const coinLine = (id: string, quantity = 1) => ({ item_kind: 'COIN', coin_type_id: id, quantity });
const piece = (over: Partial<typeof products.$inferInsert> = {}) => addProduct(h.db, { weightGrams: '10.000', onHandQty: 5, ...over });
const coin = (onHandQty: number) => addUnitType(h.db, 'COIN', { weightGrams: '4.000', markupPerGram: '0.0000', marginMode: 'USD', marginValue: '100.00', onHandQty });
const productRow = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!;
const coinRow = async (id: string) => (await h.db.select().from(coinTypes).where(eq(coinTypes.id, id)))[0]!;
const count = async (t: typeof orders | typeof orderItems) => (await h.db.select().from(t)).length;
const chainsIntact = async () => {
  expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  expect(await verifyGlChain(h.db)).toMatchObject({ status: expect.not.stringMatching(/broken/) });
};
/** The day's ORD counter row, created at 0 when absent (never reset: order numbers are unique). */
async function dayCounter(): Promise<string> {
  const { rows } = await h.db.execute<{ now: string }>(sql`SELECT now() AS now`);
  const dayKey = `ORD${beirutDate(rows[0]!.now).replaceAll('-', '')}`;
  await h.db.insert(glEntrySequence).values({ dayKey, lastSeq: 0 }).onConflictDoNothing();
  return dayKey;
}
const lastSeq = async (key: string) => (await h.db.select().from(glEntrySequence).where(eq(glEntrySequence.dayKey, key)))[0]!.lastSeq;
const statuses = (res: Array<{ statusCode: number }>) => res.map((r) => r.statusCode).sort();

describe('two tills at once', () => {
  it('different items, one day counter → both 201, numbers before+1 and before+2, chains intact', async () => {
    const [a, b] = [await piece(), await piece()];
    const key = await dayCounter();
    const before = await lastSeq(key);
    const res = await race(h, 'gl_entry_sequence', key, () => [post([prodLine(a.id)]), post([prodLine(b.id)])]);
    expect(statuses(res)).toEqual([201, 201]);
    const numbers = res.map((r) => (r.json() as { order_number: string }).order_number).sort();
    const day = key.slice(3);
    expect(numbers).toEqual([before + 1, before + 2].map((n) => `ORD-${day}-${String(n).padStart(3, '0')}`));
    expect(await lastSeq(key)).toBe(before + 2);
    await chainsIntact();
  });

  it('the last ring → one 201, one 409 on hand 0; stock 0 SOLD; one order, one SALE_PRODUCT', async () => {
    const p = await piece({ onHandQty: 1 });
    const [orders0, sales0] = [await count(orders), (await ledgerRows(h.db, INVENTORY_EVENT.SALE_PRODUCT)).length];
    const res = await race(h, 'products', p.id, () => [post([prodLine(p.id)]), post([prodLine(p.id)])]);
    expect(statuses(res)).toEqual([201, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: `Insufficient stock for ${p.code}: requested 1, on hand 0` });
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
    expect(await count(orders)).toBe(orders0 + 1);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.SALE_PRODUCT)).length).toBe(sales0 + 1);
    await chainsIntact();
  });

  it('coins: 3 and 3 on 5 → one 201, one 409 requested 3, on hand 2; 2 left', async () => {
    const c = await coin(5);
    const res = await race(h, 'coin_types', c.id, () => [post([coinLine(c.id, 3)]), post([coinLine(c.id, 3)])]);
    expect(statuses(res)).toEqual([201, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: `Insufficient stock for ${c.code}: requested 3, on hand 2` });
    expect((await coinRow(c.id)).onHandQty).toBe(2);
    await chainsIntact();
  });

  it('opposite carts (ring + chain, chain + ring) → both 201, stock −1 each, no deadlock', async () => {
    const [ring, chain] = [await piece(), await piece()];
    const [x, y] = await queued(h, 'products', ring.id, () => post([prodLine(ring.id), prodLine(chain.id)]), () => post([prodLine(chain.id), prodLine(ring.id)]));
    expect([x.statusCode, y.statusCode]).toEqual([201, 201]);
    expect([(await productRow(ring.id)).onHandQty, (await productRow(chain.id)).onHandQty]).toEqual([3, 3]);
    await chainsIntact();
  });
});

describe('the same product twice in one cart (Review Focus 2)', () => {
  it('on hand 1 → 409, nothing written, the day counter unchanged', async () => {
    const p = await piece({ onHandQty: 1 });
    const key = await dayCounter();
    const before = await lastSeq(key);
    const res = await post([prodLine(p.id), prodLine(p.id)]);
    expect([res.statusCode, res.json()]).toEqual([409, { detail: `Insufficient stock for ${p.code}: requested 1, on hand 0` }]);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    expect(await lastSeq(key)).toBe(before);
    expect((await ledgerRows(h.db)).filter((r) => r.refId === p.id)).toEqual([]);
  });

  it('on hand 2 → 201, two lines, qty_after 1 then 0, SOLD', async () => {
    const p = await piece({ onHandQty: 2 });
    const res = await post([prodLine(p.id), prodLine(p.id)]);
    expect(res.statusCode).toBe(201);
    expect(res.json().items).toHaveLength(2);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.SALE_PRODUCT)).filter((r) => r.refId === p.id).map((r) => (r.payload as { qty_after: number }).qty_after)).toEqual([1, 0]);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
  });
});

describe('locks', () => {
  it('a checkout paused at the chain head holds its product FOR NO KEY UPDATE: an order line for it inserts meanwhile', async () => {
    const p = await piece();
    const orderId = (await addOrder(h.db, { cashierId: await firstUserId(h.db) })).id;
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: ReturnType<typeof post> | undefined;
    try {
      res = post([prodLine(p.id)]);
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'products', p.id);
      await childInsert(h.url, orderLineSql('product_id'), [newId(), orderId, 'PRODUCT', p.id]);
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(201);
    expect((await productRow(p.id)).onHandQty).toBe(4);
  });
});

describe('a checkout against a −1 adjustment on the last coin', () => {
  it('one wins, the other gets its own refusal; stock 0; no unit drift', async () => {
    const c = await coin(1);
    const adjust = () =>
      h.app.inject({
        method: 'POST', url: '/api/adjustments', headers: { cookie: admin },
        payload: { target_type: 'COIN_STOCK', target_id: c.id, delta: '-1', reason: 'LOSS', notes: 'lost at the counter' },
      });
    const driftOf = async () => (await unitDrifts(h.db)).find((d) => d.code === c.code)?.drift;
    const before = await driftOf(); // the fixture's stock has no history, so it starts off by its own count
    const res = await race(h, 'coin_types', c.id, () => [post([coinLine(c.id)]), adjust()]);
    const [sale, adj] = res;
    if (sale!.statusCode === 201) {
      expect([adj!.statusCode, adj!.json()]).toEqual([422, { detail: 'Adjustment would push on_hand_qty below zero: current 0, delta -1' }]);
    } else {
      expect([sale!.statusCode, sale!.json()]).toEqual([409, { detail: `Insufficient stock for ${c.code}: requested 1, on hand 0` }]);
      expect(adj!.statusCode).toBe(201);
    }
    expect((await coinRow(c.id)).onHandQty).toBe(0);
    expect(await driftOf()).toBe(before); // exactly one change went through, with its own history row
    await chainsIntact();
  });
});
