import { and, eq, like, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { newId } from '../../../src/core/ids.js';
import { reverseEntry } from '../../../src/core/gl.js';
import { postSale } from '../../../src/core/gl-postings.js';
import { Dec } from '../../../src/core/money.js';
import { coinTypes, glAccounts, glJournalEntries, glJournalLines, goldRateHistory, goldRateOverrides, orderItems, orders, settings } from '../../../src/db/schema.js';
import { adminCookie, ledgerRows, type Harness } from '../../helpers/app.js';
import { addUnitType } from '../../helpers/catalog.js';
import { addOrder, addOrderLine } from '../../helpers/stock.js';
import { accountingHarness, glState } from '../../helpers/gl.js';
import { sellAndPay } from '../../helpers/orders.js';

let h: Harness;
let cookie: string;
beforeAll(async () => {
  h = await accountingHarness();
  cookie = await adminCookie(h.app);
}, 30_000);
afterAll(() => h.close());

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
beforeEach(async () => {
  await h.db.update(settings).set({ vatPercent: '11', lbpExchangeRate: '89500', maxDiscountPercent: '10' }).where(eq(settings.id, 'singleton'));
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
  h.app.goldRates.invalidate();
});

// at rate 100.00 this coin is 4.000 g × 100 + 100 = 500.00; K22 cost 100 × 4 × 0.917 = 366.80 each
// at rate 100.00 the K22 coin is 4.000 g × (91.70 + 8.30 markup) + 100 = 500.00
const coin = () =>
  addUnitType(h.db, 'COIN', { weightGrams: '4.000', markupPerGram: '8.3000', marginMode: 'USD', marginValue: '100.00', onHandQty: 10 });
const sell = (coinId: string, over: Record<string, unknown> = {}) =>
  sellAndPay(h.app, cookie, { items: [{ item_kind: 'COIN', coin_type_id: coinId, quantity: 2 }], payment_method: 'CASH', discount_percent: 10, ...over });
const entriesOf = (orderId: string) => h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'ORDER'), eq(glJournalEntries.sourceId, orderId)));
const linesOf = async (entryId: string) =>
  (await h.db.select({ l: glJournalLines, key: glAccounts.systemKey }).from(glJournalLines).innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId)).where(eq(glJournalLines.entryId, entryId)).orderBy(glJournalLines.lineNo))
    .map(({ l, key }) => ({ key, debit: l.baseDebit, credit: l.baseCredit }));

describe('checkout posting', () => {
  it('flag off → no entry', async () => {
    await flag(false);
    const c = await coin();
    const res = await sell(c.id);
    expect(res.statusCode).toBe(201);
    expect(await entriesOf(res.json().id)).toEqual([]);
  });

  it('flag on → one ORDER entry, memo Sale <number>, dated the Beirut day of paid_at, balanced, lines as Python posts them', async () => {
    await flag(true);
    const c = await coin();
    const res = await sell(c.id);
    expect(res.statusCode).toBe(201);
    const o = res.json();
    const [row] = await h.db.select().from(orders).where(eq(orders.id, o.id));
    const entries = await entriesOf(o.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ memo: `Sale ${o.order_number}`, entryDate: beirutDate(row!.paidAt!), sourceType: 'ORDER', sourceId: o.id });
    const lines = await linesOf(entries[0]!.id);
    expect(lines).toEqual([
      { key: 'CASH', debit: '1010.00', credit: '0.00' },
      { key: 'SALES_REVENUE', debit: '0.00', credit: '1000.00' },
      { key: 'VAT_PAYABLE', debit: '0.00', credit: '110.00' },
      { key: 'SALES_DISCOUNTS', debit: '100.00', credit: '0.00' },
      { key: 'METAL_COGS', debit: '733.60', credit: '0.00' },
      { key: 'METAL_INVENTORY', debit: '0.00', credit: '733.60' },
    ]);
    const sum = (f: 'debit' | 'credit') => lines.reduce((s, l) => s.plus(l[f]), new Dec(0)).toFixed(2);
    expect([sum('debit'), sum('credit')]).toEqual(['1843.60', '1843.60']);
    const rows = await ledgerRows(h.db);
    expect(rows.at(-1)).toMatchObject({ eventType: 'GL_ENTRY_POSTED' });
    expect(rows.at(-2)).toMatchObject({ eventType: 'ORDER_PAID', refId: o.id });
    expect(rows.at(-3)).toMatchObject({ eventType: 'SALE_COIN', refId: c.id });
  });

  it('a card sale debits card clearing, not cash', async () => {
    await flag(true);
    const c = await coin();
    const res = await sell(c.id, { payment_method: 'CARD' });
    const [entry] = await entriesOf(res.json().id);
    const lines = await linesOf(entry!.id);
    expect(lines[0]).toEqual({ key: 'CREDIT_CARD_CLEARING', debit: '1010.00', credit: '0.00' });
    expect(lines.some((l) => l.key === 'CASH')).toBe(false);
  });

  it('a missing GL account → Phase 6 422 at payment, the payment rolled back: the order stays PENDING, no entry, no ledger row', async () => {
    await flag(true);
    const c = await coin();
    const [acct] = await h.db.select().from(glAccounts).where(eq(glAccounts.systemKey, 'SALES_REVENUE'));
    const created = await h.app.inject({ method: 'POST', url: '/api/orders', headers: { cookie }, payload: { items: [{ item_kind: 'COIN', coin_type_id: c.id, quantity: 2 }] } });
    expect(created.statusCode).toBe(201);
    const before = await glState(h.db); // holds the ledger count and the counters

    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, acct!.id));
    try {
      const res = await h.app.inject({ method: 'POST', url: `/api/orders/${created.json().id}/pay`, headers: { cookie }, payload: { payment_method: 'CASH' } });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: 'GL system account SALES_REVENUE not seeded' }]);
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'SALES_REVENUE' }).where(eq(glAccounts.id, acct!.id));
    }
    expect(await glState(h.db)).toEqual(before);
    const [row] = await h.db.select().from(orders).where(eq(orders.id, created.json().id));
    expect(row).toMatchObject({ status: 'PENDING', paymentMethod: null, paidAt: null, paidBy: null });
    expect((await h.db.select().from(coinTypes).where(eq(coinTypes.id, c.id)))[0]!.onHandQty).toBe(8); // taken when the order was created
  });
});

