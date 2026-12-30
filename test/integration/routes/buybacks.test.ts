import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createBuyback, type BuybackIn } from '../../../src/core/buybacks.js';
import { epochMicros, isoformat } from '../../../src/core/datetime-out.js';
import { INT4_MAX } from '../../../src/core/fields.js';
import { currentRate, NO_RATE_DETAIL, readRateRow } from '../../../src/core/gold-rate.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { unitDrifts } from '../../../src/core/reconcile.js';
import { getSettings } from '../../../src/core/settings.js';
import { coinTypes, goldLots, goldRateHistory, goldRateOverrides, inventoryLedger, ounceTypes, orderItems, settings, walkinBuybacks } from '../../../src/db/schema.js';
import {
  adminCookie, addUser, childInsert, harness, heldNoKeyUpdate, holdRowLock, ledgerRows, login, orderLineSql, race, seedRate, sessionOf, testConfig, waitForLockWaiters, type Harness,
} from '../../helpers/app.js';
import { addUnitType } from '../../helpers/catalog.js';
import { addOrder } from '../../helpers/stock.js';
import { and, eq } from 'drizzle-orm';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
let cashierId: string;

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  const mk = async (role: 'CASHIER' | 'ACCOUNTANT') => {
    const email = `${role.toLowerCase()}-bb@example.test`;
    const user = await addUser(h.db, { email, password: 'Role-Pass-2026', role });
    return { cookie: sessionOf(await login(h.app, email, 'Role-Pass-2026')), id: user.id };
  };
  const c = await mk('CASHIER');
  [cashier, cashierId] = [c.cookie, c.id];
  accountant = (await mk('ACCOUNTANT')).cookie;
});
afterAll(() => h.close());

const override = async (rate24K: string) => {
  await h.db.delete(goldRateOverrides);
  await h.db.insert(goldRateOverrides).values({ id: `ov-${rate24K}`, rate24K, setBy: 'admin', isActive: true });
  h.app.goldRates.invalidate();
};
beforeEach(async () => {
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  await h.db
    .update(settings)
    .set({ defaultBuybackMarginMode: 'USD_PER_GRAM', defaultBuybackMarginValue: '2', buybackRateDriftPctMax: '2' })
    .where(eq(settings.id, 'singleton'));
  h.app.goldRates.invalidate();
});

const quote = (qs: string, cookie: string | null = admin) =>
  h.app.inject({ method: 'GET', url: `/api/buybacks/quote${qs}`, headers: cookie ? { cookie } : {} });

