import { and, asc, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pydanticJson } from '../../../src/core/datetime-out.js';
import { INT4_MAX } from '../../../src/core/fields.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { meltProduct } from '../../../src/core/melts.js';
import { Dec } from '../../../src/core/money.js';
import { holdingRows } from '../../../src/core/zakat.js';
import { goldLots, goldRateHistory, goldRateOverrides, inventoryLedger, manualAdjustments, orderItems, products, walkinBuybacks } from '../../../src/db/schema.js';
import { lotOut } from '../../../src/routes/lots/schemas.js';
import {
  adminCookie, cashierCookie, childInsert, harness, heldNoKeyUpdate, holdRowLock, ledgerRows, orderLineSql, queued, race, waitForLockWaiters, type Harness,
} from '../../helpers/app.js';
import { addProduct, firstUserId } from '../../helpers/catalog.js';
import { addBuyback, addOrder } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let adminUser: string;

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  adminUser = await firstUserId(h.db);
});
afterAll(() => h.close());

type Res = Awaited<ReturnType<Harness['app']['inject']>>;
const post = (body: Record<string, unknown>, cookie: string | null = admin): Promise<Res> =>
  h.app.inject({ method: 'POST', url: '/api/melts', headers: cookie ? { cookie } : {}, payload: body });
const refused = (res: Res, status: number) => {
  expect(res.statusCode).toBe(status);
  return res.json().detail as unknown;
};
const issue0 = (res: Res) => (refused(res, 422) as Array<{ type: string; loc: unknown[]; msg: string }>)[0]!;

let n = 0;
/** Five K21 4.800 g chains costing 120.00 each (Review Focus 1), unless overridden. */
const chains = (over: Partial<typeof products.$inferInsert> = {}) =>
  addProduct(h.db, { code: `REF-CH-${++n}`, karat: 'K21', weightGrams: '4.800', costBasisUsd: '120.00', onHandQty: 5, ...over });
const productRow = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!;
const buybackRow = async (id: string) => (await h.db.select().from(walkinBuybacks).where(eq(walkinBuybacks.id, id)))[0]!;
const lotRow = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
const lotsFrom = (refType: string, refId: string) =>
  h.db.select().from(goldLots).where(and(eq(goldLots.sourceRefType, refType), eq(goldLots.sourceRefId, refId)));
const ledgerOf = (refId: string) => h.db.select().from(inventoryLedger).where(eq(inventoryLedger.refId, refId)).orderBy(asc(inventoryLedger.occurredAt));

/** Every row a melt could touch: lot and ledger counts, and every product and buyback as stored (updated_at included). */
async function state() {
  return {
    lots: (await h.db.select({ n: count() }).from(goldLots))[0]!.n,
    ledger: (await h.db.select({ n: count() }).from(inventoryLedger))[0]!.n,
    products: await h.db.select().from(products).orderBy(products.id),
    buybacks: await h.db.select().from(walkinBuybacks).orderBy(walkinBuybacks.id),
  };
}
async function writesNothing(fn: () => Promise<unknown>): Promise<void> {
  const before = await state();
  await fn();
  expect(await state()).toEqual(before);
}

describe('access', () => {
  it("no session → 401 'Not authenticated'; a cashier → 403 'Admin access required' (valid body); nothing written", async () => {
    const p = await chains();
    await writesNothing(async () => {
      expect([refused(await post({ product_id: p.id }, null), 401)]).toEqual(['Not authenticated']);
      expect([refused(await post({ product_id: p.id }, cashier), 403)]).toEqual(['Admin access required']);
    });
    expect((await post({ product_id: p.id })).statusCode).toBe(201);
  });

  it('POST /api/melts/ → 404', async () => {
    const p = await chains();
    await writesNothing(async () => {
      const res = await h.app.inject({ method: 'POST', url: '/api/melts/', headers: { cookie: admin }, payload: { product_id: p.id } });
      expect(res.statusCode).toBe(404);
    });
  });

  it('a NUL in any text field → 422 value_error; nothing written', async () => {
    const p = await chains();
    await writesNothing(async () => {
      for (const field of ['product_id', 'walkin_buyback_id', 'override_karat', 'notes']) {
        const res = await post({ product_id: p.id, [field]: 'a\u0000b' });
        expect(issue0(res), field).toMatchObject({ type: 'value_error', loc: ['body', field] });
      }
    });
  });

  it('no path parameter, so no 414: a 3000-character product_id or walkin_buyback_id → 404 naming it; nothing written', async () => {
    const long = 'x'.repeat(3000);
    await writesNothing(async () => {
      expect(refused(await post({ product_id: long }), 404)).toBe(`Product ${long} not found`);
      expect(refused(await post({ walkin_buyback_id: long }), 404)).toBe(`Buyback ${long} not found`);
    });
  });
});

