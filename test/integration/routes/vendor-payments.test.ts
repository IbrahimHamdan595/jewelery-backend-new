import { and, asc, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { Dec } from '../../../src/core/money.js';
import { glAccounts, glJournalEntries, glJournalLines, settings, vendorBills, vendorPaymentAllocations, vendorPayments } from '../../../src/db/schema.js';
import { adminCookie, heldNoKeyUpdate, holdRowLock, queued, race, roleCookie, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { accountingHarness, glState, issues, openPeriodRow, systemAccountId, tbOracle, type Issue } from '../../helpers/gl.js';

const BASE = '/api/accounting/expenses';
type Method = 'GET' | 'POST';
type Out = { id: string; payment_no: string; unapplied_amount: string };
type Verify = { gl: string; subledger: string; matches: boolean };

let h: Harness;
let admin: string;

const call = (hd: Harness, cookie: string | null, method: Method, url: string, payload?: unknown) =>
  hd.app.inject({ method, url: BASE + url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const pay = (over: Record<string, unknown> = {}) => call(h, admin, 'POST', '/payments', { vendor_name: 'Nobody', payment_date: '2026-12-10', amount: '100.00', ...over });
const out = (res: { json(): unknown }) => res.json() as Out;
const minus = (a: string, b: string) => new Dec(a).minus(b).toFixed(2);

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
async function postingOff<T>(fn: () => Promise<T>): Promise<T> {
  await flag(false);
  try {
    return await fn();
  } finally {
    await flag(true);
  }
}

let n = 0;
/** A bill inserted directly (no GL entry); its number is outside the BILL counter's form unless given. */
async function addBill(over: Partial<typeof vendorBills.$inferInsert> = {}) {
  n += 1;
  const [row] = await h.db
    .insert(vendorBills)
    .values({ id: newId(), billNo: `BILL-T-${n}`, vendorName: 'Nobody', billDate: '2026-12-01', currency: 'USD', fxRate: '1', subtotal: '100.00', total: '100.00', amountPaid: '0.00', status: 'OPEN', ...over })
    .returning();
  return row!;
}
const billOf = async (hd: Harness, id: string) => (await hd.db.select().from(vendorBills).where(eq(vendorBills.id, id)))[0]!;
const paymentOf = async (hd: Harness, id: string) => (await hd.db.select().from(vendorPayments).where(eq(vendorPayments.id, id)))[0]!;
const allocsOf = (hd: Harness, paymentId: string) => hd.db.select().from(vendorPaymentAllocations).where(eq(vendorPaymentAllocations.paymentId, paymentId));
const entriesOf = (hd: Harness, id: string) => hd.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'VENDOR_PAYMENT'), eq(glJournalEntries.sourceId, id)));

/** Everything a refused payment must leave untouched: the GL (entries, numbers, the VP counter), payments, allocations and every bill's paid amount. */
const written = async () => ({
  gl: await glState(h.db),
  payments: (await h.db.select({ n: count() }).from(vendorPayments))[0]!.n,
  allocations: (await h.db.select({ n: count() }).from(vendorPaymentAllocations))[0]!.n,
  bills: await h.db.select({ id: vendorBills.id, paid: vendorBills.amountPaid, status: vendorBills.status }).from(vendorBills).orderBy(asc(vendorBills.id)),
});

/** An entry's lines as [system key, money D/C, currency, fx, base D/C, memo]. */
async function stored(hd: Harness, entryId: string) {
  const rs = await hd.db
    .select({ l: glJournalLines, key: glAccounts.systemKey })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .where(eq(glJournalLines.entryId, entryId))
    .orderBy(glJournalLines.lineNo);
  return rs.map(({ l, key }) => [key, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.memo]);
}

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  await h.db.update(settings).set({ accountingAutoPostEnabled: true, lbpExchangeRate: '89500.00' }).where(eq(settings.id, 'singleton'));
  await openPeriodRow(h.db, 2026, 12);
  await openPeriodRow(h.db, 2026, 11, 'CLOSED');
}, 30_000);
afterAll(() => h.close());