describe('quote', () => {
  it("no session → 401 'Not authenticated'; a cashier, an accountant and an admin → 200", async () => {
    await override('100.00');
    const none = await quote('?karat=K21&weight_grams=1', null);
    expect([none.statusCode, none.json()]).toEqual([401, { detail: 'Not authenticated' }]);
    for (const c of [cashier, accountant, admin]) expect((await quote('?karat=K21&weight_grams=1', c)).statusCode).toBe(200);
  });

  it('K21 10.000 g at override 100.00, settings margin → BuybackQuoteOut keys in order with exact strings', async () => {
    await override('100.00');
    const res = await quote('?karat=K21&weight_grams=10.000');
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual([
      'rate_24k', 'rate_source', 'rate_is_stale', 'karat', 'purity_rate', 'weight_grams', 'margin_mode', 'margin_value', 'effective_rate_per_gram', 'buy_price',
    ]);
    expect(res.json()).toEqual({
      rate_24k: '100.00', rate_source: 'override', rate_is_stale: false, karat: 'K21', purity_rate: '87.50', weight_grams: '10.000',
      margin_mode: 'USD_PER_GRAM', margin_value: '2.0000', effective_rate_per_gram: '85.50', buy_price: '855.00',
    });
  });

  it("PERCENT 5.0000 on K24 5.000 → '474.53'; the query's mode and value beat the settings", async () => {
    await override('100.00');
    const res = await quote('?karat=K24&weight_grams=5.000&margin_mode=PERCENT&margin_value=5.0000');
    expect(res.json()).toMatchObject({ margin_mode: 'PERCENT', margin_value: '5.0000', purity_rate: '99.90', effective_rate_per_gram: '94.91', buy_price: '474.53' });
  });

  it('the margin is confidential: a cashier reads it null on the quote, the new buyback, the list and the buyback; the office reads it; the price is the same', async () => {
    await override('100.00');
    const made = await post(pure());
    expect(made.json()).toMatchObject({ buyback_margin_mode: null, buyback_margin_value: null, buy_price_usd: '855.00' });
    const { id } = made.json<{ id: string }>();
    for (const [cookie, mode, value] of [[cashier, null, null], [admin, 'USD_PER_GRAM', '2.0000'], [accountant, 'USD_PER_GRAM', '2.0000']] as const) {
      const read = async (url: string) => (await h.app.inject({ method: 'GET', url: `/api/buybacks${url}`, headers: { cookie } })).json();
      expect(await read('/quote?karat=K21&weight_grams=10')).toMatchObject({ margin_mode: mode, margin_value: value, buy_price: '855.00' });
      const kept = { buyback_margin_mode: mode, buyback_margin_value: value, buy_price_usd: '855.00' };
      expect(await read(`/${id}`)).toMatchObject(kept);
      expect((await read('?page_size=100')).items.find((i: { id: string }) => i.id === id)).toMatchObject(kept);
    }
  });

  it("weight_grams and margin_value echo at column scale: '5' → '5.000' and '5.0000' (Python echoed '5' as sent)", async () => {
    await override('100.00');
    const res = await quote('?karat=K24&weight_grams=5&margin_mode=PERCENT&margin_value=5');
    expect(res.json()).toMatchObject({ weight_grams: '5.000', margin_value: '5.0000', buy_price: '474.53' });
  });

  it("margin_mode '' → the settings' mode; a PERCENT setting is used when the query is silent", async () => {
    await override('100.00');
    await h.db.update(settings).set({ defaultBuybackMarginMode: 'PERCENT', defaultBuybackMarginValue: '5' }).where(eq(settings.id, 'singleton'));
    const res = await quote('?karat=K24&weight_grams=5&margin_mode=');
    expect(res.json()).toMatchObject({ margin_mode: 'PERCENT', margin_value: '5.0000', buy_price: '474.53' });
  });

  it('a live rate 20 minutes old → rate_is_stale true (no ack is needed for a quote)', async () => {
    await seedRate(h.db, { rate24k: '100.00', ageMinutes: 20 });
    const res = await quote('?karat=K24&weight_grams=1');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ rate_source: 'live', rate_is_stale: true, rate_24k: '100.00' });
  });

  it('a live rate beyond the market-closed limit still quotes (180 minutes old)', async () => {
    await seedRate(h.db, { rate24k: '100.00', ageMinutes: 180 });
    expect((await quote('?karat=K24&weight_grams=1')).statusCode).toBe(200);
  });

  it('input errors are Pydantic-shaped 422s', async () => {
    await override('100.00');
    const err = async (qs: string) => {
      const res = await quote(qs);
      expect(res.statusCode).toBe(422);
      return res.json().detail;
    };
    expect(await err('?karat=K99&weight_grams=1')).toBe("Invalid karat 'K99'");
    expect(await err('?karat=k21&weight_grams=1')).toBe("Invalid karat 'k21'");
    expect((await err('?karat=K21&weight_grams=0'))[0]).toMatchObject({ type: 'greater_than', loc: ['query', 'weight_grams'] });
    expect((await err('?weight_grams=1'))[0]).toMatchObject({ type: 'missing', loc: ['query', 'karat'] });
    expect((await err('?karat=K21&weight_grams=1&margin_value=-1'))[0]).toMatchObject({ type: 'greater_than_equal', loc: ['query', 'margin_value'] });
    expect((await err('?karat=K21&weight_grams=1.0005'))[0]).toMatchObject({ type: 'decimal_max_places', loc: ['query', 'weight_grams'] });
    expect((await err('?karat=K21&weight_grams=1&margin_value='))[0]).toMatchObject({ type: 'decimal_parsing', loc: ['query', 'margin_value'] });
  });

  it("the price's own 422s: unknown mode, PERCENT 105, a margin above the metal value (exact texts)", async () => {
    await override('70.00');
    const detail = async (qs: string) => (await quote(qs)).json().detail;
    expect(await detail('?karat=K18&weight_grams=1&margin_mode=BOGUS')).toBe("margin_mode must be 'USD_PER_GRAM' or 'PERCENT', got 'BOGUS'");
    expect(await detail('?karat=K18&weight_grams=1&margin_mode=PERCENT&margin_value=105')).toBe('PERCENT margin must be < 100, got 105.0000');
    expect(await detail('?karat=K18&weight_grams=1&margin_value=100')).toBe(
      'Buyback margin produces a non-positive rate (purity_rate=52.50, effective=-47.50). Refusing to compute.',
    );
  });

  it('the checks run in order: an unknown karat is refused before the price, and no rate is 503 before the karat', async () => {
    expect((await quote('?karat=K99&weight_grams=1')).statusCode).toBe(503); // no rate yet
    await override('70.00');
    expect((await quote('?karat=K99&weight_grams=1&margin_mode=BOGUS')).json().detail).toBe("Invalid karat 'K99'");
  });

  it('no rate at all → 503 NO_RATE_DETAIL', async () => {
    const res = await quote('?karat=K21&weight_grams=1');
    expect([res.statusCode, res.json()]).toEqual([503, { detail: NO_RATE_DETAIL }]);
  });

  it('a NUL in karat or margin_mode → 422 value_error; a trailing slash → 404', async () => {
    await override('100.00');
    for (const qs of ['?karat=K2%001&weight_grams=1', '?karat=K21&weight_grams=1&margin_mode=P%00']) {
      const res = await quote(qs);
      expect([res.statusCode, res.json().detail[0].type]).toEqual([422, 'value_error']);
    }
    expect((await quote('/x?karat=K21&weight_grams=1')).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'GET', url: '/api/buybacks/quote/?karat=K21&weight_grams=1', headers: { cookie: admin } })).statusCode).toBe(404);
  });
});

// ── POST /api/buybacks ──────────────────────────────────────────────────────

const post = (payload: unknown, cookie: string | null = cashier, url = '/api/buybacks') =>
  h.app.inject({ method: 'POST', url, headers: cookie ? { cookie } : {}, payload: payload as object });