const MELT_OUT_KEYS = ['id', 'occurred_at', 'source_type', 'source_id', 'lot'];

describe('I3: five K21 4.800 g chains costing 120.00 each (Review Focus 1)', () => {
  it('lot_label names the lot the melt makes (Node only)', async () => {
    const p = await chains();
    const res = await post({ product_id: p.id, quantity: 1, lot_label: 'Old chains' });
    expect(res.statusCode).toBe(201);
    expect(res.json().lot.label).toBe('Old chains');
    expect((await lotRow(res.json().id)).label).toBe('Old chains');
  });

  it("melt 2 → 201 MeltOut keys only; the lot K21 9.600/9.600 g, cost '240.00', source MELT, product/id, note 'Melted from product REF-…'; id and occurred_at are the lot's and the MELT row's", async () => {
    const p = await chains();
    const res = await post({ product_id: p.id, quantity: 2 });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body)).toEqual(MELT_OUT_KEYS);
    const lot = await lotRow(body.id);
    expect(lot).toMatchObject({
      karat: 'K21', weightGrams: '9.600', weightRemainingGrams: '9.600', costBasisUsd: '240.00', source: 'MELT', sourceRefType: 'product', sourceRefId: p.id,
      notes: `Melted from product ${p.code}`, isDepleted: false,
    });
    const melt = (await ledgerOf(p.id)).find((r) => r.eventType === INVENTORY_EVENT.MELT)!;
    expect(body).toEqual({ id: lot.id, occurred_at: pydanticJson(melt.occurredAt!), source_type: 'product', source_id: p.id, lot: lotOut(lot) });
    expect(await lotsFrom('product', p.id)).toHaveLength(1);
  });

  it("the product reads 3, AVAILABLE, is_active unchanged, updated_at moved; GET /api/products/lookup/{code} answers 200 with on_hand_qty 3", async () => {
    await h.db.delete(goldRateOverrides);
    await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
    h.app.goldRates.invalidate(); // R15: the 1 s cache may hold the previous test's rate
    const p = await chains();
    expect((await post({ product_id: p.id, quantity: 2 })).statusCode).toBe(201);
    const after = await productRow(p.id);
    expect(after).toMatchObject({ onHandQty: 3, status: 'AVAILABLE', isActive: true });
    expect(after.updatedAt).not.toBe(p.updatedAt);
    const look = await h.app.inject({ method: 'GET', url: `/api/products/lookup/${p.code}`, headers: { cookie: cashier } });
    expect([look.statusCode, look.json().on_hand_qty]).toEqual([200, 3]);
  });

  it("a partly melted product (2 of 5) stays adjustable: a −1 stock adjustment → 201, 2 left, AVAILABLE", async () => {
    const p = await chains();
    expect((await post({ product_id: p.id, quantity: 2 })).statusCode).toBe(201);
    const adj = await h.app.inject({
      method: 'POST', url: '/api/adjustments', headers: { cookie: admin },
      payload: { target_type: 'PRODUCT', target_id: p.id, delta: '-1', reason: 'LOSS', notes: 'after a partial melt' },
    });
    expect(adj.statusCode).toBe(201);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 2, status: 'AVAILABLE' });
  });

  it("MELT payload {product_code, quantity 2, qty_before 5, qty_after 3, status_before/after AVAILABLE, lot_id, karat 'K21', weight_grams '9.600', cost_basis_usd '240.00', no overrides}; LOT_CREATED right before it", async () => {
    const p = await chains();
    const lotId = (await post({ product_id: p.id, quantity: 2 })).json().id as string;
    const [created, melt] = [(await ledgerOf(lotId))[0]!, (await ledgerOf(p.id))[0]!];
    expect(created).toMatchObject({ eventType: INVENTORY_EVENT.LOT_CREATED, refType: 'gold_lot', actorUserId: adminUser });
    expect(created.payload).toEqual({ karat: 'K21', weight_grams: '9.600', source: 'MELT', cost_basis_usd: '240.00', from_product_id: p.id, from_product_code: p.code });
    expect(melt).toMatchObject({ eventType: INVENTORY_EVENT.MELT, refType: 'product', actorUserId: adminUser, prevHash: created.entryHash });
    expect(melt.payload).toEqual({
      product_code: p.code, quantity: 2, qty_before: 5, qty_after: 3, status_before: 'AVAILABLE', status_after: 'AVAILABLE',
      lot_id: lotId, karat: 'K21', weight_grams: '9.600', cost_basis_usd: '240.00', weight_override: false, karat_override: false,
    });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("then melt 3 → MELTED at 0 (a 14.400 g lot); then melt 1 → 409 'Cannot melt product … (status=MELTED). …'", async () => {
    const p = await chains();
    expect((await post({ product_id: p.id, quantity: 2 })).statusCode).toBe(201);
    const last = await post({ product_id: p.id, quantity: 3 });
    expect(last.json().lot).toMatchObject({ weight_grams: '14.400', cost_basis_usd: '360.00' });
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'MELTED' });
    expect((await ledgerOf(p.id))[1]!.payload).toMatchObject({ quantity: 3, qty_before: 3, qty_after: 0, status_before: 'AVAILABLE', status_after: 'MELTED' });
    await writesNothing(async () => {
      expect(refused(await post({ product_id: p.id }), 409)).toBe(
        `Cannot melt product ${p.code} (status=MELTED). Only AVAILABLE or INACTIVE products can be melted.`,
      );
    });
  });

  it("melt 4 of 3 → 409 'Cannot melt 4 of REF-…: only 3 on hand.'; nothing written", async () => {
    const p = await chains({ onHandQty: 3 });
    await writesNothing(async () => {
      expect(refused(await post({ product_id: p.id, quantity: 4 }), 409)).toBe(`Cannot melt 4 of ${p.code}: only 3 on hand.`);
    });
    expect((await post({ product_id: p.id, quantity: 3 })).statusCode).toBe(201);
  });

  it.each([['absent', {}], ['null (ruling 13)', { quantity: null }]])('quantity %s → 1 piece: a 4.800 g lot costing 120.00, 4 left', async (_, q) => {
    const p = await chains();
    const res = await post({ product_id: p.id, ...q });
    expect(res.json().lot).toMatchObject({ weight_grams: '4.800', cost_basis_usd: '120.00' });
    expect((await productRow(p.id)).onHandQty).toBe(4);
    expect((await ledgerOf(p.id))[0]!.payload).toMatchObject({ quantity: 1, qty_before: 5, qty_after: 4 });
  });

  it("override 9.400 g on 2 → the lot is 9.400 g (the batch's scale reading), cost still 240.00, weight_override true", async () => {
    const p = await chains();
    const res = await post({ product_id: p.id, quantity: 2, override_weight_grams: '9.4' });
    expect(res.json().lot).toMatchObject({ karat: 'K21', weight_grams: '9.400', weight_remaining_grams: '9.400', cost_basis_usd: '240.00' });
    expect((await ledgerOf(p.id))[0]!.payload).toMatchObject({ weight_grams: '9.400', weight_override: true, karat_override: false });
    expect((await productRow(p.id)).onHandQty).toBe(3);
  });

  it("override_karat K22 → a K22 lot, karat_override true; override_karat '' keeps K21 yet flags karat_override (Python's `or` and `is not None`, ruling 17)", async () => {
    const p = await chains();
    expect((await post({ product_id: p.id, override_karat: 'K22' })).json().lot.karat).toBe('K22');
    expect((await post({ product_id: p.id, override_karat: '' })).json().lot.karat).toBe('K21');
    const [k22, blank] = await ledgerOf(p.id);
    expect(k22!.payload).toMatchObject({ karat: 'K22', karat_override: true, weight_override: false });
    expect(blank!.payload).toMatchObject({ karat: 'K21', karat_override: true });
  });

  it("notes become the lot's note; '' falls back to Python's default", async () => {
    const p = await chains();
    expect((await post({ product_id: p.id, notes: 'scale 2' })).json().lot.notes).toBe('scale 2');
    expect((await post({ product_id: p.id, notes: '' })).json().lot.notes).toBe(`Melted from product ${p.code}`);
  });

  it("a product with no cost is valued as a sale would cost it: rate × grams × purity (100 × 9.600 × 0.875 = '840.00'), not $0", async () => {
    await h.db.delete(goldRateOverrides);
    await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
    const p = await chains({ costBasisUsd: null });
    const lotId = (await post({ product_id: p.id, quantity: 2 })).json().id as string;
    expect((await lotRow(lotId)).costBasisUsd).toBe('840.00');
    expect((await ledgerOf(lotId))[0]!.payload).toMatchObject({ cost_basis_usd: '840.00' });
    expect((await ledgerOf(p.id))[0]!.payload).toMatchObject({ cost_basis_usd: '840.00' });
  });

  it('a product with no cost and no gold rate at all → 503 naming it; nothing written', async () => {
    await h.db.delete(goldRateOverrides);
    await h.db.delete(goldRateHistory);
    const p = await chains({ costBasisUsd: null });
    await writesNothing(async () => {
      expect(refused(await post({ product_id: p.id }), 503)).toBe(`No gold rate to value ${p.code}, which has no cost; set a rate first.`);
    });
  });

  it('a market cost with more than 2 places rounds half-even to cents (85.18 × 9.600 × 0.875 = 715.512 → 715.51), not a 500', async () => {
    await h.db.delete(goldRateOverrides);
    await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '85.18', setBy: 'admin', isActive: true });
    const p = await chains({ costBasisUsd: null });
    const res = await post({ product_id: p.id, quantity: 2 });
    expect(res.statusCode).toBe(201);
    expect((await lotRow(res.json().id as string)).costBasisUsd).toBe('715.51');
  });

  it("zakat's holdingRows: the 3 chains left stay as products and the 9.600 g lot joins the lots; K21 grams are conserved (Python lost the other 4)", async () => {
    const k21 = async () => {
      const rows = (await holdingRows(h.db)).filter((r) => r.karat === 'K21');
      const of = (s: string) => new Dec(rows.find((r) => r.source === s)?.grams ?? 0);
      return { products: of('products'), lots: of('lots') };
    };
    const p = await chains();
    const before = await k21();
    expect((await post({ product_id: p.id, quantity: 2 })).statusCode).toBe(201);
    const after = await k21();
    expect(before.products.minus(after.products).toFixed(3)).toBe('9.600');
    expect(after.lots.minus(before.lots).toFixed(3)).toBe('9.600');
  });
});