describe('void posting', () => {
  const voidIt = (id: string) => h.app.inject({ method: 'POST', url: `/api/orders/${id}/void`, headers: { cookie }, payload: { reason: 'wrong size' } });
  const reversalsOf = (saleEntryId: string) => h.db.select().from(glJournalEntries).where(eq(glJournalEntries.reversesEntryId, saleEntryId));

  it('flag on → one reversal, memo Void <number>, dated the Beirut day of voided_at, lines swapped', async () => {
    await flag(true);
    const c = await coin();
    const o = (await sell(c.id)).json();
    const [sale] = await entriesOf(o.id);
    await h.db.update(orders).set({ createdAt: sql`created_at - interval '2 days'` }).where(eq(orders.id, o.id)); // the sale day must differ from the void day
    const res = await voidIt(o.id);
    expect(res.statusCode).toBe(200);
    const [row] = await h.db.select().from(orders).where(eq(orders.id, o.id));
    const reversals = await reversalsOf(sale!.id);
    expect(reversals).toHaveLength(1);
    expect(reversals[0]).toMatchObject({ memo: `Void ${o.order_number}`, entryDate: beirutDate(row!.voidedAt!) });
    expect(reversals[0]!.entryDate).not.toBe(beirutDate(row!.createdAt));
    const [was, now] = [await linesOf(sale!.id), await linesOf(reversals[0]!.id)];
    expect(now).toEqual(was.map((l) => ({ key: l.key, debit: l.credit, credit: l.debit })));
  });

  it('the sale entry was already reversed by hand → 200, stock back, no new entry', async () => {
    await flag(true);
    const c = await coin();
    const o = (await sell(c.id)).json();
    const [sale] = await entriesOf(o.id);
    const actorId = (await h.db.select().from(orders).where(eq(orders.id, o.id)))[0]!.cashierId;
    await h.db.transaction((tx) => reverseEntry(tx, { originalId: sale!.id, actorId, entryDate: beirutDate(new Date().toISOString()), openPeriod: true }));
    const before = await glState(h.db);
    const res = await voidIt(o.id);
    expect(res.statusCode).toBe(200);
    expect((await reversalsOf(sale!.id)).length).toBe(1);
    expect((await glState(h.db)).entries).toBe(before.entries);
    expect((await h.db.select().from(coinTypes).where(eq(coinTypes.id, c.id)))[0]!.onHandQty).toBe(10);
  });

  it('flag off at void time with a posted sale → 200 and no reversal (accountant-revisit parity, pinned)', async () => {
    await flag(true);
    const c = await coin();
    const o = (await sell(c.id)).json();
    const [sale] = await entriesOf(o.id);
    await flag(false);
    expect((await voidIt(o.id)).statusCode).toBe(200);
    expect(await reversalsOf(sale!.id)).toEqual([]);
  });

  it('a sale never posted (flag off at sale time), flag on at void time → no entry at all', async () => {
    await flag(false);
    const c = await coin();
    const o = (await sell(c.id)).json();
    await flag(true);
    const before = await glState(h.db);
    expect((await voidIt(o.id)).statusCode).toBe(200);
    expect((await glState(h.db)).entries).toBe(before.entries);
  });
});

