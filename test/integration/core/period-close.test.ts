import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { reverseEntry, systemAccountIds } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { trialBalance } from '../../../src/core/gl-reports.js';
import { INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { newId } from '../../../src/core/ids.js';
import { closeReadiness, closeYear, yearClosePreview } from '../../../src/core/period-close.js';
import type { Db, Tx } from '../../../src/db/client.js';
import { bankAccounts, bankStatementLines, glAccounts, glJournalEntries, glJournalLines, glPeriods, vendorBills } from '../../../src/db/schema.js';
import { ledgerRows, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, glState, maintain as maintainTx, openPeriodRow, periodsOf, postManual, tbOracle } from '../../helpers/gl.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const KEYS = [
  'CASH',
  'SALES_REVENUE',
  'SALES_DISCOUNTS',
  'RENT_EXPENSE',
  'SALARIES_EXPENSE',
  'MARKETING_EXPENSE',
  'METAL_COGS',
  'METAL_INVENTORY',
  'OPENING_BALANCE_EQUITY',
  'RETAINED_EARNINGS',
] as const;

/** A fresh database with the chart: every test reads whole-ledger totals, so none shares one. */
async function fresh() {
  h = await accountingHarness();
  const db = h.db;
  const admin = await adminId(db);
  const ids = await systemAccountIds(db, KEYS);
  /** A USD money line (base = money). */
  const m = (accountId: string, debit = '0', credit = '0'): GlLineIn => ({ accountId, baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });
  const post = (date: string, lines: GlLineIn[]) => postManual(db, admin, date, lines);
  const closeMonths = (year: number) => db.update(glPeriods).set({ status: 'CLOSED' }).where(eq(glPeriods.year, year));
  const close = (year: number) => db.transaction((tx) => closeYear(tx, year, admin));
  const maintain = (fn: (tx: Tx) => Promise<unknown>) => maintainTx(db, fn);
  return { db, admin, ids, m, post, closeMonths, close, maintain };
}


const tbAccount = async (db: Db, asOf: string, id: string) => (await trialBalance(db, asOf)).accounts.find((a) => a.account_id === id);

async function addBankAccount(db: Db, glAccountId: string): Promise<string> {
  const id = newId();
  await db.insert(bankAccounts).values({ id, name: 'Main', glAccountId, accountType: 'BANK', currency: 'USD', isActive: true });
  return id;
}
const bankLine = (bankAccountId: string, stmtDate: string, matchedGlLineId: string | null = null) => ({
  id: newId(),
  bankAccountId,
  stmtDate,
  description: 'x',
  amount: '100.00',
  matchedGlLineId,
  status: matchedGlLineId ? ('MATCHED' as const) : ('UNMATCHED' as const),
});
const bill = (billDate: string, status: 'OPEN' | 'PARTIAL' | 'PAID' | 'VOID') => ({
  id: newId(),
  billNo: `BILL-${newId()}`,
  vendorName: 'V',
  billDate,
  currency: 'USD',
  total: '50.00',
  amountPaid: '0.00',
  status,
});

