import { and, asc, count, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fiscalYearClosed } from '../../../src/core/gl.js';
import { newId } from '../../../src/core/ids.js';
import { closeYear } from '../../../src/core/period-close.js';
import { glAccounts, glJournalEntries, glJournalLines, glPeriods, inventoryLedger, settings, taxCodes, vendorBillLines, vendorBills } from '../../../src/db/schema.js';
import { adminCookie, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, glState, issues, openPeriodRow, postManual, systemAccountId, type Issue } from '../../helpers/gl.js';
import { addSupplier } from '../../helpers/stock.js';

const BASE = '/api/accounting/expenses';
type Method = 'GET' | 'POST';
let h: Harness;
let admin: string;
let actor: string;
let asset: string;
let plain: string;
let standard: string;

const send = (cookie: string | null, method: Method, url: string, payload?: unknown) =>
  h.app.inject({ method, url: BASE + url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const line = (key: string, amount: string, description = '') => ({ description, expense_system_key: key, amount });
const bill = (over: Record<string, unknown> = {}) => ({ vendor_name: 'Landlord', bill_date: '2026-12-05', lines: [line('RENT_EXPENSE', '100')], ...over });
const post = (over: Record<string, unknown> = {}, cookie: string | null = admin) => send(cookie, 'POST', '/bills', bill(over));

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
async function postingOff<T>(fn: () => Promise<T>): Promise<T> {
  await flag(false);
  try {
    return await fn();
  } finally {
    await flag(true);
  }
}

const billRow = async (id: string) => (await h.db.select().from(vendorBills).where(eq(vendorBills.id, id)))[0]!;
const billEntries = (id: string) => h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'VENDOR_BILL'), eq(glJournalEntries.sourceId, id)));
const nRows = async (t: typeof vendorBills | typeof vendorBillLines) => (await h.db.select({ n: count() }).from(t))[0]!.n;
/** Everything a refused bill must leave untouched: the GL (entries, numbers, the BILL counter), bills and bill lines. */
const written = async () => ({ gl: await glState(h.db), bills: await nRows(vendorBills), lines: await nRows(vendorBillLines) });

/** An entry's lines as [system key, money D/C, currency, fx, base D/C, memo]. */
async function stored(entryId: string) {
  const rs = await h.db
    .select({ l: glJournalLines, key: glAccounts.systemKey })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .where(eq(glJournalLines.entryId, entryId))
    .orderBy(glJournalLines.lineNo);
  return rs.map(({ l, key }) => [key, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.memo]);
}

/** Posts the bill, expects 200, and returns its row and its stored entry lines. */
async function posted(over: Record<string, unknown>) {
  const res = await post(over);
  expect(res.statusCode, res.body).toBe(200);
  const row = await billRow(res.json().id);
  return { res, row, lines: row.glEntryId === null ? [] : await stored(row.glEntryId) };
}

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  actor = await adminId(h.db);
  asset = newId();
  plain = newId();
  await h.db.insert(glAccounts).values([
    { id: asset, code: '900001', name: 'Test asset', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', isActive: true },
    { id: plain, code: '900002', name: 'Expense without a key', type: 'EXPENSE', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', isActive: true },
  ]);
  standard = (await h.db.select({ id: taxCodes.id }).from(taxCodes).where(eq(taxCodes.code, 'STANDARD')))[0]!.id;
  await openPeriodRow(h.db, 2026, 12);
  await flag(true);
}, 30_000);
afterAll(() => h.close());

