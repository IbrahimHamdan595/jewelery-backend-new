import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { unitDrifts } from '../../../src/core/reconcile.js';
import { coinTypes, glJournalEntries, goldRateHistory, goldRateOverrides, orders, ounceTypes, products, settings } from '../../../src/db/schema.js';
import { adminCookie, cashierCookie, childInsert, heldNoKeyUpdate, holdRowLock, ledgerRows, race, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addCustomer } from '../../helpers/ar.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { accountingHarness, countQueries } from '../../helpers/gl.js';
import { addOrder, addOrderLine } from '../../helpers/stock.js';
import { sellAndPay } from '../../helpers/orders.js';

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
  await h.db.update(settings).set({ vatPercent: '0', lbpExchangeRate: '89500', maxDiscountPercent: '10', accountingAutoPostEnabled: false }).where(eq(settings.id, 'singleton'));
});

const sell = (items: unknown[]) => sellAndPay(h.app, admin, { items, payment_method: 'CASH' });
const voidReq = (id: string, body: unknown = { reason: 'wrong size' }, cookie: string | null = admin) =>
  h.app.inject({ method: 'POST', url: `/api/orders/${id}/void`, headers: cookie ? { cookie } : {}, payload: body as Record<string, unknown> });
const prodLine = (id: string, quantity = 1) => ({ item_kind: 'PRODUCT', product_id: id, quantity });
const coinLine = (id: string, quantity = 1) => ({ item_kind: 'COIN', coin_type_id: id, quantity });
const ounceLine = (id: string, quantity = 1) => ({ item_kind: 'OUNCE', ounce_type_id: id, quantity });
const piece = (over: Partial<typeof products.$inferInsert> = {}) => addProduct(h.db, { weightGrams: '10.000', onHandQty: 2, ...over });
const coin = (onHandQty: number) => addUnitType(h.db, 'COIN', { weightGrams: '4.000', markupPerGram: '0.0000', marginMode: 'USD', marginValue: '100.00', onHandQty });
const bar = (onHandQty: number) => addUnitType(h.db, 'OUNCE', { weightGrams: '31.100', markupPerGram: '0.0000', marginMode: 'USD', marginValue: '100.00', onHandQty });
const productRow = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!;
const coinRow = async (id: string) => (await h.db.select().from(coinTypes).where(eq(coinTypes.id, id)))[0]!;
const orderRow = async (id: string) => (await h.db.select().from(orders).where(eq(orders.id, id)))[0]!;
const voidRows = async () => (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_VOID)).length;
const chainsIntact = async () => {
  expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  expect(await verifyGlChain(h.db)).toMatchObject({ status: expect.not.stringMatching(/broken/) });
};
const detail = (res: { json(): unknown }) => (res.json() as { detail: unknown }).detail;

describe('access and body', () => {
  it('no session → 401; a cashier → 403; an unknown id → 404; nothing written', async () => {
    const o = await addOrder(h.db);
    const before = await voidRows();
    expect([(await voidReq(o.id, undefined, null)).statusCode]).toEqual([401]);
    const forbidden = await voidReq(o.id, { reason: 'x' }, cashier);
    expect([forbidden.statusCode, detail(forbidden)]).toEqual([403, 'Admin access required']);
    const miss = await voidReq('nope');
    expect([miss.statusCode, detail(miss)]).toEqual([404, 'Order not found']);
    expect(await voidRows()).toBe(before);
    expect((await orderRow(o.id)).status).toBe('COMPLETED');
  });

  it('a missing reason → 422 missing; "" is accepted; a NUL → 422; a 101-character id → 414', async () => {
    const o = await addOrder(h.db);
    const missing = await voidReq(o.id, {});
    expect(missing.statusCode).toBe(422);
    expect((detail(missing) as Array<{ type: string; loc: unknown[] }>)[0]).toMatchObject({ type: 'missing', loc: ['body', 'reason'] });
    expect((await voidReq(o.id, { reason: 'a\u0000b' })).statusCode).toBe(422);
    expect((await orderRow(o.id)).status).toBe('COMPLETED');
    const empty = await voidReq(o.id, { reason: '' });
    expect([empty.statusCode, empty.json().status, empty.json().void_reason]).toEqual([200, 'VOIDED', '']);
    expect((await voidReq('x'.repeat(101))).statusCode).toBe(414);
  });
});

