import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adjustLot, adjustProductStock, adjustUnitStock } from '../../../src/core/adjustments.js';
import { INT4_MAX } from '../../../src/core/fields.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { coinTypes, goldLots, manualAdjustments, orderItems, ounceTypes, products, users } from '../../../src/db/schema.js';
import { adminCookie, cashierCookie, harness, holdRowLock, ledgerRows, race as raceOn, seedRate, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addLot, addProduct, addUnitType } from '../../helpers/catalog.js';
import { addOrder } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let adminId: string;

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  adminId = (await h.db.select({ id: users.id }).from(users))[0]!.id;
});
afterAll(() => h.close());

const post = (payload: unknown, cookie: string | null = admin) =>
  h.app.inject({ method: 'POST', url: '/api/adjustments', headers: cookie ? { cookie } : {}, payload: payload as object });
const get = (url: string, cookie: string | null = admin) => h.app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
const body = (over: Record<string, unknown> = {}) => ({ target_type: 'LOT', target_id: 'x', delta: '-1', reason: 'LOSS', notes: 'n', ...over });
const lot = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
const qty = async (kind: 'COIN' | 'OUNCE', id: string) => {
  const t = kind === 'COIN' ? coinTypes : ounceTypes;
  return (await h.db.select({ q: t.onHandQty }).from(t).where(eq(t.id, id)))[0]!.q;
};
const adjCount = async () => (await h.db.select().from(manualAdjustments)).length;
const ledgerCount = async () => (await ledgerRows(h.db)).length;
const detail0 = (res: { json(): { detail: Array<{ type: string; loc: string[]; ctx?: unknown }> } }) => res.json().detail[0]!;

/** Runs `fn` and asserts it wrote no adjustment and no ledger row. */
async function writesNothing(fn: () => Promise<unknown>): Promise<void> {
  const [a, l] = [await adjCount(), await ledgerCount()];
  await fn();
  expect(await adjCount()).toBe(a);
  expect(await ledgerCount()).toBe(l);
}

describe('access', () => {
  it('no session → 401; a cashier → 403 on POST and GET', async () => {
    for (const [method, payload] of [['POST', body()], ['GET', undefined]] as const) {
      for (const [cookie, status, text] of [[null, 401, 'Not authenticated'], [cashier, 403, 'Admin access required']] as const) {
        const res = await h.app.inject({ method, url: '/api/adjustments', headers: cookie ? { cookie } : {}, ...(payload ? { payload } : {}) });
        expect(res.statusCode).toBe(status);
        expect(res.json()).toEqual({ detail: text });
      }
    }
  });

  it('/api/adjustments/ → 404', async () => {
    expect((await get('/api/adjustments/')).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'POST', url: '/api/adjustments/', headers: { cookie: admin }, payload: body() })).statusCode).toBe(404);
  });
});