describe('POST /bills', () => {
  it("POST /bills on credit → {id, bill_no 'BILL-20261201-001', total '1500.00', status 'OPEN'}; one VENDOR_BILL entry with source id = the bill id, dated 2026-12-01, memo 'Vendor bill Landlord rent'", async () => {
    const res = await post({ bill_date: '2026-12-01', memo: 'rent', lines: [line('RENT_EXPENSE', '1500', 'June rent')] });
    expect(res.statusCode).toBe(200);
    const id = res.json().id as string;
    expect(res.json()).toEqual({ id, bill_no: 'BILL-20261201-001', total: '1500.00', status: 'OPEN' });
    expect(Object.keys(res.json())).toEqual(['id', 'bill_no', 'total', 'status']);
    const entries = await billEntries(id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ entryDate: '2026-12-01', memo: 'Vendor bill Landlord rent', actorUserId: actor, reversesEntryId: null });
    expect(await billRow(id)).toMatchObject({
      billNo: 'BILL-20261201-001', vendorName: 'Landlord', supplierId: null, billDate: '2026-12-01', dueDate: null, currency: 'USD', fxRate: '1.000000',
      subtotal: '1500.00', vatAmount: '0.00', total: '1500.00', amountPaid: '0.00', status: 'OPEN', paymentSystemKey: null, taxCodeId: null, memo: 'rent', glEntryId: entries[0]!.id,
    });
    expect(await h.db.select().from(vendorBillLines).where(eq(vendorBillLines.billId, id))).toMatchObject([
      { description: 'June rent', expenseAccountId: await systemAccountId(h.db, 'RENT_EXPENSE'), amount: '1500.00' },
    ]);
    expect(await stored(entries[0]!.id)).toEqual([
      ['RENT_EXPENSE', '1500.00', '0.00', 'USD', '1.000000', '1500.00', '0.00', 'June rent'],
      ['VENDOR_AP', '0.00', '1500.00', 'USD', '1.000000', '0.00', '1500.00', 'vendor AP'],
    ]);
    const ledger = await h.db.select().from(inventoryLedger).where(and(eq(inventoryLedger.eventType, 'GL_ENTRY_POSTED'), eq(inventoryLedger.refId, entries[0]!.id)));
    expect(ledger).toHaveLength(1);
  });

  it('paid now → PAID with amount_paid = total; the supplier and due date are stored', async () => {
    const s = await addSupplier(h.db);
    const { res, row, lines } = await posted({ vendor_name: 'Cafe', supplier_id: s.id, due_date: '2026-12-31', payment_system_key: 'CASH', lines: [line('OFFICE_EXPENSE', '40', 'snacks')] });
    expect(res.json()).toMatchObject({ total: '40.00', status: 'PAID' });
    expect(row).toMatchObject({ amountPaid: '40.00', total: '40.00', status: 'PAID', paymentSystemKey: 'CASH', supplierId: s.id, dueDate: '2026-12-31' });
    expect(lines).toEqual([
      ['OFFICE_EXPENSE', '40.00', '0.00', 'USD', '1.000000', '40.00', '0.00', 'snacks'],
      ['CASH', '0.00', '40.00', 'USD', '1.000000', '0.00', '40.00', 'paid'],
    ]);
  });

  it('auto-posting off → no entry, gl_entry_id null, still PAID', async () => {
    const before = (await glState(h.db)).entries;
    const { row } = await postingOff(() => posted({ payment_system_key: 'BANK' }));
    expect(row).toMatchObject({ status: 'PAID', amountPaid: '100.00', glEntryId: null, paymentSystemKey: 'BANK' });
    expect(await billEntries(row.id)).toEqual([]);
    expect((await glState(h.db)).entries).toBe(before);
  });

  it("no tax code → vat_amount '0.00', subtotal = total '40.00'; no memo → memo '', the entry 'Vendor bill Cafe '", async () => {
    const { row } = await posted({ vendor_name: 'Cafe', payment_system_key: 'CASH', lines: [line('OFFICE_EXPENSE', '40', 'x')] });
    expect(row).toMatchObject({ vatAmount: '0.00', subtotal: '40.00', total: '40.00', taxCodeId: null, memo: '' });
    expect((await billEntries(row.id)).map((e) => e.memo)).toEqual(['Vendor bill Cafe ']);
  });

  it("STANDARD 11% on 1000.00 → subtotal 1000.00, vat 110.00, total 1110.00; DR VAT_RECEIVABLE 110.00 'input VAT'", async () => {
    const { res, row, lines } = await posted({ tax_code_id: standard, lines: [line('RENT_EXPENSE', '1000', 'rent')] });
    expect(res.json()).toMatchObject({ total: '1110.00', status: 'OPEN' });
    expect(row).toMatchObject({ subtotal: '1000.00', vatAmount: '110.00', total: '1110.00', taxCodeId: standard });
    expect(lines).toEqual([
      ['RENT_EXPENSE', '1000.00', '0.00', 'USD', '1.000000', '1000.00', '0.00', 'rent'],
      ['VAT_RECEIVABLE', '110.00', '0.00', 'USD', '1.000000', '110.00', '0.00', 'input VAT'],
      ['VENDOR_AP', '0.00', '1110.00', 'USD', '1.000000', '0.00', '1110.00', 'vendor AP'],
    ]);
  });

  it('an LBP bill without fx_rate takes the settings rate (89500.000000)', async () => {
    const { row } = await posted({ currency: 'LBP', lines: [line('UTILITIES_EXPENSE', '895000')] });
    expect(row).toMatchObject({ currency: 'LBP', fxRate: '89500.000000', total: '895000.00' });
  });
});