describe('POST /payments', () => {
  it("POST answer {id, payment_no 'VP-20261210-001', unapplied_amount}", async () => {
    const bill = await addBill({ vendorName: 'Answer' });
    const res = await pay({ vendor_name: 'Answer', amount: '150', memo: 'rent' });
    expect(res.statusCode, res.body).toBe(200);
    const { id } = out(res);
    expect(res.json()).toEqual({ id, payment_no: 'VP-20261210-001', unapplied_amount: '50.00' });
    expect(Object.keys(res.json() as object)).toEqual(['id', 'payment_no', 'unapplied_amount']);
    expect(await paymentOf(h, id)).toMatchObject({
      paymentNo: 'VP-20261210-001', vendorName: 'Answer', paymentDate: '2026-12-10', currency: 'USD', fxRate: '1.000000', amount: '150.00', paymentSystemKey: 'CASH', unappliedAmount: '50.00', memo: 'rent',
    });
    expect((await allocsOf(h, id)).map((a) => [a.billId, a.amount])).toEqual([[bill.id, '100.00']]);
    expect(await billOf(h, bill.id)).toMatchObject({ status: 'PAID', amountPaid: '100.00' });
  });

  it("the entry's source id is the payment id", async () => {
    const res = await pay({ vendor_name: 'Source', payment_date: '2026-12-11', amount: '25.00', memo: 'deposit' });
    const { id } = out(res);
    const entries = await entriesOf(h, id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceId: id, entryDate: '2026-12-11', memo: 'Vendor payment Source deposit' });
    expect((await paymentOf(h, id)).glEntryId).toBe(entries[0]!.id);
    expect(await stored(h, entries[0]!.id)).toEqual([
      ['VENDOR_AP', '25.00', '0.00', 'USD', '1.000000', '25.00', '0.00', 'relieve AP'],
      ['CASH', '0.00', '25.00', 'USD', '1.000000', '0.00', '25.00', 'cash out'],
    ]);
  });

  it("FIFO only takes the vendor's bills in the payment's currency", async () => {
    // ids sort late, tieB, tieA: oldest first is by bill date then number, not by id
    const late = await addBill({ id: 'vb_fifo_1', vendorName: 'Fifo', billDate: '2026-12-05' });
    const tieB = await addBill({ id: 'vb_fifo_2', vendorName: 'Fifo', billDate: '2026-12-02', billNo: 'BILL-F-3' });
    const tieA = await addBill({ id: 'vb_fifo_3', vendorName: 'Fifo', billDate: '2026-12-02', billNo: 'BILL-F-2' });
    const lbp = await addBill({ vendorName: 'Fifo', billDate: '2026-11-01', currency: 'LBP', fxRate: '89500', total: '895000.00' });
    const theirs = await addBill({ vendorName: 'Fifo Co', billDate: '2026-11-01' });
    const res = await pay({ vendor_name: 'Fifo', payment_date: '2026-12-11', amount: '150.00' });
    expect(out(res).unapplied_amount).toBe('0.00');
    expect(await billOf(h, tieA.id)).toMatchObject({ status: 'PAID', amountPaid: '100.00' });
    expect(await billOf(h, tieB.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '50.00' });
    for (const b of [late, lbp, theirs]) expect(await billOf(h, b.id)).toMatchObject({ status: 'OPEN', amountPaid: '0.00' });
  });

  it('oldest first breaks a bill-date tie by number, and never orders by number across dates', async () => {
    // id order is the lock order: Tie 1 then Tie 2 (one date), Order 1 (older date, later number) then Order 2
    const tie1 = await addBill({ id: 'vb_tie_1', vendorName: 'Tie', billDate: '2026-12-03', billNo: 'BILL-TIE-1' });
    const tie2 = await addBill({ id: 'vb_tie_2', vendorName: 'Tie', billDate: '2026-12-03', billNo: 'BILL-TIE-2' });
    expect(out(await pay({ vendor_name: 'Tie', payment_date: '2026-12-11' })).unapplied_amount).toBe('0.00');
    expect([(await billOf(h, tie1.id)).status, (await billOf(h, tie2.id)).status]).toEqual(['PAID', 'OPEN']);
    const older = await addBill({ id: 'vb_ord_1', vendorName: 'Order', billDate: '2026-12-02', billNo: 'BILL-ORD-2' });
    const newer = await addBill({ id: 'vb_ord_2', vendorName: 'Order', billDate: '2026-12-05', billNo: 'BILL-ORD-1' });
    expect(out(await pay({ vendor_name: 'Order', payment_date: '2026-12-11' })).unapplied_amount).toBe('0.00');
    expect([(await billOf(h, older.id)).status, (await billOf(h, newer.id)).status]).toEqual(['PAID', 'OPEN']);
  });

  it("an LBP payment from CASH (USD) with fx_rate 89500 → the tender's 422, not the USD-only fx_rate text; nothing written", async () => {
    const before = await written();
    const res = await pay({ vendor_name: 'Mason', currency: 'LBP', amount: '895000.00', fx_rate: '89500' });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }]);
    expect(await written()).toEqual(before);
  });

  it("a paying account with no currency counts as USD: an LBP payment from it → 422 'cannot settle a LBP document with USD cash; …', nothing written", async () => {
    const petty = await systemAccountId(h.db, 'CASH_PETTY');
    await h.db.update(glAccounts).set({ currency: null }).where(eq(glAccounts.id, petty));
    try {
      const before = await written();
      const res = await pay({ vendor_name: 'Mason', currency: 'LBP', amount: '895000.00', payment_system_key: 'CASH_PETTY' });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }]);
      expect(await written()).toEqual(before);
    } finally {
      await h.db.update(glAccounts).set({ currency: 'USD' }).where(eq(glAccounts.id, petty));
    }
  });

  it('with no settings row: an LBP payment from CASH_LBP without fx_rate takes 1.000000 (no posting)', async () => {
    const [row] = await h.db.select().from(settings);
    await h.db.delete(settings);
    try {
      const res = await pay({ vendor_name: 'No settings', currency: 'LBP', amount: '1000.00', payment_system_key: 'CASH_LBP' });
      expect(res.statusCode, res.body).toBe(200);
      expect(await paymentOf(h, out(res).id)).toMatchObject({ currency: 'LBP', fxRate: '1.000000', unappliedAmount: '1000.00', glEntryId: null });
    } finally {
      await h.db.delete(settings);
      await h.db.insert(settings).values(row!);
    }
  });

  it("a body without payment_system_key or memo pays from CASH with memo ''", async () => {
    const res = await pay({ vendor_name: 'Default', payment_date: '2026-12-11', amount: '30.00' });
    const p = await paymentOf(h, out(res).id);
    expect([p.paymentSystemKey, p.memo]).toEqual(['CASH', '']);
    expect((await stored(h, p.glEntryId!))[1]).toEqual(['CASH', '0.00', '30.00', 'USD', '1.000000', '0.00', '30.00', 'cash out']);
  });

  it('an LBP payment of 895,000 from CASH_LBP with no fx_rate and no open bill → the settings rate 89500.000000; the AP check subtracts 10.00', async () => {
    const before = (await call(h, admin, 'GET', '/verify')).json() as Verify;
    const res = await pay({ vendor_name: 'Rest', payment_date: '2026-12-11', currency: 'LBP', amount: '895000.00', payment_system_key: 'CASH_LBP' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await paymentOf(h, out(res).id)).toMatchObject({ fxRate: '89500.000000', unappliedAmount: '895000.00', paymentSystemKey: 'CASH_LBP' });
    expect(((await call(h, admin, 'GET', '/verify')).json() as Verify).subledger).toBe(minus(before.subledger, '10'));
  });

  it("a paying account that is not seeded → 422 'GL account CASH_PETTY not seeded', also with auto-posting off", async () => {
    const petty = await systemAccountId(h.db, 'CASH_PETTY');
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, petty));
    try {
      const before = await written();
      for (const res of [await pay({ payment_system_key: 'CASH_PETTY' }), await postingOff(() => pay({ payment_system_key: 'CASH_PETTY' }))]) {
        expect([res.statusCode, res.json()]).toEqual([422, { detail: 'GL account CASH_PETTY not seeded' }]);
      }
      expect(await written()).toEqual(before);
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'CASH_PETTY' }).where(eq(glAccounts.id, petty));
    }
  });
});

