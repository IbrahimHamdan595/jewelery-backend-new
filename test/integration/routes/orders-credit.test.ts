import { and, count, eq, inArray, like, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyArControl } from '../../../src/core/ar.js';
import { beirutDate } from '../../../src/core/daterange.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { Dec } from '../../../src/core/money.js';
import { arInvoiceLines, arInvoices, arReceipts, coinTypes, glAccounts, glEntrySequence, glJournalEntries, glJournalLines, goldRateHistory, goldRateOverrides, orderItems, orders, products, settings } from '../../../src/db/schema.js';
import { adminCookie, childInsert, heldNoKeyUpdate, holdRowLock, ledgerRows, queued, race, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addArReceipt, addCustomer } from '../../helpers/ar.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { accountingHarness, glState } from '../../helpers/gl.js';
import { addOrder, addOrderLine } from '../../helpers/stock.js';
import { postOrder, sellAndPay } from '../../helpers/orders.js';

let h: Harness;
let admin: string;
beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
}, 30_000);
afterAll(() => h.close());

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
beforeEach(async () => {
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
  h.app.goldRates.invalidate();
  // auto-posting on: every invoice in this file has its AR entry, so the AR control check ties between tests
  await h.db.update(settings).set({ vatPercent: '11', lbpExchangeRate: '89500', maxDiscountPercent: '10', markupK18: '0', accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
});

const send = (url: string, payload: object) => h.app.inject({ method: 'POST', url, headers: { cookie: admin }, payload });
const sell = (items: unknown[], over: Record<string, unknown> = {}) => sellAndPay(h.app, admin, { items, payment_method: 'CREDIT', ...over });
const sellTo = (customerId: string, items: unknown[], over: Record<string, unknown> = {}) => sell(items, { customer_id: customerId, ...over });
const voidReq = (id: string) => send(`/api/orders/${id}/void`, { reason: 'returned' });
/** A PENDING order (stock taken, nothing posted), for the credit checks that now run when it is paid. */
const pending = async (items: unknown[]): Promise<string> => {
  const r = await postOrder(h.app, admin, { items });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
};
const payCredit = (id: string, customerId?: string | null) => send(`/api/orders/${id}/pay`, { payment_method: 'CREDIT', ...(customerId === undefined ? {} : { customer_id: customerId }) });
const today = () => beirutDate(new Date());
const pay = (customerId: string, invoiceId: string) =>
  send('/api/accounting/ar/receipts', { customer_id: customerId, receipt_date: today(), amount: '100.00', allocations: [{ invoice_id: invoiceId, amount: '100.00' }] });
const detail = (res: { json(): unknown }) => (res.json() as { detail: unknown }).detail;

// at rate 100.00: the K22 coin is 4.000 g × (91.70 + 8.30 markup) + 100 = 500.00 (555.00 with 11% VAT); the K18 10.000 g piece 100 × 0.750 × 10 = 750.00 (832.50)
const coin = (onHandQty = 10) => addUnitType(h.db, 'COIN', { weightGrams: '4.000', markupPerGram: '8.3000', marginMode: 'USD', marginValue: '100.00', onHandQty });
const piece = () => addProduct(h.db, { weightGrams: '10.000', onHandQty: 5 });
const coinLine = (id: string, quantity = 1) => ({ item_kind: 'COIN', coin_type_id: id, quantity });
const prodLine = (id: string, quantity = 1) => ({ item_kind: 'PRODUCT', product_id: id, quantity });

const invoiceFor = async (orderId: string) => (await h.db.select().from(arInvoices).where(eq(arInvoices.orderId, orderId)))[0];
const orderRow = async (id: string) => (await h.db.select().from(orders).where(eq(orders.id, id)))[0]!;
const coinQty = async (id: string) => (await h.db.select().from(coinTypes).where(eq(coinTypes.id, id)))[0]!.onHandQty;
const pieceQty = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!.onHandQty;
const plus = (a: string, b: string) => new Dec(a).plus(b).toFixed(2);
const chainsIntact = async () => {
  expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  expect(await verifyGlChain(h.db)).toMatchObject({ status: expect.not.stringMatching(/broken/), head_matches: true });
};

/** AR numbers restart at 001 for the test that asserts them: older invoices are renamed out of the way and the AR counters dropped. */
async function freshArCounter() {
  await h.db.update(arInvoices).set({ invoiceNo: sql`'old-' || ${arInvoices.id}` });
  await h.db.delete(glEntrySequence).where(like(glEntrySequence.dayKey, 'AR%'));
}

/** A credit sale of one coin (555.00) to a new customer without a limit. */
async function creditSale() {
  const customer = await addCustomer(h.db);
  const c = await coin(5);
  const res = await sellTo(customer.id, [coinLine(c.id)]);
  expect(res.statusCode).toBe(201);
  const o = res.json() as { id: string; order_number: string };
  return { customer, c, o, inv: (await invoiceFor(o.id))! };
}

/** Everything a refused credit checkout must leave alone; glState holds the counters, so a burned ORD or AR number shows. */
async function books() {
  const n = async (t: typeof orders | typeof orderItems | typeof arInvoices | typeof arInvoiceLines) => (await h.db.select({ n: count() }).from(t))[0]!.n;
  const stock = [...(await h.db.select().from(products)), ...(await h.db.select().from(coinTypes))].map((r) => [r.id, r.onHandQty, r.updatedAt]);
  return { orders: await n(orders), lines: await n(orderItems), invoices: await n(arInvoices), invoiceLines: await n(arInvoiceLines), stock, gl: await glState(h.db) };
}
const refused = async (req: () => ReturnType<typeof send>, status: number, want: string) => {
  const before = await books();
  const res = await req();
  expect([res.statusCode, detail(res)]).toEqual([status, want]);
  expect(await books()).toEqual(before);
};

describe('credit checkout', () => {
  it('test_credit_order_creates_invoice_and_ar: an OPEN invoice AR-{day}-001, lines in cart order at their unit prices, the memo; the sale debits AR and the invoice links its entry', async () => {
    await freshArCounter();
    const customer = await addCustomer(h.db, { creditLimit: '5000.00' });
    const [c, p] = [await coin(), await piece()];
    // the coin first: cart order is not the names' order (Product < Unit)
    const res = await sellTo(customer.id, [coinLine(c.id, 2), prodLine(p.id)], { discount_percent: 10 });
    expect(res.statusCode).toBe(201);
    const o = res.json();
    expect(o).toMatchObject({ payment_method: 'CREDIT', subtotal: '1750.00', vat_amount: '192.50', discount_amount: '175.00', total_usd: '1767.50' });
    const row = await orderRow(o.id);
    const day = beirutDate(row.createdAt);
    const [entry] = await h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'ORDER'), eq(glJournalEntries.sourceId, o.id)));
    const inv = (await invoiceFor(o.id))!;
    expect(inv).toMatchObject({
      invoiceNo: `AR-${day.replaceAll('-', '')}-001`, invoiceDate: day, customerId: customer.id, orderId: o.id, currency: 'USD', fxRate: '1.000000',
      subtotal: '1750.00', vatAmount: '192.50', total: '1767.50', amountPaid: '0.00', status: 'OPEN', glEntryId: entry!.id, memo: `Credit sale ${o.order_number}`,
    });
    expect(row.customerId).toBe(customer.id);
    // ar_invoice_lines has no position column: one INSERT writes them in heap order
    const { rows: lines } = await h.db.execute(sql`SELECT description, quantity, unit_price, line_total FROM ar_invoice_lines WHERE invoice_id = ${inv.id} ORDER BY ctid`);
    expect(lines).toEqual([
      { description: c.nameEn, quantity: 2, unit_price: '500.00', line_total: '1000.00' },
      { description: p.nameEn, quantity: 1, unit_price: '750.00', line_total: '750.00' },
    ]);
    const ar = await h.db
      .select({ debit: glJournalLines.baseDebit, credit: glJournalLines.baseCredit })
      .from(glJournalLines)
      .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
      .where(and(eq(glJournalLines.entryId, entry!.id), eq(glAccounts.systemKey, 'AR')));
    expect(ar).toEqual([{ debit: '1767.50', credit: '0.00' }]);
  });

  it('test_credit_order_creates_invoice_and_ar, auto-posting off: the invoice has no entry (gl_entry_id null)', async () => {
    await flag(false);
    const customer = await addCustomer(h.db);
    const c = await coin();
    const res = await sellTo(customer.id, [coinLine(c.id)]);
    expect(res.statusCode).toBe(201);
    expect(await invoiceFor(res.json().id)).toMatchObject({ status: 'OPEN', total: '555.00', glEntryId: null });
    // back to a tied AR: the unposted invoice is voided, with nothing to reverse
    expect((await voidReq(res.json().id)).statusCode).toBe(200);
    expect(await invoiceFor(res.json().id)).toMatchObject({ status: 'VOID' });
  });
});