describe('S2: paid now in the tender’s own currency', () => {
  it('8,950,000 LBP at 89,500 paid from CASH_LBP → DR UTILITIES 100.00 / 8950000.00; CR CASH_LBP 100.00 / 8950000.00 LBP', async () => {
    const { row, lines } = await posted({ currency: 'LBP', fx_rate: '89500', payment_system_key: 'CASH_LBP', lines: [line('UTILITIES_EXPENSE', '8950000', 'power')] });
    expect(row).toMatchObject({ status: 'PAID', amountPaid: '8950000.00', fxRate: '89500.000000' });
    expect(lines).toEqual([
      ['UTILITIES_EXPENSE', '8950000.00', '0.00', 'LBP', '89500.000000', '100.00', '0.00', 'power'],
      ['CASH_LBP', '0.00', '8950000.00', 'LBP', '89500.000000', '0.00', '100.00', 'paid'],
    ]);
  });

  it("a USD 100.00 bill paid from CASH_LBP → CR CASH_LBP 8950000.00 at the settings' rate, base 100.00", async () => {
    const { lines } = await posted({ payment_system_key: 'CASH_LBP' });
    expect(lines).toEqual([
      ['RENT_EXPENSE', '100.00', '0.00', 'USD', '1.000000', '100.00', '0.00', 'expense'],
      ['CASH_LBP', '0.00', '8950000.00', 'LBP', '89500.000000', '0.00', '100.00', 'paid'],
    ]);
  });

  it("payment_system_key 'SALES_REVENUE' → 422 \"Invalid payment_system_key 'SALES_REVENUE'\", nothing written", async () => {
    const before = await written();
    const res = await post({ payment_system_key: 'SALES_REVENUE' });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: "Invalid payment_system_key 'SALES_REVENUE'" }]);
    expect(await written()).toEqual(before);
  });

  it('an LBP bill paid from CASH with auto-posting on → 422 naming an LBP cash account; no bill, no entry, no BILL number used', async () => {
    const before = await written();
    const res = await post({ currency: 'LBP', payment_system_key: 'CASH', lines: [line('UTILITIES_EXPENSE', '8950000')] });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }]);
    expect(await written()).toEqual(before);
  });

  it("R5: the same with auto-posting off → 422 'cannot settle a LBP document with USD cash; use a LBP cash account', nothing written", async () => {
    const before = await written();
    const res = await postingOff(() => post({ currency: 'LBP', payment_system_key: 'CASH', lines: [line('UTILITIES_EXPENSE', '8950000')] }));
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }]);
    expect(await written()).toEqual(before);
  });

  it('R5: auto-posting off: a USD bill paid from CASH_LBP → 200 PAID', async () => {
    const { row } = await postingOff(() => posted({ payment_system_key: 'CASH_LBP' }));
    expect(row).toMatchObject({ status: 'PAID', amountPaid: '100.00', paymentSystemKey: 'CASH_LBP', glEntryId: null });
  });

  it("a USD 9,999,999,999,999,999.99 bill paid from CASH_LBP → 422 'Bill is too large: cash 894999999999999999105.00 is above …', nothing written", async () => {
    const before = await written();
    const res = await post({ payment_system_key: 'CASH_LBP', lines: [line('RENT_EXPENSE', '9999999999999999.99')] });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Bill is too large: cash 894999999999999999105.00 is above 9999999999999999.99.' }]);
    expect(await written()).toEqual(before);
  });

  it("a paying account that is not seeded → 422 'GL account CASH_PETTY not seeded', even with auto-posting off", async () => {
    const petty = await systemAccountId(h.db, 'CASH_PETTY');
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, petty));
    try {
      const before = await written();
      for (const res of [await post({ payment_system_key: 'CASH_PETTY' }), await postingOff(() => post({ payment_system_key: 'CASH_PETTY' }))]) {
        expect([res.statusCode, res.json()]).toEqual([422, { detail: 'GL account CASH_PETTY not seeded' }]);
      }
      expect(await written()).toEqual(before);
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'CASH_PETTY' }).where(eq(glAccounts.id, petty));
    }
  });

  it("a paying account with no currency counts as USD: an LBP bill paid from it → 422 'cannot settle a LBP document with USD cash; …', nothing written", async () => {
    const petty = await systemAccountId(h.db, 'CASH_PETTY');
    await h.db.update(glAccounts).set({ currency: null }).where(eq(glAccounts.id, petty));
    try {
      const before = await written();
      const res = await post({ currency: 'LBP', payment_system_key: 'CASH_PETTY', lines: [line('UTILITIES_EXPENSE', '8950000')] });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }]);
      expect(await written()).toEqual(before);
    } finally {
      await h.db.update(glAccounts).set({ currency: 'USD' }).where(eq(glAccounts.id, petty));
    }
  });

  it('with no settings row: an LBP bill without fx_rate takes 1.000000, and a USD bill paid from CASH_LBP → 200 PAID (no posting)', async () => {
    const [row] = await h.db.select().from(settings);
    await h.db.delete(settings);
    try {
      const lbp = await posted({ currency: 'LBP', lines: [line('UTILITIES_EXPENSE', '895000')] });
      expect(lbp.row).toMatchObject({ currency: 'LBP', fxRate: '1.000000', total: '895000.00', glEntryId: null });
      const usd = await posted({ payment_system_key: 'CASH_LBP' });
      expect(usd.row).toMatchObject({ currency: 'USD', status: 'PAID', amountPaid: '100.00', paymentSystemKey: 'CASH_LBP', glEntryId: null });
    } finally {
      await h.db.delete(settings);
      await h.db.insert(settings).values(row!);
    }
  });
});