describe('S1: hand-picked bills', () => {
  let usd50: Awaited<ReturnType<typeof addBill>>;
  let usd100: typeof usd50;
  let lbp: typeof usd50;
  let theirs: typeof usd50;
  let voided: typeof usd50;
  beforeAll(async () => {
    usd50 = await addBill({ vendorName: 'Mason', billNo: 'BILL-20261205-001', billDate: '2026-12-05', total: '50.00' });
    usd100 = await addBill({ vendorName: 'Mason', billNo: 'BILL-20261205-002', billDate: '2026-12-05' });
    lbp = await addBill({ vendorName: 'Mason', billNo: 'BILL-20261205-003', billDate: '2026-12-05', currency: 'LBP', fxRate: '89500', total: '895000.00' });
    theirs = await addBill({ vendorName: 'Other', billNo: 'BILL-20261205-004', billDate: '2026-12-05' });
    voided = await addBill({ vendorName: 'Mason', billNo: 'BILL-20261205-005', billDate: '2026-12-05', status: 'VOID' });
  });

  it('pick 60 of 100 on a payment of 100 → 40.00 unapplied; that bill PARTIAL, the older one untouched', async () => {
    const older = await addBill({ vendorName: 'Picker', billDate: '2026-11-01' });
    const bill = await addBill({ vendorName: 'Picker', billDate: '2026-12-01' });
    const res = await pay({ vendor_name: 'Picker', payment_date: '2026-12-11', allocations: [{ bill_id: bill.id, amount: '60.00' }] });
    expect(out(res).unapplied_amount).toBe('40.00');
    expect(await billOf(h, bill.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '60.00' });
    expect(await billOf(h, older.id)).toMatchObject({ status: 'OPEN', amountPaid: '0.00' });
  });

  const pick = (bill: { id: string }, amount: string) => ({ bill_id: bill.id, amount });
  const cases: Array<[string, () => Record<string, unknown>, number, string]> = [
    ['an unknown bill', () => ({ allocations: [{ bill_id: 'nope', amount: '10.00' }] }), 422, 'Bill not found for allocation 1.'],
    ["another vendor's bill", () => ({ allocations: [pick(theirs, '10.00')] }), 422, 'Bill not found for allocation 1.'],
    ['an LBP bill under a USD payment', () => ({ allocations: [pick(lbp, '10.00')] }), 422, 'settlement recorded in USD cannot be applied to a LBP document — record it in LBP'],
    ['a repeat', () => ({ allocations: [pick(usd50, '10.00'), pick(usd50, '10.00')] }), 422, 'Allocation 2 repeats an earlier bill.'],
    ['a VOID bill', () => ({ allocations: [pick(voided, '10.00')] }), 409, 'Bill BILL-20261205-005 is void.'],
    ['60.00 on 50.00 owed', () => ({ allocations: [pick(usd50, '60.00')] }), 409, 'Cannot apply 60.00 to bill BILL-20261205-001: only 50.00 is owed.'],
    ['150.00 of allocations on a 100.00 payment', () => ({ allocations: [pick(usd100, '100.00'), pick(usd50, '50.00')] }), 422, 'Allocations total 150.00 is more than the payment of 100.00.'],
    [
      'with auto-posting on, an LBP bill hand-picked under an LBP payment from CASH',
      () => ({ currency: 'LBP', amount: '895000.00', allocations: [pick(lbp, '895000.00')] }),
      422,
      'cannot settle a LBP document with USD cash; use a LBP cash account',
    ],
  ];

  it.each(cases)('%s → its exact text; no payment, no bill change, no VP number', async (_name, over, status, detail) => {
    const before = await written();
    const res = await pay({ vendor_name: 'Mason', ...over() });
    expect([res.statusCode, res.json()]).toEqual([status, { detail }]);
    expect(await written()).toEqual(before);
  });

  // controller ruling (owner decision 4, as Task 3's R5): the tender check runs whatever the auto-posting switch
  it.each<[string, () => Record<string, unknown>]>([
    ['hand-picked', () => ({ allocations: [pick(lbp, '895000.00')] })],
    ['oldest first', () => ({})],
  ])("auto-posting off: an LBP payment from CASH (USD) against an LBP bill, %s → 422 'cannot settle a LBP document with USD cash; use a LBP cash account', nothing written", async (_name, over) => {
    const before = await written();
    const res = await postingOff(() => pay({ vendor_name: 'Mason', currency: 'LBP', amount: '895000.00', ...over() }));
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }]);
    expect(await written()).toEqual(before);
  });

  it('auto-posting off: a USD payment from CASH_LBP → 200, the bill PAID, no entry', async () => {
    const bill = await addBill({ vendorName: 'Drawer' });
    const res = await postingOff(() => pay({ vendor_name: 'Drawer', payment_date: '2026-12-11', payment_system_key: 'CASH_LBP' }));
    expect([res.statusCode, out(res).unapplied_amount]).toEqual([200, '0.00']);
    expect(await paymentOf(h, out(res).id)).toMatchObject({ currency: 'USD', fxRate: '89500.000000', paymentSystemKey: 'CASH_LBP', glEntryId: null });
    expect(await billOf(h, bill.id)).toMatchObject({ status: 'PAID', amountPaid: '100.00' });
  });
});

