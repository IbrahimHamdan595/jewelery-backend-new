import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { postEntry, SOURCE, systemAccountIds } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { buybackLines } from '../../../src/core/gl-postings.js';
import { newId } from '../../../src/core/ids.js';
import { balanceSheet, cashFlow, incomeStatement } from '../../../src/core/statements.js';
import { sql } from 'drizzle-orm';
import { bankAccounts, glAccounts, glJournalEntries, glJournalLines } from '../../../src/db/schema.js';
import type { Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, maintain, openPeriodRow, postManual } from '../../helpers/gl.js';

const KEYS = [
  'CASH', 'CASH_LBP', 'BANK', 'CASH_PETTY', 'CREDIT_CARD_CLEARING', 'SALES_REVENUE', 'VAT_PAYABLE', 'MAKING_COGS', 'METAL_COGS', 'STONE_COGS',
  'PRODUCT_INVENTORY', 'METAL_INVENTORY', 'STONE_INVENTORY', 'METAL_CLEARING', 'RENT_EXPENSE', 'OPENING_BALANCE_EQUITY', 'RETAINED_EARNINGS',
  'FX_GAIN', 'FX_LOSS', 'AR', 'AP', 'VENDOR_AP', 'METAL_AP', 'VAT_RECEIVABLE', 'CUSTOMER_DEPOSITS', 'CAPITAL',
] as const;
type Key = (typeof KEYS)[number];

let h: Harness;
let admin: string;
let ids: Record<Key, string>;

/** An empty journal: every test reads whole-ledger figures. */
const wipe = () =>
  maintain(h.db, async (tx) => {
    await tx.delete(glJournalLines);
    await tx.delete(glJournalEntries);
  });
const post = (date: string, lines: GlLineIn[]) => postManual(h.db, admin, date, lines);
/** A USD line: base and money equal. */
const usd = (key: Key, debit = '0', credit = '0'): GlLineIn => ({ accountId: ids[key], baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });
/** An LBP debit at 89,500. */
const lbpIn = (key: Key, lbp: string, base: string): GlLineIn => ({ accountId: ids[key], currency: 'LBP', fxRate: '89500', moneyDebit: lbp, baseDebit: base });
/** A K21 line on a DUAL account. */
const k21 = (key: Key, debit: string, credit: string, gDebit: string, gCredit: string): GlLineIn => ({
  ...usd(key, debit, credit), metalDebitGrams: gDebit, metalCreditGrams: gCredit, karat: 'K21',
});
const amounts = (lines: { system_key: string | null; amount: string }[]) => lines.map((l) => [l.system_key, l.amount]);
const cats = (cf: { categories: { key: string; amount: string }[] }) => cf.categories.map((c) => [c.key, c.amount]);

/** Review Focus 1, the accountant's Q1 (G7). */
async function postQ1(): Promise<void> {
  await post('2026-01-01', [usd('CASH', '5000'), usd('BANK', '2000'), lbpIn('CASH_LBP', '8950000', '100'), usd('OPENING_BALANCE_EQUITY', '0', '7100')]);
  // Phase 11's G2 entry: the grams cross through METAL_CLEARING at no cost
  await post('2026-01-10', buybackLines({ karat: 'K21', weightGrams: '10', buyPriceUsd: '850' }, ids));
  await post('2026-01-12', [usd('STONE_INVENTORY', '400'), usd('CASH', '0', '400')]);
  await post('2026-02-03', [
    usd('CASH', '1332'), usd('SALES_REVENUE', '0', '1200'), usd('VAT_PAYABLE', '0', '132'),
    k21('METAL_COGS', '600', '0', '6', '0'), k21('METAL_INVENTORY', '0', '600', '0', '6'),
    usd('STONE_COGS', '150'), usd('STONE_INVENTORY', '0', '150'),
  ]);
  await post('2026-02-10', [lbpIn('CASH_LBP', '4475000', '50'), usd('SALES_REVENUE', '0', '50')]);
  await post('2026-03-01', [usd('RENT_EXPENSE', '300'), usd('BANK', '0', '300')]);
  await post('2026-03-15', [usd('BANK', '1000'), usd('CASH', '0', '1000')]);
}

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminId(h.db);
  ids = await systemAccountIds(h.db, KEYS);
  for (const m of [1, 2, 3, 5, 6, 7]) await openPeriodRow(h.db, 2026, m);
  await openPeriodRow(h.db, 2025, 12);
  // Python's adopt-seeded set; Phase 12 writes these rows through its route
  const cash = [['CASH', 'CASH', 'USD'], ['CASH_LBP', 'CASH', 'LBP'], ['BANK', 'BANK', 'USD'], ['CASH_PETTY', 'PETTY_CASH', 'USD'], ['CREDIT_CARD_CLEARING', 'BANK', 'USD']] as const;
  await h.db.insert(bankAccounts).values(cash.map(([key, accountType, currency]) => ({ id: newId(), name: key, glAccountId: ids[key], accountType, currency, isActive: true })));
}, 30_000);
beforeEach(wipe);
afterAll(() => h.close());

