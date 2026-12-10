import { and, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { reverseEntry } from '../../../src/core/gl.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { unitDrifts } from '../../../src/core/reconcile.js';
import { coinTypes, glJournalEntries, goldRateHistory, goldRateOverrides, orderItems, orders, products, settings } from '../../../src/db/schema.js';
import { adminCookie, cashierCookie, childInsert, heldNoKeyUpdate, holdRowLock, ledgerRows, queued, race, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { addCustomer } from '../../helpers/ar.js';
import { accountingHarness, countQueries } from '../../helpers/gl.js';
import { addOrder, addOrderLine } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
}, 30_000);
afterAll(() => h.close());

beforeEach(async () => {
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
  h.app.goldRates.invalidate();
  await h.db.update(settings).set({ vatPercent: '11', lbpExchangeRate: '89500', maxDiscountPercent: '10', accountingAutoPostEnabled: false }).where(eq(settings.id, 'singleton'));
});

const refund = (orderId: string, itemId: string, body: unknown = {}, cookie: string | null = admin) =>
  h.app.inject({ method: 'POST', url: `/api/orders/${orderId}/items/${itemId}/refund`, headers: cookie ? { cookie } : {}, payload: body as Record<string, unknown> });
const voidReq = (id: string) => h.app.inject({ method: 'POST', url: `/api/orders/${id}/void`, headers: { cookie: admin }, payload: { reason: 'x' } });
const sellCoin = (coinId: string, quantity = 2, over: Record<string, unknown> = {}) =>
  h.app.inject({
    method: 'POST', url: '/api/orders', headers: { cookie: admin },
    payload: { items: [{ item_kind: 'COIN', coin_type_id: coinId, quantity }], payment_method: 'CASH', ...over },
  });
// at rate 100.00 this coin is 4.000 g × 100 + 100 = 500.00
const coin = (onHandQty: number) => addUnitType(h.db, 'COIN', { weightGrams: '4.000', markupPerGram: '0.0000', marginMode: 'USD', marginValue: '100.00', onHandQty });
const productRow = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!;
const coinRow = async (id: string) => (await h.db.select().from(coinTypes).where(eq(coinTypes.id, id)))[0]!;
const orderRow = async (id: string) => (await h.db.select().from(orders).where(eq(orders.id, id)))[0]!;
const lineRow = async (id: string) => (await h.db.select().from(orderItems).where(eq(orderItems.id, id)))[0]!;
const detail = (res: { json(): unknown }) => (res.json() as { detail: unknown }).detail;
const refundRows = async () => (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_ITEM_REFUND)).length;
const chainsIntact = async () => {
  expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  expect(await verifyGlChain(h.db)).toMatchObject({ status: expect.not.stringMatching(/broken/) });
};

/** Python's `_seed` for test_item_refund: a K21 5 g product line (500.00) and a K22 8 g coin line (5 × 100.00); 1000 / 110 / 1110 at 89500. */
async function seed(over: Partial<typeof orders.$inferInsert> = {}) {
  const product = await addProduct(h.db, { karat: 'K21', weightGrams: '5.000', status: 'SOLD', onHandQty: 0 });
  const unit = await addUnitType(h.db, 'COIN', { karat: 'K22', weightGrams: '8.000', onHandQty: 5 });
  const order = await addOrder(h.db, {
    subtotal: '1000.00', vatPercent: '11.00', vatAmount: '110.00', totalUsd: '1110.00', totalLbp: '99345000.00', lbpExchangeRate: '89500.00', ...over,
  });
  const base = { goldRateAtSale: '80.00', marginPercent: '0.00', makingCharge: '0.00', finalPrice: '500.00' } as const;
  const pLine = await addOrderLine(h.db, order.id, { ...base, itemKind: 'PRODUCT', productId: product.id, quantity: 1, karat: 'K21', weightGrams: '5.000', lineNo: 1 });
  const cLine = await addOrderLine(h.db, order.id, { ...base, itemKind: 'COIN', coinTypeId: unit.id, quantity: 5, karat: 'K22', weightGrams: '8.000', lineNo: 2 });
  return { product, unit, order, pLine, cLine };
}

