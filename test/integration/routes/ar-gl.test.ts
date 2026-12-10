import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postArInvoice, postArReceipt, type ArInvoiceDoc, type ArReceiptDoc } from '../../../src/core/gl-postings.js';
import { newId } from '../../../src/core/ids.js';
import type { Tx } from '../../../src/db/client.js';
import { arInvoices, arReceipts, glAccounts, glJournalEntries, glJournalLines, settings } from '../../../src/db/schema.js';
import { adminCookie, holdRowLock, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addArInvoice, addCustomer } from '../../helpers/ar.js';
import { accountingHarness, adminId, glState, openPeriodRow, tbOracle } from '../../helpers/gl.js';

let h: Harness;
let admin: string;

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminId(h.db);
  await flag(true);
  await openPeriodRow(h.db, 2026, 6);
  await openPeriodRow(h.db, 2026, 12, 'CLOSED');
}, 30_000);
afterAll(async () => {
  await h.close();
});

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
const run = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => h.db.transaction(fn);

/** An entry's lines as [system key, money debit, money credit, currency, fx rate, base debit, base credit, memo]. */
async function stored(entryId: string) {
  const rs = await h.db
    .select({ l: glJournalLines, key: glAccounts.systemKey })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .where(eq(glJournalLines.entryId, entryId))
    .orderBy(glJournalLines.lineNo);
  return rs.map(({ l, key }) => [key, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.memo]);
}
const keysOf = async (entryId: string) => (await stored(entryId)).map((r) => r[0]);

const invoice = (over: Partial<ArInvoiceDoc> = {}): ArInvoiceDoc => ({
  id: newId(), invoiceDate: '2026-06-05', memo: 'goods', currency: 'USD', fxRate: '1',
  subtotal: '200.00', vatAmount: '22.00', total: '222.00', baseSubtotal: '200.00', baseVat: '22.00', baseTotal: '222.00',
  ...over,
});
const lbpInvoice = (over: Partial<ArInvoiceDoc> = {}): ArInvoiceDoc =>
  invoice({ currency: 'LBP', fxRate: '89500', subtotal: '1790000.00', vatAmount: '0.00', total: '1790000.00', baseSubtotal: '20.00', baseVat: '0.00', baseTotal: '20.00', ...over });
const receipt = (over: Partial<ArReceiptDoc> = {}): ArReceiptDoc => ({
  id: newId(), receiptDate: '2026-06-06', memo: 'pay', currency: 'USD', fxRate: '1', cashKey: 'CASH', tenderCurrency: 'USD',
  applied: [{ currency: 'USD', fxRate: '1', amount: '100.00' }], unapplied: '0.00',
  ...over,
});
const postInv = (d: ArInvoiceDoc) => run((tx) => postArInvoice(tx, d, admin));
const postRc = (d: ArReceiptDoc) => run((tx) => postArReceipt(tx, d, admin));
const entriesFor = (sourceType: string, sourceId: string) => h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, sourceType), eq(glJournalEntries.sourceId, sourceId)));

