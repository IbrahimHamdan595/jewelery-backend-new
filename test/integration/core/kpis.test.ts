import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemAccountIds } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { buybackLines } from '../../../src/core/gl-postings.js';
import { computeKpis } from '../../../src/core/kpis.js';
import { glJournalEntries, glJournalLines } from '../../../src/db/schema.js';
import type { Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, maintain, openPeriodRow, postManual } from '../../helpers/gl.js';

const KEYS = [
  'CASH', 'BANK', 'CASH_LBP', 'SALES_REVENUE', 'VAT_PAYABLE', 'MAKING_COGS', 'METAL_COGS', 'STONE_COGS', 'PRODUCT_INVENTORY', 'METAL_INVENTORY',
  'STONE_INVENTORY', 'METAL_CLEARING', 'AR', 'AP', 'VENDOR_AP', 'RENT_EXPENSE', 'OFFICE_EXPENSE', 'OPENING_BALANCE_EQUITY',
] as const;
type Key = (typeof KEYS)[number];

let h: Harness;
let admin: string;
let ids: Record<Key, string>;

const wipe = () =>
  maintain(h.db, async (tx) => {
    await tx.delete(glJournalLines);
    await tx.delete(glJournalEntries);
  });
const post = (date: string, lines: GlLineIn[]) => postManual(h.db, admin, date, lines);
const usd = (key: Key, debit = '0', credit = '0'): GlLineIn => ({ accountId: ids[key], baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });
const k21 = (key: Key, debit: string, credit: string, gDebit: string, gCredit: string): GlLineIn => ({
  ...usd(key, debit, credit), metalDebitGrams: gDebit, metalCreditGrams: gCredit, karat: 'K21',
});
const values = (k: Awaited<ReturnType<typeof computeKpis>>) =>
  [k.dsi, k.inventory_turnover, k.dpo, k.gross_margin, k.net_margin, k.metal_turnover, k.dso, k.ccc, k.current_ratio, k.quick_ratio].map((x) => x.value);

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminId(h.db);
  ids = await systemAccountIds(h.db, KEYS);
  for (const m of [1, 2, 3, 5, 6]) await openPeriodRow(h.db, 2026, m);
}, 30_000);
beforeEach(wipe);
afterAll(() => h.close());

describe('ports of test_kpis', () => {
  it('test_money_kpis_on_known_fixture: days 30, dsi 70.71, turnover 0.42, dpo 12.86, gross margin 56.25, net margin 50.00, dso 52.50, ccc 110.36, current 11.00, quick 6.67', async () => {
    await post('2026-05-10', [usd('PRODUCT_INVENTORY', '2000'), usd('OPENING_BALANCE_EQUITY', '0', '2000')]);
    await post('2026-05-10', [usd('AR', '500'), usd('SALES_REVENUE', '0', '500')]);
    await post('2026-05-10', [usd('OFFICE_EXPENSE', '300'), usd('AP', '0', '300')]);
    await post('2026-06-10', [usd('CASH', '1200'), usd('SALES_REVENUE', '0', '1200')]);
    await post('2026-06-10', [usd('MAKING_COGS', '700'), usd('PRODUCT_INVENTORY', '0', '700')]);
    await post('2026-06-12', [usd('AR', '400'), usd('SALES_REVENUE', '0', '400')]);
    await post('2026-06-15', [usd('RENT_EXPENSE', '100'), usd('CASH', '0', '100')]);
    const k = await computeKpis(h.db, '2026-06-01', '2026-06-30');
    expect(Object.keys(k)).toEqual([
      'start', 'end', 'days', 'dsi', 'inventory_turnover', 'dpo', 'gross_margin', 'net_margin', 'metal_turnover', 'dso', 'ccc', 'current_ratio', 'quick_ratio',
    ]);
    expect(k.days).toBe(30);
    expect(values(k)).toEqual(['70.71', '0.42', '12.86', '56.25', '50.00', null, '52.50', '110.36', '11.00', '6.67']);
    expect(k.dsi).toEqual({ value: '70.71', avg_inventory: '1650.00', cogs: '700.00' });
    expect(k.dpo).toEqual({ value: '12.86', avg_ap: '300.00', cogs: '700.00' });
    expect(k.dso).toEqual({ value: '52.50', avg_ar: '700.00', credit_sales: '400.00' });
    expect(k.ccc).toEqual({ value: '110.36', dso: '52.50', dsi: '70.71', dpo: '12.86' });
    expect(k.quick_ratio).toEqual({ value: '6.67', current_assets: '3300.00', inventory: '1300.00', current_liabilities: '300.00' });
  });

  it('test_metal_turnover_uses_grams: metal turnover 0.50; metal_cogs_grams 40.000', async () => {
    await post('2026-05-10', [k21('METAL_INVENTORY', '4000', '0', '100', '0'), k21('OPENING_BALANCE_EQUITY', '0', '4000', '0', '100')]);
    await post('2026-06-10', [k21('METAL_COGS', '1600', '0', '40', '0'), k21('METAL_INVENTORY', '0', '1600', '0', '40')]);
    const k = await computeKpis(h.db, '2026-06-01', '2026-06-30');
    expect(k.metal_turnover).toEqual({ value: '0.50', avg_metal_grams: '80.000', metal_cogs_grams: '40.000' });
  });

  it('test_kpi_guards_return_none_on_zero_denominators: every value is null with no activity', async () => {
    const k = await computeKpis(h.db, '2026-06-01', '2026-06-30');
    expect(values(k)).toEqual(Array(10).fill(null));
    expect(k.ccc).toEqual({ value: null, dso: null, dsi: null, dpo: null });
    expect(k.metal_turnover).toEqual({ value: null, avg_metal_grams: '0.000', metal_cogs_grams: '0.000' });
  });
});