describe('closeReadiness', () => {
  it('readiness blocks an earlier open month and counts soft items; earlier months listed in calendar order (inserted out of it)', async () => {
    const { db, ids } = await fresh();
    // heap order 2026-06, 2026-05, 2025-12: without ORDER BY the detail would read "2026-05, 2025-12"
    await openPeriodRow(db, 2026, 6);
    await openPeriodRow(db, 2026, 5);
    await openPeriodRow(db, 2025, 12);
    await openPeriodRow(db, 2026, 7); // later: never blocks
    const bank = await addBankAccount(db, ids.CASH);
    await db.insert(bankStatementLines).values(bankLine(bank, '2026-06-15'));
    await db.insert(vendorBills).values(bill('2026-06-20', 'OPEN'));
    expect(await closeReadiness(db, 2026, 6)).toEqual({
      year: 2026,
      period_no: 6,
      can_close: false,
      hard: [
        { key: 'prior_periods_closed', ok: false, detail: 'earlier period(s) still open: 2025-12, 2026-05' },
        { key: 'chain_intact', ok: true, detail: 'ledger hash chain intact' },
      ],
      soft: [
        { key: 'unreconciled_bank_lines', count: 1, detail: '1 unreconciled bank statement line(s) this month' },
        { key: 'open_vendor_bills', count: 1, detail: '1 open vendor bill(s) dated this month' },
      ],
    });
  });

  it('readiness ok when the earlier month is closed: the month itself, later months and later years never block', async () => {
    const { db } = await fresh();
    await openPeriodRow(db, 2025, 12, 'CLOSED');
    await openPeriodRow(db, 2026, 5, 'CLOSED');
    await openPeriodRow(db, 2026, 6);
    await openPeriodRow(db, 2026, 7);
    await openPeriodRow(db, 2027, 1);
    expect(await closeReadiness(db, 2026, 6)).toEqual({
      year: 2026,
      period_no: 6,
      can_close: true,
      hard: [
        { key: 'prior_periods_closed', ok: true, detail: 'all earlier periods closed' },
        { key: 'chain_intact', ok: true, detail: 'ledger hash chain intact' },
      ],
      soft: [
        { key: 'unreconciled_bank_lines', count: 0, detail: '0 unreconciled bank statement line(s) this month' },
        { key: 'open_vendor_bills', count: 0, detail: '0 open vendor bill(s) dated this month' },
      ],
    });
  });

  it('soft counts take the whole month, first and last day, only unmatched lines and only OPEN or PARTIAL bills; December ends on the 31st', async () => {
    const { db, ids, m, post } = await fresh();
    await openPeriodRow(db, 2026, 6);
    const matched = (await post('2026-06-10', [m(ids.CASH, '5'), m(ids.SALES_REVENUE, '0', '5')])).lines[0]!.id;
    const bank = await addBankAccount(db, ids.CASH);
    await db
      .insert(bankStatementLines)
      .values([
        bankLine(bank, '2026-06-01'),
        bankLine(bank, '2026-06-30'),
        bankLine(bank, '2026-05-31'),
        bankLine(bank, '2026-07-01'),
        bankLine(bank, '2026-06-15', matched),
        bankLine(bank, '2026-12-31'),
        bankLine(bank, '2027-01-01'),
      ]);
    await db
      .insert(vendorBills)
      .values([bill('2026-06-01', 'OPEN'), bill('2026-06-30', 'PARTIAL'), bill('2026-06-15', 'PAID'), bill('2026-06-15', 'VOID'), bill('2026-05-31', 'OPEN'), bill('2026-07-01', 'OPEN')]);
    expect((await closeReadiness(db, 2026, 6)).soft.map((s) => s.count)).toEqual([2, 2]);
    expect((await closeReadiness(db, 2026, 12)).soft.map((s) => s.count)).toEqual([1, 0]);
  });

  it('unclosed earlier year with P&L → soft unclosed_earlier_years naming it; after closeYear(2025) only the usual items; a sale and its void inside 2024 net to zero and add none', async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    const unclosed = (r: Awaited<ReturnType<typeof closeReadiness>>) => r.soft.filter((i) => i.key === 'unclosed_earlier_years');
    await openPeriodRow(db, 2025, 3);
    await openPeriodRow(db, 2026, 3);
    await openPeriodRow(db, 2024, 5);
    await post('2025-03-10', [m(ids.CASH, '40'), m(ids.SALES_REVENUE, '0', '40')]);
    const sale = await post('2024-05-02', [m(ids.CASH, '70'), m(ids.SALES_REVENUE, '0', '70')]);
    await db.transaction((tx) => reverseEntry(tx, { originalId: sale.entry.id, actorId: sale.entry.actorUserId!, entryDate: '2024-05-03' }));
    const before = await closeReadiness(db, 2026, 3);
    expect(unclosed(before)).toEqual([{ key: 'unclosed_earlier_years', count: 1, detail: '1 earlier fiscal year(s) with P&L not closed: 2025' }]);
    expect(before.can_close).toBe(false); // the open 2025/2024 months block; the soft item itself never decides it
    await closeMonths(2025);
    await close(2025);
    const after = await closeReadiness(db, 2026, 3);
    expect(unclosed(after)).toEqual([]);
    expect(after.soft.map((i) => i.key)).toEqual(['unreconciled_bank_lines', 'open_vendor_bills']);
  });

  it('two unclosed earlier years are named in calendar order, inserted newest first', async () => {
    const { db, ids, m, post } = await fresh();
    await openPeriodRow(db, 2025, 3);
    await openPeriodRow(db, 2024, 3);
    await openPeriodRow(db, 2023, 3);
    await openPeriodRow(db, 2026, 3);
    for (const d of ['2025-03-10', '2024-03-10', '2023-03-10']) await post(d, [m(ids.CASH, '40'), m(ids.SALES_REVENUE, '0', '40')]);
    const r = await closeReadiness(db, 2026, 3);
    expect(r.soft.find((i) => i.key === 'unclosed_earlier_years')).toEqual({ key: 'unclosed_earlier_years', count: 3, detail: '3 earlier fiscal year(s) with P&L not closed: 2023, 2024, 2025' });
  });

  it('the soft item never changes can_close: all earlier months closed, an unclosed 2025 with P&L → can_close true', async () => {
    const { db, ids, m, post, closeMonths } = await fresh();
    await openPeriodRow(db, 2025, 3);
    await openPeriodRow(db, 2026, 3);
    await post('2025-03-10', [m(ids.CASH, '40'), m(ids.SALES_REVENUE, '0', '40')]);
    await closeMonths(2025);
    const r = await closeReadiness(db, 2026, 3);
    expect(r.can_close).toBe(true);
    expect(r.soft.map((i) => i.key)).toEqual(['unreconciled_bank_lines', 'open_vendor_bills', 'unclosed_earlier_years']);
  });

  it("a tampered line → chain_intact false, 'ledger hash chain BROKEN', can_close false", async () => {
    const { db, ids, m, post, maintain } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await post('2026-06-10', [m(ids.CASH, '5'), m(ids.SALES_REVENUE, '0', '5')]);
    const second = await post('2026-06-11', [m(ids.CASH, '6'), m(ids.SALES_REVENUE, '0', '6')]);
    await maintain((tx) => tx.update(glJournalLines).set({ memo: 'edited' }).where(eq(glJournalLines.id, second.lines[0]!.id)));
    const r = await closeReadiness(db, 2026, 6);
    expect(r.can_close).toBe(false);
    expect(r.hard[1]).toEqual({ key: 'chain_intact', ok: false, detail: 'ledger hash chain BROKEN' });
    expect(r.hard[0]).toMatchObject({ ok: true });
  });

  it("a truncated tail (the newest entry deleted) → 'ledger hash chain BROKEN' (R34: the rows still link, the head does not)", async () => {
    const { db, ids, m, post, maintain } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await post('2026-06-10', [m(ids.CASH, '5'), m(ids.SALES_REVENUE, '0', '5')]);
    const newest = await post('2026-06-11', [m(ids.CASH, '6'), m(ids.SALES_REVENUE, '0', '6')]);
    expect((await closeReadiness(db, 2026, 6)).can_close).toBe(true);
    await maintain((tx) => tx.delete(glJournalEntries).where(eq(glJournalEntries.id, newest.entry.id)));
    const r = await closeReadiness(db, 2026, 6);
    expect(r.hard[1]).toEqual({ key: 'chain_intact', ok: false, detail: 'ledger hash chain BROKEN' });
    expect(r.can_close).toBe(false);
  });
});

