import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openBalances } from '../../../src/core/ar.js';
import { arInvoices, arReceiptAllocations, arReceipts, glAccounts, glEntrySequence, settings } from '../../../src/db/schema.js';
import { adminCookie, heldNoKeyUpdate, holdRowLock, race, roleCookie, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addArInvoice, addCustomer } from '../../helpers/ar.js';
import { accountingHarness, glState, issues } from '../../helpers/gl.js';

const BASE = '/api/accounting/ar';
let h: Harness;
let accountant: string;
const post = (payload: unknown) => h.app.inject({ method: 'POST', url: `${BASE}/receipts`, headers: { cookie: accountant }, payload: payload as object });
const body = (customerId: string, over: Record<string, unknown> = {}) => ({ customer_id: customerId, receipt_date: '2026-06-10', amount: '100.00', ...over });
const balanceOf = (id: string) => h.db.transaction(async (tx) => (await openBalances(tx, id)).get(id));
const invoiceOf = async (id: string) => (await h.db.select().from(arInvoices).where(eq(arInvoices.id, id)))[0]!;
const allocsOf = (receiptId: string) => h.db.select().from(arReceiptAllocations).where(eq(arReceiptAllocations.receiptId, receiptId));
const counts = async (customerId: string) => ({
  receipts: (await h.db.select().from(arReceipts).where(eq(arReceipts.customerId, customerId))).length,
  allocations: (await h.db.select().from(arReceiptAllocations)).length,
  gl: await glState(h.db),
});
const seedSequence = (dayKey: string) => h.db.insert(glEntrySequence).values({ dayKey, lastSeq: 0 }).onConflictDoUpdate({ target: glEntrySequence.dayKey, set: { lastSeq: 0 } });

beforeAll(async () => {
  h = await accountingHarness();
  await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
}, 30_000);
afterAll(() => h.close());

describe('mass assignment', () => {
  it('server-owned keys in a customer, invoice or receipt body are ignored; the stored rows carry the server values', async () => {
    const call = (url: string, payload: object) => h.app.inject({ method: 'POST', url: BASE + url, headers: { cookie: accountant }, payload });
    const cu = (await call('/customers', { name: 'Mass', is_active: false })).json() as { id: string; is_active: boolean };
    expect(cu.is_active).toBe(true);
    const iv = await call('/invoices', { customer_id: cu.id, invoice_date: '2026-06-03', lines: [{ unit_price: '10.00' }], status: 'PAID', amount_paid: '10.00', gl_entry_id: 'x', invoice_no: 'AR-X' });
    expect(iv.statusCode).toBe(200);
    const [row] = await h.db.select().from(arInvoices).where(eq(arInvoices.id, (iv.json() as { id: string }).id));
    expect(row).toMatchObject({ status: 'OPEN', amountPaid: '0.00', glEntryId: null });
    expect(row!.invoiceNo).not.toBe('AR-X');
    const rc = await call('/receipts', { customer_id: cu.id, receipt_date: '2026-06-04', amount: '4.00', unapplied_amount: '0.00', gl_entry_id: 'x', receipt_no: 'RC-X' });
    expect(rc.statusCode).toBe(200);
    const [r] = await h.db.select().from(arReceipts).where(eq(arReceipts.id, (rc.json() as { id: string }).id));
    expect(r).toMatchObject({ unappliedAmount: '0.00', glEntryId: null });
    expect(r!.receiptNo).not.toBe('RC-X');
    // a customer with no open invoice: the whole receipt is unapplied, whatever the body says
    const bare = (await call('/customers', { name: 'Mass bare' })).json() as { id: string };
    const rb = await call('/receipts', { customer_id: bare.id, receipt_date: '2026-06-04', amount: '4.00', unapplied_amount: '0.00' });
    expect(rb.json()).toMatchObject({ unapplied_amount: '4.00' });
    const [stored] = await h.db.select().from(arReceipts).where(eq(arReceipts.id, (rb.json() as { id: string }).id));
    expect(stored).toMatchObject({ unappliedAmount: '4.00' });
  });
});