describe('ports of test_statements', () => {
  it('income statement port: revenue 1000.00, cogs 600.00, gross 400.00, opex 150.00, net 250.00; cogs_lines [MAKING_COGS], opex_lines [RENT_EXPENSE]', async () => {
    await post('2026-06-05', [usd('CASH', '1000'), usd('SALES_REVENUE', '0', '1000')]);
    await post('2026-06-05', [usd('MAKING_COGS', '600'), usd('PRODUCT_INVENTORY', '0', '600')]);
    await post('2026-06-06', [usd('RENT_EXPENSE', '150'), usd('CASH', '0', '150')]);
    const pnl = await incomeStatement(h.db, '2026-06-01', '2026-06-30');
    expect(Object.keys(pnl)).toEqual([
      'start', 'end', 'revenue_lines', 'cogs_lines', 'opex_lines', 'other_lines', 'revenue', 'cogs', 'gross_profit', 'operating_expenses',
      'operating_profit', 'other_income_expense', 'net_profit',
    ]);
    expect(pnl).toEqual({
      start: '2026-06-01', end: '2026-06-30',
      revenue_lines: [{ code: '701000', name: 'Sales Revenue', system_key: 'SALES_REVENUE', amount: '1000.00' }],
      cogs_lines: [{ code: '611702', name: 'Making COGS', system_key: 'MAKING_COGS', amount: '600.00' }],
      opex_lines: [{ code: '626310', name: 'Rent Expense', system_key: 'RENT_EXPENSE', amount: '150.00' }],
      other_lines: [],
      revenue: '1000.00', cogs: '600.00', gross_profit: '400.00', operating_expenses: '150.00', operating_profit: '250.00',
      other_income_expense: '0.00', net_profit: '250.00',
    });
    expect(Object.keys(pnl.revenue_lines[0]!)).toEqual(['code', 'name', 'system_key', 'amount']);
  });

  it('balance sheet port: assets = liabilities + equity, CURRENT_EARNINGS 400.00, metal K21 100.000, all_current true', async () => {
    await post('2026-06-01', [usd('CASH', '5000'), usd('OPENING_BALANCE_EQUITY', '0', '5000')]);
    await post('2026-06-01', [k21('METAL_INVENTORY', '4000', '0', '100', '0'), k21('OPENING_BALANCE_EQUITY', '0', '4000', '0', '100')]);
    await post('2026-06-10', [usd('CASH', '1000'), usd('SALES_REVENUE', '0', '1000')]);
    await post('2026-06-10', [usd('MAKING_COGS', '600'), usd('PRODUCT_INVENTORY', '0', '600')]);
    const bs = await balanceSheet(h.db, '2026-06-30');
    expect(Object.keys(bs)).toEqual([
      'as_of', 'all_current', 'asset_lines', 'liability_lines', 'equity_lines', 'total_assets', 'total_liabilities', 'total_equity', 'balanced', 'metal_position',
    ]);
    expect(bs).toEqual({
      as_of: '2026-06-30', all_current: true,
      asset_lines: [
        { code: '370011', name: 'Metal Inventory', system_key: 'METAL_INVENTORY', amount: '4000.00' },
        { code: '370012', name: 'Product Inventory', system_key: 'PRODUCT_INVENTORY', amount: '-600.00' },
        { code: '530001', name: 'Cash (USD)', system_key: 'CASH', amount: '6000.00' },
      ],
      liability_lines: [],
      equity_lines: [
        { code: '101901', name: 'Opening Balance Equity', system_key: 'OPENING_BALANCE_EQUITY', amount: '9000.00' },
        { code: '—', name: 'Current-period earnings', system_key: 'CURRENT_EARNINGS', amount: '400.00' },
      ],
      total_assets: '9400.00', total_liabilities: '0.00', total_equity: '9400.00', balanced: true,
      metal_position: [{ karat: 'K21', net_grams: '100.000' }],
    });
  });

  it('cash flow port: opening 5000.00, closing 6350.00, net 1350.00; sales 1000.00, expenses -150.00, owner 500.00; reconciles', async () => {
    await post('2026-05-20', [usd('CASH', '5000'), usd('OPENING_BALANCE_EQUITY', '0', '5000')]);
    await post('2026-06-05', [usd('CASH', '1000'), usd('SALES_REVENUE', '0', '1000')]);
    await post('2026-06-06', [usd('RENT_EXPENSE', '150'), usd('CASH', '0', '150')]);
    await post('2026-06-07', [usd('CASH', '500'), usd('OPENING_BALANCE_EQUITY', '0', '500')]);
    const cf = await cashFlow(h.db, '2026-06-01', '2026-06-30');
    expect(Object.keys(cf)).toEqual(['start', 'end', 'opening_cash', 'closing_cash', 'categories', 'net_change', 'reconciles']);
    expect(cf).toEqual({
      start: '2026-06-01', end: '2026-06-30', opening_cash: '5000.00', closing_cash: '6350.00',
      categories: [
        { key: 'sales', label: 'Sales & receipts', amount: '1000.00' },
        { key: 'expenses', label: 'Operating expenses paid', amount: '-150.00' },
        { key: 'owner', label: 'Owner / equity', amount: '500.00' },
      ],
      net_change: '1350.00', reconciles: true,
    });
  });

  it('July entries stay out of a June statement', async () => {
    await post('2026-06-05', [usd('CASH', '1000'), usd('SALES_REVENUE', '0', '1000')]);
    await post('2026-07-01', [usd('CASH', '700'), usd('SALES_REVENUE', '0', '700')]);
    await post('2026-07-02', [usd('RENT_EXPENSE', '40'), usd('CASH', '0', '40')]);
    const pnl = await incomeStatement(h.db, '2026-06-01', '2026-06-30');
    expect([pnl.revenue, pnl.operating_expenses, pnl.net_profit]).toEqual(['1000.00', '0.00', '1000.00']);
    const bs = await balanceSheet(h.db, '2026-06-30');
    expect([amounts(bs.asset_lines), bs.equity_lines.at(-1)!.amount]).toEqual([[['CASH', '1000.00']], '1000.00']);
    const cf = await cashFlow(h.db, '2026-06-01', '2026-06-30');
    expect([cf.closing_cash, cats(cf), cf.reconciles]).toEqual(['1000.00', [['sales', '1000.00']], true]);
  });
});