describe('lot', () => {
  it("a −2.500 loss on 80.000 g → 201 AdjustmentOut keys only; lot 77.500; MANUAL_ADJUSTMENT payload at scale 3", async () => {
    const l = await addLot(h.db, { weightGrams: '80.000', weightRemainingGrams: '80.000' });
    const before = await adjCount();
    // '-2.5' (not '-2.500') pins the column-scale payload
    const res = await post(body({ target_id: l.id, delta: '-2.5', notes: 'dropped it', actor_user_id: 'mallory', id: 'mine' }));
    expect(res.statusCode).toBe(201);
    const out = res.json();
    expect(Object.keys(out)).toEqual(['id', 'target_type', 'target_id', 'delta', 'reason', 'notes', 'occurred_at', 'actor_user_id', 'created_at']);
    expect(out).toMatchObject({ target_type: 'LOT', target_id: l.id, delta: '-2.500', reason: 'LOSS', notes: 'dropped it', actor_user_id: adminId });
    expect(out.id).not.toBe('mine');
    expect(out.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/);
    expect((await lot(l.id)).weightRemainingGrams).toBe('77.500');
    expect(await adjCount()).toBe(before + 1);
    const row = (await ledgerRows(h.db, INVENTORY_EVENT.MANUAL_ADJUSTMENT)).find((r) => r.refId === l.id)!;
    expect(row).toMatchObject({ refType: 'gold_lot', actorUserId: adminId });
    expect(row.payload).toEqual({
      adjustment_id: out.id, delta_grams: '-2.500', reason: 'LOSS', notes: 'dropped it',
      remaining_before: '80.000', remaining_after: '77.500', is_depleted_after: false,
    });
  });

  it('to exactly 0 → is_depleted true; then +1.000 → false', async () => {
    const l = await addLot(h.db, { weightGrams: '5.000', weightRemainingGrams: '5.000' });
    expect((await post(body({ target_id: l.id, delta: '-5' }))).statusCode).toBe(201);
    expect(await lot(l.id)).toMatchObject({ weightRemainingGrams: '0.000', isDepleted: true });
    expect((await post(body({ target_id: l.id, delta: '1', reason: 'CORRECTION' }))).statusCode).toBe(201);
    expect(await lot(l.id)).toMatchObject({ weightRemainingGrams: '1.000', isDepleted: false });
    const payloads = (await ledgerRows(h.db, INVENTORY_EVENT.MANUAL_ADJUSTMENT)).filter((r) => r.refId === l.id).map((r) => r.payload);
    expect(payloads.map((p) => (p as { is_depleted_after: boolean }).is_depleted_after)).toEqual([true, false]);
  });

  it('below zero → 422 with delta at scale 3; lot, adjustments and ledger unchanged', async () => {
    const l = await addLot(h.db, { weightGrams: '80.000', weightRemainingGrams: '77.500' });
    await writesNothing(async () => {
      // '-500' (no decimals) pins the scale-3 print of delta
      const res = await post(body({ target_id: l.id, delta: '-500' }));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail: 'Adjustment would push lot remaining below zero: current 77.500, delta -500.000' });
    });
    expect((await lot(l.id)).weightRemainingGrams).toBe('77.500');
  });

  it('above 9999999.999 → 422 above text, nothing written; reaching the limit exactly is allowed', async () => {
    const l = await addLot(h.db, { weightGrams: '9999999.999', weightRemainingGrams: '9999999.000' });
    await writesNothing(async () => {
      const res = await post(body({ target_id: l.id, delta: '1' }));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail: 'Adjustment would push lot remaining above 9999999.999: current 9999999.000, delta 1.000' });
    });
    expect((await lot(l.id)).weightRemainingGrams).toBe('9999999.000');
    expect((await post(body({ target_id: l.id, delta: '0.999' }))).statusCode).toBe(201);
    expect((await lot(l.id)).weightRemainingGrams).toBe('9999999.999');
  });

  it("unknown → 404 'Lot no-such-lot not found'", async () => {
    await writesNothing(async () => {
      const res = await post(body({ target_id: 'no-such-lot' }));
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ detail: 'Lot no-such-lot not found' });
    });
  });
});