const SELLER = { seller_name: 'Walk-in Seller', seller_phone: '+96170000000' };
const pure = (over: Record<string, unknown> = {}) => ({ ...SELLER, kind: 'PURE_GOLD', karat: 'K21', weight_grams: '10.000', ...over });
type Kind = 'COIN' | 'OUNCE';
const idKey = (kind: Kind) => (kind === 'COIN' ? 'coin_type_id' : 'ounce_type_id');
const unitBuy = (kind: Kind, id: string, quantity: unknown, over: Record<string, unknown> = {}) => ({ ...SELLER, kind, [idKey(kind)]: id, quantity, ...over });
const used = (over: Record<string, unknown> = {}) => ({ ...SELLER, kind: 'USED_PRODUCT', karat: 'K22', weight_grams: '4.500', manual_price: '320.00', ...over });
const unitRow = async (kind: Kind, id: string) => {
  const t = kind === 'COIN' ? coinTypes : ounceTypes;
  return (await h.db.select().from(t).where(eq(t.id, id)))[0]!;
};
const qtyOf = async (kind: Kind, id: string) => (await unitRow(kind, id)).onHandQty;
/** The margin as stored: the cashier who buys does not read it back. */
const marginOf = async (id: string) => {
  const r = await buybackRow(id);
  return [r.buybackMarginMode, r.buybackMarginValue];
};
const buybackRow = async (id: string) => (await h.db.select().from(walkinBuybacks).where(eq(walkinBuybacks.id, id)))[0]!;
const rowsFor = async (refId: string) => (await ledgerRows(h.db)).filter((r) => r.refId === refId);
const ackRows = () => ledgerRows(h.db, INVENTORY_EVENT.SALE_ON_STALE_RATE_ACK);
const counts = async () => ({
  buybacks: (await h.db.select({ id: walkinBuybacks.id }).from(walkinBuybacks)).length,
  lots: (await h.db.select({ id: goldLots.id }).from(goldLots)).length,
  ledger: (await h.db.select({ id: inventoryLedger.id }).from(inventoryLedger)).length,
});
/** Runs `fn` and asserts it wrote no buyback, no lot and no ledger row. */
async function writesNothing(fn: () => Promise<unknown>): Promise<void> {
  const before = await counts();
  await fn();
  expect(await counts()).toEqual(before);
}
type Res = { statusCode: number; json(): { detail: unknown } };
const refused = (res: Res, status: number) => {
  expect(res.statusCode).toBe(status);
  return res.json().detail;
};
const issue0 = (res: Res) => (refused(res, 422) as Array<{ type: string; loc: unknown[]; msg: string }>)[0]!;

const RECEIPT_KEYS = [
  'id', 'occurred_at', 'seller_name', 'seller_phone', 'cashier_id', 'kind', 'karat', 'weight_grams', 'quantity', 'coin_type_id', 'ounce_type_id',
  'result_lot_id', 'product_id', 'buy_price_usd', 'gold_rate_at_buy', 'buyback_margin_mode', 'buyback_margin_value', 'price_mode', 'notes',
];
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/;

describe('create: access', () => {
  beforeEach(() => override('100.00'));

  it("no session → 401 'Not authenticated', nothing written; a cashier and an accountant → 201; /api/buybacks/ → 404", async () => {
    await writesNothing(async () => {
      const none = await post(pure(), null);
      expect([none.statusCode, none.json()]).toEqual([401, { detail: 'Not authenticated' }]);
    });
    expect((await post(pure(), cashier)).statusCode).toBe(201);
    expect((await post(pure(), accountant)).statusCode).toBe(201);
    await writesNothing(async () => expect((await post(pure(), cashier, '/api/buybacks/')).statusCode).toBe(404));
  });
});

describe('create: pure gold', () => {
  beforeEach(() => override('100.00'));

  it("lot_label names the lot the buyback makes (Node only); none → null", async () => {
    const named = await post(pure({ lot_label: 'Scrap from Ahmad' }));
    expect(named.statusCode).toBe(201);
    const lot = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
    expect((await lot(named.json().result_lot_id)).label).toBe('Scrap from Ahmad');
    expect((await lot((await post(pure())).json().result_lot_id)).label).toBeNull();
  });

  it("K21 10.000 g by formula → 201 BuybackReceiptOut keys only; buy_price_usd '855.00', gold_rate_at_buy '100.00', margin 'USD_PER_GRAM'/'2.0000', FORMULA, the cashier", async () => {
    // keys the client must not set are dropped
    const res = await post(pure({ notes: 'ring', id: 'mine', cashier_id: 'mallory', result_lot_id: 'x', price_mode: 'MANUAL' }));
    expect(res.statusCode).toBe(201);
    const out = res.json();
    expect(Object.keys(out)).toEqual(RECEIPT_KEYS);
    expect(out).toEqual({
      id: expect.any(String), occurred_at: expect.stringMatching(STAMP), seller_name: 'Walk-in Seller', seller_phone: '+96170000000', cashier_id: cashierId,
      kind: 'PURE_GOLD', karat: 'K21', weight_grams: '10.000', quantity: null, coin_type_id: null, ounce_type_id: null, result_lot_id: expect.any(String),
      product_id: null, buy_price_usd: '855.00', gold_rate_at_buy: '100.00', buyback_margin_mode: null, buyback_margin_value: null,
      price_mode: 'FORMULA', notes: 'ring',
    });
    expect(await marginOf(out.id)).toEqual(['USD_PER_GRAM', '2.0000']);
    expect(out.id).not.toBe('mine');
    const stored = await buybackRow(out.id);
    expect(out.occurred_at).toBe(`${isoformat(stored.occurredAt!).slice(0, -6)}Z`);
  });

  it("one BUYBACK lot of 10.000 g costing 855.00, source_ref walkin_buyback/id, note 'From walk-in buyback {id}', result_lot_id is that lot", async () => {
    const out = (await post(pure())).json();
    const lots = await h.db.select().from(goldLots).where(and(eq(goldLots.sourceRefType, 'walkin_buyback'), eq(goldLots.sourceRefId, out.id)));
    expect(lots).toHaveLength(1);
    expect(lots[0]).toMatchObject({
      id: out.result_lot_id, karat: 'K21', weightGrams: '10.000', weightRemainingGrams: '10.000', source: 'BUYBACK', costBasisUsd: '855.00',
      notes: `From walk-in buyback ${out.id}`, isDepleted: false,
    });
    expect((await buybackRow(out.id)).resultLotId).toBe(out.result_lot_id);
  });

  it("ledger LOT_CREATED then BUYBACK_PURE_GOLD with Python's keys at column scale; rate_24k '100.00'; chained one after the other", async () => {
    const out = (await post(pure({ weight_grams: '10' }))).json();
    const [lot] = await rowsFor(out.result_lot_id);
    const [buy] = await rowsFor(out.id);
    expect(lot).toMatchObject({ eventType: 'LOT_CREATED', refType: 'gold_lot', actorUserId: cashierId });
    expect(lot!.payload).toEqual({ karat: 'K21', weight_grams: '10.000', source: 'BUYBACK', cost_basis_usd: '855.00', from_buyback_id: out.id });
    expect(Object.keys(lot!.payload as object)).toEqual(['karat', 'weight_grams', 'source', 'cost_basis_usd', 'from_buyback_id']);
    expect(buy).toMatchObject({ eventType: 'BUYBACK_PURE_GOLD', refType: 'walkin_buyback', actorUserId: cashierId });
    expect(Object.entries(buy!.payload as object)).toEqual([
      ['seller_name', 'Walk-in Seller'], ['seller_phone', '+96170000000'], ['karat', 'K21'], ['weight_grams', '10.000'], ['buy_price_usd', '855.00'],
      ['rate_24k', '100.00'], ['price_mode', 'FORMULA'], ['result_lot_id', out.result_lot_id],
    ]);
    expect(buy!.prevHash).toBe(lot!.entryHash);
  });

  it("a manual price 500.00 → MANUAL, null margins (a bad margin_mode is ignored, as Python); the lot costs 500.00", async () => {
    const out = (await post(pure({ manual_price: '500', margin_mode: 'BOGUS', margin_value: '7' }))).json();
    expect(out).toMatchObject({ buy_price_usd: '500.00', price_mode: 'MANUAL', gold_rate_at_buy: '100.00' });
    expect(await marginOf(out.id)).toEqual([null, null]);
    expect((await h.db.select().from(goldLots).where(eq(goldLots.id, out.result_lot_id)))[0]!.costBasisUsd).toBe('500.00');
    expect(((await rowsFor(out.id))[0]!.payload as { price_mode: string }).price_mode).toBe('MANUAL');
  });

  it("the body's margin beats the settings': PERCENT 5 on K24 5.000 g → '474.53'", async () => {
    const out = (await post(pure({ karat: 'K24', weight_grams: '5', margin_mode: 'PERCENT', margin_value: '5' }))).json();
    expect(out).toMatchObject({ buy_price_usd: '474.53', price_mode: 'FORMULA' });
    expect(await marginOf(out.id)).toEqual(['PERCENT', '5.0000']);
  });
});