describe('G5: multi-line LBP bills balance', () => {
  it('POST a three-line LBP bill → 200 and a balanced entry (bases 0.12, 0.11, 0.11; VENDOR_AP 0.34)', async () => {
    const office = await systemAccountId(h.db, 'OFFICE_EXPENSE');
    const lines = [line('RENT_EXPENSE', '10000'), { expense_account_id: office, amount: '10000' }, { expense_account_id: '', expense_system_key: 'MISC_EXPENSE', amount: '10000' }];
    const { res, row, lines: gl } = await posted({ currency: 'LBP', fx_rate: '89500', lines });
    expect(res.json()).toMatchObject({ total: '30000.00', status: 'OPEN' });
    expect(row.glEntryId).not.toBeNull();
    expect(gl).toEqual([
      ['RENT_EXPENSE', '10000.00', '0.00', 'LBP', '89500.000000', '0.12', '0.00', 'expense'],
      ['OFFICE_EXPENSE', '10000.00', '0.00', 'LBP', '89500.000000', '0.11', '0.00', 'expense'],
      ['MISC_EXPENSE', '10000.00', '0.00', 'LBP', '89500.000000', '0.11', '0.00', 'expense'],
      ['VENDOR_AP', '0.00', '30000.00', 'LBP', '89500.000000', '0.00', '0.34', 'vendor AP'],
    ]);
  });

  it("R15: a 4 × 448 LBP bill → the engine's 422 'Amounts cannot be negative (line 0: base_debit -0.01).', nothing written", async () => {
    const before = await written();
    const res = await post({ currency: 'LBP', fx_rate: '89500', lines: Array.from({ length: 4 }, () => line('RENT_EXPENSE', '448')) });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Amounts cannot be negative (line 0: base_debit -0.01).' }]);
    expect(await written()).toEqual(before);
  });
});