describe('the name on the order follows whoever pays', () => {
  const paidEvent = async (id: string) => (await ledgerRows(h.db, INVENTORY_EVENT.ORDER_PAID)).find((r) => r.refId === id)!.payload as Record<string, unknown>;
  const receiptName = async (id: string) =>
    (await h.app.inject({ method: 'GET', url: `/api/orders/${id}/receipt`, headers: { cookie: admin } })).json().party.name as string | null;
  const create = async (over: Record<string, unknown>): Promise<string> => {
    const res = await postOrder(h.app, admin, { items: [coinLine((await coin()).id)], ...over });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ id: string }>().id;
  };

  it("Rana's order paid on Boutros's credit: the order, the receipt and the invoice are Boutros's; the history keeps Rana", async () => {
    const [rana, boutros] = [await addCustomer(h.db, { name: 'Rana' }), await addCustomer(h.db, { name: 'Boutros' })];
    const id = await create({ customer_id: rana.id });
    expect((await orderRow(id)).customerName).toBe('Rana');
    const res = await payCredit(id, boutros.id);
    expect([res.statusCode, res.json().customer_name, res.json().customer.name]).toEqual([200, 'Boutros', 'Boutros']);
    expect(await receiptName(id)).toBe('Boutros');
    expect((await invoiceFor(id))!.customerId).toBe(boutros.id);
    expect(await paidEvent(id)).toMatchObject({ payment_method: 'CREDIT', total_usd: '555.00', customer_was: 'Rana' });
    await chainsIntact();
  });

  it('a cash payment naming a customer on an order that had none sets the name; customer_was is null', async () => {
    const c = await addCustomer(h.db, { name: 'Boutros' });
    const id = await create({});
    const res = await send(`/api/orders/${id}/pay`, { payment_method: 'CASH', customer_id: c.id });
    expect([res.statusCode, res.json().customer_name, res.json().customer.id]).toEqual([200, 'Boutros', c.id]);
    expect(await receiptName(id)).toBe('Boutros');
    expect(await paidEvent(id)).toMatchObject({ customer_was: null });
  });

  it('the same customer, or none named at payment: the name typed at the till stays and the event has no customer_was', async () => {
    const c = await addCustomer(h.db, { name: 'Boutros' });
    for (const pay of [{ payment_method: 'CREDIT', customer_id: c.id }, { payment_method: 'CASH', customer_id: c.id }, { payment_method: 'CASH' }]) {
      const id = await create({ customer_id: c.id, customer_name: 'Abu Tony' });
      expect((await send(`/api/orders/${id}/pay`, pay)).statusCode).toBe(200);
      expect((await orderRow(id)).customerName).toBe('Abu Tony');
      expect(await paidEvent(id)).not.toHaveProperty('customer_was');
    }
  });
});