describe('G7 and open point 2 on the accountant\'s Q1', () => {
  it('STONE_COGS is cost of goods: Q1 cogs 750.00 (METAL_COGS 600.00, STONE_COGS 150.00), gross 500.00, opex 300.00, net 200.00 (Python: cogs 600.00, gross 650.00, opex 450.00, net 200.00)', async () => {
    await postQ1();
    const pnl = await incomeStatement(h.db, '2026-01-01', '2026-03-31');
    expect(amounts(pnl.revenue_lines)).toEqual([['SALES_REVENUE', '1250.00']]);
    expect(amounts(pnl.cogs_lines)).toEqual([['METAL_COGS', '600.00'], ['STONE_COGS', '150.00']]);
    expect(amounts(pnl.opex_lines)).toEqual([['RENT_EXPENSE', '300.00']]);
    expect([pnl.revenue, pnl.cogs, pnl.gross_profit, pnl.operating_expenses, pnl.operating_profit, pnl.net_profit]).toEqual([
      '1250.00', '750.00', '500.00', '300.00', '200.00', '200.00',
    ]);
  });

  it('the Q1 cash flow counts the LBP sale as 50.00: sales 1382.00, purchases -1250.00, expenses -300.00, owner 7100.00, opening 0.00, closing 6932.00, reconciles true (Python: sales 4476332.00, owner 8957000.00, reconciles false)', async () => {
    await postQ1();
    const cf = await cashFlow(h.db, '2026-01-01', '2026-03-31');
    expect(cats(cf)).toEqual([['sales', '1382.00'], ['purchases', '-1250.00'], ['expenses', '-300.00'], ['owner', '7100.00']]);
    expect([cf.opening_cash, cf.closing_cash, cf.net_change, cf.reconciles]).toEqual(['0.00', '6932.00', '6932.00', true]);
  });

  it('METAL_CLEARING stays out of the metal position: K21 4.000 (Python -6.000)', async () => {
    await postQ1();
    const bs = await balanceSheet(h.db, '2026-03-31');
    expect(bs.metal_position).toEqual([{ karat: 'K21', net_grams: '4.000' }]);
    // the clearing account is still an asset line, at no cost
    expect(bs.asset_lines.find((l) => l.system_key === 'METAL_CLEARING')?.amount).toBe('0.00');
  });

  it('stones bought for 400.00 cash count under purchases (Python: other)', async () => {
    await post('2026-05-20', [usd('CASH', '1000'), usd('OPENING_BALANCE_EQUITY', '0', '1000')]);
    await post('2026-06-01', [usd('STONE_INVENTORY', '400'), usd('CASH', '0', '400')]);
    const cf = await cashFlow(h.db, '2026-06-01', '2026-06-30');
    expect(cf.categories).toEqual([{ key: 'purchases', label: 'Supplier & purchase payments', amount: '-400.00' }]);
    expect([cf.opening_cash, cf.closing_cash, cf.reconciles]).toEqual(['1000.00', '600.00', true]);
  });

  it('the Q1 balance sheet: total assets 7432.00, liabilities 132.00, equity 7300.00 with CURRENT_EARNINGS 200.00, balanced', async () => {
    await postQ1();
    const bs = await balanceSheet(h.db, '2026-03-31');
    expect(amounts(bs.asset_lines)).toEqual([
      ['METAL_INVENTORY', '250.00'], ['STONE_INVENTORY', '250.00'], ['METAL_CLEARING', '0.00'], ['BANK', '2700.00'], ['CASH', '4082.00'], ['CASH_LBP', '150.00'],
    ]);
    expect(amounts(bs.liability_lines)).toEqual([['VAT_PAYABLE', '132.00']]);
    expect(amounts(bs.equity_lines)).toEqual([['OPENING_BALANCE_EQUITY', '7100.00'], ['CURRENT_EARNINGS', '200.00']]);
    expect([bs.total_assets, bs.total_liabilities, bs.total_equity, bs.balanced]).toEqual(['7432.00', '132.00', '7300.00', true]);
  });
});