describe('oldest first (FIFO)', () => {
  it("invoices of 100 and 50, receipt 120 → first PAID, second PARTIAL 20.00, unapplied '0.00'; then 100 → second PAID, unapplied '70.00', open balance '-70.00'", async () => {
    const c = await addCustomer(h.db);
    const a = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-F-1', invoiceDate: '2026-06-01', total: '100.00', subtotal: '100.00' });
    const b = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-F-2', invoiceDate: '2026-06-02', total: '50.00', subtotal: '50.00' });
    const r1 = await post(body(c.id, { amount: '120.00' }));
    expect(r1.statusCode).toBe(200);
    const out = r1.json() as { id: string; receipt_no: string; unapplied_amount: string };
    expect(out).toEqual({ id: out.id, receipt_no: 'RC-20260610-001', unapplied_amount: '0.00' });
    expect(await invoiceOf(a.id)).toMatchObject({ status: 'PAID', amountPaid: '100.00' });
    expect(await invoiceOf(b.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '20.00' });
    expect((await allocsOf(out.id)).map((x) => [x.invoiceId, x.amount]).sort()).toEqual([[a.id, '100.00'], [b.id, '20.00']].sort());
    const [rc] = await h.db.select().from(arReceipts).where(eq(arReceipts.id, out.id));
    expect(rc).toMatchObject({ customerId: c.id, currency: 'USD', amount: '120.00', paymentSystemKey: 'CASH', unappliedAmount: '0.00', fxRate: '1.000000', glEntryId: null, memo: '' });
    const r2 = await post(body(c.id));
    expect(r2.json()).toMatchObject({ receipt_no: 'RC-20260610-002', unapplied_amount: '70.00' });
    expect(await invoiceOf(b.id)).toMatchObject({ status: 'PAID', amountPaid: '50.00' });
    expect(await balanceOf(c.id)).toBe('-70.00');
  });

  it('oldest first is by invoice_date then invoice_no, and only in the receipt currency', async () => {
    const c = await addCustomer(h.db);
    const late = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-G-1', invoiceDate: '2026-06-05' });
    const tieB = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-G-3', invoiceDate: '2026-06-02' });
    const tieA = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-G-2', invoiceDate: '2026-06-02' });
    const lbp = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-G-0', invoiceDate: '2026-05-01', currency: 'LBP' });
    const res = await post(body(c.id, { amount: '150.00' }));
    expect(res.json()).toMatchObject({ unapplied_amount: '0.00' });
    expect(await invoiceOf(tieA.id)).toMatchObject({ status: 'PAID' });
    expect(await invoiceOf(tieB.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '50.00' });
    expect(await invoiceOf(late.id)).toMatchObject({ status: 'OPEN', amountPaid: '0.00' });
    expect(await invoiceOf(lbp.id)).toMatchObject({ status: 'OPEN', amountPaid: '0.00' });
  });

  it('a receipt with no open invoice → all unapplied; [] means oldest first too', async () => {
    const c = await addCustomer(h.db);
    const res = await post(body(c.id, { allocations: [] }));
    expect(res.json()).toMatchObject({ unapplied_amount: '100.00' });
    expect(await allocsOf((res.json() as { id: string }).id)).toEqual([]);
  });
});