describe('refusals', () => {
  const cases: Array<[string, Record<string, unknown>, string | Partial<Issue>]> = [
    ['a USD payment from CASH with fx_rate 2', { fx_rate: '2' }, 'fx_rate must be 1 when the payment and the cash account are both in USD.'],
    ["payment_system_key 'AR'", { payment_system_key: 'AR' }, "Invalid payment_system_key 'AR'"],
    ["currency 'EUR'", { currency: 'EUR' }, "Invalid currency 'EUR'"],
    ['amount 0', { amount: '0' }, { type: 'greater_than', loc: ['body', 'amount'], ctx: { gt: 0 } }],
    ['an allocation without bill_id', { allocations: [{ amount: '5.00' }] }, { type: 'missing', loc: ['body', 'allocations', 0, 'bill_id'] }],
    ['501 allocations', { allocations: Array.from({ length: 501 }, () => ({ bill_id: 'x', amount: '1.00' })) }, { type: 'too_long', loc: ['body', 'allocations'], ctx: { field_type: 'List', max_length: 500, actual_length: 501 } }],
    [
      'an LBP payment at fx_rate 0.000001 (R8: not a 500)',
      { currency: 'LBP', payment_system_key: 'CASH_LBP', fx_rate: '0.000001', amount: '10000000000' },
      'Payment is too large: VENDOR_AP base 10000000000000000.00 is above 9999999999999999.99.',
    ],
    [
      'a USD 9,999,999,999,999,999.99 payment from CASH_LBP at fx_rate 2',
      { payment_system_key: 'CASH_LBP', fx_rate: '2', amount: '9999999999999999.99' },
      'Payment is too large: cash 19999999999999999.98 is above 9999999999999999.99.',
    ],
    ['owner decision 4: an LBP payment from CASH, oldest first, with auto-posting on', { currency: 'LBP', amount: '895000.00' }, 'cannot settle a LBP document with USD cash; use a LBP cash account'],
    ['a payment dated in a month with no period', { payment_date: '2027-01-05' }, 'No accounting period for 2027-01. Open it first.'],
    ['a payment dated in a closed month (G10)', { payment_date: '2026-11-20' }, 'Accounting period 2026-11 is CLOSED.'],
  ];

  it.each(cases)('%s → 422 with its exact text; nothing written', async (_name, over, expected) => {
    const before = await written();
    const res = await pay(over);
    expect(res.statusCode, res.body).toBe(422);
    if (typeof expected === 'string') expect(res.json()).toEqual({ detail: expected });
    else expect(issues(res)).toEqual([expect.objectContaining(expected)]);
    expect(await written()).toEqual(before);
  });
});