describe('the accountant Q1 (G7 and open point 2)', () => {
  it('cogs 750.00, avg_inventory 250.00 (open 0.00, close 500.00: metal 250.00 + stones 250.00), dsi 30.00, turnover 3.00, gross margin 40.00, quick 52.52, current 56.30, metal turnover 3.00 (Python: 600.00, 125.00, 18.75, 4.80, 52.00, 54.41)', async () => {
    const lbp: GlLineIn = { accountId: ids.CASH_LBP, currency: 'LBP', fxRate: '89500', moneyDebit: '8950000', baseDebit: '100' };
    await post('2026-01-01', [usd('CASH', '5000'), usd('BANK', '2000'), lbp, usd('OPENING_BALANCE_EQUITY', '0', '7100')]);
    await post('2026-01-10', buybackLines({ karat: 'K21', weightGrams: '10', buyPriceUsd: '850' }, ids));
    await post('2026-01-12', [usd('STONE_INVENTORY', '400'), usd('CASH', '0', '400')]);
    await post('2026-02-03', [
      usd('CASH', '1332'), usd('SALES_REVENUE', '0', '1200'), usd('VAT_PAYABLE', '0', '132'),
      k21('METAL_COGS', '600', '0', '6', '0'), k21('METAL_INVENTORY', '0', '600', '0', '6'),
      usd('STONE_COGS', '150'), usd('STONE_INVENTORY', '0', '150'),
    ]);
    await post('2026-02-10', [{ accountId: ids.CASH_LBP, currency: 'LBP', fxRate: '89500', moneyDebit: '4475000', baseDebit: '50' }, usd('SALES_REVENUE', '0', '50')]);
    await post('2026-03-01', [usd('RENT_EXPENSE', '300'), usd('BANK', '0', '300')]);
    await post('2026-03-15', [usd('BANK', '1000'), usd('CASH', '0', '1000')]);
    const k = await computeKpis(h.db, '2026-01-01', '2026-03-31');
    expect(k.dsi).toEqual({ value: '30.00', avg_inventory: '250.00', cogs: '750.00' });
    expect(k.inventory_turnover.value).toBe('3.00');
    expect(k.gross_margin).toEqual({ value: '40.00', gross_profit: '500.00', revenue: '1250.00' });
    expect(k.quick_ratio.value).toBe('52.52');
    expect(k.current_ratio.value).toBe('56.30');
    expect(k.metal_turnover.value).toBe('3.00');
  });
});

describe('the opening balances', () => {
  it("are as of the day before start: stock and a vendor bill posted on start day open at 0.00 (avg_inventory 500.00, avg_ap 100.00); VENDOR_AP counts as AP", async () => {
    await post('2026-06-01', [usd('PRODUCT_INVENTORY', '1000'), usd('OPENING_BALANCE_EQUITY', '0', '1000')]);
    await post('2026-06-01', [usd('OFFICE_EXPENSE', '200'), usd('VENDOR_AP', '0', '200')]);
    const k = await computeKpis(h.db, '2026-06-01', '2026-06-30');
    expect([k.dsi.avg_inventory, k.dpo.avg_ap]).toEqual(['500.00', '100.00']);
  });
});

describe('first representable day (R8)', () => {
  it('start=0001-01-01: the opening is empty (no entry predates year 1) and days count from year 1', async () => {
    await post('2026-06-10', [usd('PRODUCT_INVENTORY', '500'), usd('OPENING_BALANCE_EQUITY', '0', '500')]);
    const k = await computeKpis(h.db, '0001-01-01', '2026-06-30');
    expect([k.dsi.avg_inventory, k.days]).toEqual(['250.00', 739_797]);
  });
});

describe('[SCALE]', () => {
  it('4 statements for 5 entries and for 60', async () => {
    const mix = async (from: number, n: number) => {
      for (let i = from; i < from + n; i++) {
        const d = `2026-06-${String((i % 28) + 1).padStart(2, '0')}`;
        await post(d, i % 2 === 0 ? [usd('AR', '100'), usd('SALES_REVENUE', '0', '100')] : [usd('MAKING_COGS', '10'), usd('PRODUCT_INVENTORY', '0', '10')]);
      }
    };
    await mix(0, 5);
    expect((await countQueries(() => computeKpis(h.db, '2026-06-01', '2026-06-30'))).queries).toBe(4);
    await mix(5, 55);
    const big = await countQueries(() => computeKpis(h.db, '2026-06-01', '2026-06-30'));
    expect(big.queries).toBe(4);
    expect(big.result.dso.credit_sales).toBe('3000.00');
  });
});