describe('refusals', () => {
  it("both ids, neither, both '' or both null → 422 'Provide exactly one of product_id or walkin_buyback_id'; nothing written", async () => {
    const [p, b] = [await chains(), await addBuyback(h.db, { karat: 'K21', weightGrams: '1.000' })];
    await writesNothing(async () => {
      for (const body of [{ product_id: p.id, walkin_buyback_id: b.id }, {}, { product_id: '', walkin_buyback_id: '' }, { product_id: null, walkin_buyback_id: null }]) {
        expect(refused(await post(body), 422), JSON.stringify(body)).toBe('Provide exactly one of product_id or walkin_buyback_id');
      }
    });
  });

  it("Python's truthiness: product_id '' with a buyback id melts the buyback", async () => {
    const b = await addBuyback(h.db, { karat: 'K21', weightGrams: '1.000' });
    const res = await post({ product_id: '', walkin_buyback_id: b.id });
    expect([res.statusCode, res.json().source_type]).toEqual([201, 'walkin_buyback']);
  });

  it("unknown product → 404 'Product no-such-product not found'", async () => {
    await writesNothing(async () => expect(refused(await post({ product_id: 'no-such-product' }), 404)).toBe('Product no-such-product not found'));
  });

  it.each(['SOLD', 'MELTED', 'RESERVED'] as const)("%s → 409 Python's text; nothing written", async (status) => {
    const p = await chains({ status });
    await writesNothing(async () => {
      expect(refused(await post({ product_id: p.id }), 409)).toBe(`Cannot melt product ${p.code} (status=${status}). Only AVAILABLE or INACTIVE products can be melted.`);
    });
  });

  it('INACTIVE → 201 and stays INACTIVE while pieces are left; its last piece → MELTED', async () => {
    const p = await chains({ status: 'INACTIVE', onHandQty: 2 });
    expect((await post({ product_id: p.id })).statusCode).toBe(201);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 1, status: 'INACTIVE' });
    expect((await post({ product_id: p.id })).statusCode).toBe(201);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'MELTED' });
  });

  it("override_karat 'K99' → 422 \"Invalid karat 'K99'\"; nothing written", async () => {
    const p = await chains();
    await writesNothing(async () => expect(refused(await post({ product_id: p.id, override_karat: 'K99' }), 422)).toBe("Invalid karat 'K99'"));
  });

  it("field errors are Pydantic-shaped: override 0 and quantity 0 → greater_than, '2' → int_type, 1.5 → int_from_float, INT4_MAX + 1 → less_than_equal, 1.0005 g → decimal_max_places; nothing written", async () => {
    const p = await chains();
    await writesNothing(async () => {
      const at = (body: Record<string, unknown>) => post({ product_id: p.id, ...body }).then(issue0);
      expect(await at({ override_weight_grams: '0' })).toMatchObject({ type: 'greater_than', loc: ['body', 'override_weight_grams'], msg: 'Input should be greater than 0' });
      expect(await at({ quantity: 0 })).toMatchObject({ type: 'greater_than', loc: ['body', 'quantity'], msg: 'Input should be greater than 0' });
      expect(await at({ quantity: -0 })).toMatchObject({ type: 'greater_than', loc: ['body', 'quantity'] });
      expect(await at({ quantity: '2' })).toMatchObject({ type: 'int_type', loc: ['body', 'quantity'] });
      expect(await at({ quantity: 1.5 })).toMatchObject({ type: 'int_from_float', loc: ['body', 'quantity'] });
      expect(await at({ quantity: INT4_MAX + 1 })).toMatchObject({ type: 'less_than_equal', loc: ['body', 'quantity'] });
      expect(await at({ override_weight_grams: '1.0005' })).toMatchObject({ type: 'decimal_max_places', loc: ['body', 'override_weight_grams'] });
    });
  });

  it("weight × quantity above 9999999.999 → 422 'Melted weight 10000000.000 is above 9999999.999.'; a scale reading of 9999999.999 for the same batch → 201", async () => {
    const p = await chains({ weightGrams: '5000000.000', onHandQty: 2 });
    await writesNothing(async () => {
      expect(refused(await post({ product_id: p.id, quantity: 2 }), 422)).toBe('Melted weight 10000000.000 is above 9999999.999.');
    });
    const res = await post({ product_id: p.id, quantity: 2, override_weight_grams: '9999999.999' });
    expect([res.statusCode, res.json().lot.weight_grams]).toEqual([201, '9999999.999']);
  });

  it("cost × quantity above 9999999999.99 → 422 'Melted cost 19999999999.98 is above 9999999999.99.' (ruling 14); one piece at that cost → 201", async () => {
    const p = await chains({ costBasisUsd: '9999999999.99', onHandQty: 2 });
    await writesNothing(async () => {
      expect(refused(await post({ product_id: p.id, quantity: 2 }), 422)).toBe('Melted cost 19999999999.98 is above 9999999999.99.');
    });
    const res = await post({ product_id: p.id, quantity: 1 });
    expect([res.statusCode, res.json().lot.cost_basis_usd]).toEqual([201, '9999999999.99']);
  });
});