describe('hand-picked (S1)', () => {
  it('pick 60 of 100 on a payment of 100 → 40.00 unapplied, that invoice PARTIAL', async () => {
    const c = await addCustomer(h.db);
    const other = await addArInvoice(h.db, { customerId: c.id, invoiceDate: '2026-05-01' });
    const inv = await addArInvoice(h.db, { customerId: c.id, invoiceDate: '2026-06-01' });
    const res = await post(body(c.id, { allocations: [{ invoice_id: inv.id, amount: '60.00' }] }));
    expect(res.json()).toMatchObject({ unapplied_amount: '40.00' });
    expect(await invoiceOf(inv.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '60.00' });
    expect(await invoiceOf(other.id)).toMatchObject({ status: 'OPEN', amountPaid: '0.00' });
  });

  /** Each refusal leaves no receipt, no allocation, no GL row and amount_paid as it was. */
  const refused = async (c: { id: string }, inv: { id: string }, allocations: unknown, status: number, detail: string, amount = '100.00') => {
    const before = await counts(c.id);
    const paid = (await invoiceOf(inv.id)).amountPaid;
    const res = await post(body(c.id, { amount, allocations }));
    expect({ status: res.statusCode, detail: (res.json() as { detail: string }).detail }).toEqual({ status, detail });
    expect(await counts(c.id)).toEqual(before); // a guard: one transaction rolls it back whatever the order (R10)
    expect((await invoiceOf(inv.id)).amountPaid).toBe(paid);
  };

  it("2,000,000.00 of an invoice owing 1,790,000.00 → 409 'Cannot apply …'", async () => {
    const c = await addCustomer(h.db);
    const inv = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-S-1', total: '1790000.00', subtotal: '1790000.00' });
    await refused(c, inv, [{ invoice_id: inv.id, amount: '2000000.00' }], 409, 'Cannot apply 2000000.00 to invoice AR-S-1: only 1790000.00 is owed.', '3000000.00');
    expect((await invoiceOf(inv.id)).amountPaid).toBe('0.00');
  });

  it("another customer's invoice, and an unknown id → 422 'Invoice not found for allocation 1.'", async () => {
    const c = await addCustomer(h.db);
    const theirs = await addArInvoice(h.db);
    await refused(c, theirs, [{ invoice_id: theirs.id, amount: '10.00' }], 422, 'Invoice not found for allocation 1.');
    await refused(c, theirs, [{ invoice_id: 'nope', amount: '10.00' }], 422, 'Invoice not found for allocation 1.');
    expect((await invoiceOf(theirs.id)).amountPaid).toBe('0.00');
  });

  it('a pick without invoice_id → missing; amount -5.00 → greater_than', async () => {
    const c = await addCustomer(h.db);
    expect(issues(await post(body(c.id, { allocations: [{ amount: '5.00' }] })))[0]).toMatchObject({ type: 'missing', loc: ['body', 'allocations', 0, 'invoice_id'] });
    expect(issues(await post(body(c.id, { allocations: [{ invoice_id: 'x', amount: '-5.00' }] })))[0]).toMatchObject({ type: 'greater_than', loc: ['body', 'allocations', 0, 'amount'] });
  });

  it("the same invoice twice → 422 'Allocation 2 repeats an earlier invoice.'; [unknown, unknown] → not found for allocation 1", async () => {
    const c = await addCustomer(h.db);
    const inv = await addArInvoice(h.db, { customerId: c.id });
    const pick = { invoice_id: inv.id, amount: '10.00' };
    await refused(c, inv, [pick, pick], 422, 'Allocation 2 repeats an earlier invoice.');
    await refused(c, inv, [{ invoice_id: 'u1', amount: '1.00' }, { invoice_id: 'u2', amount: '1.00' }], 422, 'Invoice not found for allocation 1.');
  });

  it("a USD receipt picking an LBP invoice → 422 Python's settlement text; a VOID pick and an LBP pick → that text, not 409 (R2)", async () => {
    const c = await addCustomer(h.db);
    const lbp = await addArInvoice(h.db, { customerId: c.id, currency: 'LBP', total: '5000.00', subtotal: '5000.00', fxRate: '89500' });
    const usd = await addArInvoice(h.db, { customerId: c.id });
    const voided = await addArInvoice(h.db, { customerId: c.id, status: 'VOID' });
    const text = 'settlement recorded in USD cannot be applied to a LBP document — record it in LBP';
    await refused(c, lbp, [{ invoice_id: lbp.id, amount: '10.00' }], 422, text);
    await refused(c, usd, [{ invoice_id: usd.id, amount: '500.00' }, { invoice_id: lbp.id, amount: '1.00' }], 422, text, '1000.00');
    await refused(c, usd, [{ invoice_id: voided.id, amount: '5.00' }, { invoice_id: lbp.id, amount: '1.00' }], 422, text);
  });

  it("picks of 150 on a payment of 100 → 422 'Allocations total 150.00 is more than the payment of 100.00.'", async () => {
    const c = await addCustomer(h.db);
    const a = await addArInvoice(h.db, { customerId: c.id, total: '200.00', subtotal: '200.00' });
    await refused(c, a, [{ invoice_id: a.id, amount: '100.00' }, { invoice_id: a.id, amount: '50.00' }], 422, 'Allocation 2 repeats an earlier invoice.');
    const b = await addArInvoice(h.db, { customerId: c.id });
    await refused(c, a, [{ invoice_id: a.id, amount: '100.00' }, { invoice_id: b.id, amount: '50.00' }], 422, 'Allocations total 150.00 is more than the payment of 100.00.');
  });

  it("a VOID invoice → 409 'Invoice AR-… is void.'", async () => {
    const c = await addCustomer(h.db);
    const v = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-V-1', status: 'VOID' });
    await refused(c, v, [{ invoice_id: v.id, amount: '10.00' }], 409, 'Invoice AR-V-1 is void.');
  });
});