describe('coins and bars', () => {
  it('coin +2 on 3 → 5; COIN_STOCK_ADJUSTED; the same for a bar −1', async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 3 });
    const res = await post(body({ target_type: 'COIN_STOCK', target_id: coin.id, delta: '2', reason: 'CORRECTION', notes: 'found two' }));
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ target_type: 'COIN_STOCK', delta: '2.000', actor_user_id: adminId });
    expect(await qty('COIN', coin.id)).toBe(5);
    const row = (await ledgerRows(h.db, INVENTORY_EVENT.COIN_STOCK_ADJUSTED)).find((r) => r.refId === coin.id)!;
    expect(row.refType).toBe('coin_type');
    expect(row.payload).toEqual({ adjustment_id: res.json().id, delta_qty: 2, reason: 'CORRECTION', notes: 'found two', qty_before: 3, qty_after: 5 });

    const bar = await addUnitType(h.db, 'OUNCE', { onHandQty: 4 });
    const r2 = await post(body({ target_type: 'OUNCE_STOCK', target_id: bar.id, delta: '-1', reason: 'THEFT' }));
    expect(r2.statusCode).toBe(201);
    expect(await qty('OUNCE', bar.id)).toBe(3);
    const row2 = (await ledgerRows(h.db, INVENTORY_EVENT.OUNCE_STOCK_ADJUSTED)).find((r) => r.refId === bar.id)!;
    expect(row2.refType).toBe('ounce_type');
    expect(row2.payload).toEqual({ adjustment_id: r2.json().id, delta_qty: -1, reason: 'THEFT', notes: 'n', qty_before: 4, qty_after: 3 });
  });

  it("'1.500' → 422 whole-number text, nothing written; '2.000' is 2", async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 3 });
    await writesNothing(async () => {
      const res = await post(body({ target_type: 'COIN_STOCK', target_id: coin.id, delta: '1.500' }));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail: 'delta must be an integer for COIN_STOCK / OUNCE_STOCK adjustments' });
    });
    expect((await post(body({ target_type: 'COIN_STOCK', target_id: coin.id, delta: '2.000' }))).statusCode).toBe(201);
    expect(await qty('COIN', coin.id)).toBe(5);
  });

  it('the whole-number check comes before the lookup (an unknown id with 1.5 is 422, not 404)', async () => {
    const res = await post(body({ target_type: 'OUNCE_STOCK', target_id: 'no-such-bar', delta: '1.5' }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'delta must be an integer for COIN_STOCK / OUNCE_STOCK adjustments' });
  });

  it("below zero → 422 'current 5, delta -50'; unchanged", async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 5 });
    await writesNothing(async () => {
      const res = await post(body({ target_type: 'COIN_STOCK', target_id: coin.id, delta: '-50' }));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail: 'Adjustment would push on_hand_qty below zero: current 5, delta -50' });
    });
    expect(await qty('COIN', coin.id)).toBe(5);
  });

  it('a coin at INT4_MAX − 1 plus 2 → 422 above text, nothing written; plus 1 reaches INT4_MAX', async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: INT4_MAX - 1 });
    await writesNothing(async () => {
      const res = await post(body({ target_type: 'COIN_STOCK', target_id: coin.id, delta: '2' }));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail: 'Adjustment would push on_hand_qty above 2147483647: current 2147483646, delta 2' });
    });
    expect(await qty('COIN', coin.id)).toBe(INT4_MAX - 1);
    expect((await post(body({ target_type: 'COIN_STOCK', target_id: coin.id, delta: '1' }))).statusCode).toBe(201);
    expect(await qty('COIN', coin.id)).toBe(INT4_MAX);
  });

  it("unknown → 404 'coin_type … not found' / 'ounce_type … not found'", async () => {
    const c = await post(body({ target_type: 'COIN_STOCK', target_id: 'no-such-coin', delta: '1' }));
    expect(c.statusCode).toBe(404);
    expect(c.json()).toEqual({ detail: 'coin_type no-such-coin not found' });
    const o = await post(body({ target_type: 'OUNCE_STOCK', target_id: 'no-such-bar', delta: '1' }));
    expect(o.statusCode).toBe(404);
    expect(o.json()).toEqual({ detail: 'ounce_type no-such-bar not found' });
  });

  it('extra is merged into the ledger payload', async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 1 });
    const adj = await h.db.transaction((tx) =>
      adjustUnitStock(tx, 'COIN_STOCK', { targetId: coin.id, delta: '1.000', reason: 'CORRECTION', notes: 'count', actorId: adminId }, { stock_take_line_id: 'line-1' }),
    );
    const row = (await ledgerRows(h.db, INVENTORY_EVENT.COIN_STOCK_ADJUSTED)).find((r) => r.refId === coin.id)!;
    expect(row.payload).toEqual({
      adjustment_id: adj.id, delta_qty: 1, reason: 'CORRECTION', notes: 'count', qty_before: 1, qty_after: 2, stock_take_line_id: 'line-1',
    });
  });
});