describe('refusals', () => {
  const long = 'x'.repeat(256);
  const cases: Array<[string, () => Record<string, unknown>, string | Partial<Issue>]> = [
    ['an unknown expense account', () => ({ lines: [{ expense_account_id: 'nope', amount: '1' }] }), 'Expense account not found'],
    ['both account fields null', () => ({ lines: [{ expense_account_id: null, expense_system_key: null, amount: '1' }] }), 'Expense account not found'],
    ['both null after a line naming an account that has no system key', () => ({ lines: [{ expense_account_id: plain, amount: '1' }, { amount: '1' }] }), 'Expense account not found'],
    ['an ASSET account', () => ({ lines: [{ expense_account_id: asset, amount: '1' }] }), 'Account 900001 is not an EXPENSE account'],
    ['an unknown tax code', () => ({ tax_code_id: 'nope' }), 'Tax code not found'],
    ['an unknown supplier', () => ({ supplier_id: 'nope' }), 'Supplier not found'],
    ['tax_code_id ""', () => ({ tax_code_id: '' }), 'Tax code not found'],
    ['supplier_id ""', () => ({ supplier_id: '' }), 'Supplier not found'],
    ['lines: []', () => ({ lines: [] }), { type: 'too_short', loc: ['body', 'lines'], msg: 'List should have at least 1 item after validation, not 0' }],
    ['501 lines', () => ({ lines: Array.from({ length: 501 }, () => line('RENT_EXPENSE', '1')) }), { type: 'too_long', loc: ['body', 'lines'], ctx: { field_type: 'List', max_length: 500, actual_length: 501 } }],
    ['amount 0', () => ({ lines: [line('RENT_EXPENSE', '0')] }), { type: 'greater_than', loc: ['body', 'lines', 0, 'amount'], ctx: { gt: 0 } }],
    ['amount 1.005', () => ({ lines: [line('RENT_EXPENSE', '1.005')] }), { type: 'decimal_max_places', loc: ['body', 'lines', 0, 'amount'] }],
    ['currency EUR', () => ({ currency: 'EUR' }), "Invalid currency 'EUR'"],
    ['a USD bill with fx_rate 2', () => ({ fx_rate: '2' }), 'fx_rate must be 1 for a USD bill.'],
    ['a vendor_name of 256 characters', () => ({ vendor_name: long }), { type: 'string_too_long', loc: ['body', 'vendor_name'], ctx: { max_length: 255 } }],
    ['a NUL in memo', () => ({ memo: 'a\0b' }), { type: 'value_error', loc: ['body', 'memo'] }],
    ['a subtotal above the column', () => ({ lines: [line('RENT_EXPENSE', '9999999999999999.99'), line('RENT_EXPENSE', '9999999999999999.99')] }), 'Bill is too large: subtotal 19999999999999999.98 is above 9999999999999999.99.'],
    ['a total above the column (VAT)', () => ({ tax_code_id: standard, lines: [line('RENT_EXPENSE', '9999999999999999.99')] }), 'Bill is too large: total 11099999999999999.99 is above 9999999999999999.99.'],
    ['a base_total above the column', () => ({ currency: 'LBP', fx_rate: '0.000001', lines: [line('RENT_EXPENSE', '10000000000')] }), 'Bill is too large: base_total 10000000000000000.00 is above 9999999999999999.99.'],
  ];

  it.each(cases)('%s → 422 with its exact text; nothing written', async (_name, over, expected) => {
    const before = await written();
    const res = await post(over());
    expect(res.statusCode).toBe(422);
    if (typeof expected === 'string') expect(res.json()).toEqual({ detail: expected });
    else expect(issues(res)).toEqual([expect.objectContaining(expected)]);
    expect(await written()).toEqual(before);
  });

  it("Python's error order: an unknown account on line 1 and an unknown tax code → the account text", async () => {
    const res = await post({ tax_code_id: 'nope', supplier_id: 'nope', lines: [{ expense_system_key: 'NOPE', amount: '1' }, line('RENT_EXPENSE', '1')] });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Expense account not found' }]);
  });

  it('the line checks go in line order: an ASSET account on line 1 before an unknown one on line 2', async () => {
    const res = await post({ lines: [{ expense_account_id: asset, amount: '1' }, { expense_account_id: 'nope', amount: '1' }] });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Account 900001 is not an EXPENSE account' }]);
  });

  it('lines resolve in one query whatever their number', async () => {
    const one = await countQueries(() => post({ bill_date: '2026-12-20' }));
    const five = await countQueries(() => post({ bill_date: '2026-12-21', lines: ['RENT_EXPENSE', 'OFFICE_EXPENSE', 'MISC_EXPENSE', 'UTILITIES_EXPENSE', 'RENT_EXPENSE'].map((k) => line(k, '1')) }));
    expect([one.result.statusCode, five.result.statusCode]).toEqual([200, 200]);
    expect(five.queries).toBe(one.queries);
  });

  it("a missing period → 422 'No accounting period for 2027-01. Open it first.', nothing written", async () => {
    const before = await written();
    const res = await post({ bill_date: '2027-01-05' });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'No accounting period for 2027-01. Open it first.' }]);
    expect(await written()).toEqual(before);
  });

  // G10 (controller ruling): bills open no period, as Python, so a closed year answers postEntry's 422s
  describe('after the 2025 year close', () => {
    beforeAll(async () => {
      const june = await openPeriodRow(h.db, 2025, 6);
      await postManual(h.db, actor, '2025-06-05', [
        { accountId: await systemAccountId(h.db, 'CASH'), baseDebit: '1000', moneyDebit: '1000' },
        { accountId: await systemAccountId(h.db, 'SALES_REVENUE'), baseCredit: '1000', moneyCredit: '1000' },
      ]);
      await h.db.update(glPeriods).set({ status: 'CLOSED' }).where(eq(glPeriods.id, june));
      await openPeriodRow(h.db, 2025, 12, 'CLOSED');
      await h.db.transaction((tx) => closeYear(tx, 2025, actor));
      expect(await fiscalYearClosed(h.db, 2025)).toBe(true);
    });

    it("G10: a closed month after a year close → 422 'Accounting period 2025-06 is CLOSED.', nothing written", async () => {
      const before = await written();
      const res = await post({ bill_date: '2025-06-15' });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Accounting period 2025-06 is CLOSED.' }]);
      expect(await written()).toEqual(before);
    });
  });
});

