import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { coinTypes, goldRateOverrides, walkinBuybacks, zakatSnapshots } from '../../../src/db/schema.js';
import { adminCookie, harness, ledgerRows, type Harness } from '../../helpers/app.js';
import { addLot, addProduct, addUnitType } from '../../helpers/catalog.js';
import { addBuyback } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
});
afterAll(() => h.close());

const setRate = async (rate24K: string) => {
  await h.db.delete(goldRateOverrides);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K, setBy: 'admin', isActive: true, setAt: '2026-11-30 10:00:00+00' });
};
const snap = () =>
  h.app.inject({ method: 'POST', url: '/api/zakat/snapshots', headers: { cookie: admin }, payload: { assessment_date: '2026-11-30' } });
const rows = async () => [(await h.db.select().from(zakatSnapshots)).length, (await ledgerRows(h.db)).length];

describe('zakat snapshot overflow', () => {
  beforeEach(async () => {
    await h.db.delete(coinTypes).where(eq(coinTypes.karat, 'K24'));
    await setRate('100.00');
  });

  it('a snapshot whose total grams pass numeric(14,3) → 422 naming total_au_grams and 99999999999.999; no snapshot row, no ledger row', async () => {
    const coin = await addUnitType(h.db, 'COIN', { karat: 'K24', weightGrams: '1000.000', onHandQty: 2_000_000_000 });
    const before = await rows();
    const res = await snap();
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Zakat snapshot is too large: total_au_grams 1998000000000.000 is above 99999999999.999.' });
    expect(await rows()).toEqual(before);
    await h.db.delete(coinTypes).where(eq(coinTypes.id, coin.id));
  });

  it('a snapshot whose value passes numeric(14,2) → 422 naming total_au_value_usd', async () => {
    const coin = await addUnitType(h.db, 'COIN', { karat: 'K24', weightGrams: '1000.000', onHandQty: 50_000_000 }); // 5e10 g, in range
    const before = await rows();
    const res = await snap();
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Zakat snapshot is too large: total_au_value_usd 4995000000000.00 is above 999999999999.99.' });
    expect(await rows()).toEqual(before);
    await h.db.delete(coinTypes).where(eq(coinTypes.id, coin.id));
  });

  it('a normal snapshot is still 201', async () => {
    const coin = await addUnitType(h.db, 'COIN', { karat: 'K24', weightGrams: '10.000', onHandQty: 2 });
    const res = await snap();
    expect(res.statusCode).toBe(201);
    expect(res.json().total_au_grams).toBe('19.980');
    await h.db.delete(coinTypes).where(eq(coinTypes.id, coin.id));
  });
});

describe('buybacks status=pending', () => {
  const get = (qs: string) => h.app.inject({ method: 'GET', url: `/api/buybacks${qs}`, headers: { cookie: admin } });
  type List = { items: { id: string }[]; total: number };

  it('status=pending lists only USED_PRODUCT buybacks with no product and no result lot; total counts the same rows', async () => {
    const lot = await addLot(h.db);
    const product = await addProduct(h.db);
    const pending = await addBuyback(h.db, { occurredAt: '2033-01-01T00:00:00Z' });
    await addBuyback(h.db, { occurredAt: '2033-01-04T00:00:00Z', productId: product.id }); // restocked
    await addBuyback(h.db, { occurredAt: '2033-01-02T00:00:00Z', resultLotId: lot.id });
    await addBuyback(h.db, { occurredAt: '2033-01-03T00:00:00Z', kind: 'PURE_GOLD' });
    const body = (await get('?status=pending&granularity=year&date=2033-01-01')).json() as List;
    expect(body.items.map((i) => i.id)).toEqual([pending.id]);
    expect(body.total).toBe(1);
  });

  it('60 pending, page_size 50 → total 60 and 50 items', async () => {
    await h.db.delete(walkinBuybacks);
    for (let i = 0; i < 60; i++) await addBuyback(h.db);
    for (let i = 0; i < 5; i++) await addBuyback(h.db, { kind: 'PURE_GOLD' });
    const body = (await get('?status=pending&page_size=50')).json() as List;
    expect([body.total, body.items.length]).toEqual([60, 50]);
  });

  it("status='' lists all; status=done → 422 Invalid status 'done'", async () => {
    await h.db.delete(walkinBuybacks);
    await addBuyback(h.db);
    await addBuyback(h.db, { kind: 'PURE_GOLD' });
    const all = (await get('?status=&page_size=100')).json() as List;
    expect(all.total).toBe(2);
    const bad = await get('?status=done');
    expect([bad.statusCode, bad.json()]).toEqual([422, { detail: "Invalid status 'done'" }]);
  });
});
