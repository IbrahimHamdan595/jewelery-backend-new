import { and, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { undoMelt } from '../../../src/core/melts.js';
import { glJournalEntries, goldLotConsumptions, goldLots, inventoryLedger, manualAdjustments, orderItems, products, walkinBuybacks } from '../../../src/db/schema.js';
import { lotOut } from '../../../src/routes/lots/schemas.js';
import {
  adminCookie, cashierCookie, childInsert, harness, heldNoKeyUpdate, holdRowLock, ledgerRows, orderLineSql, queued, waitForLockWaiters, type Harness,
} from '../../helpers/app.js';
import { addLot, addProduct, firstUserId } from '../../helpers/catalog.js';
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
const inject = (url: string, payload: Record<string, unknown>, cookie: string | null = admin): Promise<Res> =>
  h.app.inject({ method: 'POST', url, headers: cookie ? { cookie } : {}, payload });
const undo = (lotId: string, body: Record<string, unknown> = { reason: 'melted by mistake' }, cookie: string | null = admin) =>
  inject(`/api/melts/${lotId}/undo`, body, cookie);
const lotLoss = (lotId: string, delta: string) =>
  inject('/api/adjustments', { target_type: 'LOT', target_id: lotId, delta, reason: 'LOSS', notes: 'scale check' });
const refused = (res: Res, status: number) => {
  expect(res.statusCode).toBe(status);
  return res.json().detail as unknown;
};
const issue0 = (res: Res) => (refused(res, 422) as Array<{ type: string; loc: unknown[] }>)[0]!;
const usedText = (lotId: string) => `Lot ${lotId} has been used since the melt; correct it with an adjustment instead.`;
const noRecordText = (lotId: string) => `Lot ${lotId} has no melt record; correct it with an adjustment instead.`;

const productRow = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!;
const buybackRow = async (id: string) => (await h.db.select().from(walkinBuybacks).where(eq(walkinBuybacks.id, id)))[0]!;
const lotRow = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
const lotEvents = async (lotId: string) => (await ledgerRows(h.db)).filter((r) => r.refType === 'gold_lot' && r.refId === lotId).map((r) => r.eventType);
const lotAdjustments = (lotId: string) =>
  h.db.select().from(manualAdjustments).where(and(eq(manualAdjustments.targetType, 'LOT'), eq(manualAdjustments.targetId, lotId)));

let n = 0;
/** Five K21 4.800 g chains costing 120.00 each, unless overridden. */
const chains = (over: Partial<typeof products.$inferInsert> = {}) =>
  addProduct(h.db, { code: `UNDO-CH-${++n}`, karat: 'K21', weightGrams: '4.800', costBasisUsd: '120.00', onHandQty: 5, ...over });
/** `quantity` chains melted through the route; the product as it now stands and the new lot's id. */
async function meltedProduct(quantity = 2, over: Partial<typeof products.$inferInsert> = {}) {
  const p = await chains(over);
  const res = await inject('/api/melts', { product_id: p.id, quantity });
  expect(res.statusCode).toBe(201);
  return { p: await productRow(p.id), lotId: res.json().id as string };
}
/** A pending K21 10.000 g used piece bought at 800.00, melted through the route. */
async function meltedBuyback() {
  const b = await addBuyback(h.db, { sellerName: 'Walk-in Seller', karat: 'K21', weightGrams: '10.000', buyPriceUsd: '800.00' });
  const res = await inject('/api/melts', { walkin_buyback_id: b.id });
  expect(res.statusCode).toBe(201);
  return { b: await buybackRow(b.id), lotId: res.json().id as string };
}

/** Auto-posting is off in this file, so the GL chain stays empty with its head matching; the posting race is in transitions-gl.test.ts. */
const GL_UNTOUCHED = { status: 'empty', head_matches: true };

/** Every row an undo could touch: lots, products and buybacks as stored; ledger, adjustment and GL entry counts. */
async function state() {
  return {
    lots: await h.db.select().from(goldLots).orderBy(goldLots.id),
    products: await h.db.select().from(products).orderBy(products.id),
    buybacks: await h.db.select().from(walkinBuybacks).orderBy(walkinBuybacks.id),
    ledger: (await h.db.select({ n: count() }).from(inventoryLedger))[0]!.n,
    adjustments: (await h.db.select({ n: count() }).from(manualAdjustments))[0]!.n,
    gl: (await h.db.select({ n: count() }).from(glJournalEntries))[0]!.n,
  };
}
async function writesNothing(fn: () => Promise<unknown>): Promise<void> {
  const before = await state();
  await fn();
  expect(await state()).toEqual(before);
}

describe('access and input', () => {
  it("no session → 401 'Not authenticated'; a cashier → 403 'Admin access required' (valid body); nothing written; the admin then gets 200", async () => {
    const { lotId } = await meltedProduct();
    await writesNothing(async () => {
      expect(refused(await undo(lotId, undefined, null), 401)).toBe('Not authenticated');
      expect(refused(await undo(lotId, undefined, cashier), 403)).toBe('Admin access required');
    });
    expect((await undo(lotId)).statusCode).toBe(200);
  });

  it('a 101-character lot id → 414 FST_ERR_MAX_PARAM_LENGTH, before auth', async () => {
    const res = await undo('x'.repeat(101), undefined, null);
    expect(res.statusCode).toBe(414);
    expect(res.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
  });

  it('a trailing slash → 404; nothing written', async () => {
    const { lotId } = await meltedProduct();
    await writesNothing(async () => expect((await inject(`/api/melts/${lotId}/undo/`, { reason: 'melted by mistake' })).statusCode).toBe(404));
  });

  it('a NUL in the lot id or the reason → 422 value_error at that place; nothing written', async () => {
    const { lotId } = await meltedProduct();
    await writesNothing(async () => {
      expect(issue0(await undo('a%00b'))).toMatchObject({ type: 'value_error', loc: ['path', 'lotId'] });
      expect(issue0(await undo(lotId, { reason: 'mis\u0000take' }))).toMatchObject({ type: 'value_error', loc: ['body', 'reason'] });
    });
  });

  it("reason 'no' → string_too_short; 501 characters → string_too_long; absent → missing; nothing written. 3 and 500 characters → 200", async () => {
    const { lotId } = await meltedProduct();
    await writesNothing(async () => {
      expect(issue0(await undo(lotId, { reason: 'no' }))).toMatchObject({ type: 'string_too_short', loc: ['body', 'reason'], ctx: { min_length: 3 } });
      expect(issue0(await undo(lotId, { reason: 'x'.repeat(501) }))).toMatchObject({ type: 'string_too_long', loc: ['body', 'reason'], ctx: { max_length: 500 } });
      expect(issue0(await undo(lotId, {}))).toMatchObject({ type: 'missing', loc: ['body', 'reason'] });
    });
    expect((await undo(lotId, { reason: 'abc' })).statusCode).toBe(200);
    const other = await meltedProduct();
    expect((await undo(other.lotId, { reason: 'y'.repeat(500) })).statusCode).toBe(200);
  });
});

describe('undo a product melt (owner decision 2a)', () => {
  it("melt 2 of 5, then undo → 200 {lot, source_type 'product', source_id, quantity_restored 2}; the product 5 AVAILABLE; the lot 0.000, depleted, kept", async () => {
    const { p, lotId } = await meltedProduct(2);
    expect(p).toMatchObject({ onHandQty: 3, status: 'AVAILABLE' });
    const lotBefore = await lotRow(lotId);
    const res = await undo(lotId, { reason: 'wrong chain melted' });
    expect(res.statusCode).toBe(200);
    const [lot, product] = [await lotRow(lotId), await productRow(p.id)];
    expect(lot).toEqual({ ...lotBefore, weightRemainingGrams: '0.000', isDepleted: true, updatedAt: lot.updatedAt });
    expect(lot.updatedAt).not.toBe(lotBefore.updatedAt);
    expect(product).toEqual({ ...p, onHandQty: 5, status: 'AVAILABLE', updatedAt: product.updatedAt });
    expect(product.updatedAt).not.toBe(p.updatedAt);
    expect(Object.keys(res.json())).toEqual(['lot', 'source_type', 'source_id', 'quantity_restored']);
    expect(res.json()).toEqual({ lot: lotOut(lot), source_type: 'product', source_id: p.id, quantity_restored: 2 });
    expect(res.json().lot).toMatchObject({ weight_grams: '9.600', weight_remaining_grams: '0.000', is_depleted: true, cost_basis_usd: '240.00' });
  });

  it("MELT_UNDONE (ref gold_lot, by the admin), the chain's last row: {source_type, source_id, quantity_restored 2, karat 'K21', weight_grams '9.600', reason, qty_before 3, qty_after 5}", async () => {
    const { p, lotId } = await meltedProduct(2);
    const rowsBefore = await ledgerRows(h.db);
    const before = rowsBefore.at(-1)!;
    expect((await undo(lotId, { reason: 'wrong chain melted' })).statusCode).toBe(200);
    const rows = await ledgerRows(h.db);
    const row = rows.at(-1)!;
    expect(rows).toHaveLength(rowsBefore.length + 1);
    expect(row).toMatchObject({ eventType: INVENTORY_EVENT.MELT_UNDONE, refType: 'gold_lot', refId: lotId, actorUserId: adminUser, prevHash: before.entryHash });
    expect(Object.keys(row.payload as object)).toEqual(['source_type', 'source_id', 'quantity_restored', 'karat', 'weight_grams', 'reason', 'qty_before', 'qty_after']);
    expect(row.payload).toEqual({
      source_type: 'product', source_id: p.id, quantity_restored: 2, karat: 'K21', weight_grams: '9.600', reason: 'wrong chain melted', qty_before: 3, qty_after: 5,
    });
    expect(await lotEvents(lotId)).toEqual([INVENTORY_EVENT.LOT_CREATED, INVENTORY_EVENT.MELT_UNDONE]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("carry (c): undo the melt of the last piece → the product back to AVAILABLE 1; an adjustment refused while MELTED is accepted again", async () => {
    const { p, lotId } = await meltedProduct(1, { onHandQty: 1 });
    expect(p).toMatchObject({ onHandQty: 0, status: 'MELTED' });
    const adjust = () => inject('/api/adjustments', { target_type: 'PRODUCT', target_id: p.id, delta: '-1', reason: 'LOSS', notes: 'n' });
    expect(refused(await adjust(), 409)).toBe(`Cannot adjust ${p.code}: it was melted.`);
    const res = await undo(lotId);
    expect([res.statusCode, res.json().quantity_restored]).toEqual([200, 1]);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    expect((await adjust()).statusCode).toBe(201);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
  });

  it('the status follows the count, as adjustments (owner 1a): an INACTIVE product melted 2 of 5 reads AVAILABLE 5 after the undo', async () => {
    const { p, lotId } = await meltedProduct(2, { status: 'INACTIVE' });
    expect(p).toMatchObject({ onHandQty: 3, status: 'INACTIVE' });
    expect((await undo(lotId)).statusCode).toBe(200);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 5, status: 'AVAILABLE', isActive: p.isActive });
  });

  it('two melts of one product: undoing the first restores its own 2 pieces only; the second lot is untouched', async () => {
    const p = await chains();
    const first = (await inject('/api/melts', { product_id: p.id, quantity: 2 })).json().id as string;
    const second = (await inject('/api/melts', { product_id: p.id, quantity: 1 })).json().id as string;
    const secondBefore = await lotRow(second);
    expect((await undo(first)).json()).toMatchObject({ quantity_restored: 2 });
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 4, status: 'AVAILABLE' });
    expect(await lotRow(second)).toEqual(secondBefore);
  });
});

describe('undo a buyback melt', () => {
  it("→ 200 quantity_restored null; result_lot_id null, nothing else changed; MELT_UNDONE with null quantities; the piece can then be polished", async () => {
    const { b, lotId } = await meltedBuyback();
    expect(b.resultLotId).toBe(lotId);
    const res = await undo(lotId, { reason: 'seller came back' });
    expect(res.statusCode).toBe(200);
    const lot = await lotRow(lotId);
    expect(res.json()).toEqual({ lot: lotOut(lot), source_type: 'walkin_buyback', source_id: b.id, quantity_restored: null });
    expect(lot).toMatchObject({ weightGrams: '10.000', weightRemainingGrams: '0.000', isDepleted: true });
    expect(await buybackRow(b.id)).toEqual({ ...b, resultLotId: null });
    expect((await ledgerRows(h.db)).at(-1)!.payload).toEqual({
      source_type: 'walkin_buyback', source_id: b.id, quantity_restored: null, karat: 'K21', weight_grams: '10.000', reason: 'seller came back',
      qty_before: null, qty_after: null,
    });
    const polish = await inject('/api/polish', {
      walkin_buyback_id: b.id, name_en: 'Polished ring', name_ar: '', category: 'Rings', margin_percent: '12.50', making_charge: '15.00',
    });
    expect(polish.statusCode).toBe(201);
    expect((await buybackRow(b.id)).productId).toBe(polish.json().product.id);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });
});

describe('refusals: lock first, then check; each writes nothing', () => {
  it("undo twice → 409 'This melt was already undone.'", async () => {
    const { lotId } = await meltedProduct();
    expect((await undo(lotId)).statusCode).toBe(200);
    await writesNothing(async () => expect(refused(await undo(lotId), 409)).toBe('This melt was already undone.'));
  });

  it("a lot adjusted −1.000 g after the melt → 409 '… has been used since the melt…'", async () => {
    const { p, lotId } = await meltedProduct();
    expect((await lotLoss(lotId, '-1.000')).statusCode).toBe(201);
    await writesNothing(async () => expect(refused(await undo(lotId), 409)).toBe(usedText(lotId)));
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 3 });
  });

  it.each([
    ['depleted at full weight', { isDepleted: true }],
    ['at 9.000 of 9.600 g with no adjustment row (as an import could leave it)', { weightRemainingGrams: '9.000' }],
  ])('a lot %s → 409 used since the melt', async (_, set) => {
    const { lotId } = await meltedProduct();
    await h.db.update(goldLots).set(set).where(eq(goldLots.id, lotId));
    await writesNothing(async () => expect(refused(await undo(lotId), 409)).toBe(usedText(lotId)));
  });

  it('ruling 8: adjusted −1.000 then +1.000 (the weights equal again) → 409 used since the melt', async () => {
    const { lotId } = await meltedProduct();
    expect((await lotLoss(lotId, '-1.000')).statusCode).toBe(201);
    expect((await lotLoss(lotId, '1.000')).statusCode).toBe(201);
    expect(await lotRow(lotId)).toMatchObject({ weightGrams: '9.600', weightRemainingGrams: '9.600', isDepleted: false });
    await writesNothing(async () => expect(refused(await undo(lotId), 409)).toBe(usedText(lotId)));
  });

  it('ruling 8: a consumption row for the lot (the weights still equal) → 409 used since the melt', async () => {
    const { lotId } = await meltedProduct();
    await h.db.insert(goldLotConsumptions).values({ id: newId(), lotId, grams: '1.000', refType: 'supplier_payment', refId: 'sp-1', createdByUserId: adminUser });
    await writesNothing(async () => expect(refused(await undo(lotId), 409)).toBe(usedText(lotId)));
  });

  it("a SEED lot → 409 'Lot {id} was not made by a melt.'; unknown → 404 'Lot no-such-lot not found'", async () => {
    const seed = await addLot(h.db);
    await writesNothing(async () => {
      expect(refused(await undo(seed.id), 409)).toBe(`Lot ${seed.id} was not made by a melt.`);
      expect(refused(await undo('no-such-lot'), 404)).toBe('Lot no-such-lot not found');
    });
  });

  it("a MELT lot with no MELT row of its own (addLot), on a product melted once before → 409 '… has no melt record…'", async () => {
    const { p } = await meltedProduct();
    const orphan = await addLot(h.db, { source: 'MELT', sourceRefType: 'product', sourceRefId: p.id, karat: 'K21', weightGrams: '4.800', weightRemainingGrams: '4.800' });
    await writesNothing(async () => expect(refused(await undo(orphan.id), 409)).toBe(noRecordText(orphan.id)));
  });

  it('a buyback melt whose buyback points at another lot (imported data) → 500; that link is kept, nothing written', async () => {
    const { b, lotId } = await meltedBuyback();
    const other = await addLot(h.db);
    await h.db.update(walkinBuybacks).set({ resultLotId: other.id }).where(eq(walkinBuybacks.id, b.id));
    await writesNothing(async () => expect((await undo(lotId)).statusCode).toBe(500));
  });

  it('a MELT lot with no source reference → 409 no melt record', async () => {
    const orphan = await addLot(h.db, { source: 'MELT' });
    await writesNothing(async () => expect(refused(await undo(orphan.id), 409)).toBe(noRecordText(orphan.id)));
  });

  it.each([
    ['no quantity (Python)', {}],
    ['quantity 0', { quantity: 0 }],
    ["quantity '1'", { quantity: '1' }],
  ])('ruling 9: a MELT row in Python\'s shape with %s → 409 no melt record; the product (MELTED 1, as Python left it) and the lot unchanged', async (_, extra) => {
    const p = await chains({ onHandQty: 1, status: 'MELTED' });
    const lot = await addLot(h.db, { source: 'MELT', sourceRefType: 'product', sourceRefId: p.id, karat: 'K21', weightGrams: '4.800', weightRemainingGrams: '4.800' });
    await h.db.transaction((tx) =>
      appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.MELT, actorUserId: adminUser, refType: 'product', refId: p.id,
        payload: {
          product_code: p.code, status_before: 'AVAILABLE', status_after: 'MELTED', lot_id: lot.id, karat: 'K21', weight_grams: '4.8',
          cost_basis_usd: '120.00', weight_override: false, karat_override: false, ...extra,
        },
      }),
    );
    await writesNothing(async () => expect(refused(await undo(lot.id), 409)).toBe(noRecordText(lot.id)));
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });
});