describe('GET /bills and /expense-accounts', () => {
  it('list: newest bill_date first, bill_no breaks ties; ?vendor_name=Landlord is exact', async () => {
    for (const vendor_name of ['Tie', 'Tie', 'landlord', 'Landlord Co']) expect((await post({ vendor_name, bill_date: '2026-12-28' })).statusCode).toBe(200);
    const items = (await send(admin, 'GET', '/bills')).json().items as Array<{ bill_no: string; bill_date: string; vendor_name: string }>;
    expect(items.length).toBe(await nRows(vendorBills));
    expect(Object.keys(items[0]!)).toEqual(['id', 'bill_no', 'vendor_name', 'bill_date', 'total', 'currency', 'amount_paid', 'status']);
    const sorted = [...items].sort((a, b) => (a.bill_date === b.bill_date ? b.bill_no.localeCompare(a.bill_no) : b.bill_date.localeCompare(a.bill_date)));
    expect(items.map((i) => i.bill_no)).toEqual(sorted.map((i) => i.bill_no));
    expect(items.slice(0, 4).map((i) => i.bill_no)).toEqual(['BILL-20261228-004', 'BILL-20261228-003', 'BILL-20261228-002', 'BILL-20261228-001']);

    const landlord = (await send(admin, 'GET', '/bills?vendor_name=Landlord')).json().items as typeof items;
    const expected = await h.db.select({ id: vendorBills.id }).from(vendorBills).where(eq(vendorBills.vendorName, 'Landlord'));
    expect(landlord.length).toBe(expected.length);
    expect(landlord.every((i) => i.vendor_name === 'Landlord')).toBe(true);
    expect((await send(admin, 'GET', '/bills?vendor_name=')).json().items).toHaveLength(items.length);
  });

  it('a bill item: {id, bill_no, vendor_name, bill_date, total, currency, amount_paid, status} as strings', async () => {
    const { row } = await posted({ vendor_name: 'Shape', bill_date: '2026-12-29', payment_system_key: 'CASH', lines: [line('RENT_EXPENSE', '12.5')] });
    expect((await send(admin, 'GET', '/bills?vendor_name=Shape')).json()).toEqual({
      items: [{ id: row.id, bill_no: 'BILL-20261229-001', vendor_name: 'Shape', bill_date: '2026-12-29', total: '12.50', currency: 'USD', amount_paid: '12.50', status: 'PAID' }],
    });
    // planned difference from Python: the list says each bill's currency, so an LBP bill is not read as dollars
    await posted({ vendor_name: 'ShapeLbp', bill_date: '2026-12-29', currency: 'LBP', lines: [line('UTILITIES_EXPENSE', '895000')] });
    expect(((await send(admin, 'GET', '/bills?vendor_name=ShapeLbp')).json().items as Array<{ currency: string }>).map((i) => i.currency)).toEqual(['LBP']);
  });

  it('expense-accounts: the active EXPENSE accounts by code as {id, code, name, system_key}', async () => {
    const misc = await systemAccountId(h.db, 'MISC_EXPENSE');
    await h.db.update(glAccounts).set({ isActive: false }).where(eq(glAccounts.id, misc));
    try {
      const res = await send(admin, 'GET', '/expense-accounts');
      expect(res.statusCode).toBe(200);
      const want = await h.db
        .select({ id: glAccounts.id, code: glAccounts.code, name: glAccounts.name, system_key: glAccounts.systemKey })
        .from(glAccounts)
        .where(sql`${glAccounts.type} = 'EXPENSE' AND ${glAccounts.isActive}`)
        .orderBy(asc(glAccounts.code));
      expect(want.length).toBeGreaterThan(20);
      expect(res.json()).toEqual({ items: want });
      expect(want.some((a) => a.id === misc || a.id === asset)).toBe(false);
    } finally {
      await h.db.update(glAccounts).set({ isActive: true }).where(eq(glAccounts.id, misc));
    }
  });
});