describe.each(['COIN', 'OUNCE'] as const)('create: %s', (kind) => {
  beforeEach(() => override('100.00'));
  const event = kind === 'COIN' ? 'BUYBACK_COIN' : 'BUYBACK_OUNCE';
  const codeKey = kind === 'COIN' ? 'coin_code' : 'ounce_code';
  const label = kind === 'COIN' ? 'Coin type' : 'Ounce type';

  it(`2 (K22 8.000 g) by formula on 3 → 201 '1435.20', weight '16.000', K22, quantity 2; on_hand 5; ${event} {quantity 2, qty_after 5, code}`, async () => {
    const t = await addUnitType(h.db, kind, { onHandQty: 3 });
    const res = await post(unitBuy(kind, t.id, 2));
    expect(res.statusCode).toBe(201);
    const out = res.json();
    expect(out).toMatchObject({
      kind, karat: 'K22', weight_grams: '16.000', quantity: 2, coin_type_id: kind === 'COIN' ? t.id : null, ounce_type_id: kind === 'OUNCE' ? t.id : null,
      result_lot_id: null, product_id: null, buy_price_usd: '1435.20', gold_rate_at_buy: '100.00', price_mode: 'FORMULA',
    });
    expect(await marginOf(out.id)).toEqual(['USD_PER_GRAM', '2.0000']);
    expect(await qtyOf(kind, t.id)).toBe(5);
    const rows = await rowsFor(out.id);
    expect(rows.map((r) => [r.eventType, r.refType, r.actorUserId])).toEqual([[event, 'walkin_buyback', cashierId]]);
    expect(Object.entries(rows[0]!.payload as object)).toEqual([
      ['seller_name', 'Walk-in Seller'], ['seller_phone', '+96170000000'], [idKey(kind), t.id], [codeKey, t.code], ['quantity', 2], ['buy_price_usd', '1435.20'],
      ['rate_24k', '100.00'], ['price_mode', 'FORMULA'], ['qty_after', 5],
    ]);
    expect((await h.db.select().from(goldLots).where(eq(goldLots.sourceRefId, out.id)))).toEqual([]);
    expect((await unitRow(kind, t.id)).updatedAt).not.toBe(t.updatedAt);
  });

  it("1 piece, manual 3000.00 → '3000.00', MANUAL, null margins (the manual price is the total)", async () => {
    const t = await addUnitType(h.db, kind);
    const out = (await post(unitBuy(kind, t.id, 1, { manual_price: '3000' }))).json();
    expect(out).toMatchObject({ buy_price_usd: '3000.00', price_mode: 'MANUAL', quantity: 1, weight_grams: '8.000' });
    expect(await marginOf(out.id)).toEqual([null, null]);
    const t3 = await addUnitType(h.db, kind);
    expect((await post(unitBuy(kind, t3.id, 3, { manual_price: '3000' }))).json()).toMatchObject({ buy_price_usd: '3000.00', weight_grams: '24.000' });
  });

  it("the formula price is one piece's rounded price × quantity (Python): 3 × 7.987 g K22 → 3 × 716.43 = '2149.29', not 2149.30 on 23.961 g", async () => {
    const t = await addUnitType(h.db, kind, { weightGrams: '7.987' });
    expect((await post(unitBuy(kind, t.id, 3))).json()).toMatchObject({ buy_price_usd: '2149.29', weight_grams: '23.961' });
  });

  it(`unknown → 404 '${label} no-such-unit not found' (an id of 3000 characters too); nothing written`, async () => {
    await writesNothing(async () => {
      expect(refused(await post(unitBuy(kind, 'no-such-unit', 1)), 404)).toBe(`${label} no-such-unit not found`);
      const long = 'x'.repeat(3000);
      expect(refused(await post(unitBuy(kind, long, 1)), 404)).toBe(`${label} ${long} not found`);
    });
  });

  it("missing quantity, a null one, or the type id '' / missing → 422 Python's text; nothing written", async () => {
    const t = await addUnitType(h.db, kind, { onHandQty: 1 });
    const text = `${kind} buyback requires ${idKey(kind)} and quantity`;
    await writesNothing(async () => {
      expect(refused(await post({ ...SELLER, kind, [idKey(kind)]: t.id }), 422)).toBe(text);
      expect(refused(await post(unitBuy(kind, t.id, null)), 422)).toBe(text);
      expect(refused(await post(unitBuy(kind, '', 1)), 422)).toBe(text);
      // the other kind's id does not count
      expect(refused(await post({ ...SELLER, kind, [idKey(kind === 'COIN' ? 'OUNCE' : 'COIN')]: t.id, quantity: 1 }), 422)).toBe(text);
    });
    expect(await qtyOf(kind, t.id)).toBe(1);
  });
});