describe('race, carry (a) and ruling 7: an undo and a −2.000 g loss on one 9.600 g melted lot queue on the lot', () => {
  it("the loss queued first → the loss 201; the undo 409 'used since the melt'; the lot 7.600; the product 3, not restored; one MANUAL_ADJUSTMENT, no MELT_UNDONE; chain intact", async () => {
    const { p, lotId } = await meltedProduct(2);
    const [loss, und] = await queued(h, 'gold_lots', lotId, () => lotLoss(lotId, '-2.000'), () => undo(lotId));
    expect(loss.statusCode).toBe(201);
    expect([und.statusCode, und.json()]).toEqual([409, { detail: usedText(lotId) }]);
    expect(await lotRow(lotId)).toMatchObject({ weightRemainingGrams: '7.600', isDepleted: false });
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 3, status: 'AVAILABLE' });
    expect(await lotEvents(lotId)).toEqual([INVENTORY_EVENT.LOT_CREATED, INVENTORY_EVENT.MANUAL_ADJUSTMENT]);
    expect(await lotAdjustments(lotId)).toHaveLength(1);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject(GL_UNTOUCHED);
  });

  it("the undo queued first → the undo 200; the loss 422 '…below zero: current 0.000, delta -2.000'; the lot 0.000; the product 5; one MELT_UNDONE, no adjustment; chain intact", async () => {
    const { p, lotId } = await meltedProduct(2);
    const [und, loss] = await queued(h, 'gold_lots', lotId, () => undo(lotId), () => lotLoss(lotId, '-2.000'));
    expect(und.statusCode).toBe(200);
    expect([loss.statusCode, loss.json()]).toEqual([422, { detail: 'Adjustment would push lot remaining below zero: current 0.000, delta -2.000' }]);
    expect(await lotRow(lotId)).toMatchObject({ weightRemainingGrams: '0.000', isDepleted: true });
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 5, status: 'AVAILABLE' });
    expect(await lotEvents(lotId)).toEqual([INVENTORY_EVENT.LOT_CREATED, INVENTORY_EVENT.MELT_UNDONE]);
    expect(await lotAdjustments(lotId)).toEqual([]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject(GL_UNTOUCHED);
  });
});

