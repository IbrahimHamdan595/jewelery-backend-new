import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reverseEntry, systemAccountIds } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { accountLedger, trialBalance } from '../../../src/core/gl-reports.js';
import { Dec } from '../../../src/core/money.js';
import { glJournalEntries, glJournalLines } from '../../../src/db/schema.js';
import { newId } from '../../../src/core/ids.js';
import type { Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, maintain as maintainTx, openPeriodRow, postManual, tbOracle } from '../../helpers/gl.js';

let h: Harness;
let admin: string;
let ids: Record<'CASH' | 'CASH_LBP' | 'SALES_REVENUE' | 'VAT_PAYABLE' | 'METAL_COGS' | 'METAL_INVENTORY', string>;

const maintain = (fn: Parameters<typeof maintainTx>[1]) => maintainTx(h.db, fn);
/** An empty journal: every test reads whole-ledger totals. (The chain head keeps its hash, so the next entry still links.) */
const wipe = () =>
  maintain(async (tx) => {
    await tx.delete(glJournalLines);
    await tx.delete(glJournalEntries);
  });
const post = (date: string, lines: GlLineIn[]) => postManual(h.db, admin, date, lines);
const sale = (amount: string): GlLineIn[] => [
  { accountId: ids.CASH, baseDebit: amount, moneyDebit: amount },
  { accountId: ids.SALES_REVENUE, baseCredit: amount, moneyCredit: amount },
];
const metal = (base: string, g: string, karat: string): GlLineIn[] => [
  { accountId: ids.METAL_COGS, baseDebit: base, metalDebitGrams: g, karat },
  { accountId: ids.METAL_INVENTORY, baseCredit: base, metalCreditGrams: g, karat },
];

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminId(h.db);
  ids = await systemAccountIds(h.db, ['CASH', 'CASH_LBP', 'SALES_REVENUE', 'VAT_PAYABLE', 'METAL_COGS', 'METAL_INVENTORY']);
  for (const m of [10, 11, 12]) await openPeriodRow(h.db, 2026, m);
}, 30_000);
beforeEach(wipe);
afterAll(() => h.close());