describe('postArInvoice', () => {
  it('invoice 200 + 11% VAT → AR DR 222.00, SALES_REVENUE CR 200.00, VAT_PAYABLE CR 22.00; source AR_INVOICE with the invoice id; entry_date = invoice date', async () => {
    const d = invoice({ invoiceDate: '2026-06-09', memo: 'ring' });
    const posted = (await postInv(d))!;
    expect(posted.entry).toMatchObject({ entryDate: '2026-06-09', memo: 'AR invoice ring', sourceType: 'AR_INVOICE', sourceId: d.id, actorUserId: admin });
    expect(posted.entry.entryNo).toBe('JE-20260609-001');
    expect(await stored(posted.entry.id)).toEqual([
      ['AR', '222.00', '0.00', 'USD', '1.000000', '222.00', '0.00', 'AR invoice'],
      ['SALES_REVENUE', '0.00', '200.00', 'USD', '1.000000', '0.00', '200.00', 'revenue'],
      ['VAT_PAYABLE', '0.00', '22.00', 'USD', '1.000000', '0.00', '22.00', 'VAT'],
    ]);
  });

  it('no VAT → two lines', async () => {
    const posted = (await postInv(invoice({ vatAmount: '0.00', total: '200.00', baseVat: '0.00', baseTotal: '200.00' })))!;
    expect(await keysOf(posted.entry.id)).toEqual(['AR', 'SALES_REVENUE']);
  });

  it('LBP invoice 1,790,000 at 89,500 → money in LBP, base 20.00 on each line', async () => {
    const posted = (await postInv(lbpInvoice()))!;
    expect(await stored(posted.entry.id)).toEqual([
      ['AR', '1790000.00', '0.00', 'LBP', '89500.000000', '20.00', '0.00', 'AR invoice'],
      ['SALES_REVENUE', '0.00', '1790000.00', 'LBP', '89500.000000', '0.00', '20.00', 'revenue'],
    ]);
  });

  it('auto-posting off → null, no entry', async () => {
    await flag(false);
    try {
      const before = await glState(h.db);
      expect(await postInv(invoice())).toBeNull();
      expect(await postRc(receipt())).toBeNull();
      expect(await glState(h.db)).toEqual(before);
    } finally {
      await flag(true);
    }
  });

  it("a month with no period → 422 'No accounting period for 2026-10. Open it first.', no entry, no sequence row", async () => {
    const before = await glState(h.db);
    const d = invoice({ invoiceDate: '2026-10-05' });
    await expect(postInv(d)).rejects.toMatchObject({ status: 422, detail: 'No accounting period for 2026-10. Open it first.' });
    expect(await glState(h.db)).toEqual(before); // a guard, not evidence of check order (R10)
    expect(await entriesFor('AR_INVOICE', d.id)).toEqual([]);
  });

  it("a closed period → 'Accounting period 2026-12 is CLOSED.'", async () => {
    await expect(postInv(invoice({ invoiceDate: '2026-12-05' }))).rejects.toMatchObject({ status: 422, detail: 'Accounting period 2026-12 is CLOSED.' });
    await expect(postRc(receipt({ receiptDate: '2026-12-05' }))).rejects.toMatchObject({ status: 422, detail: 'Accounting period 2026-12 is CLOSED.' });
  });

  it("SALES_REVENUE missing → 422 'GL system account SALES_REVENUE not seeded'", async () => {
    const [acct] = await h.db.select().from(glAccounts).where(eq(glAccounts.systemKey, 'SALES_REVENUE'));
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, acct!.id));
    try {
      const before = await glState(h.db);
      await expect(postInv(invoice())).rejects.toMatchObject({ status: 422, detail: 'GL system account SALES_REVENUE not seeded' });
      expect(await glState(h.db)).toEqual(before);
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'SALES_REVENUE' }).where(eq(glAccounts.id, acct!.id));
    }
  });
});

const lineCount = async (entryId: string, key: string) => (await keysOf(entryId)).filter((k) => k === key).length;
const arNet = async (): Promise<string> => (await tbOracle(h.db, '2026-06-30')).accounts.find((a) => a.system_key === 'AR')?.net_base ?? '0.00';

/** Posts the invoice, then a receipt that settles it, and returns the receipt's entry id. Every settlement case ends with R23's three checks. */
async function settle(inv: ArInvoiceDoc, rc: Partial<ArReceiptDoc>) {
  const before = await arNet();
  await postInv(inv);
  const posted = (await postRc(receipt(rc)))!;
  expect((await tbOracle(h.db, '2026-06-30')).balanced).toBe(true);
  expect(await arNet()).toBe(before); // shown as net 0 of this pair; the verify route joins in Task 8
  return posted.entry.id;
}