describe('create: used piece', () => {
  beforeEach(() => override('100.00'));

  it("K22 4.500 g manual 320.00 → result_lot_id null, product_id null, MANUAL; no lot; BUYBACK_USED_PRODUCT {pending_polish: true}", async () => {
    const lots = (await counts()).lots;
    const res = await post(used({ margin_mode: 'BOGUS' }));
    expect(res.statusCode).toBe(201);
    const out = res.json();
    expect(out).toMatchObject({
      kind: 'USED_PRODUCT', karat: 'K22', weight_grams: '4.500', quantity: null, result_lot_id: null, product_id: null, buy_price_usd: '320.00',
      gold_rate_at_buy: '100.00', price_mode: 'MANUAL',
    });
    expect(await marginOf(out.id)).toEqual([null, null]);
    expect((await counts()).lots).toBe(lots);
    const rows = await rowsFor(out.id);
    expect(rows.map((r) => [r.eventType, r.refType])).toEqual([['BUYBACK_USED_PRODUCT', 'walkin_buyback']]);
    expect(Object.entries(rows[0]!.payload as object)).toEqual([
      ['seller_name', 'Walk-in Seller'], ['seller_phone', '+96170000000'], ['karat', 'K22'], ['weight_grams', '4.500'], ['buy_price_usd', '320.00'],
      ['rate_24k', '100.00'], ['pending_polish', true],
    ]);
  });

  it("no manual_price, no karat or no weight → 422 Python's text; nothing written", async () => {
    const text = 'USED_PRODUCT buyback requires karat, weight_grams, and manual_price. Used pieces are priced by hand.';
    await writesNothing(async () => {
      for (const missing of ['manual_price', 'karat', 'weight_grams']) {
        const body: Record<string, unknown> = used();
        delete body[missing];
        expect(refused(await post(body), 422), missing).toBe(text);
      }
      expect(refused(await post(used({ karat: 'K99' })), 422)).toBe("Invalid karat 'K99'");
    });
  });
});