describe('a used buyback', () => {
  const used = (over: Partial<typeof walkinBuybacks.$inferInsert> = {}) =>
    addBuyback(h.db, { sellerName: 'Walk-in Seller', karat: 'K21', weightGrams: '10.000', buyPriceUsd: '800.00', ...over });

  it("K21 10.000 g bought at 800.00, override 9.500 and notes → 201; lot 9.500, cost 800.00, note as given; result_lot_id set; MELT ref walkin_buyback with seller_name", async () => {
    const b = await used();
    const res = await post({ walkin_buyback_id: b.id, override_weight_grams: '9.500', notes: 'scale says 9.5' });
    expect(res.statusCode).toBe(201);
    const lot = await lotRow(res.json().id);
    expect(lot).toMatchObject({
      karat: 'K21', weightGrams: '9.500', weightRemainingGrams: '9.500', costBasisUsd: '800.00', source: 'MELT', sourceRefType: 'walkin_buyback', sourceRefId: b.id,
      notes: 'scale says 9.5', isDepleted: false,
    });
    const [melt] = await ledgerOf(b.id);
    expect(res.json()).toEqual({ id: lot.id, occurred_at: pydanticJson(melt!.occurredAt!), source_type: 'walkin_buyback', source_id: b.id, lot: lotOut(lot) });
    expect(await buybackRow(b.id)).toEqual({ ...b, resultLotId: lot.id });
    const [created] = await ledgerOf(lot.id);
    expect(created).toMatchObject({ eventType: INVENTORY_EVENT.LOT_CREATED, refType: 'gold_lot' });
    expect(created!.payload).toEqual({ karat: 'K21', weight_grams: '9.500', source: 'MELT', cost_basis_usd: '800.00', from_buyback_id: b.id });
    expect(melt).toMatchObject({ eventType: INVENTORY_EVENT.MELT, refType: 'walkin_buyback', prevHash: created!.entryHash });
    expect(melt!.payload).toEqual({
      lot_id: lot.id, karat: 'K21', weight_grams: '9.500', cost_basis_usd: '800.00', seller_name: 'Walk-in Seller', weight_override: true, karat_override: false,
    });
  });

  it("no override and no notes → the buyback's weight and karat, note 'Melted from used-product buyback {id}'; override_karat K22 → a K22 lot", async () => {
    const [b, c] = [await used(), await used()];
    expect((await post({ walkin_buyback_id: b.id })).json().lot).toMatchObject({ karat: 'K21', weight_grams: '10.000', notes: `Melted from used-product buyback ${b.id}` });
    expect((await post({ walkin_buyback_id: c.id, override_karat: 'K22' })).json().lot).toMatchObject({ karat: 'K22', weight_grams: '10.000' });
    expect((await ledgerOf(c.id))[0]!.payload).toMatchObject({ karat_override: true, weight_override: false });
  });

  it("again → 409 'This buyback was already melted.'; nothing written", async () => {
    const b = await used();
    expect((await post({ walkin_buyback_id: b.id })).statusCode).toBe(201);
    await writesNothing(async () => expect(refused(await post({ walkin_buyback_id: b.id }), 409)).toBe('This buyback was already melted.'));
  });

  it("a polished one → 409 'This buyback was already polished into a product — cannot melt.'", async () => {
    const b = await used({ productId: (await chains()).id });
    await writesNothing(async () =>
      expect(refused(await post({ walkin_buyback_id: b.id }), 409)).toBe('This buyback was already polished into a product — cannot melt.'),
    );
  });

  it("a PURE_GOLD one → 409 '…; this buyback is kind=PURE_GOLD.' (the kind is judged first)", async () => {
    const b = await used({ kind: 'PURE_GOLD', priceMode: 'FORMULA', karat: null });
    await writesNothing(async () =>
      expect(refused(await post({ walkin_buyback_id: b.id }), 409)).toBe('Only USED_PRODUCT buybacks can be melted from this endpoint; this buyback is kind=PURE_GOLD.'),
    );
  });

  it.each([['karat', { karat: null }], ['weight', { weightGrams: null }]])("null %s → 422 'USED_PRODUCT buyback missing weight or karat — cannot melt'", async (_, over) => {
    const b = await used(over);
    await writesNothing(async () => expect(refused(await post({ walkin_buyback_id: b.id }), 422)).toBe('USED_PRODUCT buyback missing weight or karat — cannot melt'));
  });

  it("unknown → 404 'Buyback no-such-buyback not found'", async () => {
    await writesNothing(async () => expect(refused(await post({ walkin_buyback_id: 'no-such-buyback' }), 404)).toBe('Buyback no-such-buyback not found'));
  });

  it("quantity 2 → 422 'Only a product melt takes a quantity.' before any lookup (even an unknown id); quantity 1 or null → 201", async () => {
    const b = await used();
    await writesNothing(async () => {
      expect(refused(await post({ walkin_buyback_id: b.id, quantity: 2 }), 422)).toBe('Only a product melt takes a quantity.');
      expect(refused(await post({ walkin_buyback_id: 'no-such-buyback', quantity: 2 }), 422)).toBe('Only a product melt takes a quantity.');
    });
    expect((await post({ walkin_buyback_id: b.id, quantity: 1 })).statusCode).toBe(201);
    expect((await post({ walkin_buyback_id: (await used()).id, quantity: null })).statusCode).toBe(201);
  });
});