describe('concurrency', () => {
  it("two FIFO payments of 80.00 on Landlord's 100.00 + 50.00 at once → serial result: b1 PAID, b2 PAID, 10.00 unapplied in all", async () => {
    const b1 = await addBill({ id: 'vb_race_1', vendorName: 'Landlord', billDate: '2026-12-01' });
    const b2 = await addBill({ id: 'vb_race_2', vendorName: 'Landlord', billDate: '2026-12-02', total: '50.00' });
    const one = () => pay({ vendor_name: 'Landlord', payment_date: '2026-12-12', amount: '80.00' });
    const res = await race(h, 'vendor_bills', b1.id, () => [one(), one()]);
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(res.map((r) => out(r).unapplied_amount).sort()).toEqual(['0.00', '10.00']);
    expect(await billOf(h, b1.id)).toMatchObject({ status: 'PAID', amountPaid: '100.00' });
    expect(await billOf(h, b2.id)).toMatchObject({ status: 'PAID', amountPaid: '50.00' });
    const allocs = (await Promise.all(res.map((r) => allocsOf(h, out(r).id)))).flat().map((a) => a.amount).sort();
    expect(allocs).toEqual(['20.00', '50.00', '80.00']);
  });

  it('a FIFO payment and a hand-picked payment on bills [A, B] whose FIFO order is B, A → both 200, no 40P01', async () => {
    const a = await addBill({ id: 'vb_dl_a', vendorName: 'Deadlock', billDate: '2026-12-02' });
    const b = await addBill({ id: 'vb_dl_b', vendorName: 'Deadlock', billDate: '2026-12-01' });
    const picked = () => pay({ vendor_name: 'Deadlock', payment_date: '2026-12-13', amount: '60.00', allocations: [{ bill_id: a.id, amount: '30.00' }, { bill_id: b.id, amount: '30.00' }] });
    const fifo = () => pay({ vendor_name: 'Deadlock', payment_date: '2026-12-13', amount: '50.00' });
    // A held: the hand-picked payment queues on A first; locking FIFO in its own order would take B, wait on A, and deadlock with it
    const [p, q] = await queued(h, 'vendor_bills', a.id, picked, fifo);
    expect([p.statusCode, q.statusCode], `${p.body} ${q.body}`).toEqual([200, 200]);
    expect([out(p).unapplied_amount, out(q).unapplied_amount]).toEqual(['0.00', '0.00']);
    expect(await billOf(h, a.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '30.00' });
    expect(await billOf(h, b.id)).toMatchObject({ status: 'PARTIAL', amountPaid: '80.00' });
  });

  it('a payment holds its bills FOR NO KEY UPDATE', async () => {
    // FIFO 60.00: the first bill is paid, the second only locked
    const first = await addBill({ vendorName: 'Held', billDate: '2026-12-01' });
    const second = await addBill({ vendorName: 'Held', billDate: '2026-12-02' });
    const hold = await holdRowLock(h.url, 'gl_journal_chain_head', '1');
    let pending: ReturnType<typeof pay> | undefined;
    try {
      pending = pay({ vendor_name: 'Held', payment_date: '2026-12-14', amount: '60.00' });
      await waitForLockWaiters(h.url, 1, 'gl_journal_chain_head');
      await heldNoKeyUpdate(h.url, 'vendor_bills', first.id);
      await heldNoKeyUpdate(h.url, 'vendor_bills', second.id);
    } finally {
      await hold.release();
    }
    expect((await pending!).statusCode).toBe(200);
  });
});