describe('create: input', () => {
  beforeEach(() => override('100.00'));

  it("kind 'GOLD', karat 'K99', margin_mode 'BOGUS', PERCENT 100.0000, PURE_GOLD without a weight → 422 with Python's texts; nothing written", async () => {
    await writesNothing(async () => {
      expect(refused(await post(pure({ kind: 'GOLD' })), 422)).toBe("Invalid kind 'GOLD'");
      expect(refused(await post(pure({ kind: 'pure_gold' })), 422)).toBe("Invalid kind 'pure_gold'");
      expect(refused(await post(pure({ karat: 'K99' })), 422)).toBe("Invalid karat 'K99'");
      expect(refused(await post(pure({ margin_mode: 'BOGUS' })), 422)).toBe("Invalid margin_mode 'BOGUS'");
      expect(refused(await post(pure({ margin_mode: 'PERCENT', margin_value: '100' })), 422)).toBe('PERCENT margin must be < 100, got 100.0000');
      expect(refused(await post(pure({ weight_grams: null })), 422)).toBe('PURE_GOLD buyback requires karat and weight_grams');
      expect(refused(await post(pure({ karat: undefined })), 422)).toBe('PURE_GOLD buyback requires karat and weight_grams');
    });
  });

  it("a margin above the metal value → 422 'Buyback margin produces a non-positive rate …'; nothing written", async () => {
    await writesNothing(async () => {
      expect(refused(await post(pure({ margin_value: '100' })), 422)).toBe(
        'Buyback margin produces a non-positive rate (purity_rate=87.50, effective=-12.50). Refusing to compute.',
      );
    });
  });

  it('field errors are Pydantic-shaped: seller_name, quantity, manual_price -0, margin_value -1, expected_rate 0; nothing written', async () => {
    const coin = await addUnitType(h.db, 'COIN');
    await writesNothing(async () => {
      expect(issue0(await post(pure({ seller_name: '' })))).toMatchObject({ type: 'string_too_short', loc: ['body', 'seller_name'] });
      expect(issue0(await post(pure({ seller_phone: undefined })))).toMatchObject({ type: 'missing', loc: ['body', 'seller_phone'] });
      expect(issue0(await post(unitBuy('COIN', coin.id, 0)))).toMatchObject({ type: 'greater_than', loc: ['body', 'quantity'], msg: 'Input should be greater than 0' });
      expect(issue0(await post(unitBuy('COIN', coin.id, '2')))).toMatchObject({ type: 'int_type', loc: ['body', 'quantity'] });
      expect(issue0(await post(unitBuy('COIN', coin.id, 1.5)))).toMatchObject({ type: 'int_from_float', loc: ['body', 'quantity'] });
      expect(issue0(await post(unitBuy('COIN', coin.id, INT4_MAX + 1)))).toMatchObject({ type: 'less_than_equal', loc: ['body', 'quantity'] });
      expect(issue0(await post(pure({ manual_price: '-0' })))).toMatchObject({ type: 'greater_than_equal', loc: ['body', 'manual_price'] });
      expect(issue0(await post(pure({ manual_price: '-1' })))).toMatchObject({ type: 'greater_than_equal', loc: ['body', 'manual_price'] });
      expect(issue0(await post(pure({ margin_value: '-1' })))).toMatchObject({ type: 'greater_than_equal', loc: ['body', 'margin_value'] });
      expect(issue0(await post(pure({ expected_rate: '0' })))).toMatchObject({ type: 'greater_than', loc: ['body', 'expected_rate'] });
      expect(issue0(await post(pure({ weight_grams: '0' })))).toMatchObject({ type: 'greater_than', loc: ['body', 'weight_grams'] });
      expect(issue0(await post(pure({ weight_grams: '1.0005' })))).toMatchObject({ type: 'decimal_max_places', loc: ['body', 'weight_grams'] });
      expect(issue0(await post(pure({ manual_price: '1.005' })))).toMatchObject({ type: 'decimal_max_places', loc: ['body', 'manual_price'] });
    });
  });

  it('a NUL in any text field → 422 value_error; nothing written', async () => {
    await writesNothing(async () => {
      for (const field of ['seller_name', 'seller_phone', 'kind', 'karat', 'coin_type_id', 'ounce_type_id', 'margin_mode', 'notes']) {
        const res = await post(pure({ [field]: 'a\u0000b' }));
        expect(issue0(res), field).toMatchObject({ type: 'value_error', loc: ['body', field] });
      }
    });
  });

  it('the checks run in order: a bad kind before the rate, the rate (503) before the kind\'s own checks', async () => {
    await h.db.delete(goldRateOverrides);
    h.app.goldRates.invalidate();
    await writesNothing(async () => {
      expect(refused(await post(pure({ kind: 'GOLD' })), 422)).toBe("Invalid kind 'GOLD'");
      expect(refused(await post(pure({ karat: 'K99' })), 503)).toBe(NO_RATE_DETAIL);
    });
  });
});

describe('create: drift (Review Focus 3)', () => {
  beforeEach(() => override('100.00'));

  it("expected_rate '97.00' → 409 'Gold rate drifted 3.09% …'; nothing written", async () => {
    await writesNothing(async () => {
      expect(refused(await post(pure({ expected_rate: '97' })), 409)).toBe(
        'Gold rate drifted 3.09% since quote (quoted 97.00, current 100.00, max 2.00%). Re-quote and confirm with seller.',
      );
    });
  });

  it("'98.50' → 201 (1.52%); exactly 2.00% → 201 (102.00 against 100.00); no expected_rate or null → no check", async () => {
    expect((await post(pure({ expected_rate: '98.50' }))).statusCode).toBe(201);
    await override('102.00');
    expect((await post(pure({ expected_rate: '100' }))).statusCode).toBe(201);
    await override('150.00');
    expect((await post(pure())).statusCode).toBe(201);
    expect((await post(pure({ expected_rate: null }))).statusCode).toBe(201);
  });

  it('2.125 prints 2.12 (half-even): current 81.70, quoted 80.00', async () => {
    await override('81.70');
    expect(refused(await post(pure({ expected_rate: '80.00' })), 409)).toBe(
      'Gold rate drifted 2.12% since quote (quoted 80.00, current 81.70, max 2.00%). Re-quote and confirm with seller.',
    );
  });

  it("a MANUAL price is checked too (Python): manual 500.00, expected_rate '97' → 409 'drifted 3.09%'; nothing written", async () => {
    await writesNothing(async () => {
      expect(refused(await post(pure({ manual_price: '500', expected_rate: '97' })), 409)).toBe(
        'Gold rate drifted 3.09% since quote (quoted 97.00, current 100.00, max 2.00%). Re-quote and confirm with seller.',
      );
    });
  });

  it("the limit is the settings': max 5.00 lets 97.00 through", async () => {
    await h.db.update(settings).set({ buybackRateDriftPctMax: '5' }).where(eq(settings.id, 'singleton'));
    expect((await post(pure({ expected_rate: '97' }))).statusCode).toBe(201);
  });
});