describe('postArReceipt', () => {
  it('FX_LOSS not seeded and no plug needed → the receipt posts', async () => {
    const [acct] = await h.db.select().from(glAccounts).where(eq(glAccounts.systemKey, 'FX_LOSS'));
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, acct!.id));
    try {
      const posted = await postRc(receipt());
      expect(await keysOf(posted!.entry.id)).toEqual(['AR', 'CASH']);
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'FX_LOSS' }).where(eq(glAccounts.id, acct!.id));
    }
  });

  it('LBP invoice at 89,500, paid at 92,000 → FX_LOSS 27.17', async () => {
    const big = lbpInvoice({ subtotal: '89500000.00', total: '89500000.00', baseSubtotal: '1000.00', baseTotal: '1000.00' });
    const id = await settle(big, {
      currency: 'LBP', fxRate: '92000', cashKey: 'CASH_LBP', tenderCurrency: 'LBP', applied: [{ currency: 'LBP', fxRate: '89500', amount: '89500000' }],
    });
    expect(await stored(id)).toEqual([
      ['AR', '0.00', '89500000.00', 'LBP', '89500.000000', '0.00', '1000.00', 'relieve AR'],
      ['CASH_LBP', '89500000.00', '0.00', 'LBP', '92000.000000', '972.83', '0.00', 'receipt'],
      ['FX_LOSS', '27.17', '0.00', 'USD', '1.000000', '27.17', '0.00', 'realized FX loss'],
    ]);
    expect(await lineCount(id, 'FX_GAIN')).toBe(0);
  });

  it('USD invoice paid with LBP cash → no FX line', async () => {
    const id = await settle(invoice({ subtotal: '1000.00', vatAmount: '0.00', total: '1000.00', baseSubtotal: '1000.00', baseVat: '0.00', baseTotal: '1000.00' }), {
      fxRate: '92000', cashKey: 'CASH_LBP', tenderCurrency: 'LBP', applied: [{ currency: 'USD', fxRate: '1', amount: '1000' }],
    });
    expect(await keysOf(id)).toEqual(['AR', 'CASH_LBP']);
    expect((await stored(id))[1]).toEqual(['CASH_LBP', '92000000.00', '0.00', 'LBP', '92000.000000', '1000.00', '0.00', 'receipt']);
  });

  it('89,537 → 91,123 → exactly one FX_LOSS line of 17.40', async () => {
    const odd = lbpInvoice({ fxRate: '89537', subtotal: '89500000.00', total: '89500000.00', baseSubtotal: '999.59', baseTotal: '999.59' });
    const id = await settle(odd, {
      currency: 'LBP', fxRate: '91123', cashKey: 'CASH_LBP', tenderCurrency: 'LBP', applied: [{ currency: 'LBP', fxRate: '89537', amount: '89500000' }],
    });
    expect(await lineCount(id, 'FX_LOSS')).toBe(1);
    expect((await stored(id)).find((r) => r[0] === 'FX_LOSS')).toEqual(['FX_LOSS', '17.40', '0.00', 'USD', '1.000000', '17.40', '0.00', 'realized FX loss']);
    expect(await lineCount(id, 'FX_GAIN')).toBe(0);
  });

  it('an overpayment of 5.00 adds an AR CR of 5.00', async () => {
    const before = await arNet();
    await postInv(invoice({ subtotal: '100.00', vatAmount: '0.00', total: '100.00', baseSubtotal: '100.00', baseVat: '0.00', baseTotal: '100.00' }));
    const posted = (await postRc(receipt({ unapplied: '5.00' })))!;
    expect((await stored(posted.entry.id)).slice(0, 3)).toEqual([
      ['AR', '0.00', '100.00', 'USD', '1.000000', '0.00', '100.00', 'relieve AR'],
      ['AR', '0.00', '5.00', 'USD', '1.000000', '0.00', '5.00', 'relieve AR'],
      ['CASH', '105.00', '0.00', 'USD', '1.000000', '105.00', '0.00', 'receipt'],
    ]);
    expect(await lineCount(posted.entry.id, 'FX_LOSS') + (await lineCount(posted.entry.id, 'FX_GAIN'))).toBe(0);
    expect(await arNet()).toBe((Number(before) - 5).toFixed(2));
    expect((await tbOracle(h.db, '2026-06-30')).balanced).toBe(true);
  });

  it("LBP receipt into USD cash → 422 Python's text, nothing posted", async () => {
    const before = await glState(h.db);
    await expect(
      postRc(receipt({ currency: 'LBP', fxRate: '89500', applied: [{ currency: 'LBP', fxRate: '89500', amount: '1790000' }] })),
    ).rejects.toMatchObject({ status: 422, detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' });
    expect(await glState(h.db)).toEqual(before);
  });
});

describe('lock order', () => {
  it('an AR posting takes the inventory head before the GL head', async () => {
    const inv = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let pending: Promise<unknown> | undefined;
    try {
      pending = postInv(invoice());
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      const gl = await holdRowLock(h.url, 'gl_journal_chain_head', '1'); // returns only if the GL head is free
      await gl.release();
    } finally {
      await inv.release();
    }
    await expect(pending).resolves.not.toBeNull();
  });
});