describe('access', () => {
  const ROUTES: Array<[Method, string]> = [['POST', '/payments'], ['GET', '/verify']];
  const body = (m: Method) => (m === 'POST' ? { vendor_name: 'Access', payment_date: '2026-12-15', amount: '1.00' } : undefined);

  it('no session → 401 "Not authenticated"', async () => {
    for (const [m, url] of ROUTES) {
      const res = await call(h, null, m, url, body(m));
      expect([res.statusCode, res.json()], `${m} ${url}`).toEqual([401, { detail: 'Not authenticated' }]);
    }
  });

  it('a cashier → 403 "Accounting access required"; an accountant → 200', async () => {
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    const accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
    for (const [m, url] of ROUTES) {
      const res = await call(h, cashier, m, url, body(m));
      expect([res.statusCode, res.json()], `${m} ${url}`).toEqual([403, { detail: 'Accounting access required' }]);
      expect((await call(h, accountant, m, url, body(m))).statusCode, `${m} ${url}`).toBe(200);
    }
  });

  it('a NUL in vendor_name → 422, nothing written', async () => {
    const before = await written();
    const res = await pay({ vendor_name: 'a\0b' });
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'value_error', loc: ['body', 'vendor_name'] })]);
    expect(await written()).toEqual(before);
  });
});