describe('create: stale-rate guard (test_gold_guard_endpoints, buyback half)', () => {
  /** A live rate 180 minutes old (market closed), no override; the 1 s cache is refreshed (R15). Returns its fetched_at. */
  const staleRate = async (ageMinutes = 180) => {
    const id = await seedRate(h.db, { rate24k: '84.31', ageMinutes });
    h.app.goldRates.invalidate();
    return (await h.db.select({ at: goldRateHistory.fetchedAt }).from(goldRateHistory).where(eq(goldRateHistory.id, id)))[0]!.at;
  };
  const manual = (over: Record<string, unknown> = {}) => pure({ weight_grams: '10', manual_price: '500', ...over });

  it('stale buyback without ack is rejected and writes nothing (before the kind\'s own checks)', async () => {
    await staleRate();
    await writesNothing(async () => {
      const detail = refused(await post(manual()), 409) as Record<string, unknown>;
      expect(detail).toMatchObject({ code: 'STALE_RATE_ACK_REQUIRED', rate_24k: '84.31' });
      expect(detail.age_minutes).toBeGreaterThanOrEqual(179);
      expect((refused(await post(manual({ karat: null })), 409) as { code: string }).code).toBe('STALE_RATE_ACK_REQUIRED');
    });
  });

  it("the guard runs before the drift (Python): no ack, expected_rate '50' (68.62% off) → 409 STALE_RATE_ACK_REQUIRED", async () => {
    await staleRate();
    await writesNothing(async () => {
      expect((refused(await post(manual({ expected_rate: '50' })), 409) as { code: string }).code).toBe('STALE_RATE_ACK_REQUIRED');
    });
  });

  it('stale buyback with ack completes and records one chained row', async () => {
    const at = await staleRate();
    const before = (await ackRows()).length;
    const res = await post(manual({ stale_rate_ack: { rate_fetched_at: isoformat(at) } }));
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const acks = await ackRows();
    expect(acks).toHaveLength(before + 1);
    const ack = acks.find((r) => r.refId === id)!;
    expect(ack).toMatchObject({ refType: 'walkin_buyback', actorUserId: cashierId });
    const payload = ack.payload as { context: string; rate_24k: string; age_minutes: number; rate_fetched_at: string };
    expect(payload).toMatchObject({ context: 'BUYBACK', rate_24k: '84.31', rate_fetched_at: isoformat(at) });
    expect(payload.age_minutes).toBeGreaterThanOrEqual(179);
    expect(payload.age_minutes).toBeLessThanOrEqual(181);
    const [buyRow] = await ledgerRows(h.db, INVENTORY_EVENT.BUYBACK_PURE_GOLD).then((rs) => rs.filter((r) => r.refId === id));
    expect(ack.prevHash).toBe(buyRow!.entryHash);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it('a mismatched ack → 409 STALE_RATE_ACK_MISMATCH, nothing written', async () => {
    const at = await staleRate();
    const hourEarlier = new Date(epochMicros(at) / 1000 - 3_600_000).toISOString();
    await writesNothing(async () => {
      expect((refused(await post(manual({ stale_rate_ack: { rate_fetched_at: hourEarlier } })), 409) as { code: string }).code).toBe('STALE_RATE_ACK_MISMATCH');
    });
  });

  it('an unnecessary ack on a fresh buyback writes no row', async () => {
    await staleRate(0);
    const before = (await ackRows()).length;
    const res = await post(manual({ stale_rate_ack: { rate_fetched_at: new Date().toISOString() } }));
    expect(res.statusCode).toBe(201);
    expect(await ackRows()).toHaveLength(before);
  });

  it.each([
    ['USED_PRODUCT', 'BUYBACK_USED_PRODUCT'],
    ['COIN', 'BUYBACK_COIN'],
  ] as const)('a %s buyback records the ack, chained right after its own row', async (kind, event) => {
    const at = await staleRate();
    const ack = { rate_fetched_at: isoformat(at) };
    const coin = await addUnitType(h.db, 'COIN');
    const res = await post(kind === 'COIN' ? unitBuy('COIN', coin.id, 1, { stale_rate_ack: ack }) : used({ stale_rate_ack: ack }));
    expect(res.statusCode).toBe(201);
    const rows = await rowsFor(res.json().id);
    expect(rows.map((r) => r.eventType)).toEqual([event, 'SALE_ON_STALE_RATE_ACK']);
    expect(rows[1]!.payload).toMatchObject({ context: 'BUYBACK' });
    expect(rows[1]!.prevHash).toBe(rows[0]!.entryHash);
  });

  it('ack row rolls back with the buyback', async () => {
    const at = await staleRate();
    const rate = currentRate(await readRateRow(h.db), testConfig().gold);
    const body: BuybackIn = {
      ...SELLER, kind: 'PURE_GOLD', karat: 'K21', weight_grams: '10.000', coin_type_id: null, ounce_type_id: null, quantity: null,
      manual_price: '500.00', margin_mode: null, margin_value: null, notes: null, stale_rate_ack: { rate_fetched_at: isoformat(at) },
    };
    const before = await counts();
    const boom = new Error('simulated failure before commit');
    await expect(
      h.db.transaction(async (tx) => {
        const row = await createBuyback(tx, body, { actorId: cashierId, rate, settings: (await getSettings(tx))! });
        const inside = await tx.select().from(inventoryLedger).where(and(eq(inventoryLedger.refId, row.id), eq(inventoryLedger.eventType, 'SALE_ON_STALE_RATE_ACK')));
        expect(inside).toHaveLength(1);
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(await counts()).toEqual(before);
  });

  it("the ack's timestamp goes through the shared parser: T25:00 and +25:00 → 422, nothing written", async () => {
    await staleRate();
    await writesNothing(async () => {
      for (const t of ['2026-12-04T25:00:00Z', '2026-12-04T10:00:00+25:00', '2025-02-30T10:00:00Z']) {
        const res = await post(manual({ stale_rate_ack: { rate_fetched_at: t } }));
        expect(issue0(res), t).toMatchObject({ type: 'datetime_from_date_parsing', loc: ['body', 'stale_rate_ack', 'rate_fetched_at'] });
      }
    });
  });
});

describe.each(['COIN', 'OUNCE'] as const)('carry (b): a %s buyback keeps its history row (Review Focus 5)', (kind) => {
  beforeEach(() => override('100.00'));

  it('3 on a type with no history → on_hand 3, one walkin_buybacks row {kind, type id, quantity 3}; unitDrifts shows no drift for it', async () => {
    const t = await addUnitType(h.db, kind);
    expect(await qtyOf(kind, t.id)).toBe(0);
    const res = await post(unitBuy(kind, t.id, 3));
    expect(res.statusCode).toBe(201);
    expect(await qtyOf(kind, t.id)).toBe(3);
    const rows = await h.db.select().from(walkinBuybacks).where(eq(kind === 'COIN' ? walkinBuybacks.coinTypeId : walkinBuybacks.ounceTypeId, t.id));
    expect(rows.map((r) => [r.kind, r.quantity, r.id])).toEqual([[kind, 3, res.json().id]]);
    expect((await unitDrifts(h.db)).filter((d) => d.id === t.id)).toEqual([]);
  });
});

describe('create: limits', () => {
  beforeEach(() => override('100.00'));

  it("quantity 2000000 of an 8.000 g coin → 422 'Buyback is too large: weight_grams 16000000.000 is above 9999999.999.'; on_hand unchanged", async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 4 });
    await writesNothing(async () => {
      expect(refused(await post(unitBuy('COIN', coin.id, 2_000_000)), 422)).toBe('Buyback is too large: weight_grams 16000000.000 is above 9999999.999.');
    });
    expect(await qtyOf('COIN', coin.id)).toBe(4);
  });

  it("a formula price above 9999999999.99 → 422 'Buyback is too large: buy_price_usd 998979900000.10 …' (override 99999.99, K24, 9999999.999 g)", async () => {
    await override('99999.99');
    await writesNothing(async () => {
      expect(refused(await post(pure({ karat: 'K24', weight_grams: '9999999.999' })), 422)).toBe(
        'Buyback is too large: buy_price_usd 998979900000.10 is above 9999999999.99.',
      );
    });
  });

  it("on_hand 2147483646 + 2 → 422 'Buyback is too large: on_hand_qty 2147483648 is above 2147483647.'; 2147483646 + 1 → 201", async () => {
    const coin = await addUnitType(h.db, 'OUNCE', { onHandQty: INT4_MAX - 1 });
    await writesNothing(async () => {
      expect(refused(await post(unitBuy('OUNCE', coin.id, 2, { manual_price: '1' })), 422)).toBe('Buyback is too large: on_hand_qty 2147483648 is above 2147483647.');
    });
    expect((await post(unitBuy('OUNCE', coin.id, 1, { manual_price: '1' }))).statusCode).toBe(201);
    expect(await qtyOf('OUNCE', coin.id)).toBe(INT4_MAX);
  });

  it('the limits are inclusive: weight 9999999.999 g and price 9999999999.99 exactly → 201', async () => {
    const coin = await addUnitType(h.db, 'COIN', { weightGrams: '9999999.999' });
    const res = await post(unitBuy('COIN', coin.id, 1, { manual_price: '9999999999.99' }));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ weight_grams: '9999999.999', buy_price_usd: '9999999999.99' });
  });
});

