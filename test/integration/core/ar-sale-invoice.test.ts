import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arAging, createReceipt, createSaleInvoice, customerStatement, lockCreditCustomer, lockSaleInvoice, openBalances, verifyArControl, voidSaleInvoice, type ReceiptIn } from '../../../src/core/ar.js';
import { Dec } from '../../../src/core/money.js';
import { postSale, postSaleVoid, type SaleDoc } from '../../../src/core/gl-postings.js';
import { newId } from '../../../src/core/ids.js';
import type { Tx } from '../../../src/db/client.js';
import { arInvoiceLines, arInvoices, glJournalEntries, glJournalLines, orders, settings } from '../../../src/db/schema.js';
import { heldNoKeyUpdate, queued, type Harness } from '../../helpers/app.js';
import { addCustomer } from '../../helpers/ar.js';
import { accountingHarness, adminId, glState, openPeriodRow } from '../../helpers/gl.js';
import { addOrder, addOrderLine } from '../../helpers/stock.js';

let h: Harness;
let admin: string;

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminId(h.db);
  await flag(true);
  await openPeriodRow(h.db, 2026, 6);
}, 30_000);
afterAll(() => h.close());

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
const run = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => h.db.transaction(fn);

type Staged = { order: Awaited<ReturnType<typeof addOrder>>; items: { productName: string; quantity: number; finalPrice: string }[]; createdAt: string };

/** R6: the order and its lines are written before the transaction (addOrder takes a Db). */
async function stage(customerId: string, total = '111.00', createdAt = '2026-06-01T09:00:00Z', items = [{ productName: 'Ring', quantity: 1, finalPrice: total }]): Promise<Staged> {
  const order = await addOrder(h.db, { paymentMethod: 'CREDIT', customerId, createdAt, subtotal: total, totalUsd: total });
  for (const i of items) await addOrderLine(h.db, order.id, { productName: i.productName, quantity: i.quantity, finalPrice: i.finalPrice });
  return { order, items, createdAt };
}

/** What Phase 10's credit checkout does inside its transaction. */
const checkout = (s: Staged, additional = s.order.totalUsd) =>
  run(async (tx) => {
    await lockCreditCustomer(tx, s.order.customerId!, additional);
    const doc: SaleDoc = {
      id: s.order.id, orderNumber: s.order.orderNumber, createdAt: s.createdAt, paymentMethod: 'CREDIT', subtotal: s.order.subtotal, discountAmount: '0.00', vatAmount: s.order.vatAmount, totalUsd: s.order.totalUsd,
      items: [{ karat: 'K18', weightGrams: '1.000', quantity: 1, makingCharge: '0.00', costBasisUsd: '5.00', stoneCostAtSale: null }],
    };
    const posted = await postSale(tx, doc, admin);
    return createSaleInvoice(tx, { order: { ...s.order, customerId: s.order.customerId!, createdAt: s.createdAt }, items: s.items, glEntryId: posted?.entry.id ?? null }, admin);
  });

/** What Phase 10's void does: lock, refuse a paid invoice, void it, reverse the sale. */
const voidSale = (s: Staged, at = '2026-06-10T09:00:00Z') =>
  run(async (tx) => {
    const l = await lockSaleInvoice(tx, s.order.id);
    if (!l) throw new Error('no invoice');
    if (l.paymentApplied) return l;
    await voidSaleInvoice(tx, l.id);
    await tx.update(orders).set({ status: 'VOIDED', voidedAt: at }).where(eq(orders.id, s.order.id));
    await postSaleVoid(tx, { order: { id: s.order.id, orderNumber: s.order.orderNumber }, at }, admin);
    return l;
  });

const pay = (customerId: string, amount: string): Promise<unknown> =>
  run((tx) => createReceipt(tx, { customer_id: customerId, receipt_date: '2026-06-10', amount, payment_system_key: 'CASH', memo: '', allocations: null, currency: 'USD', fx_rate: null } satisfies ReceiptIn, admin));