describe('yearClosePreview', () => {
  it("preview nets income: revenue 1000, rent 300 → net_income '700.00', RE credit '700.00', debit '0'; zero balances skipped; next year's entries left out", async () => {
    const { db, ids, m, post } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await openPeriodRow(db, 2027, 1);
    await post('2026-06-05', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    await post('2026-06-06', [m(ids.RENT_EXPENSE, '300'), m(ids.CASH, '0', '300')]);
    await post('2026-06-07', [m(ids.MARKETING_EXPENSE, '50'), m(ids.CASH, '0', '50')]);
    await post('2026-06-08', [m(ids.CASH, '50'), m(ids.MARKETING_EXPENSE, '0', '50')]);
    await post('2027-01-02', [m(ids.CASH, '999'), m(ids.SALES_REVENUE, '0', '999')]);
    expect(await yearClosePreview(db, 2026)).toEqual({
      year: 2026,
      lines: [
        { account_id: ids.RENT_EXPENSE, code: '626310', name: 'Rent Expense', system_key: 'RENT_EXPENSE', debit: '0', credit: '300.00' },
        { account_id: ids.SALES_REVENUE, code: '701000', name: 'Sales Revenue', system_key: 'SALES_REVENUE', debit: '1000.00', credit: '0' },
        { account_id: ids.RETAINED_EARNINGS, code: '101401', name: 'Retained Earnings', system_key: 'RETAINED_EARNINGS', debit: '0', credit: '700.00' },
      ],
      net_income: '700.00',
      retained_earnings_delta: '700.00',
      already_closed: false,
    });
  });

  it("R1: contra balances are cleared from the other side (discount on INCOME, refund on EXPENSE) → net '670.00'; the close posts exactly these lines and every P&L account nets to '0.00'", async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await post('2026-06-05', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    await post('2026-06-05', [m(ids.SALES_DISCOUNTS, '50'), m(ids.CASH, '0', '50')]);
    await post('2026-06-06', [m(ids.SALARIES_EXPENSE, '300'), m(ids.CASH, '0', '300')]);
    await post('2026-06-07', [m(ids.RENT_EXPENSE, '100'), m(ids.CASH, '0', '100')]);
    await post('2026-06-08', [m(ids.CASH, '120'), m(ids.RENT_EXPENSE, '0', '120')]); // an expense refund: rent ends at -20
    // income 1000 - 50 = 950, expenses 300 - 20 = 280, net 670; debits 20 + 1000 = credits 300 + 50 + 670 = 1020
    const preview = await yearClosePreview(db, 2026);
    expect(preview).toEqual({
      year: 2026,
      lines: [
        { account_id: ids.RENT_EXPENSE, code: '626310', name: 'Rent Expense', system_key: 'RENT_EXPENSE', debit: '20.00', credit: '0' },
        { account_id: ids.SALARIES_EXPENSE, code: '631100', name: 'Salaries Expense', system_key: 'SALARIES_EXPENSE', debit: '0', credit: '300.00' },
        { account_id: ids.SALES_REVENUE, code: '701000', name: 'Sales Revenue', system_key: 'SALES_REVENUE', debit: '1000.00', credit: '0' },
        { account_id: ids.SALES_DISCOUNTS, code: '709000', name: 'Discounts Allowed', system_key: 'SALES_DISCOUNTS', debit: '0', credit: '50.00' },
        { account_id: ids.RETAINED_EARNINGS, code: '101401', name: 'Retained Earnings', system_key: 'RETAINED_EARNINGS', debit: '0', credit: '670.00' },
      ],
      net_income: '670.00',
      retained_earnings_delta: '670.00',
      already_closed: false,
    });

    await closeMonths(2026);
    const { entry } = await close(2026);
    const scale2 = (x: string) => (x === '0' ? '0.00' : x);
    expect(entry.lines.map((l) => [l.accountId, l.baseDebit, l.baseCredit, l.moneyDebit, l.moneyCredit])).toEqual(
      preview.lines.map((l) => [l.account_id, scale2(l.debit), scale2(l.credit), scale2(l.debit), scale2(l.credit)]),
    );
    const tb = await trialBalance(db, '2026-12-31');
    expect(tb).toEqual(await tbOracle(db, '2026-12-31'));
    const pl = tb.accounts.filter((a) => a.type === 'INCOME' || a.type === 'EXPENSE');
    expect(pl.map((a) => [a.system_key, a.net_base, a.money_by_currency.USD!.debit === a.money_by_currency.USD!.credit])).toEqual(
      ['RENT_EXPENSE', 'SALARIES_EXPENSE', 'SALES_REVENUE', 'SALES_DISCOUNTS'].map((k) => [k, '0.00', true]),
    );
    expect(tb.accounts.find((a) => a.system_key === 'RETAINED_EARNINGS')).toMatchObject({ base_debit: '0.00', base_credit: '670.00', net_base: '-670.00' });
    expect(tb.balanced).toBe(true);
  });

  it("a year with only contra balances: a 2025 sale voided on 2026-01-05 → the 2026 preview shows SALES credit 1000, RE debit 1000, net '-1000.00'", async () => {
    const { db, ids, admin, m, post } = await fresh();
    await openPeriodRow(db, 2025, 3);
    await openPeriodRow(db, 2026, 1);
    const sale = await post('2025-03-10', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    await db.transaction((tx) => reverseEntry(tx, { originalId: sale.entry.id, actorId: admin, entryDate: '2026-01-05' }));
    const p = await yearClosePreview(db, 2026);
    expect(p.lines.map((l) => [l.account_id, l.debit, l.credit])).toEqual([
      [ids.SALES_REVENUE, '0', '1000.00'],
      [ids.RETAINED_EARNINGS, '1000.00', '0'],
    ]);
    expect(p).toMatchObject({ net_income: '-1000.00', retained_earnings_delta: '-1000.00' });
  });

  it("a loss debits RETAINED_EARNINGS: revenue 100, rent 250 → net_income '-150.00', RE {debit '150.00', credit '0'}", async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await post('2026-06-05', [m(ids.CASH, '100'), m(ids.SALES_REVENUE, '0', '100')]);
    await post('2026-06-06', [m(ids.RENT_EXPENSE, '250'), m(ids.CASH, '0', '250')]);
    const preview = await yearClosePreview(db, 2026);
    expect(preview.lines.at(-1)).toEqual({ account_id: ids.RETAINED_EARNINGS, code: '101401', name: 'Retained Earnings', system_key: 'RETAINED_EARNINGS', debit: '150.00', credit: '0' });
    expect([preview.net_income, preview.retained_earnings_delta]).toEqual(['-150.00', '-150.00']);
    await closeMonths(2026);
    await close(2026);
    expect(await tbAccount(db, '2026-12-31', ids.RETAINED_EARNINGS)).toMatchObject({ base_debit: '150.00', base_credit: '0.00', net_base: '150.00' });
  });

  it("without RETAINED_EARNINGS → 422 'GL system account RETAINED_EARNINGS not seeded' from the preview and the close, nothing written (Python 500s)", async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await post('2026-06-05', [m(ids.CASH, '100'), m(ids.SALES_REVENUE, '0', '100')]);
    await closeMonths(2026);
    await db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, ids.RETAINED_EARNINGS));
    const refusal = { status: 422, detail: 'GL system account RETAINED_EARNINGS not seeded' };
    await expect(yearClosePreview(db, 2026)).rejects.toMatchObject(refusal);
    const before = await glState(db);
    await expect(close(2026)).rejects.toMatchObject(refusal);
    expect(await glState(db)).toEqual(before);
  });
});