describe('access and addressing', () => {
  it('no session → 401; a cashier → 403; unknown order or line → 404; a 101-character :itemId → 414; nothing written', async () => {
    const s = await seed();
    const before = await refundRows();
    expect((await refund(s.order.id, s.cLine.id, {}, null)).statusCode).toBe(401);
    const forbidden = await refund(s.order.id, s.cLine.id, {}, cashier);
    expect([forbidden.statusCode, detail(forbidden)]).toEqual([403, 'Admin access required']);
    const noOrder = await refund('nope', s.cLine.id);
    expect([noOrder.statusCode, detail(noOrder)]).toEqual([404, 'Order not found']);
    const noLine = await refund(s.order.id, 'nope');
    expect([noLine.statusCode, detail(noLine)]).toEqual([404, 'Order item not found on this order']);
    expect((await refund(s.order.id, 'x'.repeat(101))).statusCode).toBe(414);
    expect(await refundRows()).toBe(before);
    expect((await coinRow(s.unit.id)).onHandQty).toBe(5);
  });

  it('a line of another order → 404 Order item not found on this order', async () => {
    const [a, b] = [await seed(), await seed()];
    const res = await refund(a.order.id, b.cLine.id);
    expect([res.statusCode, detail(res)]).toEqual([404, 'Order item not found on this order']);
  });
});