describe('the Python ports and the AP check (a fresh database)', () => {
  let f: Harness;
  let cookie: string;
  const post = (url: string, payload: object) => call(f, cookie, 'POST', url, payload);
  const verify = async () => (await call(f, cookie, 'GET', '/verify')).json() as Verify;
  const rent = (amount: string, description = 'rent') => [{ description, expense_system_key: 'RENT_EXPENSE', amount }];

  beforeAll(async () => {
    f = await accountingHarness();
    cookie = await adminCookie(f.app);
    await f.db.update(settings).set({ accountingAutoPostEnabled: true, lbpExchangeRate: '89500.00' }).where(eq(settings.id, 'singleton'));
    await openPeriodRow(f.db, 2026, 6);
  }, 30_000);
  afterAll(() => f.close());

  // first: it settles in full, so the AP check is back at 0.00 for the FIFO port
  it("the FX port end to end: FX_GAIN 27.17, no FX_LOSS line, verify gl '0.00' matches", async () => {
    const bill = await post('/bills', { vendor_name: 'LBP Supplier', bill_date: '2026-06-05', memo: 'lbp', currency: 'LBP', fx_rate: '89500', lines: rent('89500000') });
    expect(bill.statusCode, bill.body).toBe(200);
    const res = await post('/payments', { vendor_name: 'LBP Supplier', payment_date: '2026-06-06', amount: '89500000', payment_system_key: 'CASH_LBP', memo: 'pay', currency: 'LBP', fx_rate: '92000' });
    expect(res.statusCode, res.body).toBe(200);
    const p = await paymentOf(f, out(res).id);
    expect(p).toMatchObject({ fxRate: '92000.000000', unappliedAmount: '0.00' });
    expect(await stored(f, p.glEntryId!)).toEqual([
      ['VENDOR_AP', '89500000.00', '0.00', 'LBP', '89500.000000', '1000.00', '0.00', 'relieve AP'],
      ['CASH_LBP', '0.00', '89500000.00', 'LBP', '92000.000000', '0.00', '972.83', 'cash out'],
      ['FX_GAIN', '0.00', '27.17', 'USD', '1.000000', '0.00', '27.17', 'realized FX gain'],
    ]);
    const fxLoss = await systemAccountId(f.db, 'FX_LOSS');
    expect((await f.db.select({ n: count() }).from(glJournalLines).where(eq(glJournalLines.accountId, fxLoss)))[0]!.n).toBe(0);
    expect(await billOf(f, (bill.json() as { id: string }).id)).toMatchObject({ status: 'PAID', amountPaid: '89500000.00' });
    expect((await tbOracle(f.db, '2026-06-30')).balanced).toBe(true);
    expect(await verify()).toEqual({ gl: '0.00', subledger: '0.00', matches: true });
  });

  it("FIFO port: 100.00 and 50.00 owed to Landlord, 120.00 paid → b1 PAID, b2 PARTIAL 20.00, unapplied '0.00', verify {gl '30.00', subledger '30.00', matches true}", async () => {
    const b1 = await post('/bills', { vendor_name: 'Landlord', bill_date: '2026-06-01', lines: rent('100', 'a') });
    const b2 = await post('/bills', { vendor_name: 'Landlord', bill_date: '2026-06-02', lines: rent('50', 'b') });
    const res = await post('/payments', { vendor_name: 'Landlord', payment_date: '2026-06-05', amount: '120' });
    expect(res.statusCode, res.body).toBe(200);
    expect(out(res).unapplied_amount).toBe('0.00');
    expect(await billOf(f, (b1.json() as { id: string }).id)).toMatchObject({ status: 'PAID', amountPaid: '100.00' });
    expect(await billOf(f, (b2.json() as { id: string }).id)).toMatchObject({ status: 'PARTIAL', amountPaid: '20.00' });
    expect((await stored(f, (await paymentOf(f, out(res).id)).glEntryId!)).map((r) => r.slice(0, 3))).toEqual([['VENDOR_AP', '100.00', '0.00'], ['VENDOR_AP', '20.00', '0.00'], ['CASH', '0.00', '120.00']]);
    expect(await verify()).toEqual({ gl: '30.00', subledger: '30.00', matches: true });
  });

  it('a payment with no open bills → all unapplied; verify subtracts it', async () => {
    const before = await verify();
    const res = await post('/payments', { vendor_name: 'Nobody', payment_date: '2026-06-07', amount: '20.00' });
    expect(out(res).unapplied_amount).toBe('20.00');
    expect(await allocsOf(f, out(res).id)).toEqual([]);
    expect(await verify()).toEqual({ gl: minus(before.gl, '20'), subledger: minus(before.subledger, '20'), matches: true });
  });

  it('verify: a USD payment from CASH_LBP leaves 20.00 unapplied → subledger −20.00, not −0.00 (Python divided by 89500)', async () => {
    const before = await verify();
    const res = await post('/payments', { vendor_name: 'Nobody', payment_date: '2026-06-08', amount: '20.00', payment_system_key: 'CASH_LBP' });
    expect(await paymentOf(f, out(res).id)).toMatchObject({ currency: 'USD', fxRate: '89500.000000', unappliedAmount: '20.00' });
    expect(await verify()).toEqual({ gl: minus(before.gl, '20'), subledger: minus(before.subledger, '20'), matches: true });
  });
});