describe('item refund posting', () => {
  type Placed = { id: string; order_number: string; items: Array<{ id: string }> };
  const refund = (o: Placed, body: Record<string, unknown> = {}) =>
    h.app.inject({ method: 'POST', url: `/api/orders/${o.id}/items/${o.items[0]!.id}/refund`, headers: { cookie }, payload: body });
  const refundsOf = (itemId: string) =>
    h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'ORDER_REFUND'), like(glJournalEntries.sourceId, `${itemId}:%`))).orderBy(glJournalEntries.sourceId);
  const byKey = async (entryId: string) => new Map((await linesOf(entryId)).map((l) => [l.key, l]));
  /** Per account, debits minus credits over all the entries given. */
  const net = async (ids: string[]) => {
    const sums = new Map<string, Dec>();
    for (const id of ids) for (const l of await linesOf(id)) sums.set(l.key!, (sums.get(l.key!) ?? new Dec(0)).plus(l.debit).minus(l.credit));
    return Object.fromEntries([...sums].map(([k, v]) => [k, v.toFixed(2)]));
  };
  const sold = async (over: Record<string, unknown> = {}) => (await sell((await coin()).id, over)).json() as Placed;

  it('the 1010.00 sale refunded as 1 + 1 → two ORDER_REFUND entries ({item}:1, {item}:2), each 505.00 cash out; with the sale every account nets to zero', async () => {
    await flag(true);
    const o = await sold();
    const [sale] = await entriesOf(o.id);
    expect((await refund(o, { quantity: 1 })).statusCode).toBe(200);
    expect((await refund(o, { quantity: 1 })).statusCode).toBe(200);
    const entries = await refundsOf(o.items[0]!.id);
    expect(entries.map((e) => [e.sourceId, e.memo])).toEqual([[`${o.items[0]!.id}:1`, `Refund ${o.order_number} line`], [`${o.items[0]!.id}:2`, `Refund ${o.order_number} line`]]);
    for (const e of entries) {
      const l = await byKey(e.id);
      expect([l.get('CASH')!.credit, l.get('SALES_DISCOUNTS')!.credit, l.get('VAT_PAYABLE')!.debit, l.get('SALES_REVENUE')!.debit]).toEqual(['505.00', '50.00', '55.00', '500.00']);
    }
    expect(Object.values(await net([sale!.id, ...entries.map((e) => e.id)])).every((v) => v === '0.00')).toBe(true);
  });

  it('the same line refunded whole at once → cash 1010.00 (Python: 1110.00)', async () => {
    await flag(true);
    const o = await sold();
    expect((await refund(o)).statusCode).toBe(200);
    const [only] = await refundsOf(o.items[0]!.id);
    expect(only!.sourceId).toBe(`${o.items[0]!.id}:2`);
    expect((await byKey(only!.id)).get('CASH')).toEqual({ key: 'CASH', debit: '0.00', credit: '1010.00' });
  });

  it('three lines of 333.33 at 11%: the three refunds hand back exactly the sale\'s cash', async () => {
    await flag(true);
    const o = await addOrder(h.db, { subtotal: '999.99', vatPercent: '11.00', vatAmount: '110.00', totalUsd: '1109.99', totalLbp: '99344.00', lbpExchangeRate: '89500.00' });
    const lines = [];
    for (const lineNo of [1, 2, 3]) lines.push(await addOrderLine(h.db, o.id, { lineNo, finalPrice: '333.33', costBasisUsd: '100.00', karat: 'K22', weightGrams: '1.000' }));
    const items = lines.map((l) => ({ karat: l.karat, weightGrams: l.weightGrams, quantity: 1, makingCharge: '0.00', costBasisUsd: '100.00', stoneCostAtSale: null }));
    await h.db.transaction((tx) =>
      postSale(tx, { id: o.id, orderNumber: o.orderNumber, createdAt: o.createdAt, paymentMethod: 'CASH', subtotal: o.subtotal, discountAmount: '0.00', vatAmount: o.vatAmount, totalUsd: o.totalUsd, items }, o.cashierId),
    );
    await flag(true);
    const [sale] = await entriesOf(o.id);
    expect((await byKey(sale!.id)).get('CASH')!.debit).toBe('1109.99');
    const cash: string[] = [];
    for (const l of lines) {
      expect((await refund({ id: o.id, order_number: o.orderNumber, items: [l] })).statusCode).toBe(200);
      cash.push((await byKey((await refundsOf(l.id))[0]!.id)).get('CASH')!.credit);
    }
    expect(cash).toEqual(['370.00', '369.99', '370.00']);
    expect(cash.reduce((a, b) => a.plus(b), new Dec(0)).toFixed(2)).toBe('1109.99');
  });

  it('a card sale refunds through card clearing; a mixed sale through cash', async () => {
    await flag(true);
    const card = await sold({ payment_method: 'CARD' });
    await refund(card, { quantity: 1 });
    const cl = await byKey((await refundsOf(card.items[0]!.id))[0]!.id);
    expect([cl.get('CREDIT_CARD_CLEARING')!.credit, cl.has('CASH')]).toEqual(['505.00', false]);
    const mixed = await sold({ payment_method: 'MIXED' });
    await refund(mixed, { quantity: 1 });
    const ml = await byKey((await refundsOf(mixed.items[0]!.id))[0]!.id);
    expect([ml.get('CASH')!.credit, ml.has('CREDIT_CARD_CLEARING')]).toEqual(['505.00', false]);
  });

  it('a NULL cost_basis_usd falls back to the whole line\'s cost at today\'s unit cost; the slices add up to it', async () => {
    await flag(true);
    const o = await sold();
    await h.db.update(orderItems).set({ costBasisUsd: null, goldRateAtSale: '200.00' }).where(eq(orderItems.id, o.items[0]!.id)); // 200 × 4 g × 0.917 × 2 = 1467.20
    await refund(o, { quantity: 1 });
    await refund(o, { quantity: 1 });
    const entries = await refundsOf(o.items[0]!.id);
    const cogs = (await Promise.all(entries.map(async (e) => (await byKey(e.id)).get('METAL_COGS')!.credit))).reduce((a, b) => a.plus(b), new Dec(0));
    expect(cogs.toFixed(2)).toBe('1467.20');
    expect((await byKey(entries[0]!.id)).get('METAL_INVENTORY')!.debit).toBe('733.60');
  });

  it('a sale never posted (flag off at sale time), flag on at refund time → the refund works and writes no entry', async () => {
    await flag(false);
    const o = await sold();
    await flag(true);
    const before = await glState(h.db);
    expect((await refund(o)).statusCode).toBe(200);
    expect((await glState(h.db)).entries).toBe(before.entries);
    expect(await refundsOf(o.items[0]!.id)).toEqual([]);
  });

  it('the entry is dated the Beirut day of refunded_at', async () => {
    await flag(true);
    const o = await sold();
    await h.db.update(orders).set({ createdAt: sql`created_at - interval '2 days'` }).where(eq(orders.id, o.id)); // the sale day must differ from the refund day
    await refund(o, { quantity: 1 });
    const [line] = await h.db.select().from(orderItems).where(eq(orderItems.id, o.items[0]!.id));
    const [row] = await h.db.select().from(orders).where(eq(orders.id, o.id));
    const [entry] = await refundsOf(o.items[0]!.id);
    expect(entry!.entryDate).toBe(beirutDate(line!.refundedAt!));
    expect(entry!.entryDate).not.toBe(beirutDate(row!.createdAt));
  });

  it('R37: an item refund then a void → 400, the books hold the sale entry and the refund entry only', async () => {
    await flag(true);
    const o = await sold();
    const [sale] = await entriesOf(o.id);
    await refund(o, { quantity: 1 });
    const res = await h.app.inject({ method: 'POST', url: `/api/orders/${o.id}/void`, headers: { cookie }, payload: { reason: 'x' } });
    expect(res.statusCode).toBe(400);
    expect((await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.reversesEntryId, sale!.id)))).toEqual([]);
    expect((await refundsOf(o.items[0]!.id)).length).toBe(1);
    expect((await h.db.select().from(glJournalEntries).where(like(glJournalEntries.memo, `%${o.order_number}%`))).length).toBe(2);
  });
});