describe('access', () => {
  const ROUTES: Array<[Method, string]> = [['GET', '/expense-accounts'], ['POST', '/bills'], ['GET', '/bills']];
  const body = (m: Method) => (m === 'POST' ? bill({ bill_date: '2026-12-30' }) : undefined);

  it('no session → 401 "Not authenticated"', async () => {
    for (const [m, url] of ROUTES) {
      const res = await send(null, m, url, body(m));
      expect([res.statusCode, res.json()], `${m} ${url}`).toEqual([401, { detail: 'Not authenticated' }]);
    }
  });

  it('a cashier → 403 "Accounting access required"; an accountant → 200', async () => {
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    const accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
    for (const [m, url] of ROUTES) {
      const res = await send(cashier, m, url, body(m));
      expect([res.statusCode, res.json()], `${m} ${url}`).toEqual([403, { detail: 'Accounting access required' }]);
      expect((await send(accountant, m, url, body(m))).statusCode, `${m} ${url}`).toBe(200);
    }
  });

  it('a NUL in ?vendor_name → 422', async () => {
    const res = await send(admin, 'GET', '/bills?vendor_name=a%00b');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'value_error', loc: ['query', 'vendor_name'] })]);
  });

  it('a trailing slash → 404 on every route', async () => {
    for (const [m, url] of ROUTES) expect((await send(admin, m, `${url}/`, body(m))).statusCode, `${m} ${url}/`).toBe(404);
  });
});

describe('the API port of test_expenses_api_bill_and_verify', () => {
  let f: Harness;
  beforeAll(async () => {
    f = await accountingHarness();
    await f.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
    await openPeriodRow(f.db, 2026, 6);
  }, 30_000);
  afterAll(() => f.close());

  it("the API port: bill 1500 → verify {gl '1500.00', matches true}", async () => {
    const headers = { cookie: await adminCookie(f.app) };
    const res = await f.app.inject({
      method: 'POST', url: `${BASE}/bills`, headers,
      payload: { vendor_name: 'Landlord', bill_date: '2026-06-03', lines: [{ description: 'rent', expense_system_key: 'RENT_EXPENSE', amount: '1500' }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await f.app.inject({ method: 'GET', url: `${BASE}/verify`, headers })).json()).toEqual({ gl: '1500.00', subledger: '1500.00', matches: true });
  });
});