describe("the AP check's rounding (a fresh database)", () => {
  let g: Harness;
  let cookie: string;
  beforeAll(async () => {
    g = await accountingHarness();
    cookie = await adminCookie(g.app);
    await g.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
    await openPeriodRow(g.db, 2026, 6);
  }, 30_000);
  afterAll(() => g.close());

  // each bill's VENDOR_AP line is 10,000 ÷ 89,500 = 0.1117 → 0.11; the subledger rounds 30,000 ÷ 89,500 = 0.3352 once → 0.34
  it("the AP check keeps Python's rounding: three open 10,000 LBP bills at 89500 → gl 0.33, subledger 0.34, matches false (parity; see the accountant list)", async () => {
    for (const bill_date of ['2026-06-01', '2026-06-02', '2026-06-03']) {
      const lines = [{ description: 'fuel', expense_system_key: 'UTILITIES_EXPENSE', amount: '10000' }];
      const res = await call(g, cookie, 'POST', '/bills', { vendor_name: 'Generator', bill_date, currency: 'LBP', fx_rate: '89500', lines });
      expect(res.statusCode, res.body).toBe(200);
    }
    expect((await call(g, cookie, 'GET', '/verify')).json()).toEqual({ gl: '0.33', subledger: '0.34', matches: false });
  });
});