const invoiceOf = async (id: string) => (await h.db.select().from(arInvoices).where(eq(arInvoices.id, id)))[0]!;
const balanceOf = (id: string) => run(async (tx) => (await openBalances(tx, id)).get(id));
const arLinesOf = async (entryId: string) =>
  (await h.db.select({ l: glJournalLines }).from(glJournalLines).where(eq(glJournalLines.entryId, entryId))).length;

describe('createSaleInvoice', () => {
  it('a credit order of 111.00 debits AR 111.00 and creates the invoice; CASH is untouched', async () => {
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '111.00');
    const inv = await checkout(s);
    expect(inv).toMatchObject({
      customerId: c.id, orderId: s.order.id, invoiceNo: 'AR-20260601-001', invoiceDate: '2026-06-01', currency: 'USD', fxRate: '1.000000',
      subtotal: '111.00', vatAmount: '0.00', total: '111.00', amountPaid: '0.00', status: 'OPEN', memo: `Credit sale ${s.order.orderNumber}`, dueDate: null,
    });
    const lines = await h.db.execute<{ key: string; debit: string; credit: string }>(
      sql`SELECT a.system_key AS key, l.base_debit AS debit, l.base_credit AS credit FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id WHERE l.entry_id = ${inv.glEntryId} AND a.system_key IN ('AR', 'CASH')`,
    );
    expect(lines.rows).toEqual([{ key: 'AR', debit: '111.00', credit: '0.00' }]);
    expect(await balanceOf(c.id)).toBe('111.00');
    expect(await h.db.select().from(arInvoiceLines).where(eq(arInvoiceLines.invoiceId, inv.id))).toMatchObject([{ description: 'Ring', quantity: 1, unitPrice: '111.00', lineTotal: '111.00' }]);
  });

  it('an item of quantity 0 keeps Python: the unit price is the final price, no division by zero', async () => {
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '30.00', '2026-06-01T09:00:00Z', [{ productName: 'Gift', quantity: 0, finalPrice: '30.00' }]);
    const inv = await checkout(s);
    expect(await h.db.select().from(arInvoiceLines).where(eq(arInvoiceLines.invoiceId, inv.id))).toMatchObject([{ quantity: 0, unitPrice: '30.00', lineTotal: '30.00' }]);
  });

  it('a credit order creates an invoice and verify matches', async () => {
    const c = await addCustomer(h.db);
    await checkout(await stage(c.id, '75.50'));
    expect(await verifyArControl(h.db)).toMatchObject({ matches: true });
  });

  it('nothing posts twice: one AR line for the credit sale, from the ORDER entry; gl_entry_id is that entry', async () => {
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '40.00');
    const inv = await checkout(s);
    const entries = await h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'ORDER'), eq(glJournalEntries.sourceId, s.order.id)));
    expect(entries.map((e) => e.id)).toEqual([inv.glEntryId]);
    const ar = await h.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id WHERE a.system_key = 'AR' AND l.entry_id IN (SELECT id FROM gl_journal_entries WHERE source_id = ${s.order.id})`);
    expect(ar.rows[0]!.n).toBe(1);
    expect(await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.sourceType, 'AR_INVOICE'))).toEqual([]);
    expect(await arLinesOf(inv.glEntryId!)).toBeGreaterThan(1);
  });

  it('G9: created 2026-06-02T22:30:00Z → invoice_date 2026-06-03, AR-20260603-001', async () => {
    const c = await addCustomer(h.db);
    const inv = await checkout(await stage(c.id, '10.00', '2026-06-02T22:30:00Z'));
    expect(inv).toMatchObject({ invoiceDate: '2026-06-03', invoiceNo: 'AR-20260603-001' });
  });

  it('a line of 1000.00 for 3 → unit_price 333.33, line_total 1000.00', async () => {
    const c = await addCustomer(h.db);
    const inv = await checkout(await stage(c.id, '1000.00', '2026-06-01T09:00:00Z', [{ productName: 'Chain', quantity: 3, finalPrice: '1000.00' }]));
    expect(await h.db.select().from(arInvoiceLines).where(eq(arInvoiceLines.invoiceId, inv.id))).toMatchObject([{ description: 'Chain', quantity: 3, unitPrice: '333.33', lineTotal: '1000.00' }]);
  });

  it('over the limit → 422 before anything is written; unknown customer → 404', async () => {
    const c = await addCustomer(h.db, { creditLimit: '100.00', name: 'Limited' });
    await checkout(await stage(c.id, '80.00'));
    const s = await stage(c.id, '30.00');
    const before = { gl: await glState(h.db), invoices: (await h.db.select().from(arInvoices)).length };
    await expect(checkout(s)).rejects.toMatchObject({ status: 422, message: 'Credit limit exceeded for Limited: balance 80.00 + 30.00 > limit 100.00' });
    expect({ gl: await glState(h.db), invoices: (await h.db.select().from(arInvoices)).length }).toEqual(before);
    await expect(run((tx) => lockCreditCustomer(tx, newId(), '1.00'))).rejects.toMatchObject({ status: 404, message: 'Customer not found' });
  });

  it('lock mode: the invoice row is held FOR NO KEY UPDATE by lockSaleInvoice while the transaction is open', async () => {
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '20.00');
    const inv = await checkout(s);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const ready = new Promise<void>((r) => (locked = r));
    const tx = run(async (t) => {
      await lockSaleInvoice(t, s.order.id);
      locked();
      await gate;
    });
    await ready;
    try {
      await heldNoKeyUpdate(h.url, 'ar_invoices', inv.id);
    } finally {
      release();
      await tx;
    }
  });
});

describe('lockSaleInvoice', () => {
  it('a cash order → undefined', async () => {
    const cash = await addOrder(h.db);
    expect(await run((tx) => lockSaleInvoice(tx, cash.id))).toBeUndefined();
  });

  it('unpaid → paymentApplied false; after a receipt of 1.00 → true', async () => {
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '50.00');
    const inv = await checkout(s);
    expect(await run((tx) => lockSaleInvoice(tx, s.order.id))).toEqual({ id: inv.id, invoiceNo: inv.invoiceNo, status: 'OPEN', amountPaid: '0.00', paymentApplied: false });
    await pay(c.id, '1.00');
    expect(await run((tx) => lockSaleInvoice(tx, s.order.id))).toEqual({ id: inv.id, invoiceNo: inv.invoiceNo, status: 'PARTIAL', amountPaid: '1.00', paymentApplied: true });
  });
});

describe('voidSaleInvoice', () => {
  it('OPEN → VOID, posting nothing itself', async () => {
    const c = await addCustomer(h.db);
    const inv = await checkout(await stage(c.id, '30.00'));
    const before = await glState(h.db);
    await run((tx) => voidSaleInvoice(tx, inv.id));
    expect((await invoiceOf(inv.id)).status).toBe('VOID');
    expect(await glState(h.db)).toEqual(before);
  });

  it('paid → throws, nothing changes; twice → throws', async () => {
    const c = await addCustomer(h.db);
    const paid = await checkout(await stage(c.id, '30.00'));
    await pay(c.id, '5.00');
    await expect(run((tx) => voidSaleInvoice(tx, paid.id))).rejects.toThrow(/cannot be voided/);
    expect(await invoiceOf(paid.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '5.00' });
    const d = await addCustomer(h.db);
    const inv = await checkout(await stage(d.id, '30.00'));
    await run((tx) => voidSaleInvoice(tx, inv.id));
    await expect(run((tx) => voidSaleInvoice(tx, inv.id))).rejects.toThrow(/cannot be voided/);
  });

  it('void with postSaleVoid → verify matches; the VOID invoice is out of the open balance, aging and the statement', async () => {
    const gap = async () => { const v = await verifyArControl(h.db); return new Dec(v.gl_ar_balance).minus(v.subledger_balance).toFixed(2); };
    const before = await gap(); // earlier tests void a bare invoice without postSaleVoid, so the books may already differ
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '60.00', '2026-06-02T09:00:00Z');
    const inv = await checkout(s);
    expect(await balanceOf(c.id)).toBe('60.00');
    await voidSale(s, '2026-06-11T09:00:00Z');
    expect((await invoiceOf(inv.id)).status).toBe('VOID');
    expect(await balanceOf(c.id)).toBeUndefined();
    expect((await arAging(h.db, '2026-06-30', c.id)).grand_total).toBe('0.00');
    expect((await customerStatement(h.db, c.id, '2026-06-01', '2026-06-30', null)).events).toEqual([]);
    expect(await gap()).toBe(before);
  });
});

describe('aging', () => {
  it('a credit sale of 2026-06-01 voided at 2026-06-10T09:00Z is in aging as of 06-05 and out as of 06-10', async () => {
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '70.00', '2026-06-01T09:00:00Z');
    await checkout(s);
    await voidSale(s, '2026-06-10T09:00:00Z');
    expect((await arAging(h.db, '2026-06-05', c.id)).grand_total).toBe('70.00');
    expect((await arAging(h.db, '2026-06-05', c.id)).totals['0_30']).toBe('70.00');
    expect((await arAging(h.db, '2026-06-10', c.id)).grand_total).toBe('0.00');
  });
});

describe('races', () => {
  it('void first, payment second → the invoice is VOID with 0.00 paid; the payment skips it and is all unapplied', async () => {
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '100.00');
    const inv = await checkout(s);
    await queued(h, 'ar_invoices', inv.id, () => voidSale(s), () => pay(c.id, '40.00'));
    expect(await invoiceOf(inv.id)).toMatchObject({ status: 'VOID', amountPaid: '0.00' });
    expect(await balanceOf(c.id)).toBe('-40.00');
  });

  it("payment first, void second → the void's lockSaleInvoice sees paymentApplied true", async () => {
    const c = await addCustomer(h.db);
    const s = await stage(c.id, '100.00');
    const inv = await checkout(s);
    const [, lock] = await queued(h, 'ar_invoices', inv.id, () => pay(c.id, '40.00'), () => voidSale(s));
    expect(lock).toMatchObject({ paymentApplied: true, amountPaid: '40.00' });
    expect(await invoiceOf(inv.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '40.00' });
  });

  it('a payment and a credit checkout for one customer at once: payment first → the checkout passes (40 + 50)', async () => {
    const c = await addCustomer(h.db, { creditLimit: '100.00' });
    await checkout(await stage(c.id, '100.00'));
    const s = await stage(c.id, '50.00');
    const [, inv] = await queued(h, 'customers', c.id, () => pay(c.id, '60.00'), () => checkout(s));
    expect(inv).toMatchObject({ total: '50.00', status: 'OPEN' });
    expect(await balanceOf(c.id)).toBe('90.00');
  });

  it('a payment and a credit checkout for one customer at once: checkout first → refused with balance 100.00 + 50.00', async () => {
    const c = await addCustomer(h.db, { creditLimit: '100.00', name: 'Racer' });
    await checkout(await stage(c.id, '100.00'));
    const s = await stage(c.id, '50.00');
    const [out] = await queued<unknown>(h, 'customers', c.id, () => checkout(s).catch((e: unknown) => e), () => pay(c.id, '60.00'));
    expect(out).toMatchObject({ status: 422, message: 'Credit limit exceeded for Racer: balance 100.00 + 50.00 > limit 100.00' });
    expect(await balanceOf(c.id)).toBe('40.00');
  });
});

describe('auto-posting off', () => {
  it('gl_entry_id null, no AR line', async () => {
    await flag(false);
    try {
      const c = await addCustomer(h.db);
      const before = await glState(h.db);
      const inv = await checkout(await stage(c.id, '25.00'));
      expect(inv.glEntryId).toBeNull();
      expect({ ...(await glState(h.db)), sequences: [] }).toEqual({ ...before, sequences: [] });
      expect(await balanceOf(c.id)).toBe('25.00');
    } finally {
      await flag(true);
    }
  });
});