describe('products (I2)', () => {
  const prod = (over: Record<string, unknown>) => post(body({ target_type: 'PRODUCT', ...over }));
  const row = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!;
  const events = async (id: string) => (await ledgerRows(h.db, INVENTORY_EVENT.PRODUCT_STOCK_ADJUSTED)).filter((r) => r.refId === id);
  const lookup = (code: string) => h.app.inject({ method: 'GET', url: `/api/products/lookup/${code}`, headers: { cookie: cashier } });

  it('−1 of 5 → 4, AVAILABLE, is_active unchanged; PRODUCT_STOCK_ADJUSTED with counts and statuses', async () => {
    const p = await addProduct(h.db, { onHandQty: 5 });
    const res = await prod({ target_id: p.id, delta: '-1', reason: 'SAMPLE', notes: 'shown to a client' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ target_type: 'PRODUCT', target_id: p.id, delta: '-1.000', reason: 'SAMPLE', actor_user_id: adminId });
    expect(await row(p.id)).toMatchObject({ onHandQty: 4, status: 'AVAILABLE', isActive: true });
    const [e, ...rest] = await events(p.id);
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ refType: 'product', actorUserId: adminId });
    expect(e!.payload).toEqual({
      adjustment_id: res.json().id, product_code: p.code, delta_qty: -1, reason: 'SAMPLE', notes: 'shown to a client',
      qty_before: 5, qty_after: 4, status_before: 'AVAILABLE', status_after: 'AVAILABLE',
    });
  });

  it('the last unit → SOLD; then +1 → AVAILABLE and the lookup answers 200 again', async () => {
    await seedRate(h.db, { rate24k: '100.00' });
    h.app.goldRates.invalidate();
    const p = await addProduct(h.db, { onHandQty: 1 });
    expect((await lookup(p.code)).statusCode).toBe(200);
    expect((await prod({ target_id: p.id, delta: '-1' })).statusCode).toBe(201);
    expect(await row(p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
    expect((await lookup(p.code)).statusCode).toBe(404);
    expect((await prod({ target_id: p.id, delta: '1', reason: 'CORRECTION' })).statusCode).toBe(201);
    expect(await row(p.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    expect((await lookup(p.code)).statusCode).toBe(200);
    expect((await events(p.id)).map((r) => r.payload)).toMatchObject([
      { qty_before: 1, qty_after: 0, status_before: 'AVAILABLE', status_after: 'SOLD' },
      { qty_before: 0, qty_after: 1, status_before: 'SOLD', status_after: 'AVAILABLE' },
    ]);
  });

  it('+3 on 2 → 5', async () => {
    const p = await addProduct(h.db, { onHandQty: 2 });
    expect((await prod({ target_id: p.id, delta: '3' })).statusCode).toBe(201);
    expect(await row(p.id)).toMatchObject({ onHandQty: 5, status: 'AVAILABLE' });
    expect((await events(p.id))[0]!.payload).toMatchObject({ delta_qty: 3, qty_before: 2, qty_after: 5, status_before: 'AVAILABLE', status_after: 'AVAILABLE' });
  });

  it('INACTIVE and RESERVED follow the count; an inactive item (is_active false) stays off the till', async () => {
    const inactive = await addProduct(h.db, { onHandQty: 0, status: 'INACTIVE' });
    expect((await prod({ target_id: inactive.id, delta: '1' })).statusCode).toBe(201);
    expect(await row(inactive.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    expect((await events(inactive.id))[0]!.payload).toMatchObject({ status_before: 'INACTIVE', status_after: 'AVAILABLE' });
    const reserved = await addProduct(h.db, { onHandQty: 1, status: 'RESERVED' });
    expect((await prod({ target_id: reserved.id, delta: '-1' })).statusCode).toBe(201);
    expect(await row(reserved.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
    expect((await events(reserved.id))[0]!.payload).toMatchObject({ status_before: 'RESERVED', status_after: 'SOLD' });
    // RESERVED follows the count (controller ruling: keep the plan); Task 10's register points here
    const held = await addProduct(h.db, { onHandQty: 2, status: 'RESERVED' });
    expect((await prod({ target_id: held.id, delta: '-1' })).statusCode).toBe(201);
    expect(await row(held.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    expect((await events(held.id))[0]!.payload).toMatchObject({ qty_before: 2, qty_after: 1, status_before: 'RESERVED', status_after: 'AVAILABLE' });
    const hidden = await addProduct(h.db, { onHandQty: 1, isActive: false });
    expect((await prod({ target_id: hidden.id, delta: '-1' })).statusCode).toBe(201);
    expect((await prod({ target_id: hidden.id, delta: '2' })).statusCode).toBe(201);
    expect(await row(hidden.id)).toMatchObject({ onHandQty: 2, status: 'AVAILABLE', isActive: false });
    expect((await lookup(hidden.code)).statusCode).toBe(404);
  });

  it("MELTED → 409 'Cannot adjust {code}: it was melted.' for any delta; nothing written", async () => {
    const p = await addProduct(h.db, { onHandQty: 0, status: 'MELTED', code: 'REF-MELT-1' });
    await writesNothing(async () => {
      for (const delta of ['1', '-1']) {
        const res = await prod({ target_id: p.id, delta });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ detail: 'Cannot adjust REF-MELT-1: it was melted.' });
      }
    });
    expect(await row(p.id)).toMatchObject({ onHandQty: 0, status: 'MELTED' });
  });

  it("below zero → 422 'current 0, delta -1'; above INT4_MAX → 422 above text; nothing written", async () => {
    const empty = await addProduct(h.db, { onHandQty: 0, status: 'SOLD' });
    const full = await addProduct(h.db, { onHandQty: INT4_MAX });
    await writesNothing(async () => {
      const low = await prod({ target_id: empty.id, delta: '-1' });
      expect(low.statusCode).toBe(422);
      expect(low.json()).toEqual({ detail: 'Adjustment would push on_hand_qty below zero: current 0, delta -1' });
      const high = await prod({ target_id: full.id, delta: '1' });
      expect(high.statusCode).toBe(422);
      expect(high.json()).toEqual({ detail: 'Adjustment would push on_hand_qty above 2147483647: current 2147483647, delta 1' });
    });
    expect(await row(empty.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
    expect(await row(full.id)).toMatchObject({ onHandQty: INT4_MAX, status: 'AVAILABLE' });
  });

  it("'0.500' → 422 'delta must be an integer for PRODUCT adjustments'; unknown → 404", async () => {
    const p = await addProduct(h.db, { onHandQty: 2 });
    await writesNothing(async () => {
      const frac = await prod({ target_id: p.id, delta: '0.500' });
      expect(frac.statusCode).toBe(422);
      expect(frac.json()).toEqual({ detail: 'delta must be an integer for PRODUCT adjustments' });
      const none = await prod({ target_id: 'no-such-product' });
      expect(none.statusCode).toBe(404);
      expect(none.json()).toEqual({ detail: 'Product no-such-product not found' });
    });
  });

  it('race: two −1 on 1 → one 201 (SOLD), one 422; one adjustment and one ledger row; chain intact', async () => {
    const p = await addProduct(h.db, { onHandQty: 1 });
    const res = await raceOn(h, 'products', p.id, () => [prod({ target_id: p.id, delta: '-1' }), prod({ target_id: p.id, delta: '-1' })]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(res.find((r) => r.statusCode === 422)!.json()).toEqual({ detail: 'Adjustment would push on_hand_qty below zero: current 0, delta -1' });
    expect(await row(p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
    expect(await h.db.select().from(manualAdjustments).where(eq(manualAdjustments.targetId, p.id))).toHaveLength(1);
    expect(await events(p.id)).toHaveLength(1);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("an adjusted product cannot be hard-deleted (Phase 5's guard) → 409", async () => {
    const p = await addProduct(h.db, { onHandQty: 2 });
    expect((await prod({ target_id: p.id, delta: '-1' })).statusCode).toBe(201);
    const del = await h.app.inject({ method: 'DELETE', url: `/api/products/${p.id}?hard=true`, headers: { cookie: admin } });
    expect(del.statusCode).toBe(409);
    expect(del.json()).toEqual({ detail: 'Cannot permanently delete: this product has sales/buyback/purchase history. Deactivate it instead.' });
    expect(await row(p.id)).toMatchObject({ onHandQty: 1 });
  });
});

describe('input', () => {
  it('target_type and reason are exact; the target is judged before the reason', async () => {
    expect((await post(body({ target_type: 'SHELF' }))).json()).toEqual({ detail: "Invalid target_type 'SHELF'" });
    expect((await post(body({ target_type: 'lot' }))).json()).toEqual({ detail: "Invalid target_type 'lot'" });
    const res = await post(body({ reason: 'LOST' }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: "Invalid reason 'LOST'" });
    expect((await post(body({ target_type: 'SHELF', reason: 'LOST' }))).json()).toEqual({ detail: "Invalid target_type 'SHELF'" });
  });

  it("delta '0', '-0' and '-0.000' → 422 'delta must be non-zero', nothing written", async () => {
    const l = await addLot(h.db);
    await writesNothing(async () => {
      for (const delta of ['0', '-0', '-0.000', '0.000']) {
        const res = await post(body({ target_id: l.id, delta }));
        expect(res.statusCode, delta).toBe(422);
        expect(res.json()).toEqual({ detail: 'delta must be non-zero' });
      }
    });
  });

  it("I4: '1.0005' → decimal_max_places, '1234567890' → decimal_whole_digits", async () => {
    const l = await addLot(h.db);
    await writesNothing(async () => {
      const places = await post(body({ target_id: l.id, delta: '1.0005' }));
      expect(places.statusCode).toBe(422);
      expect(detail0(places)).toMatchObject({ type: 'decimal_max_places', loc: ['body', 'delta'], ctx: { decimal_places: 3 } });
      const whole = await post(body({ target_id: l.id, delta: '1234567890' }));
      expect(whole.statusCode).toBe(422);
      expect(detail0(whole)).toMatchObject({ type: 'decimal_whole_digits', loc: ['body', 'delta'], ctx: { whole_digits: 9 } });
    });
  });

  it("delta missing → missing; 'abc' → decimal_parsing; true → decimal_type", async () => {
    const noDelta: Record<string, unknown> = body();
    delete noDelta.delta;
    expect(detail0(await post(noDelta))).toMatchObject({ type: 'missing', loc: ['body', 'delta'] });
    expect(detail0(await post(body({ delta: 'abc' })))).toMatchObject({ type: 'decimal_parsing' });
    expect(detail0(await post(body({ delta: true })))).toMatchObject({ type: 'decimal_type' });
  });

  it("notes '' → string_too_short; a NUL in any text → 422 value_error, nothing written", async () => {
    const l = await addLot(h.db);
    await writesNothing(async () => {
      const empty = await post(body({ target_id: l.id, notes: '' }));
      expect(empty.statusCode).toBe(422);
      expect(detail0(empty)).toMatchObject({ type: 'string_too_short', loc: ['body', 'notes'] });
      expect(empty.json().detail[0].msg).toBe('String should have at least 1 character');
      for (const field of ['notes', 'target_id', 'target_type', 'reason']) {
        const res = await post(body({ target_id: l.id, [field]: 'a\u0000b' }));
        expect(res.statusCode, field).toBe(422);
        expect(detail0(res), field).toMatchObject({ type: 'value_error', loc: ['body', field] });
      }
    });
  });

  it('target_id of 256 characters → 422 string_too_long; 255 reaches the lookup (404)', async () => {
    const long = await post(body({ target_id: 'x'.repeat(256) }));
    expect(long.statusCode).toBe(422);
    expect(detail0(long)).toMatchObject({ type: 'string_too_long', loc: ['body', 'target_id'], ctx: { max_length: 255 } });
    expect((await post(body({ target_id: 'x'.repeat(255) }))).statusCode).toBe(404);
  });
});

describe('GET /api/adjustments', () => {
  it('a plain array, newest first; two rows in one transaction order by id DESC', async () => {
    const target = `list-${newId()}`;
    const insert = (id: string, occurredAt: string) =>
      ({ id, targetType: 'LOT' as const, targetId: target, delta: '-1.000', reason: 'LOSS' as const, notes: 'n', actorUserId: adminId, occurredAt });
    const a = newId();
    // inserted in ascending id order, so a missing tie-break would list them oldest-id first
    const tied = [newId(), newId(), newId()].sort();
    await h.db.insert(manualAdjustments).values(insert(a, '2026-01-01T10:00:00Z'));
    await h.db.insert(manualAdjustments).values(tied.map((id) => insert(id, '2026-01-02T10:00:00Z')));
    const res = await get(`/api/adjustments?target_id=${target}`);
    expect(res.statusCode).toBe(200);
    const items = res.json();
    expect(Array.isArray(items)).toBe(true);
    expect(Object.keys(items[0])).toEqual(['id', 'target_type', 'target_id', 'delta', 'reason', 'notes', 'occurred_at', 'actor_user_id', 'created_at']);
    expect(items.map((i: { id: string }) => i.id)).toEqual([...tied].reverse().concat(a));
    expect(items[0].occurred_at).toBe('2026-01-02T10:00:00Z');
  });

  it('target_type and target_id filter; paging', async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 9 });
    for (let i = 0; i < 3; i++) expect((await post(body({ target_type: 'COIN_STOCK', target_id: coin.id, delta: '1' }))).statusCode).toBe(201);
    const byId = (await get(`/api/adjustments?target_id=${coin.id}`)).json();
    expect(byId).toHaveLength(3);
    const both = (await get(`/api/adjustments?target_type=COIN_STOCK&target_id=${coin.id}`)).json();
    expect(both).toHaveLength(3);
    expect((await get(`/api/adjustments?target_type=LOT&target_id=${coin.id}`)).json()).toEqual([]);
    const page2 = (await get(`/api/adjustments?target_id=${coin.id}&page=2&page_size=2`)).json();
    expect(page2.map((i: { id: string }) => i.id)).toEqual([byId[2].id]);
    expect((await get(`/api/adjustments?target_type=LOT`)).json().every((i: { target_type: string }) => i.target_type === 'LOT')).toBe(true);
    // an over-long id only probes the index
    expect((await get(`/api/adjustments?target_id=${'x'.repeat(3000)}`)).json()).toEqual([]);
  });

  it("target_type=SHELF → 422 Python's text; page_size 201, page 0 → 422; NUL in target_id → 422 value_error", async () => {
    const shelf = await get('/api/adjustments?target_type=SHELF');
    expect(shelf.statusCode).toBe(422);
    expect(shelf.json()).toEqual({ detail: "Invalid target_type 'SHELF'" });
    expect((await get('/api/adjustments?page_size=201')).statusCode).toBe(422);
    expect((await get('/api/adjustments?page=0')).statusCode).toBe(422);
    const nul = await get('/api/adjustments?target_id=a%00b');
    expect(nul.statusCode).toBe(422);
    expect(detail0(nul)).toMatchObject({ type: 'value_error', loc: ['query', 'target_id'] });
    const nulType = await get('/api/adjustments?target_type=a%00b');
    expect(detail0(nulType)).toMatchObject({ type: 'value_error', loc: ['query', 'target_type'] });
  });
});

describe('I1 races: the second request waits on the row and sees the first one', () => {
  const race = (table: 'gold_lots' | 'coin_types', id: string, send: Parameters<typeof raceOn>[3]) => raceOn(h, table, id, send);

  it('two −8.000 on a 10.000 g lot → one 201, one 422 "current 2.000, delta -8.000"; lot 2.000; one adjustment; chain intact', async () => {
    const l = await addLot(h.db, { weightGrams: '10.000', weightRemainingGrams: '10.000' });
    const res = await race('gold_lots', l.id, () => [post(body({ target_id: l.id, delta: '-8' })), post(body({ target_id: l.id, delta: '-8' }))]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(res.find((r) => r.statusCode === 422)!.json()).toEqual({ detail: 'Adjustment would push lot remaining below zero: current 2.000, delta -8.000' });
    expect((await lot(l.id)).weightRemainingGrams).toBe('2.000');
    expect((await h.db.select().from(manualAdjustments).where(eq(manualAdjustments.targetId, l.id)))).toHaveLength(1);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.MANUAL_ADJUSTMENT)).filter((r) => r.refId === l.id)).toHaveLength(1);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it('two −3 on 5 coins → one 201, one 422 "current 2, delta -3"; qty 2; one adjustment', async () => {
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 5 });
    const send = () => [0, 1].map(() => post(body({ target_type: 'COIN_STOCK', target_id: coin.id, delta: '-3' })));
    const res = await race('coin_types', coin.id, send);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(res.find((r) => r.statusCode === 422)!.json()).toEqual({ detail: 'Adjustment would push on_hand_qty below zero: current 2, delta -3' });
    expect(await qty('COIN', coin.id)).toBe(2);
    expect(await h.db.select().from(manualAdjustments).where(eq(manualAdjustments.targetId, coin.id))).toHaveLength(1);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.COIN_STOCK_ADJUSTED)).filter((r) => r.refId === coin.id)).toHaveLength(1);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });
});

describe('lock mode: FOR NO KEY UPDATE, so a child row can reference the held row', () => {
  /** Inserts one child row from another connection under lock_timeout 1s: FOR UPDATE on the parent would time out. */
  async function childInsert(sqlText: string, params: unknown[]): Promise<void> {
    const c = new pg.Client({ connectionString: h.url });
    await c.connect();
    try {
      await c.query("SET lock_timeout = '1s'");
      await c.query(sqlText, params);
    } finally {
      await c.end();
    }
  }
  const order = async () => (await addOrder(h.db, { cashierId: adminId })).id;
  const ITEM = `INSERT INTO order_items (id, order_id, product_code, product_name, karat, weight_grams, gold_rate_at_sale, margin_percent, making_charge, final_price, item_kind, %COL%)
    VALUES ($1, $2, 'C', 'C', 'K22', 8, 100, 0, 0, 10, $3, $4)`;
  const a = (targetId: string) => ({ targetId, delta: '1.000', reason: 'CORRECTION' as const, notes: 'n', actorId: adminId });

  it('adjustLot: a gold_lot_consumptions row for the lot inserts while the lot is held', async () => {
    const l = await addLot(h.db);
    await h.db.transaction(async (tx) => {
      await adjustLot(tx, a(l.id));
      await childInsert(
        'INSERT INTO gold_lot_consumptions (id, lot_id, grams, ref_type, ref_id, created_by_user_id) VALUES ($1, $2, 1, $3, $3, $4)',
        [newId(), l.id, 'x', adminId],
      );
    });
    expect((await lot(l.id)).weightRemainingGrams).toBe('11.000');
  });

  it.each([
    ['COIN', 'COIN_STOCK', 'coin_type_id', 'COIN'],
    ['OUNCE', 'OUNCE_STOCK', 'ounce_type_id', 'OUNCE'],
  ] as const)('adjustUnitStock (%s): an order_items line for the type inserts while the type is held', async (kind, target, col, itemKind) => {
    const unit = await addUnitType(h.db, kind);
    const orderId = await order();
    await h.db.transaction(async (tx) => {
      await adjustUnitStock(tx, target, a(unit.id));
      await childInsert(ITEM.replace('%COL%', col), [newId(), orderId, itemKind, unit.id]);
    });
    expect(await qty(kind, unit.id)).toBe(1);
    expect(await h.db.select().from(orderItems).where(eq(orderItems.orderId, orderId))).toHaveLength(1);
  });

  it('adjustProductStock: an order_items product line inserts while the product is held', async () => {
    const p = await addProduct(h.db, { onHandQty: 1 });
    const orderId = await order();
    await h.db.transaction(async (tx) => {
      await adjustProductStock(tx, a(p.id));
      await childInsert(ITEM.replace('%COL%', 'product_id'), [newId(), orderId, 'PRODUCT', p.id]);
    });
    expect((await h.db.select().from(products).where(eq(products.id, p.id)))[0]!.onHandQty).toBe(2);
    expect(await h.db.select().from(orderItems).where(eq(orderItems.orderId, orderId))).toHaveLength(1);
  });

  it('the order is the business row, then the chain head: the head is held after the lot', async () => {
    // a writer that holds the chain head blocks the adjustment AFTER it has locked the lot
    const l = await addLot(h.db);
    // appendChainRow locks the head WHERE id = 1 (chain-append.ts:27; seed.ts inserts id 1)
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: Promise<{ statusCode: number }> | undefined;
    try {
      res = post(body({ target_id: l.id, delta: '1' }));
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      const probe = new pg.Client({ connectionString: h.url });
      await probe.connect();
      try {
        // the lot is already locked by the waiting request: NOWAIT on a conflicting FOR UPDATE fails
        await expect(probe.query('SELECT 1 FROM gold_lots WHERE id = $1 FOR UPDATE NOWAIT', [l.id])).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await probe.end();
      }
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(201);
  });
});