describe('POST /api/accounting/ar/invoices', () => {
  it("with auto-posting on, the invoice's gl_entry_id is the AR_INVOICE entry whose source_id is the invoice id", async () => {
    const c = await addCustomer(h.db);
    const res = await h.app.inject({
      method: 'POST', url: '/api/accounting/ar/invoices', headers: { cookie: await adminCookie(h.app) },
      payload: { customer_id: c.id, invoice_date: '2026-06-09', vat_percent: '11', lines: [{ quantity: 2, unit_price: '100.00' }] },
    });
    expect(res.statusCode).toBe(200);
    const { id } = res.json() as { id: string };
    const [inv] = await h.db.select().from(arInvoices).where(eq(arInvoices.id, id));
    const [entry] = await entriesFor('AR_INVOICE', id);
    expect(entry).toMatchObject({ sourceId: id, entryDate: '2026-06-09' });
    expect(inv!.glEntryId).toBe(entry!.id);
    expect(await keysOf(entry!.id)).toEqual(['AR', 'SALES_REVENUE', 'VAT_PAYABLE']);
  });
});

describe('POST /api/accounting/ar/receipts', () => {
  const send = async (payload: object) =>
    h.app.inject({ method: 'POST', url: '/api/accounting/ar/receipts', headers: { cookie: await adminCookie(h.app) }, payload });

  it('receipt 400 over two invoices → one AR_RECEIPT entry: AR CR 300.00, AR CR 100.00, CASH DR 400.00; gl_entry_id set', async () => {
    const c = await addCustomer(h.db);
    await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-X-1', invoiceDate: '2026-06-01', total: '300.00', subtotal: '300.00' });
    await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-X-2', invoiceDate: '2026-06-02', total: '100.00', subtotal: '100.00' });
    const res = await send({ customer_id: c.id, receipt_date: '2026-06-12', amount: '400.00', memo: 'cash' });
    expect(res.statusCode).toBe(200);
    const { id } = res.json() as { id: string };
    const entries = await entriesFor('AR_RECEIPT', id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ entryDate: '2026-06-12', memo: 'AR receipt cash' });
    expect((await stored(entries[0]!.id)).map((r) => r.slice(0, 3))).toEqual([['AR', '0.00', '300.00'], ['AR', '0.00', '100.00'], ['CASH', '400.00', '0.00']]);
    const [rc] = await h.db.select().from(arReceipts).where(eq(arReceipts.id, id));
    expect(rc!.glEntryId).toBe(entries[0]!.id);
  });

  it('LBP 8,950,000 at 92,000 on an invoice at 89,500 → FX_LOSS 2.72', async () => {
    const c = await addCustomer(h.db, { currency: 'LBP' });
    await addArInvoice(h.db, { customerId: c.id, currency: 'LBP', fxRate: '89500', total: '8950000.00', subtotal: '8950000.00' });
    const res = await send({ customer_id: c.id, receipt_date: '2026-06-13', amount: '8950000.00', currency: 'LBP', payment_system_key: 'CASH_LBP', fx_rate: '92000' });
    expect(res.statusCode).toBe(200);
    const [entry] = await entriesFor('AR_RECEIPT', (res.json() as { id: string }).id);
    const rows = await stored(entry!.id);
    expect(rows.find((r) => r[0] === 'FX_LOSS')!.slice(0, 3)).toEqual(['FX_LOSS', '2.72', '0.00']);
    expect(rows.find((r) => r[0] === 'CASH_LBP')![5]).toBe('97.28');
  });

  it('a cash leg above the column → 422 Receipt is too large, nothing written (R15)', async () => {
    const c = await addCustomer(h.db);
    const before = await glState(h.db);
    const res = await send({ customer_id: c.id, receipt_date: '2026-06-14', amount: '9999999999999999.99', payment_system_key: 'CASH_LBP', fx_rate: '2' });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Receipt is too large: cash 19999999999999999.98 is above 9999999999999999.99.' }]);
    expect(await glState(h.db)).toEqual(before);
  });

  it('an LBP receipt at rate 0.5 whose base (USD) leg is above the column while its money fits → 422 Receipt is too large, nothing written (I-1)', async () => {
    const c = await addCustomer(h.db, { currency: 'LBP' });
    const before = await glState(h.db);
    const receipts = () => h.db.select().from(arReceipts).where(eq(arReceipts.customerId, c.id));
    const res = await send({ customer_id: c.id, receipt_date: '2026-06-14', amount: '9000000000000000.00', currency: 'LBP', payment_system_key: 'CASH_LBP', fx_rate: '0.5' });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Receipt is too large: AR 18000000000000000.00 is above 9999999999999999.99.' }]);
    expect(await glState(h.db)).toEqual(before);
    expect(await receipts()).toHaveLength(0);
  });
});