describe('input', () => {
  it('amount 0 → greater_than; 0.001 → decimal_max_places', async () => {
    const c = await addCustomer(h.db);
    expect(issues(await post(body(c.id, { amount: '0' })))[0]).toMatchObject({ type: 'greater_than', loc: ['body', 'amount'] });
    expect(issues(await post(body(c.id, { amount: '0.001' })))[0]).toMatchObject({ type: 'decimal_max_places', loc: ['body', 'amount'] });
  });

  it('a NUL in customer_id, memo or an allocation invoice_id → 422 value_error; nothing written', async () => {
    const c = await addCustomer(h.db);
    const before = await counts(c.id);
    for (const over of [{ customer_id: 'a\0b' }, { memo: 'a\0b' }, { allocations: [{ invoice_id: 'a\0b', amount: '1.00' }] }]) {
      expect((await post(body(c.id, over))).statusCode, JSON.stringify(over)).toBe(422);
    }
    expect(await counts(c.id)).toEqual(before);
  });

  it("payment_system_key 'SALES_REVENUE' → 422; currency 'EUR' → 422", async () => {
    const c = await addCustomer(h.db);
    const bad = await post(body(c.id, { payment_system_key: 'SALES_REVENUE' }));
    expect([bad.statusCode, bad.json()]).toEqual([422, { detail: "Invalid payment_system_key 'SALES_REVENUE'" }]);
    const eur = await post(body(c.id, { currency: 'EUR' }));
    expect([eur.statusCode, eur.json()]).toEqual([422, { detail: "Invalid currency 'EUR'" }]);
  });

  it("CASH_LBP with no account seeded → 422 'GL account CASH_LBP not seeded', also with auto-posting off", async () => {
    const c = await addCustomer(h.db);
    const [acct] = await h.db.select().from(glAccounts).where(eq(glAccounts.systemKey, 'CASH_LBP'));
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, acct!.id));
    try {
      const res = await post(body(c.id, { payment_system_key: 'CASH_LBP' }));
      expect([res.statusCode, res.json()]).toEqual([422, { detail: 'GL account CASH_LBP not seeded' }]);
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'CASH_LBP' }).where(eq(glAccounts.id, acct!.id));
    }
  });

  it("unknown customer → 404 'Customer not found'", async () => {
    const res = await post(body('nope'));
    expect([res.statusCode, res.json()]).toEqual([404, { detail: 'Customer not found' }]);
  });

  it('a USD receipt into USD cash: fx_rate 2 → 422; the screen\'s "1" → 200, stored 1.000000 (R7)', async () => {
    const c = await addCustomer(h.db);
    const bad = await post(body(c.id, { fx_rate: '2' }));
    expect([bad.statusCode, bad.json()]).toEqual([422, { detail: 'fx_rate must be 1 when the receipt and the cash account are both in USD.' }]);
    const ok = await post(body(c.id, { fx_rate: '1' }));
    expect(ok.statusCode).toBe(200);
    const [rc] = await h.db.select().from(arReceipts).where(eq(arReceipts.id, (ok.json() as { id: string }).id));
    expect(rc!.fxRate).toBe('1.000000');
  });

  it('auto-posting off: an LBP receipt of 895,000 into CASH with no fx_rate and no open invoice → fx_rate 89500.000000, open balance -10.00 (R13)', async () => {
    await h.db.update(settings).set({ lbpExchangeRate: '89500.00' }).where(eq(settings.id, 'singleton'));
    const c = await addCustomer(h.db, { currency: 'LBP' });
    const res = await post(body(c.id, { currency: 'LBP', amount: '895000.00' }));
    expect(res.statusCode).toBe(200);
    const [rc] = await h.db.select().from(arReceipts).where(eq(arReceipts.id, (res.json() as { id: string }).id));
    expect(rc).toMatchObject({ fxRate: '89500.000000', unappliedAmount: '895000.00' });
    expect(await balanceOf(c.id)).toBe('-10.00');
  });

  it('auto-posting on: an LBP receipt into CASH with a pick above what is owed → 422 cannot settle; off → 409 (R2)', async () => {
    const c = await addCustomer(h.db);
    const inv = await addArInvoice(h.db, { customerId: c.id, currency: 'LBP', total: '1000.00', subtotal: '1000.00', fxRate: '89500' });
    const req = { currency: 'LBP', amount: '5000.00', allocations: [{ invoice_id: inv.id, amount: '2000.00' }] };
    const off = await post(body(c.id, req));
    expect([off.statusCode, off.json()]).toEqual([409, { detail: 'Cannot apply 2000.00 to invoice ' + inv.invoiceNo + ': only 1000.00 is owed.' }]);
    await h.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
    try {
      const on = await post(body(c.id, req));
      expect([on.statusCode, on.json()]).toEqual([422, { detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }]);
    } finally {
      await h.db.update(settings).set({ accountingAutoPostEnabled: false }).where(eq(settings.id, 'singleton'));
    }
  });
});