describe('race on the source (ruling 10): an undo and a −1 adjustment of the melted product queue on the product', () => {
  it('the adjustment queued first → 201; the undo 200 and counts from what it committed: 3 − 1 + 2 = 4; MELT_UNDONE qty_before 2, qty_after 4', async () => {
    const { p, lotId } = await meltedProduct(2);
    const adjust = () => inject('/api/adjustments', { target_type: 'PRODUCT', target_id: p.id, delta: '-1', reason: 'LOSS', notes: 'n' });
    const [adj, und] = await queued(h, 'products', p.id, adjust, () => undo(lotId));
    expect([adj.statusCode, und.statusCode]).toEqual([201, 200]);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 4, status: 'AVAILABLE' });
    expect((await ledgerRows(h.db)).at(-1)!.payload).toMatchObject({ quantity_restored: 2, qty_before: 2, qty_after: 4 });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject(GL_UNTOUCHED);
  });
});

const melted = async (kind: 'products' | 'walkin_buybacks') => {
  if (kind === 'products') {
    const { p, lotId } = await meltedProduct();
    return { lotId, sourceId: p.id };
  }
  const { b, lotId } = await meltedBuyback();
  return { lotId, sourceId: b.id };
};

describe('locks (ruling 10)', () => {
  it('undoMelt holds the lot and the product FOR NO KEY UPDATE: a consumption of the lot and an order line for the product insert meanwhile (lock_timeout 1s)', async () => {
    const { p, lotId } = await meltedProduct();
    const orderId = (await addOrder(h.db, { cashierId: adminUser })).id;
    await h.db.transaction(async (tx) => {
      await undoMelt(tx, { lotId, reason: 'lock probe', actorId: adminUser });
      await childInsert(
        h.url,
        "INSERT INTO gold_lot_consumptions (id, lot_id, grams, ref_type, ref_id, created_by_user_id) VALUES ($1, $2, 1, 'probe', 'probe', $3)",
        [newId(), lotId, adminUser],
      );
      await childInsert(h.url, orderLineSql('product_id'), [newId(), orderId, 'PRODUCT', p.id]);
    });
    expect(await h.db.select().from(goldLotConsumptions).where(eq(goldLotConsumptions.lotId, lotId))).toHaveLength(1);
    expect(await h.db.select().from(orderItems).where(eq(orderItems.orderId, orderId))).toHaveLength(1);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 5 });
  });

  it.each(['products', 'walkin_buybacks'] as const)('the order is the lot, then the source: an undo waiting on the held %s row already holds the lot, in NO KEY UPDATE', async (table) => {
    const { lotId, sourceId } = await melted(table);
    const hold = await holdRowLock(h.url, table, sourceId);
    let res: Promise<Res> | undefined;
    try {
      res = undo(lotId);
      await waitForLockWaiters(h.url, 1, table);
      await heldNoKeyUpdate(h.url, 'gold_lots', lotId);
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(200);
  });

  it.each(['products', 'walkin_buybacks'] as const)('then the chain head: an undo waiting on the head already holds the lot and the %s row, each in NO KEY UPDATE', async (table) => {
    const { lotId, sourceId } = await melted(table);
    // appendChainRow locks the head WHERE id = 1 (chain-append.ts; seed.ts inserts id 1)
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: Promise<Res> | undefined;
    try {
      res = undo(lotId);
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'gold_lots', lotId);
      await heldNoKeyUpdate(h.url, table, sourceId);
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(200);
  });
});