describe('credit payment refusals', () => {
  it("over the limit → 422 with Phase 9's text at payment, the payment writes nothing (no invoice, no number, order still PENDING); the next sale reads the new balance", async () => {
    const customer = await addCustomer(h.db, { name: 'Rami', creditLimit: '1000.00' });
    const c = await coin();
    const first = await pending([coinLine(c.id, 2)]);
    await refused(() => payCredit(first, customer.id), 422, 'Credit limit exceeded for Rami: balance 0.00 + 1110.00 > limit 1000.00');
    expect((await orderRow(first)).status).toBe('PENDING');
    expect((await sellTo(customer.id, [coinLine(c.id)])).statusCode).toBe(201);
    const third = await pending([coinLine(c.id)]);
    await refused(() => payCredit(third, customer.id), 422, 'Credit limit exceeded for Rami: balance 555.00 + 555.00 > limit 1000.00');
  });

  it('an unknown customer → 404 when the order is created, nothing written; no customer_id, null or "" → 422 at payment, nothing written', async () => {
    const c = await coin();
    await refused(() => sellTo('ghost', [coinLine(c.id)]), 404, 'Customer not found');
    const id = await pending([coinLine(c.id)]);
    await refused(() => payCredit(id), 422, 'Credit sale requires a customer_id');
    await refused(() => payCredit(id, null), 422, 'Credit sale requires a customer_id');
    await refused(() => payCredit(id, ''), 422, 'Credit sale requires a customer_id');
  });
});