describe('a cash account with no currency', () => {
  it('counts as USD: a USD receipt takes rate 1, not the settings LBP rate', async () => {
    await h.db.update(settings).set({ lbpExchangeRate: '89500.00' }).where(eq(settings.id, 'singleton'));
    const [cash] = await h.db.select().from(glAccounts).where(eq(glAccounts.systemKey, 'CASH'));
    await h.db.update(glAccounts).set({ currency: null }).where(eq(glAccounts.systemKey, 'CASH'));
    try {
      const c = await addCustomer(h.db);
      const res = await post(body(c.id));
      expect(res.statusCode).toBe(200);
      const [rc] = await h.db.select().from(arReceipts).where(eq(arReceipts.id, (res.json() as { id: string }).id));
      expect(rc).toMatchObject({ fxRate: '1.000000' });
    } finally {
      await h.db.update(glAccounts).set({ currency: cash!.currency }).where(eq(glAccounts.systemKey, 'CASH'));
    }
  });
});

describe('concurrency', () => {
  it('two oldest-first payments of 60 on one invoice of 100 at once → PAID, allocations 60 and 40, unapplied 0.00 and 20.00', async () => {
    const c = await addCustomer(h.db);
    const inv = await addArInvoice(h.db, { customerId: c.id });
    const one = () => post(body(c.id, { amount: '60.00', receipt_date: '2026-07-01' }));
    const res = await race(h, 'customers', c.id, () => [one(), one()]);
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(res.map((r) => (r.json() as { unapplied_amount: string }).unapplied_amount).sort()).toEqual(['0.00', '20.00']);
    const allocs = (await Promise.all(res.map((r) => allocsOf((r.json() as { id: string }).id)))).flat().map((a) => a.amount).sort();
    expect(allocs).toEqual(['40.00', '60.00']);
    expect(await invoiceOf(inv.id)).toMatchObject({ status: 'PAID', amountPaid: '100.00' });
  });

  it("two hand-picked payments of 60 on one invoice of 100 at once → one 200, one 409 'only 40.00 is owed'", async () => {
    const c = await addCustomer(h.db);
    const inv = await addArInvoice(h.db, { customerId: c.id, invoiceNo: 'AR-R-1' });
    const one = () => post(body(c.id, { amount: '60.00', receipt_date: '2026-07-02', allocations: [{ invoice_id: inv.id, amount: '60.00' }] }));
    const res = await race(h, 'customers', c.id, () => [one(), one()]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: 'Cannot apply 60.00 to invoice AR-R-1: only 40.00 is owed.' });
    expect(await invoiceOf(inv.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '60.00' });
  });

  it('holds the customer and each allocated invoice FOR NO KEY UPDATE while it waits on the RC sequence', async () => {
    const c = await addCustomer(h.db);
    const a = await addArInvoice(h.db, { customerId: c.id });
    const b = await addArInvoice(h.db, { customerId: c.id });
    await seedSequence('RC20261203');
    const hold = await holdRowLock(h.url, 'gl_entry_sequence', 'RC20261203');
    let pending: ReturnType<typeof post> | undefined;
    try {
      pending = post(body(c.id, { receipt_date: '2026-12-03', amount: '150.00', allocations: [{ invoice_id: a.id, amount: '100.00' }, { invoice_id: b.id, amount: '50.00' }] }));
      await waitForLockWaiters(h.url, 1, 'gl_entry_sequence');
      await heldNoKeyUpdate(h.url, 'customers', c.id);
      await heldNoKeyUpdate(h.url, 'ar_invoices', a.id);
      await heldNoKeyUpdate(h.url, 'ar_invoices', b.id);
    } finally {
      await hold.release();
    }
    expect((await pending).statusCode).toBe(200);
  });

  it('hand-picked invoices are locked in id order, whatever order they were stored in: while waiting on the larger id, the smaller one is held', async () => {
    const c = await addCustomer(h.db);
    const x = await addArInvoice(h.db, { id: 'ar_ord_b', customerId: c.id }); // stored first, larger id
    const y = await addArInvoice(h.db, { id: 'ar_ord_a', customerId: c.id });
    const hold = await holdRowLock(h.url, 'ar_invoices', x.id);
    let pending: ReturnType<typeof post> | undefined;
    try {
      pending = post(body(c.id, { allocations: [{ invoice_id: x.id, amount: '10.00' }, { invoice_id: y.id, amount: '10.00' }] }));
      await waitForLockWaiters(h.url, 1, 'ar_invoices');
      await heldNoKeyUpdate(h.url, 'ar_invoices', y.id);
    } finally {
      await hold.release();
    }
    expect((await pending!).statusCode).toBe(200);
  });

  it("a hand-picked id of another customer is not locked: while the request waits on its own invoice, NOWAIT on that one succeeds (R4)", async () => {
    const c = await addCustomer(h.db);
    const y = await addArInvoice(h.db, { id: 'ar_inv_a' }); // another customer's; sorts first
    const x = await addArInvoice(h.db, { id: 'ar_inv_b', customerId: c.id });
    const hold = await holdRowLock(h.url, 'ar_invoices', x.id);
    let pending: ReturnType<typeof post> | undefined;
    try {
      pending = post(body(c.id, { allocations: [{ invoice_id: y.id, amount: '10.00' }, { invoice_id: x.id, amount: '10.00' }] }));
      await waitForLockWaiters(h.url, 1, 'ar_invoices');
      const probe = new pg.Client({ connectionString: h.url });
      await probe.connect();
      try {
        await probe.query('BEGIN');
        expect((await probe.query("SELECT 1 FROM ar_invoices WHERE id = 'ar_inv_a' FOR UPDATE NOWAIT")).rowCount).toBe(1);
        await probe.query('ROLLBACK');
      } finally {
        await probe.end();
      }
    } finally {
      await hold.release();
    }
    const res = await pending!;
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Invoice not found for allocation 1.' }]);
  });
});