describe('what a refund does (Python test_1_1 to test_1_5)', () => {
  it('1.1: refunding the product line flips only that product; the coin is untouched; the order is PARTIALLY_REFUNDED', async () => {
    const s = await seed();
    const res = await refund(s.order.id, s.pLine.id);
    expect(res.statusCode).toBe(200);
    expect(await productRow(s.product.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    expect((await coinRow(s.unit.id)).onHandQty).toBe(5);
    expect(res.json()).toMatchObject({ status: 'PARTIALLY_REFUNDED', subtotal: '500.00', vat_amount: '55.00', total_usd: '555.00', total_lbp: '49672500.00' });
    expect(res.json().items.map((l: { refunded_qty: number; refunded_amount: string }) => [l.refunded_qty, l.refunded_amount])).toEqual([[1, '500.00'], [0, '0.00']]);
    expect(res.json().items[0].refunded_at).toMatch(/Z$/);
  });

  it('1.2: 2 of 5 coins → on hand 7, refunded_qty 2, refunded_amount 200.00', async () => {
    const s = await seed();
    expect((await refund(s.order.id, s.cLine.id, { quantity: 2 })).statusCode).toBe(200);
    expect((await coinRow(s.unit.id)).onHandQty).toBe(7);
    expect(await lineRow(s.cLine.id)).toMatchObject({ refundedQty: 2, refundedAmount: '200.00' });
  });

  it('a refund locks the stock row of the line it returns, and no other table\'s', async () => {
    const s = await seed();
    const bar = await addUnitType(h.db, 'OUNCE', { weightGrams: '31.100', onHandQty: 3 });
    const bLine = await addOrderLine(h.db, s.order.id, { itemKind: 'OUNCE', ounceTypeId: bar.id, quantity: 1, karat: 'K24', weightGrams: '31.100', lineNo: 3, finalPrice: '100.00' });
    const locked = (texts: string[]) => texts.filter((t) => t.includes('for no key update')).map((t) => /from "(\w+)"/.exec(t)![1]).filter((t) => t !== 'orders');
    for (const [line, table] of [[s.pLine, 'products'], [s.cLine, 'coin_types'], [bLine, 'ounce_types']] as const) {
      const { texts } = await countQueries(() => refund(s.order.id, line.id, { quantity: 1 }));
      expect(locked(texts)).toEqual([table]);
    }
  });

  it('1.3: the totals are recomputed at the order\'s VAT: 500.00 / 55.00 / 555.00, then 300.00 / 33.00 / 333.00', async () => {
    const s = await seed();
    await refund(s.order.id, s.pLine.id);
    expect(await orderRow(s.order.id)).toMatchObject({ subtotal: '500.00', vatAmount: '55.00', totalUsd: '555.00', totalLbp: '49672500.00' });
    await refund(s.order.id, s.cLine.id, { quantity: 2 });
    expect(await orderRow(s.order.id)).toMatchObject({ subtotal: '300.00', vatAmount: '33.00', totalUsd: '333.00' });
  });

  it('1.4: refunding the last open line → REFUNDED, subtotal and VAT 0.00', async () => {
    const s = await seed();
    await refund(s.order.id, s.pLine.id);
    expect((await refund(s.order.id, s.cLine.id, { quantity: 5 })).json().status).toBe('REFUNDED');
    expect(await orderRow(s.order.id)).toMatchObject({ status: 'REFUNDED', subtotal: '0.00', vatAmount: '0.00', totalUsd: '0.00', totalLbp: '0.00' });
  });

  it('1.5: one ORDER_ITEM_REFUND row per refund, payloads exact; the void is then refused with 400', async () => {
    const s = await seed();
    const drifts = await unitDrifts(h.db);
    const before = await refundRows();
    await refund(s.order.id, s.cLine.id, { quantity: 2 });
    await refund(s.order.id, s.pLine.id);
    const rows = (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_ITEM_REFUND)).slice(before);
    const head = { order_id: s.order.id, order_number: s.order.orderNumber, item_kind: 'COIN', code: 'T-REF', line_quantity: 5 };
    expect(rows.map((r) => [r.refType, r.refId, r.payload])).toEqual([
      [
        'order_item', s.cLine.id,
        { ...head, refunded_qty: 2, refunded_qty_total: 2, refund_amount: '200.00', cash_refunded_usd: '222.00', order_status_after: 'PARTIALLY_REFUNDED', order_total_usd_after: '888.00', code: s.unit.code, quantity_returned: 2, qty_after: 7 },
      ],
      [
        'order_item', s.pLine.id,
        { ...head, item_kind: 'PRODUCT', line_quantity: 1, refunded_qty: 1, refunded_qty_total: 1, refund_amount: '500.00', cash_refunded_usd: '555.00', order_status_after: 'PARTIALLY_REFUNDED', order_total_usd_after: '333.00', product_code: s.product.code, quantity_returned: 1, qty_after: 1, status_after: 'AVAILABLE' },
      ],
    ]);
    const res = await voidReq(s.order.id);
    expect([res.statusCode, detail(res)]).toEqual([400, 'Cannot void a refunded or partially-refunded order; refund the remaining items instead']);
    expect((await unitDrifts(h.db)).map((u) => [u.id, u.drift])).toEqual(drifts.map((u) => [u.id, u.drift])); // stock and ledger moved together
    await chainsIntact();
  });

  it('1.5b/1.5c: nothing left → 400; more than is left → 409 with the count; neither changes anything', async () => {
    const s = await seed();
    const over = await refund(s.order.id, s.cLine.id, { quantity: 6 });
    expect([over.statusCode, detail(over)]).toEqual([409, 'Cannot refund 6; only 5 unit(s) remaining on this line']);
    expect((await coinRow(s.unit.id)).onHandQty).toBe(5);
    await refund(s.order.id, s.cLine.id, { quantity: 5 });
    const rows = await refundRows();
    const spent = await refund(s.order.id, s.cLine.id, { quantity: 1 });
    expect([spent.statusCode, detail(spent)]).toEqual([400, 'This line item is already fully refunded']);
    expect([await refundRows(), (await coinRow(s.unit.id)).onHandQty]).toEqual([rows, 10]);
  });

  it('a body that also sends refunded_qty: 99 refunds only the quantity asked', async () => {
    const s = await seed();
    const res = await refund(s.order.id, s.cLine.id, { quantity: 2, refunded_qty: 99, refunded_amount: '1.00' });
    expect(res.statusCode).toBe(200);
    expect(await lineRow(s.cLine.id)).toMatchObject({ refundedQty: 2, refundedAmount: '200.00' });
    expect((await coinRow(s.unit.id)).onHandQty).toBe(7);
  });

  it('an omitted and a null quantity refund the rest of the line', async () => {
    for (const body of [{}, { quantity: null }]) {
      const s = await seed();
      await refund(s.order.id, s.cLine.id, { quantity: 1 });
      expect((await refund(s.order.id, s.cLine.id, body)).statusCode).toBe(200);
      expect(await lineRow(s.cLine.id)).toMatchObject({ refundedQty: 5, refundedAmount: '500.00' });
    }
  });

  it('quantity 0 and -1 → 422 with the handler text; "3" → 422 int_type; 2147483648 → 422; nothing written', async () => {
    const s = await seed();
    for (const q of [0, -1]) {
      const res = await refund(s.order.id, s.cLine.id, { quantity: q });
      expect([res.statusCode, detail(res)]).toEqual([422, 'quantity must be >= 1']);
    }
    for (const q of ['3', 2147483648]) {
      const res = await refund(s.order.id, s.cLine.id, { quantity: q });
      expect(res.statusCode).toBe(422);
      expect(detail(res)).toEqual([expect.objectContaining({ loc: ['body', 'quantity'] })]);
    }
    expect((await refund(s.order.id, s.cLine.id, { quantity: '3' })).json().detail[0].type).toBe('int_type');
    expect((await coinRow(s.unit.id)).onHandQty).toBe(5);
  });
});

describe('refusals', () => {
  it('a VOIDED, REFUNDED, or other-state order → 400; stock and rows untouched', async () => {
    for (const status of ['VOIDED', 'REFUNDED'] as const) {
      const s = await seed({ status });
      const res = await refund(s.order.id, s.cLine.id);
      expect([res.statusCode, detail(res)]).toEqual([400, 'Only completed or partially-refunded orders can have items refunded']);
      expect((await coinRow(s.unit.id)).onHandQty).toBe(5);
    }
  });

  it('a CREDIT order → 409 and nothing changed', async () => {
    const s = await seed({ paymentMethod: 'CREDIT' });
    const before = await refundRows();
    const res = await refund(s.order.id, s.cLine.id);
    expect([res.statusCode, detail(res)]).toEqual([409, 'Credit sales cannot be refunded by item; void the sale instead']);
    expect([await refundRows(), (await coinRow(s.unit.id)).onHandQty, await lineRow(s.cLine.id), (await orderRow(s.order.id)).status]).toEqual([
      before, 5, expect.objectContaining({ refundedQty: 0, refundedAt: null }), 'COMPLETED',
    ]);
  });
});

describe('stock status (open point 2, R10)', () => {
  it('a MELTED product comes back on the count and reads AVAILABLE (Python skipped it)', async () => {
    const s = await seed();
    await h.db.update(products).set({ status: 'MELTED' }).where(eq(products.id, s.product.id));
    expect((await refund(s.order.id, s.pLine.id)).statusCode).toBe(200);
    expect(await productRow(s.product.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    expect((await ledgerRows(h.db, INVENTORY_EVENT.ORDER_ITEM_REFUND)).at(-1)!.payload).toMatchObject({ qty_after: 1, status_after: 'AVAILABLE' });
  });

  it('R10: a product made INACTIVE after the sale goes back on the count and reads AVAILABLE', async () => {
    const s = await seed();
    await h.db.update(products).set({ status: 'INACTIVE' }).where(eq(products.id, s.product.id));
    expect((await refund(s.order.id, s.pLine.id)).statusCode).toBe(200);
    expect(await productRow(s.product.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
  });

  it('a line with no stock row to return to still refunds: totals and ledger row, no stock part', async () => {
    const o = await addOrder(h.db, { subtotal: '10.00', totalUsd: '10.00' });
    const line = await addOrderLine(h.db, o.id, { lineNo: 1 });
    expect((await refund(o.id, line.id)).statusCode).toBe(200);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.ORDER_ITEM_REFUND)).at(-1)!.payload).not.toHaveProperty('quantity_returned');
  });
});

describe('a real sale (Python test_2_5, test_2_5b)', () => {
  it('2.5: 2 coins at 10% off, 1 refunded → discount 50.00, VAT 55.00, total 505.00; the payload has 500.00 and 505.00', async () => {
    const c = await coin(10);
    const o = (await sellCoin(c.id, 2, { discount_percent: 10 })).json();
    expect(o.total_usd).toBe('1010.00');
    const res = await refund(o.id, o.items[0].id, { quantity: 1 });
    expect(res.json()).toMatchObject({ subtotal: '500.00', vat_amount: '55.00', discount_amount: '50.00', total_usd: '505.00', status: 'PARTIALLY_REFUNDED' });
    const [ev] = (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_ITEM_REFUND)).slice(-1);
    expect(ev!.payload).toMatchObject({ refund_amount: '500.00', cash_refunded_usd: '505.00', order_total_usd_after: '505.00' });
  });
});

describe('locks and races', () => {
  it('the check is made on the locked lines, not a stale copy (a line fully refunded while the refund waited)', async () => {
    const c = await coin(5);
    const o = (await sellCoin(c.id, 1)).json();
    const hold = await holdRowLock(h.url, 'orders', o.id, async (cn) => {
      await cn.query('UPDATE order_items SET refunded_qty = quantity WHERE id = $1', [o.items[0].id]);
      await cn.query("UPDATE orders SET status = 'REFUNDED' WHERE id = $1", [o.id]);
    });
    let res: ReturnType<typeof refund> | undefined;
    try {
      res = refund(o.id, o.items[0].id);
      await waitForLockWaiters(h.url, 1, 'orders');
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(400);
    expect((await coinRow(c.id)).onHandQty).toBe(4);
  });

  it('a refund paused at the inventory head holds its order FOR NO KEY UPDATE: an invoice for it inserts meanwhile', async () => {
    const c = await coin(5);
    const o = (await sellCoin(c.id, 1)).json();
    const customer = await addCustomer(h.db);
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: ReturnType<typeof refund> | undefined;
    try {
      res = refund(o.id, o.items[0].id);
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'orders', o.id);
      const invoice = newId();
      await childInsert(
        h.url,
        `INSERT INTO ar_invoices (id, invoice_no, customer_id, order_id, invoice_date, currency, subtotal, vat_amount, total, amount_paid, status, fx_rate)
         VALUES ($1, $2, $3, $4, '2026-06-01', 'USD', 1, 0, 1, 0, 'OPEN', 1)`,
        [invoice, `AR-${invoice}`, customer.id, o.id],
      );
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(200);
  });

  it('two refunds of the last unit at once → 200 and 400; stock back once', async () => {
    const c = await coin(5);
    const o = (await sellCoin(c.id, 1)).json();
    const res = await race(h, 'orders', o.id, () => [refund(o.id, o.items[0].id, { quantity: 1 }), refund(o.id, o.items[0].id, { quantity: 1 })]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect((await coinRow(c.id)).onHandQty).toBe(5);
    expect(await lineRow(o.items[0].id)).toMatchObject({ refundedQty: 1 });
    await chainsIntact();
  });

  it('2 + 2 of 3 left at once → 200 and 409; stock back by 2 once', async () => {
    const c = await coin(10);
    const o = (await sellCoin(c.id, 3)).json();
    const res = await race(h, 'orders', o.id, () => [refund(o.id, o.items[0].id, { quantity: 2 }), refund(o.id, o.items[0].id, { quantity: 2 })]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(detail(res.find((r) => r.statusCode === 409)!)).toBe('Cannot refund 2; only 1 unit(s) remaining on this line');
    expect((await coinRow(c.id)).onHandQty).toBe(9);
    await chainsIntact();
  });

  it('a void racing an item refund: the stock comes back exactly once, in both arrival orders', async () => {
    const c = await coin(5);
    const drifts = await unitDrifts(h.db);
    // refund first → the void is refused; void first → the refund is refused
    const a = (await sellCoin(c.id, 2)).json();
    const [r1, v1] = await queued(h, 'orders', a.id, () => refund(a.id, a.items[0].id), () => voidReq(a.id));
    expect([r1.statusCode, v1.statusCode, detail(v1)]).toEqual([200, 400, 'Cannot void a refunded or partially-refunded order; refund the remaining items instead']);
    expect((await orderRow(a.id)).status).toBe('REFUNDED');
    expect((await coinRow(c.id)).onHandQty).toBe(5);
    const b = (await sellCoin(c.id, 2)).json();
    const [v2, r2] = await queued(h, 'orders', b.id, () => voidReq(b.id), () => refund(b.id, b.items[0].id));
    expect([v2.statusCode, r2.statusCode]).toEqual([200, 400]);
    expect((await orderRow(b.id)).status).toBe('VOIDED');
    expect((await coinRow(c.id)).onHandQty).toBe(5);
    expect(await unitDrifts(h.db)).toEqual(drifts);
    await chainsIntact();
  });
});

describe('the books when the sale entry is already gone', () => {
  it('the sale entry was already reversed by hand → 200, the order REFUNDED and the stock back, no ORDER_REFUND entry', async () => {
    await h.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
    const c = await coin(5);
    const o = (await sellCoin(c.id, 1)).json();
    const [sale] = await h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'ORDER'), eq(glJournalEntries.sourceId, o.id)));
    await h.db.transaction((tx) => reverseEntry(tx, { originalId: sale!.id, actorId: o.cashier_id, entryDate: '2026-06-01', openPeriod: true }));
    const res = await refund(o.id, o.items[0].id);
    expect([res.statusCode, res.json().status]).toEqual([200, 'REFUNDED']);
    expect((await coinRow(c.id)).onHandQty).toBe(5);
    const partials = await h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'ORDER_REFUND'), like(glJournalEntries.sourceId, `${o.items[0].id}:%`)));
    expect(partials).toEqual([]);
  });
});