describe('void (P5)', () => {
  it('before any payment: VOIDED, the invoice VOID, the stock back; the AR control check ties after the sale and after the void', async () => {
    const customer = await addCustomer(h.db);
    const c = await coin(5);
    const a0 = await verifyArControl(h.db);
    const o = (await sellTo(customer.id, [coinLine(c.id, 2)])).json(); // 1110.00
    expect(await verifyArControl(h.db)).toEqual({ gl_ar_balance: plus(a0.gl_ar_balance, '1110.00'), subledger_balance: plus(a0.subledger_balance, '1110.00'), matches: true });
    const v = await voidReq(o.id);
    expect([v.statusCode, v.json().status]).toEqual([200, 'VOIDED']);
    expect(await invoiceFor(o.id)).toMatchObject({ status: 'VOID', amountPaid: '0.00' });
    expect(await coinQty(c.id)).toBe(5);
    expect(await verifyArControl(h.db)).toEqual({ ...a0, matches: true });
  });

  it('after a payment: 409; the order, the invoice, the stock and the books unchanged', async () => {
    const { customer, c, o, inv } = await creditSale();
    expect((await pay(customer.id, inv.id)).statusCode).toBe(200);
    const state = async () => ({ order: await orderRow(o.id), invoice: await invoiceFor(o.id), coin: await coinQty(c.id), gl: await glState(h.db) });
    const before = await state();
    expect(before).toMatchObject({ order: { status: 'COMPLETED' }, invoice: { status: 'PARTIAL', amountPaid: '100.00' }, coin: 4 });
    const res = await voidReq(o.id);
    expect([res.statusCode, detail(res)]).toEqual([409, 'Cannot void a credit sale after a payment has been applied to its invoice']);
    expect(await state()).toEqual(before);
  });

  it('a credit order without an invoice (imported data) is voided like a cash one', async () => {
    const customer = await addCustomer(h.db);
    const c = await coin(5);
    const o = await addOrder(h.db, { paymentMethod: 'CREDIT', customerId: customer.id });
    await addOrderLine(h.db, o.id, { itemKind: 'COIN', coinTypeId: c.id, quantity: 2, lineNo: 1 });
    const v = await voidReq(o.id);
    expect([v.statusCode, v.json().status]).toEqual([200, 'VOIDED']);
    expect(await coinQty(c.id)).toBe(7);
  });
});