const adjust = (productId: string) =>
  h.app.inject({
    method: 'POST', url: '/api/adjustments', headers: { cookie: admin },
    payload: { target_type: 'PRODUCT', target_id: productId, delta: '-1', reason: 'LOSS', notes: 'lost at the counter' },
  });
const meltsOf = async (productId: string) => (await ledgerRows(h.db, INVENTORY_EVENT.MELT)).filter((r) => r.refId === productId);

describe('races (Review Focus 2, owner decision 4a): the second request waits on the row and sees the first', () => {
  it('two melts of the last piece → one 201, one 409 status=MELTED; one lot; product MELTED 0; one MELT row; chain intact', async () => {
    const p = await chains({ onHandQty: 1 });
    const res = await race(h, 'products', p.id, () => [post({ product_id: p.id }), post({ product_id: p.id })]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({
      detail: `Cannot melt product ${p.code} (status=MELTED). Only AVAILABLE or INACTIVE products can be melted.`,
    });
    expect(await lotsFrom('product', p.id)).toHaveLength(1);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'MELTED' });
    expect(await meltsOf(p.id)).toHaveLength(1);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("melts of 3 and 3 on 5 → one 201, one 409 'only 2 on hand.'; one 14.400 g lot; product 2 AVAILABLE", async () => {
    const p = await chains();
    const res = await race(h, 'products', p.id, () => [post({ product_id: p.id, quantity: 3 }), post({ product_id: p.id, quantity: 3 })]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: `Cannot melt 3 of ${p.code}: only 2 on hand.` });
    const lots = await lotsFrom('product', p.id);
    expect(lots.map((l) => l.weightGrams)).toEqual(['14.400']);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 2, status: 'AVAILABLE' });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("a −1 adjustment queued first, then a melt, on the last piece → the adjustment 201; the melt 409 '… (status=SOLD) …'; product SOLD 0; no lot, no MELT row; chain intact", async () => {
    const p = await chains({ onHandQty: 1 });
    const [adj, melt] = await queued(h, 'products', p.id, () => adjust(p.id), () => post({ product_id: p.id }));
    expect(adj.statusCode).toBe(201);
    expect([melt.statusCode, melt.json()]).toEqual([409, { detail: `Cannot melt product ${p.code} (status=SOLD). Only AVAILABLE or INACTIVE products can be melted.` }]);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
    expect(await lotsFrom('product', p.id)).toEqual([]);
    expect(await meltsOf(p.id)).toEqual([]);
    expect((await ledgerOf(p.id)).map((r) => r.eventType)).toEqual([INVENTORY_EVENT.PRODUCT_STOCK_ADJUSTED]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("a melt queued first, then a −1 adjustment, on the last piece → the melt 201; the adjustment 409 'Cannot adjust …: it was melted.'; one lot; no adjustment", async () => {
    const p = await chains({ onHandQty: 1 });
    const [melt, adj] = await queued(h, 'products', p.id, () => post({ product_id: p.id }), () => adjust(p.id));
    expect(melt.statusCode).toBe(201);
    expect([adj.statusCode, adj.json()]).toEqual([409, { detail: `Cannot adjust ${p.code}: it was melted.` }]);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'MELTED' });
    expect(await lotsFrom('product', p.id)).toHaveLength(1);
    expect(await h.db.select().from(manualAdjustments).where(eq(manualAdjustments.targetId, p.id))).toEqual([]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("two melts of one used buyback → one 201, one 409 'This buyback was already melted.'; one lot", async () => {
    const b = await addBuyback(h.db, { karat: 'K21', weightGrams: '10.000' });
    const res = await race(h, 'walkin_buybacks', b.id, () => [post({ walkin_buyback_id: b.id }), post({ walkin_buyback_id: b.id })]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: 'This buyback was already melted.' });
    const lots = await lotsFrom('walkin_buyback', b.id);
    expect(lots).toHaveLength(1);
    expect((await buybackRow(b.id)).resultLotId).toBe(lots[0]!.id);
  });
});

describe('locks', () => {
  it('meltProduct holds the product FOR NO KEY UPDATE: an order_items line for it inserts meanwhile (lock_timeout 1s)', async () => {
    const p = await chains();
    const orderId = (await addOrder(h.db, { cashierId: adminUser })).id;
    await h.db.transaction(async (tx) => {
      const m = { productId: p.id, buybackId: null, quantity: 2, overrideWeightGrams: null, overrideKarat: null, notes: null, actorId: adminUser };
      await meltProduct(tx, m);
      await childInsert(h.url, orderLineSql('product_id'), [newId(), orderId, 'PRODUCT', p.id]);
    });
    expect((await productRow(p.id)).onHandQty).toBe(3);
    expect(await h.db.select().from(orderItems).where(eq(orderItems.orderId, orderId))).toHaveLength(1);
  });

  it('the order is the business row, then the chain head: a melt waiting on the head already holds the product', async () => {
    const p = await chains();
    // appendChainRow locks the head WHERE id = 1 (chain-append.ts; seed.ts inserts id 1)
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: Promise<Res> | undefined;
    try {
      res = post({ product_id: p.id });
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'products', p.id);
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(201);
    expect((await productRow(p.id)).onHandQty).toBe(4);
  });
});

describe('history (I11)', () => {
  it("a melted product cannot be hard-deleted (Phase 5's guard sees the lot) → 409; an untouched twin can", async () => {
    const [p, twin] = [await chains({ onHandQty: 1 }), await chains({ onHandQty: 1 })];
    expect((await post({ product_id: p.id })).statusCode).toBe(201);
    const del = (id: string) => h.app.inject({ method: 'DELETE', url: `/api/products/${id}?hard=true`, headers: { cookie: admin } });
    expect(refused(await del(p.id), 409)).toBe('Cannot permanently delete: this product has sales/buyback/purchase history. Deactivate it instead.');
    expect(await productRow(p.id)).toBeDefined();
    expect(await lotsFrom('product', p.id)).toHaveLength(1);
    expect((await del(twin.id)).statusCode).toBe(204);
  });
});