describe('what a void puts back', () => {
  it('a product, a coin and a bar: stock back, SOLD → AVAILABLE, the ledger rows exact, no unit drift moved', async () => {
    const [p, c, b] = [await piece({ onHandQty: 1 }), await coin(5), await bar(3)];
    const drifts = await unitDrifts(h.db);
    const res = await sell([prodLine(p.id), coinLine(c.id, 2), ounceLine(b.id)]);
    expect(res.statusCode).toBe(201);
    const o = res.json();
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
    const sales = (await ledgerRows(h.db)).length;
    const v = await voidReq(o.id, { reason: 'changed mind' });
    expect([v.statusCode, v.json().status, v.json().void_reason]).toEqual([200, 'VOIDED', 'changed mind']);
    expect([v.json().voided_by, (await orderRow(o.id)).voidedBy]).toEqual([o.cashier_id, o.cashier_id]); // the admin made the sale and the void
    expect(v.json().voided_at).toMatch(/Z$/);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    expect((await coinRow(c.id)).onHandQty).toBe(5);
    expect((await h.db.select().from(ounceTypes).where(eq(ounceTypes.id, b.id)))[0]!.onHandQty).toBe(3);
    const ids = { voided_order_id: o.id, voided_order_number: o.order_number };
    expect((await ledgerRows(h.db)).slice(sales).map((r) => [r.eventType, r.refType, r.refId, r.payload])).toEqual([
      [INVENTORY_EVENT.ORDER_VOID, 'order', o.id, { order_number: o.order_number, reason: 'changed mind', items_reversed: 3 }],
      [INVENTORY_EVENT.ORDER_VOID, 'product', p.id, { product_code: p.code, reversal_of: 'SALE_PRODUCT', quantity_returned: 1, qty_after: 1, status_after: 'AVAILABLE', ...ids }],
      [INVENTORY_EVENT.ORDER_VOID, 'coin_type', c.id, { code: c.code, reversal_of: 'SALE_COIN', quantity_returned: 2, qty_after: 5, ...ids }],
      [INVENTORY_EVENT.ORDER_VOID, 'ounce_type', b.id, { code: b.code, reversal_of: 'SALE_OUNCE', quantity_returned: 1, qty_after: 3, ...ids }],
    ]);
    expect(await unitDrifts(h.db)).toEqual(drifts);
    await chainsIntact();
  });

  it('a void restores quantity − refunded_qty (carry c)', async () => {
    const c = await coin(5);
    const o = await addOrder(h.db);
    await addOrderLine(h.db, o.id, { itemKind: 'COIN', coinTypeId: c.id, quantity: 3, refundedQty: 1, lineNo: 1 });
    const drifts = await unitDrifts(h.db);
    const res = await voidReq(o.id);
    expect(res.statusCode).toBe(200);
    expect((await coinRow(c.id)).onHandQty).toBe(7);
    const rows = (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_VOID)).filter((r) => r.refId === c.id);
    expect(rows.map((r) => r.payload)).toMatchObject([{ quantity_returned: 2, qty_after: 7 }]);
    expect((await unitDrifts(h.db)).map((d) => [d.id, d.drift])).toEqual(drifts.map((d) => [d.id, d.drift])); // under `quantity` the count is 8 and the drift moves by 1
  });

  it('one coin row on two lines (2 and 3): the running count reads 2 then 5, the stock ends at 5, no unit drift moved', async () => {
    const c = await coin(5);
    const drifts = await unitDrifts(h.db);
    const sale = await sell([coinLine(c.id, 2), coinLine(c.id, 3)]);
    expect([sale.statusCode, (await coinRow(c.id)).onHandQty]).toEqual([201, 0]);
    expect((await voidReq(sale.json().id)).statusCode).toBe(200);
    expect((await coinRow(c.id)).onHandQty).toBe(5);
    const rows = (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_VOID)).filter((r) => r.refId === c.id);
    expect(rows.map((r) => r.payload)).toMatchObject([
      { quantity_returned: 2, qty_after: 2 },
      { quantity_returned: 3, qty_after: 5 },
    ]);
    expect((await unitDrifts(h.db)).map((d) => [d.id, d.drift])).toEqual(drifts.map((d) => [d.id, d.drift]));
    await chainsIntact();
  });

  it('a line with no stock row to return to writes no line row; the umbrella counts 0', async () => {
    const o = await addOrder(h.db);
    await addOrderLine(h.db, o.id, { lineNo: 1 });
    const before = await voidRows();
    expect((await voidReq(o.id)).statusCode).toBe(200);
    expect(await voidRows()).toBe(before + 1);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.ORDER_VOID)).at(-1)!.payload).toMatchObject({ items_reversed: 0 });
  });

  it('a line puts back only the row its own kind names, whatever other ids it carries (imported rows)', async () => {
    const [p, c, b, other] = [await piece({ onHandQty: 5 }), await coin(5), await bar(5), await bar(5)];
    const o = await addOrder(h.db);
    await addOrderLine(h.db, o.id, { lineNo: 1, itemKind: 'COIN', coinTypeId: c.id, productId: p.id });
    await addOrderLine(h.db, o.id, { lineNo: 2, itemKind: 'OUNCE', ounceTypeId: b.id, coinTypeId: c.id });
    await addOrderLine(h.db, o.id, { lineNo: 3, itemKind: 'PRODUCT', ounceTypeId: other.id });
    expect((await voidReq(o.id)).statusCode).toBe(200);
    expect((await productRow(p.id)).onHandQty).toBe(5);
    expect((await coinRow(c.id)).onHandQty).toBe(6);
    const bars = async (id: string) => (await h.db.select().from(ounceTypes).where(eq(ounceTypes.id, id)))[0]!.onHandQty;
    expect([await bars(b.id), await bars(other.id)]).toEqual([6, 5]);
  });

  it('a cash void of a product locks the product row only: no read of the coin or bar tables, no invoice lookup', async () => {
    const p = await piece({ onHandQty: 1 });
    const o = (await sell([prodLine(p.id)])).json();
    const { texts } = await countQueries(() => voidReq(o.id));
    expect(texts.filter((t) => /(from|update) "(coin_types|ounce_types|ar_invoices)"/.test(t))).toEqual([]);
    expect(texts.filter((t) => t.includes('from "products"') && t.includes('for no key update'))).toHaveLength(1);
  });

  it('open point 2: sell 1 of 2, melt the other → MELTED at 0; the void puts it back, AVAILABLE, with a line row', async () => {
    const p = await piece({ onHandQty: 2, costBasisUsd: '120.00' });
    const o = (await sell([prodLine(p.id)])).json();
    const melt = await h.app.inject({ method: 'POST', url: '/api/melts', headers: { cookie: admin }, payload: { product_id: p.id } });
    expect(melt.statusCode).toBe(201);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'MELTED' });
    expect((await voidReq(o.id)).statusCode).toBe(200);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 1, status: 'AVAILABLE' });
    const line = (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_VOID)).find((r) => r.refId === p.id);
    expect(line!.payload).toMatchObject({ qty_after: 1, status_after: 'AVAILABLE' });
  });

  it('R10: a product made INACTIVE after the sale goes back on the count and reads AVAILABLE, with a line row', async () => {
    const p = await piece({ onHandQty: 2 });
    const o = (await sell([prodLine(p.id)])).json();
    await h.db.update(products).set({ status: 'INACTIVE' }).where(eq(products.id, p.id));
    expect((await voidReq(o.id)).statusCode).toBe(200);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 2, status: 'AVAILABLE' });
    expect((await ledgerRows(h.db, INVENTORY_EVENT.ORDER_VOID)).filter((r) => r.refId === p.id)).toHaveLength(1);
  });
});