describe('the rules around the edges', () => {
  it('FX: FX_LOSS 4.00 and FX_GAIN 10.00 → other_lines [-4.00, 10.00], other 6.00; an FX line netting to zero prints 0.00, never -0.00', async () => {
    await post('2026-06-03', [usd('FX_LOSS', '4'), usd('CASH', '0', '4')]);
    await post('2026-06-04', [usd('CASH', '10'), usd('FX_GAIN', '0', '10')]);
    const june = await incomeStatement(h.db, '2026-06-01', '2026-06-30');
    expect(amounts(june.other_lines)).toEqual([['FX_LOSS', '-4.00'], ['FX_GAIN', '10.00']]);
    expect([june.revenue_lines, june.opex_lines, june.other_income_expense, june.operating_profit, june.net_profit]).toEqual([[], [], '6.00', '0.00', '6.00']);
    // R14: a pin against a float implementation, not G7 evidence (Dec never prints -0.00; Python printed 0.00 here too, ran)
    await post('2026-07-01', [usd('FX_LOSS', '3'), usd('CASH', '0', '3')]);
    await post('2026-07-02', [usd('CASH', '3'), usd('FX_LOSS', '0', '3')]);
    const july = await incomeStatement(h.db, '2026-07-01', '2026-07-31');
    expect([amounts(july.other_lines), july.other_income_expense, july.net_profit]).toEqual([[['FX_LOSS', '0.00']], '0.00', '0.00']);
  });

  it('a YEAR_CLOSE entry stays out of the income statement', async () => {
    await post('2025-12-10', [usd('CASH', '100'), usd('SALES_REVENUE', '0', '100')]);
    await h.db.transaction((tx) =>
      postEntry(tx, { entryDate: '2025-12-31', memo: 'Year close 2025', sourceType: SOURCE.YEAR_CLOSE, sourceId: null, lines: [usd('SALES_REVENUE', '100'), usd('RETAINED_EARNINGS', '0', '100')], actorId: admin }),
    );
    const pnl = await incomeStatement(h.db, '2025-12-01', '2025-12-31');
    expect([amounts(pnl.revenue_lines), pnl.net_profit]).toEqual([[['SALES_REVENUE', '100.00']], '100.00']);
    // the balance sheet reads the trial balance with it: the profit has moved to retained earnings
    const bs = await balanceSheet(h.db, '2025-12-31');
    expect([amounts(bs.equity_lines), bs.balanced]).toEqual([[['RETAINED_EARNINGS', '100.00'], ['CURRENT_EARNINGS', '0.00']], true]);
  });

  it('a cash-to-bank move has no other line: it nets to zero under transfers, which is then dropped', async () => {
    await post('2026-05-20', [usd('CASH', '500'), usd('OPENING_BALANCE_EQUITY', '0', '500')]);
    await post('2026-06-02', [usd('BANK', '200'), usd('CASH', '0', '200')]);
    const cf = await cashFlow(h.db, '2026-06-01', '2026-06-30');
    expect(cf).toMatchObject({ opening_cash: '500.00', closing_cash: '500.00', categories: [], net_change: '0.00', reconciles: true });
  });

  it('two counterparts of equal size: the lower line_no decides', async () => {
    await post('2026-06-05', [usd('CASH', '100'), usd('SALES_REVENUE', '0', '50'), usd('OPENING_BALANCE_EQUITY', '0', '50')]);
    await post('2026-06-06', [usd('CASH', '30'), usd('OPENING_BALANCE_EQUITY', '0', '15'), usd('SALES_REVENUE', '0', '15')]);
    const cf = await cashFlow(h.db, '2026-06-01', '2026-06-30');
    expect(cats(cf)).toEqual([['sales', '100.00'], ['owner', '30.00']]);
  });

  it("codes sort in code-point order: '10' before '9'", async () => {
    // 'B1' before 'a1' too: the database's en_US collation would put 'a1' first
    const codes = ['9', 'a1', '10', 'B1'];
    const made = codes.map((code) => ({ id: newId(), code, name: `Income ${code}`, type: 'INCOME' as const, denomination: 'MONEY' as const, normalBalance: 'CREDIT' as const, currency: 'USD', isActive: true }));
    await h.db.insert(glAccounts).values(made);
    await post('2026-06-05', [usd('CASH', '10'), ...made.map((a, i) => ({ accountId: a.id, baseCredit: String(i + 1), moneyCredit: String(i + 1) }))]);
    const pnl = await incomeStatement(h.db, '2026-06-01', '2026-06-30');
    expect(pnl.revenue_lines.map((l) => [l.code, l.amount])).toEqual([['10', '3.00'], ['9', '1.00'], ['B1', '4.00'], ['a1', '2.00']]);
  });
});