describe('create: two coin buybacks at once (owner decision 4a)', () => {
  beforeEach(() => override('100.00'));

  it('3 and 2 on a coin at 4 → both 201; on_hand 9; qty_after {7, 9} or {6, 9}; two buyback rows; two BUYBACK_COIN rows; chain intact', async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 4 });
    const res = await race(h, 'coin_types', coin.id, () => [post(unitBuy('COIN', coin.id, 3)), post(unitBuy('COIN', coin.id, 2))]);
    expect(res.map((r) => r.statusCode)).toEqual([201, 201]);
    expect(await qtyOf('COIN', coin.id)).toBe(9);
    expect(await h.db.select().from(walkinBuybacks).where(eq(walkinBuybacks.coinTypeId, coin.id))).toHaveLength(2);
    const events = (await ledgerRows(h.db, INVENTORY_EVENT.BUYBACK_COIN)).filter((r) => (r.payload as { coin_type_id: string }).coin_type_id === coin.id);
    const after = events.map((r) => (r.payload as { qty_after: number }).qty_after).sort((a, b) => a - b);
    expect([[7, 9], [6, 9]]).toContainEqual(after);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect((await unitDrifts(h.db)).filter((d) => d.id === coin.id)).toEqual([{ kind: 'COIN', id: coin.id, code: coin.code, name_en: coin.nameEn, stored: 9, computed: 5, drift: 4 }]);
  });
});

describe('create: lock mode and order', () => {
  beforeEach(() => override('100.00'));

  it.each(['COIN', 'OUNCE'] as const)('buyUnit holds the %s FOR NO KEY UPDATE: an order_items line for it inserts meanwhile', async (kind) => {
    const t = await addUnitType(h.db, kind, { onHandQty: 1 });
    const orderId = (await addOrder(h.db, { cashierId })).id;
    const rate = currentRate(await readRateRow(h.db), testConfig().gold);
    const body: BuybackIn = {
      ...SELLER, kind, karat: null, weight_grams: null, coin_type_id: kind === 'COIN' ? t.id : null, ounce_type_id: kind === 'OUNCE' ? t.id : null,
      quantity: 2, manual_price: null, margin_mode: null, margin_value: null, notes: null,
    };
    await h.db.transaction(async (tx) => {
      await createBuyback(tx, body, { actorId: cashierId, rate, settings: (await getSettings(tx))! });
      await childInsert(h.url, orderLineSql(idKey(kind)), [newId(), orderId, kind, t.id]);
    });
    expect(await qtyOf(kind, t.id)).toBe(3);
    expect(await h.db.select().from(orderItems).where(eq(orderItems.orderId, orderId))).toHaveLength(1);
  });

  it('the order is the business row, then the chain head: a coin buyback waiting on the head already holds the coin', async () => {
    const coin = await addUnitType(h.db, 'COIN');
    // appendChainRow locks the head WHERE id = 1 (chain-append.ts; seed.ts inserts id 1)
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: Promise<{ statusCode: number }> | undefined;
    try {
      res = post(unitBuy('COIN', coin.id, 1));
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'coin_types', coin.id);
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(201);
    expect(await qtyOf('COIN', coin.id)).toBe(1);
  });
});