describe('refusals', () => {
  it.each(['PARTIALLY_REFUNDED', 'REFUNDED'] as const)('%s → 400, nothing written', async (status) => {
    const c = await coin(5);
    const o = await addOrder(h.db, { status });
    await addOrderLine(h.db, o.id, { itemKind: 'COIN', coinTypeId: c.id, quantity: 2, lineNo: 1 });
    const before = await voidRows();
    const res = await voidReq(o.id);
    expect([res.statusCode, detail(res)]).toEqual([400, 'Cannot void a refunded or partially-refunded order; refund the remaining items instead']);
    expect(await voidRows()).toBe(before);
    expect([(await coinRow(c.id)).onHandQty, (await orderRow(o.id)).status]).toEqual([5, status]);
  });

  it('a second void → 400 Order already voided; one restore, one umbrella row', async () => {
    const c = await coin(5);
    const o = (await sell([coinLine(c.id, 2)])).json();
    expect((await voidReq(o.id)).statusCode).toBe(200);
    const before = await voidRows();
    const again = await voidReq(o.id);
    expect([again.statusCode, detail(again)]).toEqual([400, 'Order already voided']);
    expect(await voidRows()).toBe(before);
    expect((await coinRow(c.id)).onHandQty).toBe(5);
  });
});

describe('locks and races', () => {
  it('the check is made on the locked row, not a stale copy: a status changed while the void waited is judged', async () => {
    const c = await coin(5);
    for (const [status, text] of [
      ['REFUNDED', 'Cannot void a refunded or partially-refunded order; refund the remaining items instead'],
      ['VOIDED', 'Order already voided'],
    ] as const) {
      const o = (await sell([coinLine(c.id)])).json();
      const hold = await holdRowLock(h.url, 'orders', o.id, async (cn) => {
        await cn.query('UPDATE orders SET status = $1 WHERE id = $2', [status, o.id]);
      });
      let res: ReturnType<typeof voidReq> | undefined;
      try {
        res = voidReq(o.id);
        await waitForLockWaiters(h.url, 1, 'orders');
      } finally {
        await hold.release();
      }
      const out = await res!;
      expect([out.statusCode, detail(out)]).toEqual([400, text]);
      expect((await orderRow(o.id)).status).toBe(status);
    }
    expect((await coinRow(c.id)).onHandQty).toBe(3);
  });

  it('a void paused at the inventory head holds its order FOR NO KEY UPDATE: an invoice for it inserts meanwhile', async () => {
    const c = await coin(5);
    const o = (await sell([coinLine(c.id)])).json();
    const customer = await addCustomer(h.db);
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: ReturnType<typeof voidReq> | undefined;
    try {
      res = voidReq(o.id);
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

  it('two voids at once → one 200, one 400; stock back once, one umbrella row, one reversal (auto-posting on)', async () => {
    await h.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
    const c = await coin(5);
    const o = (await sell([coinLine(c.id, 2)])).json();
    const before = await voidRows();
    const res = await race(h, 'orders', o.id, () => [voidReq(o.id), voidReq(o.id)]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect(detail(res.find((r) => r.statusCode === 400)!)).toBe('Order already voided');
    expect((await coinRow(c.id)).onHandQty).toBe(5);
    expect(await voidRows()).toBe(before + 2); // the umbrella and one coin line
    const entries = await h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.memo, `Void ${o.order_number}`)));
    expect(entries).toHaveLength(1);
    await chainsIntact();
  });

  it('a void and a checkout of the same coin both complete with the serial count, no deadlock', async () => {
    const c = await coin(5);
    const o = (await sell([coinLine(c.id, 2)])).json();
    const res = await race(h, 'coin_types', c.id, () => [voidReq(o.id), sell([coinLine(c.id)])]);
    expect(res.map((r) => r.statusCode)).toEqual([200, 201]);
    expect((await coinRow(c.id)).onHandQty).toBe(4);
    await chainsIntact();
  });
});