describe('every cash flow category and the balance sheet checks', () => {
  it('cash against AR is sales; AP, VENDOR_AP and METAL_AP are purchases; VAT_PAYABLE and VAT_RECEIVABLE are tax; CAPITAL is owner; CUSTOMER_DEPOSITS is other', async () => {
    await post('2026-06-02', [usd('CASH', '100'), usd('AR', '0', '100')]);
    await post('2026-06-03', [usd('AP', '10'), usd('CASH', '0', '10')]);
    await post('2026-06-03', [usd('VENDOR_AP', '20'), usd('CASH', '0', '20')]);
    await post('2026-06-03', [usd('METAL_AP', '40'), usd('CASH', '0', '40')]);
    await post('2026-06-04', [usd('VAT_PAYABLE', '5'), usd('CASH', '0', '5')]);
    await post('2026-06-04', [usd('CASH', '3'), usd('VAT_RECEIVABLE', '0', '3')]);
    await post('2026-06-05', [usd('CASH', '7'), usd('CUSTOMER_DEPOSITS', '0', '7')]);
    await post('2026-06-06', [usd('CASH', '50'), usd('CAPITAL', '0', '50')]);
    const cf = await cashFlow(h.db, '2026-06-01', '2026-06-30');
    expect(cats(cf)).toEqual([['sales', '100.00'], ['purchases', '-70.00'], ['tax', '-2.00'], ['owner', '50.00'], ['other', '7.00']]);
    expect([cf.net_change, cf.closing_cash, cf.reconciles]).toEqual(['85.00', '85.00', true]);
  });

  it('start after end (the route accepts it): opening 600.00 counts a cash entry closing 500.00 leaves out, nothing in the window → reconciles false', async () => {
    await post('2026-05-20', [usd('CASH', '500'), usd('OPENING_BALANCE_EQUITY', '0', '500')]);
    await post('2026-06-15', [usd('CASH', '100'), usd('SALES_REVENUE', '0', '100')]);
    const cf = await cashFlow(h.db, '2026-06-30', '2026-06-01');
    expect(cf).toMatchObject({ opening_cash: '600.00', closing_cash: '500.00', categories: [], net_change: '0.00', reconciles: false });
  });

  it('a journal put out of balance around postEntry (cash raised by 1.00) → balanced false', async () => {
    await post('2026-06-01', [usd('CASH', '500'), usd('OPENING_BALANCE_EQUITY', '0', '500')]);
    await maintain(h.db, (tx) => tx.execute(sql`UPDATE gl_journal_lines SET base_debit = base_debit + 1 WHERE account_id = ${ids.CASH}`));
    const bs = await balanceSheet(h.db, '2026-06-30');
    expect([bs.total_assets, bs.total_liabilities, bs.total_equity, bs.balanced]).toEqual(['501.00', '0.00', '500.00', false]);
  });

  it('the metal position sorts by karat whatever the account order, and leaves out a karat netting to zero', async () => {
    const gold = { id: newId(), code: '1000', name: 'Gold on consignment', type: 'ASSET' as const, denomination: 'DUAL' as const, normalBalance: 'DEBIT' as const, currency: 'USD', isActive: true };
    await h.db.insert(glAccounts).values(gold);
    const k = (accountId: string, karat: string, debit: string, credit: string, g: string, side: 'in' | 'out'): GlLineIn => ({
      accountId, baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit, karat,
      metalDebitGrams: side === 'in' ? g : '0', metalCreditGrams: side === 'out' ? g : '0',
    });
    const equity = ids.OPENING_BALANCE_EQUITY;
    // code '1000' sorts before METAL_INVENTORY's 370011, so K24 is met before K18
    await post('2026-06-01', [k(gold.id, 'K24', '100', '0', '2', 'in'), k(equity, 'K24', '0', '100', '2', 'out')]);
    await post('2026-06-01', [k(ids.METAL_INVENTORY, 'K18', '50', '0', '3', 'in'), k(equity, 'K18', '0', '50', '3', 'out')]);
    await post('2026-06-02', [k(ids.METAL_INVENTORY, 'K22', '10', '0', '1', 'in'), k(equity, 'K22', '0', '10', '1', 'out')]);
    await post('2026-06-03', [k(ids.METAL_INVENTORY, 'K22', '0', '10', '1', 'out'), k(equity, 'K22', '10', '0', '1', 'in')]);
    const bs = await balanceSheet(h.db, '2026-06-30');
    expect(bs.metal_position).toEqual([{ karat: 'K18', net_grams: '3.000' }, { karat: 'K24', net_grams: '2.000' }]);
  });
});