describe('closeYear', () => {
  it('a year below 1000 keeps its 4-digit dates: the preview sees its entries, and the close entry is dated 0005-12-31 (Postgres would read 5-12-31 as 2031-05-12)', async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 5, 3);
    await post('0005-03-10', [m(ids.CASH, '40'), m(ids.SALES_REVENUE, '0', '40')]);
    expect((await yearClosePreview(db, 5)).net_income).toBe('40.00');
    await closeMonths(5);
    const closed = await close(5);
    expect(closed.entry.entry).toMatchObject({ entryDate: '0005-12-31' });
    expect((await yearClosePreview(db, 5)).already_closed).toBe(true);
  });

  it('close year zeroes P&L money and keeps metal (Python): the entry, its lines and the GL_YEAR_CLOSED row', async () => {
    const { db, admin, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2026, 6);
    const dual = (accountId: string, side: 'debit' | 'credit', base: string, grams: string, money = base): GlLineIn =>
      side === 'debit'
        ? { accountId, baseDebit: base, moneyDebit: money, metalDebitGrams: grams, karat: 'K21' }
        : { accountId, baseCredit: base, moneyCredit: money, metalCreditGrams: grams, karat: 'K21' };
    await post('2026-06-01', [dual(ids.METAL_INVENTORY, 'debit', '4000', '100'), dual(ids.OPENING_BALANCE_EQUITY, 'credit', '4000', '100')]);
    await post('2026-06-05', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    await post('2026-06-05', [dual(ids.METAL_COGS, 'debit', '600', '40', '0'), dual(ids.METAL_INVENTORY, 'credit', '600', '40', '0')]);
    await post('2026-06-07', [m(ids.RENT_EXPENSE, '100'), m(ids.CASH, '0', '100')]);
    await closeMonths(2026);

    const { entry } = await close(2026);
    const [december] = await db.select().from(glPeriods).where(eq(glPeriods.periodNo, 12));
    expect(entry.entry).toMatchObject({
      entryNo: 'JE-20261231-001',
      entryDate: '2026-12-31',
      periodId: december!.id,
      memo: 'Year close 2026',
      sourceType: 'YEAR_CLOSE',
      sourceId: null,
      reversesEntryId: null,
      actorUserId: admin,
    });
    const money = { currency: 'USD', fxRate: '1.000000', metalDebitGrams: '0.000', metalCreditGrams: '0.000', karat: null, memo: 'year close' };
    expect(entry.lines).toMatchObject([
      { ...money, lineNo: 0, accountId: ids.METAL_COGS, baseDebit: '0.00', baseCredit: '600.00', moneyDebit: '0.00', moneyCredit: '600.00' },
      { ...money, lineNo: 1, accountId: ids.RENT_EXPENSE, baseDebit: '0.00', baseCredit: '100.00', moneyDebit: '0.00', moneyCredit: '100.00' },
      { ...money, lineNo: 2, accountId: ids.SALES_REVENUE, baseDebit: '1000.00', baseCredit: '0.00', moneyDebit: '1000.00', moneyCredit: '0.00' },
      { ...money, lineNo: 3, accountId: ids.RETAINED_EARNINGS, baseDebit: '0.00', baseCredit: '300.00', moneyDebit: '0.00', moneyCredit: '300.00' },
    ]);

    const tb = await trialBalance(db, '2026-12-31');
    const by = Object.fromEntries(tb.accounts.map((a) => [a.system_key, a]));
    expect([by.SALES_REVENUE!.net_base, by.METAL_COGS!.net_base, by.RENT_EXPENSE!.net_base]).toEqual(['0.00', '0.00', '0.00']);
    expect([by.RETAINED_EARNINGS!.base_credit, by.RETAINED_EARNINGS!.base_debit]).toEqual(['300.00', '0.00']);
    expect(by.METAL_COGS!.metal_by_karat.K21!.net_grams).toBe('40.000');
    // base nets, the per-currency view does not: the COGS lines carried base with money 0, the closing line base = money in USD
    expect(by.METAL_COGS!.money_by_currency.USD).toEqual({ debit: '0.00', credit: '600.00' });
    expect([tb.balanced, tb.metal_balanced]).toEqual([true, true]);

    const rows = await ledgerRows(db);
    expect(rows.slice(-2)).toMatchObject([
      { eventType: INVENTORY_EVENT.GL_ENTRY_POSTED, refId: entry.entry.id },
      { eventType: INVENTORY_EVENT.GL_YEAR_CLOSED, refType: 'fiscal_year', refId: '2026', actorUserId: admin, payload: { year: 2026, net_income: '300.00', entry_id: entry.entry.id } },
    ]);
  });

  it("close year opens the next year's 12 periods (a month already there is kept as it is); a second close → 409 'Fiscal year 2026 is already closed.'", async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2026, 6);
    const december = await openPeriodRow(db, 2026, 12);
    const march = await openPeriodRow(db, 2027, 3, 'CLOSED');
    await post('2026-06-05', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    await closeMonths(2026);

    const { entry, openedPeriods } = await close(2026);
    expect(entry.entry.periodId).toBe(december);
    expect(openedPeriods).toEqual(['2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06', '2027-07', '2027-08', '2027-09', '2027-10', '2027-11', '2027-12']);
    const next = await periodsOf(db, 2027);
    expect(next.map((p) => [p.periodNo, p.status])).toEqual(Array.from({ length: 12 }, (_, i) => [i + 1, i === 2 ? 'CLOSED' : 'OPEN']));
    expect(next[2]!.id).toBe(march);
    expect((await periodsOf(db, 2026)).map((p) => p.periodNo)).toEqual([6, 12]); // December existed: not inserted again

    const before = await glState(db);
    await expect(close(2026)).rejects.toMatchObject({ status: 409, detail: 'Fiscal year 2026 is already closed.' });
    expect(await glState(db)).toEqual(before);
    expect((await yearClosePreview(db, 2026)).already_closed).toBe(true);
  });

  it("an open month → 422 'Cannot close year — open period(s): 2026-06, 2026-10' in calendar order; other years ignored; nothing written", async () => {
    const { db, ids, m, post, close } = await fresh();
    await openPeriodRow(db, 2026, 10);
    await openPeriodRow(db, 2026, 6);
    await openPeriodRow(db, 2026, 1, 'CLOSED');
    await openPeriodRow(db, 2025, 3);
    await openPeriodRow(db, 2027, 1);
    await post('2026-06-05', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    const before = await glState(db);
    await expect(close(2026)).rejects.toMatchObject({ status: 422, detail: 'Cannot close year — open period(s): 2026-06, 2026-10' });
    expect(await glState(db)).toEqual(before);
  });

  it("no periods → 422 'No periods exist for 2024.'", async () => {
    const { db, close } = await fresh();
    await openPeriodRow(db, 2025, 1, 'CLOSED');
    await openPeriodRow(db, 2023, 12, 'CLOSED');
    const before = await glState(db);
    await expect(close(2024)).rejects.toMatchObject({ status: 422, detail: 'No periods exist for 2024.' });
    expect(await glState(db)).toEqual(before);
  });

  it("no P&L (only balance-sheet lines, and P&L that nets to zero) → 422 'Nothing to close for 2026 (no P&L balances).'; December is not created", async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await post('2026-06-05', [m(ids.CASH, '500'), m(ids.OPENING_BALANCE_EQUITY, '0', '500')]);
    await post('2026-06-06', [m(ids.MARKETING_EXPENSE, '50'), m(ids.CASH, '0', '50')]);
    await post('2026-06-07', [m(ids.CASH, '50'), m(ids.MARKETING_EXPENSE, '0', '50')]);
    await closeMonths(2026);
    const before = await glState(db);
    await expect(close(2026)).rejects.toMatchObject({ status: 422, detail: 'Nothing to close for 2026 (no P&L balances).' });
    expect(await glState(db)).toEqual(before);
  });

  it("a closed year's P&L still shows in its own year's window: TB as of 2026-06-30 keeps revenue 1000; at 2026-12-31 it is zero; the preview is then empty", async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await post('2026-06-05', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    await post('2026-06-07', [m(ids.RENT_EXPENSE, '100'), m(ids.CASH, '0', '100')]);
    await closeMonths(2026);
    await close(2026);
    expect(await tbAccount(db, '2026-06-30', ids.SALES_REVENUE)).toMatchObject({ base_debit: '0.00', base_credit: '1000.00', net_base: '-1000.00' });
    expect(await tbAccount(db, '2026-06-30', ids.RENT_EXPENSE)).toMatchObject({ net_base: '100.00' });
    expect(await tbAccount(db, '2026-12-31', ids.SALES_REVENUE)).toMatchObject({ net_base: '0.00' });
    expect(await yearClosePreview(db, 2026)).toEqual({ year: 2026, lines: [], net_income: '0.00', retained_earnings_delta: '0.00', already_closed: true });
  });

  it('December missing (only 2025-06, CLOSED) → December is inserted CLOSED, with no closer and no stamp (as Python), and the entry is dated 2025-12-31 in it', async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2025, 6);
    await post('2025-06-05', [m(ids.CASH, '80'), m(ids.SALES_REVENUE, '0', '80')]);
    await closeMonths(2025);
    const { entry } = await close(2025);
    const months = await periodsOf(db, 2025);
    expect(months.map((p) => [p.periodNo, p.status, p.closedAt, p.closedByUserId])).toEqual([
      [6, 'CLOSED', null, null],
      [12, 'CLOSED', null, null],
    ]);
    expect(entry.entry).toMatchObject({ entryDate: '2025-12-31', entryNo: 'JE-20251231-001', periodId: months[1]!.id });
  });

  it("out-of-order closes (owner, 2026-12-03: each year its own): 2026 closed before 2025 sweeps only 2026's 1000, 2025 then sweeps its 40; G10: no month opens in the closed 2026", async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2026, 6);
    await openPeriodRow(db, 2025, 3);
    await post('2026-06-05', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    await post('2025-03-10', [m(ids.CASH, '40'), m(ids.SALES_REVENUE, '0', '40')]);
    await closeMonths(2026);
    // a year close sweeps only entries dated in that year: 2025's open revenue stays for 2025's own close
    const later = await close(2026); // 2026 now holds 06 and the inserted 12, both CLOSED
    const swept = (e: typeof later.entry) => e.lines.map((l) => [l.accountId, l.baseDebit, l.baseCredit]);
    expect(swept(later.entry)).toEqual([
      [ids.SALES_REVENUE, '1000.00', '0.00'],
      [ids.RETAINED_EARNINGS, '0.00', '1000.00'],
    ]);
    await closeMonths(2025);

    const earlier = await close(2025);
    expect(swept(earlier.entry)).toEqual([
      [ids.SALES_REVENUE, '40.00', '0.00'],
      [ids.RETAINED_EARNINGS, '0.00', '40.00'],
    ]);
    expect(earlier.openedPeriods).toEqual(['2026-06', '2026-12']);
    expect((await periodsOf(db, 2026)).map((p) => [p.periodNo, p.status])).toEqual([
      [6, 'CLOSED'],
      [12, 'CLOSED'],
    ]);
    expect(await tbAccount(db, '2025-12-31', ids.SALES_REVENUE)).toMatchObject({ net_base: '0.00' });
    expect(await tbAccount(db, '2026-12-31', ids.SALES_REVENUE)).toMatchObject({ net_base: '0.00' });
    expect(await tbAccount(db, '2025-12-31', ids.RETAINED_EARNINGS)).toMatchObject({ net_base: '-40.00' });
    expect(await tbAccount(db, '2026-12-31', ids.RETAINED_EARNINGS)).toMatchObject({ net_base: '-1040.00' });
  });

  it("in-order closes give Python's numbers: 2025 sweeps its 40, then 2026 sweeps its 1000 (2025's P&L is already zero)", async () => {
    const { db, ids, m, post, closeMonths, close } = await fresh();
    await openPeriodRow(db, 2025, 3);
    await openPeriodRow(db, 2026, 6);
    await post('2025-03-10', [m(ids.CASH, '40'), m(ids.SALES_REVENUE, '0', '40')]);
    await post('2026-06-05', [m(ids.CASH, '1000'), m(ids.SALES_REVENUE, '0', '1000')]);
    await closeMonths(2025);
    expect((await close(2025)).entry.lines.map((l) => [l.baseDebit, l.baseCredit])).toEqual([
      ['40.00', '0.00'],
      ['0.00', '40.00'],
    ]);
    await closeMonths(2026); // 2025's close opened 2026's twelve months
    expect((await close(2026)).entry.lines.map((l) => [l.baseDebit, l.baseCredit])).toEqual([
      ['1000.00', '0.00'],
      ['0.00', '1000.00'],
    ]);
    expect(await tbAccount(db, '2026-12-31', ids.SALES_REVENUE)).toMatchObject({ net_base: '0.00' });
    expect(await tbAccount(db, '2026-12-31', ids.RETAINED_EARNINGS)).toMatchObject({ net_base: '-1040.00' });
  });
});