describe('trialBalance', () => {
  it('identity and per-karat', async () => {
    await post('2026-11-15', [
      { accountId: ids.CASH, baseDebit: '111', moneyDebit: '111' },
      { accountId: ids.SALES_REVENUE, baseCredit: '100', moneyCredit: '100' },
      { accountId: ids.VAT_PAYABLE, baseCredit: '11', moneyCredit: '11' },
    ]);
    await post('2026-11-15', metal('525', '10', 'K21'));
    const tb = await trialBalance(h.db, '2026-11-30');
    expect(tb.accounts.map((a) => [a.code, a.system_key])).toEqual([
      ['370011', 'METAL_INVENTORY'], ['442701', 'VAT_PAYABLE'], ['530001', 'CASH'], ['611701', 'METAL_COGS'], ['701000', 'SALES_REVENUE'],
    ]);
    expect(tb.accounts.find((a) => a.system_key === 'CASH')).toEqual({
      account_id: ids.CASH, code: '530001', name: 'Cash (USD)', type: 'ASSET', system_key: 'CASH',
      base_debit: '111.00', base_credit: '0.00', net_base: '111.00',
      money_by_currency: { USD: { debit: '111.00', credit: '0.00' } },
      metal_by_karat: {},
    });
    expect(tb.accounts.find((a) => a.system_key === 'METAL_COGS')).toMatchObject({
      base_debit: '525.00', base_credit: '0.00', net_base: '525.00',
      metal_by_karat: { K21: { debit_grams: '10.000', credit_grams: '0.000', net_grams: '10.000' } },
    });
    expect(tb.accounts.find((a) => a.system_key === 'METAL_INVENTORY')).toMatchObject({
      metal_by_karat: { K21: { debit_grams: '0.000', credit_grams: '10.000', net_grams: '-10.000' } },
      net_base: '-525.00',
    });
    expect(tb).toMatchObject({
      as_of: '2026-11-30', total_base_debit: '636.00', total_base_credit: '636.00', balanced: true,
      metal_by_karat: { K21: { debit_grams: '10.000', credit_grams: '10.000' } }, metal_balanced: true,
    });
  });

  it('zero lines → the empty shape', async () => {
    expect(await trialBalance(h.db, '2026-11-30')).toEqual({
      as_of: '2026-11-30', accounts: [], total_base_debit: '0.00', total_base_credit: '0.00', balanced: true, metal_by_karat: {}, metal_balanced: true,
    });
  });

  it('as_of excludes later entries, and includes the day itself', async () => {
    await post('2026-11-10', sale('10'));
    await post('2026-11-20', sale('5'));
    const at = async (d: string) => (await trialBalance(h.db, d)).total_base_debit;
    expect(await at('2026-11-09')).toBe('0.00');
    expect(await at('2026-11-10')).toBe('10.00');
    expect(await at('2026-11-19')).toBe('10.00');
    expect(await at('2026-11-20')).toBe('15.00');
  });

  it('money_by_currency splits LBP and USD on one account, sorted by code point', async () => {
    await post('2026-11-15', [
      { accountId: ids.CASH, currency: 'USD', moneyDebit: '100', baseDebit: '100' },
      { accountId: ids.CASH, currency: 'LBP', fxRate: '89500', moneyDebit: '8950000', baseDebit: '100' },
      { accountId: ids.SALES_REVENUE, baseCredit: '200', moneyCredit: '200' },
    ]);
    const cash = (await trialBalance(h.db, '2026-11-30')).accounts.find((a) => a.system_key === 'CASH')!;
    expect(cash.money_by_currency).toEqual({ LBP: { debit: '8950000.00', credit: '0.00' }, USD: { debit: '100.00', credit: '0.00' } });
    expect(Object.keys(cash.money_by_currency)).toEqual(['LBP', 'USD']);
    expect(cash).toMatchObject({ base_debit: '200.00', net_base: '200.00' });
  });

  it('digit-only currency keys from a legacy row come first, in numeric order (JS object order), not by code point', async () => {
    const posted = await post('2026-11-15', [
      { accountId: ids.CASH, baseDebit: '1', moneyDebit: '1', memo: 'a' },
      { accountId: ids.CASH, baseDebit: '2', moneyDebit: '2', memo: 'b' },
      { accountId: ids.CASH, baseDebit: '3', moneyDebit: '3', memo: 'c' },
      { accountId: ids.SALES_REVENUE, baseCredit: '6', moneyCredit: '6' },
    ]);
    // the API takes only ^[A-Z]{3}$, so the legacy currencies are written under the maintenance flag
    const legacy = (memo: string, currency: string) =>
      maintain((tx) => tx.update(glJournalLines).set({ currency }).where(and(eq(glJournalLines.entryId, posted.entry.id), eq(glJournalLines.memo, memo))));
    await legacy('a', '123');
    await legacy('b', '45');
    const cash = (await trialBalance(h.db, '2026-11-30')).accounts.find((a) => a.system_key === 'CASH')!;
    // code point order (Python's) is 123, 45, USD; a JS object puts integer-like keys first, ascending
    expect(Object.keys(cash.money_by_currency)).toEqual(['45', '123', 'USD']);
    expect(cash.money_by_currency).toEqual({ 45: { debit: '2.00', credit: '0.00' }, 123: { debit: '1.00', credit: '0.00' }, USD: { debit: '3.00', credit: '0.00' } });
  });

  it('a karat-tagged money-only line makes no karat bucket', async () => {
    await post('2026-11-15', [
      { accountId: ids.CASH, baseDebit: '10', moneyDebit: '10', karat: 'K21' },
      { accountId: ids.SALES_REVENUE, baseCredit: '10', moneyCredit: '10' },
    ]);
    const tb = await trialBalance(h.db, '2026-11-30');
    expect(tb.accounts.every((a) => Object.keys(a.metal_by_karat).length === 0)).toBe(true);
    expect(tb.metal_by_karat).toEqual({});
    expect(tb.metal_balanced).toBe(true);
  });

  it('karat buckets: one per karat that moved metal, sorted by code point; rounding is the sum of column-scale amounts', async () => {
    await post('2026-11-15', metal('10.01', '1.005', 'K24'));
    await post('2026-11-15', metal('10.02', '2.002', 'K18'));
    await post('2026-11-16', metal('0.01', '0.001', 'K18'));
    const tb = await trialBalance(h.db, '2026-11-30');
    expect(tb.metal_by_karat).toEqual({ K18: { debit_grams: '2.003', credit_grams: '2.003' }, K24: { debit_grams: '1.005', credit_grams: '1.005' } });
    expect(Object.keys(tb.metal_by_karat)).toEqual(['K18', 'K24']);
    expect(Object.keys(tb.accounts.find((a) => a.system_key === 'METAL_COGS')!.metal_by_karat)).toEqual(['K18', 'K24']);
    expect(tb.accounts.find((a) => a.system_key === 'METAL_COGS')!.metal_by_karat.K18).toEqual({ debit_grams: '2.003', credit_grams: '0.000', net_grams: '2.003' });
  });

  it('an all-distinct DUAL line keeps every column in its own field, and equals the oracle (R15)', async () => {
    await post('2026-11-14', [
      { accountId: ids.METAL_COGS, moneyDebit: '1.11', moneyCredit: '2.22', currency: 'USD', fxRate: '3.333333', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777', karat: 'K21' },
      { accountId: ids.METAL_INVENTORY, moneyDebit: '8.88', moneyCredit: '9.99', currency: 'LBP', fxRate: '89500', baseDebit: '5.55', baseCredit: '4.44', metalDebitGrams: '7.777', metalCreditGrams: '6.666', karat: 'K21' },
    ]);
    const tb = await trialBalance(h.db, '2026-11-30');
    expect(tb.accounts.find((a) => a.system_key === 'METAL_COGS')).toMatchObject({
      base_debit: '4.44', base_credit: '5.55', net_base: '-1.11',
      money_by_currency: { USD: { debit: '1.11', credit: '2.22' } },
      metal_by_karat: { K21: { debit_grams: '6.666', credit_grams: '7.777', net_grams: '-1.111' } },
    });
    expect(tb.accounts.find((a) => a.system_key === 'METAL_INVENTORY')).toMatchObject({
      base_debit: '5.55', base_credit: '4.44', net_base: '1.11',
      money_by_currency: { LBP: { debit: '8.88', credit: '9.99' } },
      metal_by_karat: { K21: { debit_grams: '7.777', credit_grams: '6.666', net_grams: '1.111' } },
    });
    expect(tb).toMatchObject({ total_base_debit: '9.99', total_base_credit: '9.99', balanced: true, metal_by_karat: { K21: { debit_grams: '14.443', credit_grams: '14.443' } } });
    expect(tb).toEqual(await tbOracle(h.db, '2026-11-30'));
  });

  describe('against the line-by-line oracle', () => {
    it('SQL equals the oracle: 40 mixed entries (USD, LBP, K18/K21/K24, reversals) at three as_of dates', async () => {
      let seed = 20261202;
      const rnd = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor(seed / 65536) % n;
      };
      const cents = () => new Dec(rnd(90000) + 1).div(100).toFixed(2);
      const grams = () => new Dec(rnd(9000) + 1).div(1000).toFixed(3);
      const karats = ['K18', 'K21', 'K24'];
      const posted: string[] = [];
      for (let i = 0; i < 40; i++) {
        const date = `2026-11-${String(1 + (i % 28)).padStart(2, '0')}`;
        const amount = cents();
        let lines: GlLineIn[];
        switch (i % 5) {
          case 0:
            lines = sale(amount);
            break;
          case 1:
            lines = [
              { accountId: ids.CASH_LBP, currency: 'LBP', fxRate: '89500', moneyDebit: new Dec(amount).times(89500).toFixed(2), baseDebit: amount },
              { accountId: ids.SALES_REVENUE, baseCredit: amount, moneyCredit: amount },
            ];
            break;
          case 2:
            lines = metal(amount, grams(), karats[rnd(3)]!);
            break;
          case 3:
            lines = [
              { accountId: ids.CASH, baseDebit: amount, moneyDebit: amount, karat: karats[rnd(3)]! },
              { accountId: ids.SALES_REVENUE, baseCredit: amount, moneyCredit: amount },
              ...metal(amount, grams(), karats[rnd(3)]!),
            ];
            break;
          default: {
            const g = grams();
            lines = [
              { accountId: ids.METAL_COGS, currency: 'LBP', fxRate: '89500', moneyDebit: '1.11', moneyCredit: '2.22', baseDebit: amount, baseCredit: '0.5', metalDebitGrams: g, karat: 'K21' },
              { accountId: ids.METAL_INVENTORY, baseCredit: amount, baseDebit: '0.5', metalCreditGrams: g, karat: 'K21' },
            ];
          }
        }
        posted.push((await post(date, lines)).entry.id);
      }
      for (const [n, i] of [3, 8, 13, 19, 24, 31, 37].entries()) {
        await h.db.transaction((tx) => reverseEntry(tx, { originalId: posted[i]!, actorId: admin, entryDate: `2026-12-${String(1 + n).padStart(2, '0')}` }));
      }
      const seen: unknown[] = [];
      for (const d of ['2026-11-10', '2026-11-28', '2026-12-31']) {
        const got = await trialBalance(h.db, d);
        expect(got, d).toEqual(await tbOracle(h.db, d));
        expect(got.accounts.length, d).toBe(5);
        seen.push(got.total_base_debit);
      }
      expect(new Set(seen).size).toBe(3); // the three dates really see different data
      const last = await trialBalance(h.db, '2026-12-31');
      expect(Object.keys(last.metal_by_karat)).toEqual(['K18', 'K21', 'K24']);
      expect(Object.keys(last.accounts.find((a) => a.system_key === 'METAL_COGS')!.money_by_currency)).toEqual(['LBP', 'USD']);
      expect(last).toMatchObject({ balanced: true, metal_balanced: true });
    }, 60_000);

    it('oracle equality also holds on lines that skip validation (no-karat metal → "?", unbalanced, empty karat)', async () => {
      const entryId = newId();
      const [{ id: period }] = await h.db.execute<{ id: string }>(sql`select id from gl_periods where year = 2026 and period_no = 11`).then((r) => r.rows as [{ id: string }]);
      const line = (n: number, accountId: string, o: Partial<typeof glJournalLines.$inferInsert>): typeof glJournalLines.$inferInsert => ({
        id: newId(), entryId, lineNo: n, accountId, moneyDebit: '0.00', moneyCredit: '0.00', currency: 'USD', fxRate: '1.000000',
        baseDebit: '0.00', baseCredit: '0.00', metalDebitGrams: '0.000', metalCreditGrams: '0.000', karat: null, memo: '', ...o,
      });
      await maintain(async (tx) => {
        await tx.insert(glJournalEntries).values({
          id: entryId, entryNo: 'JE-RAW-001', entryDate: '2026-11-15', periodId: period, memo: 'raw', sourceType: 'MANUAL', actorUserId: admin,
          occurredAt: '2026-11-15 10:00:00+00', prevHash: `raw-prev-${entryId}`, entryHash: `raw-hash-${entryId}`,
        });
        await tx.insert(glJournalLines).values([
          line(1, ids.METAL_INVENTORY, { metalDebitGrams: '3.000', baseDebit: '7.00' }), // metal, no karat
          line(2, ids.METAL_INVENTORY, { metalCreditGrams: '1.250', karat: '' }), // empty karat joins the same "?" bucket
          line(3, ids.CASH, { metalCreditGrams: '2.500', karat: 'K18', baseCredit: '1.00' }), // metal on a MONEY account
          line(4, ids.SALES_REVENUE, { moneyCredit: '4.00', currency: 'EUR', baseCredit: '2.00' }),
        ]);
      });
      const tb = await trialBalance(h.db, '2026-11-30');
      expect(tb).toEqual(await tbOracle(h.db, '2026-11-30'));
      expect(tb.metal_by_karat).toEqual({ '?': { debit_grams: '3.000', credit_grams: '1.250' }, K18: { debit_grams: '0.000', credit_grams: '2.500' } });
      expect(tb.accounts.find((a) => a.system_key === 'METAL_INVENTORY')!.metal_by_karat).toEqual({ '?': { debit_grams: '3.000', credit_grams: '1.250', net_grams: '1.750' } });
      expect(tb).toMatchObject({ total_base_debit: '7.00', total_base_credit: '3.00', balanced: false, metal_balanced: false });
    });
  });

  it('one select (the GROUP BY), nothing else', async () => {
    await post('2026-11-15', sale('10'));
    const { queries, texts } = await countQueries(() => trialBalance(h.db, '2026-11-30'));
    expect(queries).toBe(1);
    expect(texts[0]).toMatch(/group by/);
    expect(texts[0]).toMatch(/sum\(/);
  });
});

describe('accountLedger', () => {
  it('opening 700.00 from before start, running balance per line, closing equals the last running', async () => {
    await post('2026-10-05', [{ accountId: ids.CASH, baseDebit: '1000', moneyDebit: '1000' }, { accountId: ids.SALES_REVENUE, baseCredit: '1000', moneyCredit: '1000' }]);
    await post('2026-10-20', [{ accountId: ids.CASH, baseCredit: '300', moneyCredit: '300' }, { accountId: ids.SALES_REVENUE, baseDebit: '300', moneyDebit: '300' }]);
    const a = await post('2026-11-02', [
      { accountId: ids.CASH, baseDebit: '50.50', moneyDebit: '50.50', memo: 'line memo' },
      { accountId: ids.SALES_REVENUE, baseCredit: '50.50', moneyCredit: '50.50' },
    ]);
    await post('2026-11-09', [{ accountId: ids.CASH, baseCredit: '120.25', moneyCredit: '120.25' }, { accountId: ids.SALES_REVENUE, baseDebit: '120.25', moneyDebit: '120.25' }]);
    await post('2026-12-01', sale('999')); // after the window
    const led = (await accountLedger(h.db, { accountId: ids.CASH, start: '2026-11-01', end: '2026-11-30' }))!;
    expect(led).toMatchObject({
      account_id: ids.CASH, code: '530001', name: 'Cash (USD)', type: 'ASSET', system_key: 'CASH', start: '2026-11-01', end: '2026-11-30',
      opening_balance: '700.00', closing_balance: '630.25', opening_grams: '0.000', closing_grams: '0.000',
    });
    expect(led.rows).toEqual([
      { entry_id: a.entry.id, entry_no: a.entry.entryNo, date: '2026-11-02', memo: 'manual', debit: '50.50', credit: '0.00', running_balance: '750.50', metal_debit_grams: '0.000', metal_credit_grams: '0.000', running_grams: '0.000' },
      expect.objectContaining({ date: '2026-11-09', debit: '0.00', credit: '120.25', running_balance: '630.25' }),
    ]);
    expect(led.closing_balance).toBe(led.rows.at(-1)!.running_balance);
  });

  it('grams run on a DUAL account, from an opening in grams', async () => {
    await post('2026-10-05', metal('500', '10.000', 'K21'));
    await post('2026-11-03', [
      { accountId: ids.METAL_INVENTORY, baseCredit: '200', metalCreditGrams: '4.000', karat: 'K21' },
      { accountId: ids.METAL_COGS, baseDebit: '200', metalDebitGrams: '4.000', karat: 'K21' },
    ]);
    await post('2026-11-04', [
      { accountId: ids.METAL_INVENTORY, baseDebit: '100', metalDebitGrams: '2.500', karat: 'K21' },
      { accountId: ids.METAL_COGS, baseCredit: '100', metalCreditGrams: '2.500', karat: 'K21' },
    ]);
    const led = (await accountLedger(h.db, { accountId: ids.METAL_INVENTORY, start: '2026-11-01', end: '2026-11-30' }))!;
    expect([led.opening_balance, led.opening_grams, led.closing_balance, led.closing_grams]).toEqual(['-500.00', '-10.000', '-600.00', '-11.500']);
    expect(led.rows.map((r) => [r.debit, r.credit, r.running_balance, r.metal_debit_grams, r.metal_credit_grams, r.running_grams])).toEqual([
      ['0.00', '200.00', '-700.00', '0.000', '4.000', '-14.000'],
      ['100.00', '0.00', '-600.00', '2.500', '0.000', '-11.500'],
    ]);
  });

  it('an all-distinct DUAL line keeps debit, credit and grams in their own fields (R15)', async () => {
    await post('2026-11-14', [
      { accountId: ids.METAL_COGS, moneyDebit: '1.11', moneyCredit: '2.22', fxRate: '3.333333', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777', karat: 'K21' },
      { accountId: ids.METAL_INVENTORY, moneyDebit: '8.88', moneyCredit: '9.99', baseDebit: '5.55', baseCredit: '4.44', metalDebitGrams: '7.777', metalCreditGrams: '6.666', karat: 'K21' },
    ]);
    const led = (await accountLedger(h.db, { accountId: ids.METAL_COGS, start: '2026-11-01', end: '2026-11-30' }))!;
    expect(led.rows).toEqual([expect.objectContaining({ debit: '4.44', credit: '5.55', running_balance: '-1.11', metal_debit_grams: '6.666', metal_credit_grams: '7.777', running_grams: '-1.111' })]);
    expect([led.closing_balance, led.closing_grams]).toEqual(['-1.11', '-1.111']);
  });

  it('rows run in date order, then entry_no by code point, then line_no, whatever order the heap holds them', async () => {
    const late = await post('2026-11-20', sale('1'));
    const early = await post('2026-11-10', sale('2'));
    const first = await post('2026-11-15', sale('3'));
    const second = await post('2026-11-15', sale('4'));
    await maintain(async (tx) => {
      await tx.update(glJournalEntries).set({ entryNo: 'JE-X-9' }).where(eq(glJournalEntries.id, first.entry.id));
      await tx.update(glJournalEntries).set({ entryNo: 'JE-X-10' }).where(eq(glJournalEntries.id, second.entry.id)); // "10" < "9" as text
    });
    const two = await post('2026-11-25', [
      { accountId: ids.CASH, baseDebit: '5', moneyDebit: '5', memo: 'a' },
      { accountId: ids.CASH, baseDebit: '7', moneyDebit: '7', memo: 'b' },
      { accountId: ids.SALES_REVENUE, baseCredit: '12', moneyCredit: '12' },
    ]);
    // line_no starts at 0; the updated tuple moves to the end of the heap, so only the line_no tie-break puts it first
    await maintain((tx) => tx.update(glJournalLines).set({ lineNo: -1 }).where(and(eq(glJournalLines.entryId, two.entry.id), eq(glJournalLines.memo, 'b'))));
    const led = (await accountLedger(h.db, { accountId: ids.CASH, start: '2026-11-01', end: '2026-11-30' }))!;
    expect(led.rows.map((r) => r.entry_id)).toEqual([early.entry.id, second.entry.id, first.entry.id, late.entry.id, two.entry.id, two.entry.id]);
    expect(led.rows.map((r) => r.running_balance)).toEqual(['2.00', '6.00', '9.00', '10.00', '17.00', '22.00']);
    expect(led.rows.slice(4).map((r) => r.debit)).toEqual(['7.00', '5.00']);
  });

  it('line_no breaks the tie by subtraction, not by sum: two positive line numbers stored in the wrong order come out right', async () => {
    const two = await post('2026-11-27', [
      { accountId: ids.CASH, baseDebit: '5', moneyDebit: '5', memo: 'a' },
      { accountId: ids.CASH, baseDebit: '7', moneyDebit: '7', memo: 'b' },
      { accountId: ids.SALES_REVENUE, baseCredit: '12', moneyCredit: '12' },
    ]);
    const setNo = (memo: string, lineNo: number) => maintain((tx) => tx.update(glJournalLines).set({ lineNo }).where(and(eq(glJournalLines.entryId, two.entry.id), eq(glJournalLines.memo, memo))));
    await setNo('a', 8);
    await setNo('b', 6); // the heap now holds a(8) before b(6)
    const led = (await accountLedger(h.db, { accountId: ids.CASH, start: '2026-11-27', end: '2026-11-27' }))!;
    expect(led.rows.map((r) => r.debit)).toEqual(['7.00', '5.00']);
  });

  it('start and end are both inclusive; start after end gives no rows and closing = opening', async () => {
    await post('2026-11-01', sale('1'));
    await post('2026-11-30', sale('2'));
    await post('2026-12-01', sale('4'));
    const day = async (start: string, end: string) => (await accountLedger(h.db, { accountId: ids.CASH, start, end }))!;
    expect((await day('2026-11-01', '2026-11-30')).rows.map((r) => r.debit)).toEqual(['1.00', '2.00']);
    expect((await day('2026-11-01', '2026-11-01')).rows.map((r) => r.debit)).toEqual(['1.00']);
    const flipped = await day('2026-11-30', '2026-11-01');
    expect(flipped.rows).toEqual([]);
    expect([flipped.opening_balance, flipped.closing_balance]).toEqual(['1.00', '1.00']);
  });

  it('an account with no lines at all: zeros', async () => {
    expect(await accountLedger(h.db, { accountId: ids.VAT_PAYABLE, start: '2026-11-01', end: '2026-11-30' })).toMatchObject({
      opening_balance: '0.00', closing_balance: '0.00', opening_grams: '0.000', closing_grams: '0.000', rows: [],
    });
  });

  it('unknown account → null', async () => {
    expect(await accountLedger(h.db, { accountId: 'no-such-account', start: '2026-11-01', end: '2026-11-30' })).toBeNull();
  });

  it('three selects: the account, the opening sum, the window', async () => {
    await post('2026-10-05', sale('10'));
    const { queries, texts } = await countQueries(() => accountLedger(h.db, { accountId: ids.CASH, start: '2026-11-01', end: '2026-11-30' }));
    expect(queries).toBe(3);
    expect(texts[1]).toMatch(/sum\(/);
  });
});