describe('[SCALE]', () => {
  /** A mix of sales, rent, stone purchases, transfers and owner money, `n` entries in June. */
  async function postMix(from: number, n: number): Promise<void> {
    const kinds = [
      (): GlLineIn[] => [usd('CASH', '100'), usd('SALES_REVENUE', '0', '100')],
      (): GlLineIn[] => [usd('RENT_EXPENSE', '10'), usd('BANK', '0', '10')],
      (): GlLineIn[] => [usd('STONE_INVENTORY', '20'), usd('CASH', '0', '20')],
      (): GlLineIn[] => [usd('BANK', '30'), usd('CASH', '0', '30')],
      (): GlLineIn[] => [usd('CASH', '50'), usd('OPENING_BALANCE_EQUITY', '0', '50')],
    ];
    for (let i = from; i < from + n; i++) await post(`2026-06-${String((i % 28) + 1).padStart(2, '0')}`, kinds[i % kinds.length]!());
  }

  it('income statement 1 statement, balance sheet 1, cash flow 2, for 5 entries and for 60', async () => {
    const counts = async () => [
      (await countQueries(() => incomeStatement(h.db, '2026-06-01', '2026-06-30'))).queries,
      (await countQueries(() => balanceSheet(h.db, '2026-06-30'))).queries,
      (await countQueries(() => cashFlow(h.db, '2026-06-01', '2026-06-30'))).queries,
    ];
    await postMix(0, 5);
    expect(await counts()).toEqual([1, 1, 2]);
    await postMix(5, 55);
    expect(await counts()).toEqual([1, 1, 2]);
    // the large set was read: 12 of each kind
    expect((await cashFlow(h.db, '2026-06-01', '2026-06-30')).net_change).toBe('1440.00');
  });
});