describe('locks and races', () => {
  it('two credit payments racing one limit (the customer held): one 200, one 422; the limit holds, the loser stays PENDING', async () => {
    const customer = await addCustomer(h.db, { name: 'Lina', creditLimit: '1000.00' });
    const [c, p] = [await coin(), await piece()];
    const totals = ['555.00', '832.50']; // each fits under 1000.00, both do not
    const ids = [await pending([coinLine(c.id)]), await pending([prodLine(p.id)])];
    const res = await race(h, 'customers', customer.id, () => ids.map((id) => payCredit(id, customer.id)));
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 422]);
    const w = res.findIndex((r) => r.statusCode === 200);
    expect(detail(res[1 - w]!)).toBe(`Credit limit exceeded for Lina: balance ${totals[w]} + ${totals[1 - w]} > limit 1000.00`);
    const invoices = await h.db.select().from(arInvoices).where(eq(arInvoices.customerId, customer.id));
    expect(invoices.map((i) => [i.orderId, i.total])).toEqual([[ids[w], totals[w]]]);
    expect((await orderRow(ids[1 - w]!)).status).toBe('PENDING');
    expect([await coinQty(c.id), await pieceQty(p.id)]).toEqual([9, 4]); // both orders took their stock when created
    await chainsIntact();
  });

  it('R1: the void locks the stock rows before the invoice: while it waits on the coin, the invoice is free', async () => {
    const { c, o, inv } = await creditSale();
    const hold = await holdRowLock(h.url, 'coin_types', c.id);
    const probe = new pg.Client({ connectionString: h.url });
    await probe.connect();
    let res: ReturnType<typeof voidReq> | undefined;
    try {
      res = voidReq(o.id);
      await waitForLockWaiters(h.url, 1, 'coin_types');
      expect((await probe.query('SELECT 1 FROM ar_invoices WHERE id = $1 FOR UPDATE NOWAIT', [inv.id])).rowCount).toBe(1);
    } finally {
      await probe.end();
      await hold.release();
    }
    expect((await res!).statusCode).toBe(200);
    expect(await invoiceFor(o.id)).toMatchObject({ status: 'VOID' });
  });

  it('a void paused at the inventory head holds the invoice FOR NO KEY UPDATE: an allocation for it inserts meanwhile', async () => {
    const { customer, o, inv } = await creditSale();
    const rc = await addArReceipt(h.db, { customerId: customer.id });
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: ReturnType<typeof voidReq> | undefined;
    try {
      res = voidReq(o.id);
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'ar_invoices', inv.id);
      await childInsert(h.url, 'INSERT INTO ar_receipt_allocations (id, receipt_id, invoice_id, amount) VALUES ($1, $2, $3, 1)', [newId(), rc.id, inv.id]);
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(200);
    expect(await invoiceFor(o.id)).toMatchObject({ status: 'VOID' });
  });

  it('a payment racing the void, payment first (queued on the held invoice): the payment applies, the void → 409, the stock stays out', async () => {
    const { customer, c, o, inv } = await creditSale();
    const [p, v] = await queued(h, 'ar_invoices', inv.id, () => pay(customer.id, inv.id), () => voidReq(o.id));
    expect(p.statusCode).toBe(200);
    expect([v.statusCode, detail(v)]).toEqual([409, 'Cannot void a credit sale after a payment has been applied to its invoice']);
    expect(await invoiceFor(o.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '100.00' });
    expect([(await orderRow(o.id)).status, await coinQty(c.id)]).toEqual(['COMPLETED', 4]);
    await chainsIntact();
  });

  it("a payment racing the void, void first: the void completes, the payment naming the VOID invoice → Phase 9's 409, no receipt", async () => {
    const { customer, c, o, inv } = await creditSale();
    const [v, p] = await queued(h, 'ar_invoices', inv.id, () => voidReq(o.id), () => pay(customer.id, inv.id));
    expect([v.statusCode, v.json().status]).toEqual([200, 'VOIDED']);
    expect([p.statusCode, detail(p)]).toEqual([409, `Invoice ${inv.invoiceNo} is void.`]);
    expect(await invoiceFor(o.id)).toMatchObject({ status: 'VOID', amountPaid: '0.00' });
    expect(await h.db.select().from(arReceipts).where(eq(arReceipts.customerId, customer.id))).toEqual([]);
    expect(await coinQty(c.id)).toBe(5);
    await chainsIntact();
  });

  it('R8: a credit checkout and a standalone invoice on the same day, two customers, held at the inventory head: both complete, AR-…-001 and -002, the GL chain intact', async () => {
    await freshArCounter();
    const [a, b] = [await addCustomer(h.db), await addCustomer(h.db)];
    const c = await coin();
    const day = today();
    const standalone = { customer_id: b.id, invoice_date: day, lines: [{ description: 'Repair', quantity: 1, unit_price: '40.00' }] };
    const [sale, invoice] = await race(h, 'inventory_ledger_chain_head', '1', () => [sellTo(a.id, [coinLine(c.id)]), send('/api/accounting/ar/invoices', standalone)]);
    expect([sale!.statusCode, invoice!.statusCode]).toEqual([201, 200]); // Phase 9's invoice route answers 200
    const numbers = await h.db.select({ no: arInvoices.invoiceNo }).from(arInvoices).where(inArray(arInvoices.customerId, [a.id, b.id]));
    const ymd = day.replaceAll('-', '');
    expect(numbers.map((r) => r.no).sort()).toEqual([`AR-${ymd}-001`, `AR-${ymd}-002`]);
    await chainsIntact();
  });
});
