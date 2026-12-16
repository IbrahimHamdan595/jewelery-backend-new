import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { supplierBalances, supplierPayments, supplierPurchases, suppliers } from '../../../src/db/schema.js';
import { adminCookie, harness, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, issues, openPeriodRow, postManual, snapshotSelects, systemAccountId } from '../../helpers/gl.js';
import { addPurchase, addSupplier, addSupplierBalance, addSupplierPayment } from '../../helpers/stock.js';

const BASE = '/api/accounting/ap';
let h: Harness; // direct inserts, no chart
let g: Harness; // the chart, for /verify
let accountant: string;
let cashier: string;
let admin: string;
let gAccountant: string;
const get = (url: string, cookie: string | null = accountant, app = h.app) => app.inject({ method: 'GET', url: BASE + url, headers: cookie ? { cookie } : {} });
const aging = async (asOf: string) => (await get(`/aging?as_of=${asOf}`)).json();
const stmt = (id: string, from: string, until: string) => get(`/suppliers/${id}/statement?from=${from}&until=${until}`);
const ZERO = { '0_30': '0.00', '31_60': '0.00', '61_90': '0.00', '90_plus': '0.00' };
const buckets = (v: Partial<typeof ZERO>) => ({ ...ZERO, ...v });
const at = (day: string) => `${day}T09:00:00Z`;
/** A CASH purchase from `s` on `day` owing `due` (less `paid` at creation). */
const buy = (supplierId: string, day: string | null, due: string, paid = '0.00', over: Partial<typeof supplierPurchases.$inferInsert> = {}) =>
  addPurchase(h.db, { supplierId, occurredAt: day === null ? null : at(day), totalCashDue: due, cashPaidAtCreation: paid, ...over });
const pay = (supplierId: string, day: string | null, amount: string, over: Partial<typeof supplierPayments.$inferInsert> = {}) =>
  addSupplierPayment(h.db, { supplierId, paidAt: day === null ? null : at(day), amount, ...over });

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  cashier = await roleCookie(h.app, h.db, 'CASHIER');
  g = await accountingHarness();
  await adminCookie(g.app);
  gAccountant = await roleCookie(g.app, g.db, 'ACCOUNTANT');
  await openPeriodRow(g.db, 2026, 5);
}, 60_000);
afterAll(async () => {
  await g.close();
  await h.close();
});
beforeEach(async () => {
  for (const d of [h.db, g.db]) {
    await d.delete(supplierPayments);
    await d.delete(supplierPurchases);
    await d.delete(supplierBalances);
    await d.delete(suppliers);
  }
});

describe('verify', () => {
  it("with nothing posted → ap {gl '0.00', subledger '0.00', matches true}, metal_ap {by_karat {}, matches true}", async () => {
    const res = await get('/verify', gAccountant, g.app);
    expect(res.json()).toEqual({ ap: { gl: '0.00', subledger: '0.00', matches: true }, metal_ap: { by_karat: {}, matches: true } });
  });

  it('a drifted balance row → matches false on its side only', async () => {
    const [cash, ap, clearing, metalAp] = await Promise.all(['CASH', 'AP', 'METAL_CLEARING', 'METAL_AP'].map((k) => systemAccountId(g.db, k)));
    const actor = await adminId(g.db);
    await postManual(g.db, actor, '2026-05-10', [{ accountId: cash!, baseDebit: '100.00', moneyDebit: '100.00' }, { accountId: ap!, baseCredit: '100.00', moneyCredit: '100.00' }]);
    await postManual(g.db, actor, '2026-05-10', [
      { accountId: clearing!, baseDebit: '50.00', moneyDebit: '50.00', metalDebitGrams: '5.000', karat: 'K21' },
      { accountId: metalAp!, baseCredit: '50.00', moneyCredit: '50.00', metalCreditGrams: '5.000', karat: 'K21' },
    ]);
    const s = await addSupplier(g.db);
    await addSupplierBalance(g.db, { supplierId: s.id, balance: '100.000' });
    await addSupplierBalance(g.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '5.000' });
    expect((await get('/verify', gAccountant, g.app)).json()).toEqual({
      ap: { gl: '100.00', subledger: '100.00', matches: true },
      metal_ap: { by_karat: { K21: { gl: '5.000', subledger: '5.000', matches: true } }, matches: true },
    });
    await addSupplierBalance(g.db, { supplierId: s.id, unit: 'GOLD', karat: 'K24', balance: '1.000' });
    expect((await get('/verify', gAccountant, g.app)).json()).toEqual({
      ap: { gl: '100.00', subledger: '100.00', matches: true },
      metal_ap: { by_karat: { K21: { gl: '5.000', subledger: '5.000', matches: true }, K24: { gl: '0.000', subledger: '1.000', matches: false } }, matches: false },
    });
  });

  it('AP posted with no CASH balance row → ap matches false; a karat in the GL only reads subledger 0.000; by_karat in karat order', async () => {
    // the GL keeps the earlier tests' entries: compare against what verify read before
    const before = (await get('/verify', gAccountant, g.app)).json();
    const [cash, ap, clearing, metalAp] = await Promise.all(['CASH', 'AP', 'METAL_CLEARING', 'METAL_AP'].map((k) => systemAccountId(g.db, k)));
    const actor = await adminId(g.db);
    await postManual(g.db, actor, '2026-05-10', [{ accountId: cash!, baseDebit: '100.00', moneyDebit: '100.00' }, { accountId: ap!, baseCredit: '100.00', moneyCredit: '100.00' }]);
    await postManual(g.db, actor, '2026-05-10', [
      { accountId: clearing!, baseDebit: '50.00', moneyDebit: '50.00', metalDebitGrams: '5.000', karat: 'K22' },
      { accountId: metalAp!, baseCredit: '50.00', moneyCredit: '50.00', metalCreditGrams: '5.000', karat: 'K22' },
    ]);
    const s = await addSupplier(g.db);
    await addSupplierBalance(g.db, { supplierId: s.id, unit: 'GOLD', karat: 'K18', balance: '1.000' });
    const body = (await get('/verify', gAccountant, g.app)).json();
    expect(body.ap).toEqual({ gl: (Number(before.ap.gl) + 100).toFixed(2), subledger: '0.00', matches: false });
    expect(body.metal_ap.by_karat.K18).toEqual({ gl: '0.000', subledger: '1.000', matches: false });
    expect(body.metal_ap.by_karat.K22).toEqual({ gl: '5.000', subledger: '0.000', matches: false });
    const keys = Object.keys(body.metal_ap.by_karat);
    expect(keys).toEqual([...keys].sort());
    expect(keys.indexOf('K18')).toBeLessThan(keys.indexOf('K22'));
  });

  it('a stored JSON null or array in the grams columns reads as no grams (R22)', async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, '2026-06-10', '0.00', '0.00', { totalGramsDueByKarat: sql`'null'::json` as never, gramsPaidAtCreationByKarat: sql`'[]'::json` as never });
    expect((await get('/aging?as_of=2026-06-05')).statusCode).toBe(200);
  });

  it("no AP or METAL_AP account → 422 'GL system account AP not seeded' (R20)", async () => {
    const res = await get('/verify');
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'GL system account AP not seeded' }]);
  });
});

describe('aging', () => {
  it('the FIFO port: 100.00 on 2026-04-26, 50.00 on 2026-05-31, 30.00 paid → as of 2026-06-05: 31_60 70.00, 0_30 50.00, total 120.00', async () => {
    const s = await addSupplier(h.db, { name: 'ACME' });
    await buy(s.id, '2026-04-26', '100.00');
    await buy(s.id, '2026-05-31', '50.00');
    await pay(s.id, '2026-05-01', '30.000');
    const a = await aging('2026-06-05');
    expect(a).toEqual({
      as_of: '2026-06-05', cash_buckets: buckets({ '0_30': '50.00', '31_60': '70.00' }), cash_total: '120.00', metal_owed_by_karat: {},
      by_supplier: { [s.id]: { name: 'ACME', cash_buckets: buckets({ '0_30': '50.00', '31_60': '70.00' }), metal_by_karat: {} } },
    });
    expect(Object.keys(a)).toEqual(['as_of', 'cash_buckets', 'cash_total', 'metal_owed_by_karat', 'by_supplier']);
  });

  it('add 40.00 bought 2026-06-10 and 20.00 paid 2026-06-08 → as of 2026-06-05 unchanged; as of 2026-06-30 includes both', async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, '2026-04-26', '100.00');
    await buy(s.id, '2026-05-31', '50.00');
    await pay(s.id, '2026-05-01', '30.000');
    const before = await aging('2026-06-05');
    await buy(s.id, '2026-06-10', '40.00');
    await pay(s.id, '2026-06-08', '20.000');
    expect(await aging('2026-06-05')).toEqual(before);
    const later = await aging('2026-06-30');
    expect(later.cash_buckets).toEqual(buckets({ '0_30': '90.00', '61_90': '50.00' }));
    expect(later.cash_total).toBe('140.00');
  });

  it('GOLD K21 30.000 today, 10.000 of it bought 2026-06-10 and 5.000 paid 2026-06-08 → as of 2026-06-05 the metal owed is 25.000', async () => {
    const s = await addSupplier(h.db);
    await addSupplierBalance(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '30.000' });
    await addPurchase(h.db, { supplierId: s.id, occurredAt: at('2026-06-10'), totalGramsDueByKarat: { K21: '10.000' }, gramsPaidAtCreationByKarat: {} });
    await addSupplierPayment(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', amount: '5.000', paidAt: at('2026-06-08') });
    const a = await aging('2026-06-05');
    expect(a.metal_owed_by_karat).toEqual({ K21: '25.000' });
    expect(a.by_supplier[s.id].metal_by_karat).toEqual({ K21: '25.000' });
    expect((await aging('2026-06-30')).metal_owed_by_karat).toEqual({ K21: '30.000' });
  });

  it('K21 10.000 bought on credit 2026-05-20, paid 2026-06-08 (the row is 0.000 today) → as of 2026-05-31 {K21: 10.000}; as of 2026-06-30 {} (R9)', async () => {
    const s = await addSupplier(h.db);
    await addSupplierBalance(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '0.000' });
    await addPurchase(h.db, { supplierId: s.id, occurredAt: at('2026-05-20'), totalGramsDueByKarat: { K21: '10.000' } });
    await addSupplierPayment(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', amount: '10.000', paidAt: at('2026-06-08') });
    expect((await aging('2026-05-31')).metal_owed_by_karat).toEqual({ K21: '10.000' });
    expect((await aging('2026-06-30')).metal_owed_by_karat).toEqual({});
  });

  it('a purchase at 2026-04-30T22:30:00Z ages from 2026-05-01 (G9)', async () => {
    const s = await addSupplier(h.db);
    await addPurchase(h.db, { supplierId: s.id, occurredAt: '2026-04-30T22:30:00Z', totalCashDue: '10.00' });
    expect((await aging('2026-05-31')).cash_buckets).toEqual(buckets({ '0_30': '10.00' }));
    expect((await aging('2026-06-01')).cash_buckets).toEqual(buckets({ '31_60': '10.00' }));
  });

  it('NULL dates count on as_of: a purchase with no occurred_at is in 0_30 and a payment with no paid_at is deducted (R19)', async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, null, '100.00');
    await pay(s.id, null, '40.000');
    expect((await aging('2026-06-05')).cash_buckets).toEqual(buckets({ '0_30': '60.00' }));
  });

  it('cash_total is the sum of the rounded buckets, each rounded once half-even (R18)', async () => {
    const a = await addSupplier(h.db);
    const b = await addSupplier(h.db);
    await buy(a.id, '2026-06-01', '0.01');
    await buy(b.id, '2026-06-01', '0.01');
    await pay(a.id, '2026-06-02', '0.005');
    await pay(b.id, '2026-06-02', '0.005');
    // 0.005 left on each in 0_30: per supplier 0.00 (half-even), global 0.010 → 0.01
    const r = await aging('2026-06-05');
    expect([r.by_supplier[a.id].cash_buckets['0_30'], r.cash_buckets['0_30'], r.cash_total]).toEqual(['0.00', '0.01', '0.01']);
  });

  it("the 8-supplier port: 0_30 162.00, 31_60 320.00, 61_90 420.50, 90_plus 2005.00, total 2907.50; metal K21 42.845, K24 1.251, K22 3.000, K18 -0.500", async () => {
    const days = (n: number) => new Date(Date.UTC(2026, 5, 30, 12) - n * 86_400_000).toISOString();
    const one = async (name: string, rows: Array<[number, string, string?]>, payments: string[] = [], gold: Array<[string, string]> = []) => {
      const s = await addSupplier(h.db, { name });
      for (const [d, due, paid] of rows) await addPurchase(h.db, { supplierId: s.id, occurredAt: days(d), totalCashDue: due, cashPaidAtCreation: paid ?? '0' });
      for (const p of payments) await addSupplierPayment(h.db, { supplierId: s.id, amount: p, paidAt: days(1) });
      for (const [k, v] of gold) await addSupplierBalance(h.db, { supplierId: s.id, unit: 'GOLD', karat: k, balance: v });
      return s;
    };
    const bullion = await one('Bullion', [[5, '150.00'], [40, '300.25', '0.25'], [70, '500.50'], [120, '1000.00', '200.00']], ['600.000', '300.000'], [['K21', '30.500'], ['K18', '0.000'], ['K24', '0.250']]);
    await addSupplierPayment(h.db, { supplierId: bullion.id, unit: 'GOLD', karat: 'K21', amount: '5.000', paidAt: days(3) });
    await one('Sidon', [[95, '2000.00']], [], [['K21', '12.345'], ['K22', '3.000']]);
    await one('Idle', []);
    await one('Settled', [[20, '60.00', '60.00']], ['10.000']);
    await one('Overpaid', [[10, '100.00'], [3, '50.00']], ['500.000']);
    await one('Edges', [[30, '10.00'], [91, '10.00'], [60, '10.00'], [31, '10.00'], [90, '10.00'], [61, '10.00']], ['5.000']);
    const sameDay = await one('Same day', [[15, '7.00'], [15, '3.00']], ['8.000']);
    await one('Metal only', [[50, '0.00']], [], [['K18', '-0.500'], ['K24', '1.001']]);
    const a = await aging('2026-06-30');
    expect(a.cash_buckets).toEqual({ '0_30': '162.00', '31_60': '320.00', '61_90': '420.50', '90_plus': '2005.00' });
    expect(a.cash_total).toBe('2907.50');
    expect(Object.entries(a.metal_owed_by_karat)).toEqual([['K21', '42.845'], ['K24', '1.251'], ['K22', '3.000'], ['K18', '-0.500']]);
    expect(Object.values(a.by_supplier).map((v) => (v as { name: string }).name)).toEqual(['Bullion', 'Sidon', 'Idle', 'Settled', 'Overpaid', 'Edges', 'Same day', 'Metal only']);
    expect(a.by_supplier[sameDay.id].cash_buckets).toEqual(buckets({ '0_30': '2.00' }));
    expect(a.by_supplier[bullion.id]).toEqual({ name: 'Bullion', cash_buckets: buckets({ '0_30': '150.00', '31_60': '300.00', '61_90': '400.50' }), metal_by_karat: { K21: '30.500', K24: '0.250' } });
  });

  it('payments settle the oldest purchase by date first, even when it was entered last', async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, '2026-06-01', '100.00');
    await buy(s.id, '2026-04-01', '100.00'); // back-dated, entered later
    await pay(s.id, '2026-06-02', '100.000');
    expect((await aging('2026-06-05')).cash_buckets).toEqual(buckets({ '0_30': '100.00' }));
  });

  it('legacy grams due with more than 3 places: rounded half-even to 3, and a karat that rounds to zero is dropped, not a 500', async () => {
    const s = await addSupplier(h.db);
    await addPurchase(h.db, { supplierId: s.id, occurredAt: at('2026-06-10'), totalGramsDueByKarat: { K21: '1.23456', K18: '0.0004' } });
    await addSupplierBalance(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '5.000' });
    const a = await get('/aging?as_of=2026-06-05');
    expect([a.statusCode, a.json().metal_owed_by_karat]).toEqual([200, { K21: '3.765' }]);
    const r = await stmt(s.id, '2026-06-01', '2026-06-05');
    expect([r.statusCode, r.json().gold_owed_by_karat]).toEqual([200, { K21: '3.765' }]);
  });

  it('aging runs the same number of statements for 1 supplier and for 8', async () => {
    const one = await addSupplier(h.db);
    await buy(one.id, '2026-06-01', '10.00');
    const few = await countQueries(() => get('/aging?as_of=2026-06-05'));
    for (let i = 0; i < 7; i++) await buy((await addSupplier(h.db)).id, '2026-06-01', '10.00');
    const many = await countQueries(() => get('/aging?as_of=2026-06-05'));
    expect(many.queries).toBe(few.queries);
    expect(snapshotSelects(many.texts)).toBe(3);
    expect(many.texts.filter((t) => t.startsWith('begin'))).toHaveLength(1);
    expect(many.texts).toHaveLength(6); // the auth lookup, begin, three selects, commit
  });
});

describe('statement', () => {
  it("the statement port: 100.00 bought 2026-06-01, 40.00 paid 2026-06-03 → opening_cash_balance '0.00'; events [purchase debit 100.00 balance 100.00, payment credit 40.00 balance 60.00]; closing 60.00", async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, '2026-06-01', '100.00');
    await pay(s.id, '2026-06-03', '40.000');
    const res = await stmt(s.id, '2026-06-01', '2026-06-30');
    expect(res.json()).toEqual({
      supplier_id: s.id, from: '2026-06-01', until: '2026-06-30', opening_cash_balance: '0.00',
      events: [
        { date: '2026-06-01', kind: 'purchase', debit: '100.00', credit: '0.00', balance: '100.00' },
        { date: '2026-06-03', kind: 'payment', debit: '0.00', credit: '40.00', balance: '60.00' },
      ],
      closing_cash_balance: '60.00', gold_owed_by_karat: {},
    });
    expect(Object.keys(res.json())).toEqual(['supplier_id', 'from', 'until', 'opening_cash_balance', 'events', 'closing_cash_balance', 'gold_owed_by_karat']);
  });

  it('owed 1000.00 from May, 200.00 paid in June → the June statement opens at 1000.00 and closes at 800.00', async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, '2026-05-10', '1000.00');
    await pay(s.id, '2026-06-05', '200.000');
    const r = (await stmt(s.id, '2026-06-01', '2026-06-30')).json();
    expect([r.opening_cash_balance, r.events.map((e: { balance: string }) => e.balance), r.closing_cash_balance]).toEqual(['1000.00', ['800.00'], '800.00']);
  });

  it("a payment and a purchase on one day: the payment first (Python's sort)", async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, '2026-06-05', '100.00');
    await pay(s.id, '2026-06-05', '30.000');
    const r = (await stmt(s.id, '2026-06-01', '2026-06-30')).json();
    expect(r.events.map((e: { kind: string; balance: string }) => [e.kind, e.balance])).toEqual([['payment', '-30.00'], ['purchase', '70.00']]);
  });

  it('a purchase at 09:00 and a payment at 15:00 on one Beirut day: the payment still comes first', async () => {
    const s = await addSupplier(h.db);
    await addPurchase(h.db, { supplierId: s.id, occurredAt: '2026-06-05T06:00:00Z', totalCashDue: '100.00' });
    await addSupplierPayment(h.db, { supplierId: s.id, paidAt: '2026-06-05T12:00:00Z', amount: '30.000' });
    const r = (await stmt(s.id, '2026-06-01', '2026-06-30')).json();
    expect(r.events.map((e: { kind: string; balance: string }) => [e.kind, e.balance])).toEqual([['payment', '-30.00'], ['purchase', '70.00']]);
  });

  it('an unknown supplier → no events, 0.00', async () => {
    expect((await stmt('nope', '2026-06-01', '2026-06-30')).json()).toEqual({
      supplier_id: 'nope', from: '2026-06-01', until: '2026-06-30', opening_cash_balance: '0.00', events: [], closing_cash_balance: '0.00', gold_owed_by_karat: {},
    });
  });

  it("an imported cash payment of 40.005 → credit '40.00' and the balance moves by 40.00; before from it moves the opening by 40.00 (R5)", async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, '2026-06-01', '100.00');
    await pay(s.id, '2026-06-03', '40.005');
    await pay(s.id, '2026-05-03', '10.005');
    const r = (await stmt(s.id, '2026-06-01', '2026-06-30')).json();
    expect([r.opening_cash_balance, r.events[1].credit, r.events[1].balance, r.closing_cash_balance]).toEqual(['-10.00', '40.00', '50.00', '50.00']);
  });

  it('NULL dates count on from as events, never in the opening (R19)', async () => {
    const s = await addSupplier(h.db);
    await buy(s.id, null, '100.00');
    await pay(s.id, null, '25.000');
    const r = (await stmt(s.id, '2026-06-01', '2026-06-30')).json();
    expect([r.opening_cash_balance, r.events.map((e: { date: string; kind: string }) => [e.date, e.kind]), r.closing_cash_balance]).toEqual([
      '0.00', [['2026-06-01', 'payment'], ['2026-06-01', 'purchase']], '75.00',
    ]);
  });

  it('GOLD K21 30.000 today, 10.000 g of it bought 2026-06-10 → the statement until 2026-06-05 shows K21 20.000, until 2026-06-30 shows 30.000 (R8)', async () => {
    const s = await addSupplier(h.db);
    await addSupplierBalance(h.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '30.000' });
    await addPurchase(h.db, { supplierId: s.id, occurredAt: at('2026-06-10'), totalGramsDueByKarat: { K21: '10.000' } });
    expect((await stmt(s.id, '2026-06-01', '2026-06-05')).json().gold_owed_by_karat).toEqual({ K21: '20.000' });
    expect((await stmt(s.id, '2026-06-01', '2026-06-30')).json().gold_owed_by_karat).toEqual({ K21: '30.000' });
  });

  it('a purchase on the Beirut day 2026-06-01 (2026-05-31T22:30:00Z) is an event of June, not of the May opening', async () => {
    const s = await addSupplier(h.db);
    await addPurchase(h.db, { supplierId: s.id, occurredAt: '2026-05-31T22:30:00Z', totalCashDue: '10.00' });
    const r = (await stmt(s.id, '2026-06-01', '2026-06-30')).json();
    expect([r.opening_cash_balance, r.events[0].date]).toEqual(['0.00', '2026-06-01']);
  });

  it('three selects in one snapshot and one begin, whatever the number of events', async () => {
    const s = await addSupplier(h.db);
    for (let i = 1; i <= 3; i++) await buy(s.id, `2026-06-0${i}`, '10.00');
    const { texts } = await countQueries(() => stmt(s.id, '2026-06-01', '2026-06-30'));
    expect(snapshotSelects(texts)).toBe(3);
    expect(texts.filter((t) => t.startsWith('begin'))).toHaveLength(1);
    expect(texts).toHaveLength(6);
  });
});

describe('balances', () => {
  it("every supplier by name; cash_owed '0' with no CASH row, '500.000' with one; gold non-zero only; one query", async () => {
    const b = await addSupplier(h.db, { name: 'Beta' });
    const a = await addSupplier(h.db, { name: 'Alpha' });
    await addSupplier(h.db, { name: 'Gamma' });
    await addSupplierBalance(h.db, { supplierId: b.id, balance: '500.000' });
    await addSupplierBalance(h.db, { supplierId: b.id, unit: 'GOLD', karat: 'K21', balance: '1.500' });
    await addSupplierBalance(h.db, { supplierId: b.id, unit: 'GOLD', karat: 'K18', balance: '0.000' });
    const { result, texts } = await countQueries(() => get('/balances'));
    expect(result.json()).toEqual({
      suppliers: [
        { id: a.id, name: 'Alpha', cash_owed: '0', gold_owed_by_karat: {} },
        { id: b.id, name: 'Beta', cash_owed: '500.000', gold_owed_by_karat: { K21: '1.500' } },
        { id: expect.any(String), name: 'Gamma', cash_owed: '0', gold_owed_by_karat: {} },
      ],
    });
    expect(Object.keys(result.json().suppliers[0])).toEqual(['id', 'name', 'cash_owed', 'gold_owed_by_karat']);
    expect(snapshotSelects(texts)).toBe(1);
    expect(texts.filter((t) => t.startsWith('begin'))).toHaveLength(1);
    expect(texts).toHaveLength(4); // the auth lookup, begin, one select, commit
  });
});

describe('access and input', () => {
  it("401; a cashier → 403 'Accounting access required'; an accountant and an admin → 200", async () => {
    const s = await addSupplier(h.db);
    for (const url of ['/aging?as_of=2026-06-05', `/suppliers/${s.id}/statement?from=2026-06-01&until=2026-06-30`, '/balances']) {
      expect((await get(url, null)).statusCode).toBe(401);
      const res = await get(url, cashier);
      expect([res.statusCode, res.json()]).toEqual([403, { detail: 'Accounting access required' }]);
      expect([(await get(url, accountant)).statusCode, (await get(url, admin)).statusCode]).toEqual([200, 200]);
    }
    expect((await get('/verify', null, g.app)).statusCode).toBe(401);
    expect((await get('/verify', cashier)).statusCode).toBe(403);
    expect((await get('/verify', gAccountant, g.app)).statusCode).toBe(200);
  });

  it("as_of missing → 422 missing at ['query','as_of']; '2026-02-30' → Pydantic's date text", async () => {
    expect(issues(await get('/aging'))[0]).toMatchObject({ type: 'missing', loc: ['query', 'as_of'], msg: 'Field required' });
    expect(issues(await get('/aging?as_of=2026-02-30'))[0]).toMatchObject({
      type: 'date_from_datetime_parsing', loc: ['query', 'as_of'], msg: 'Input should be a valid date or datetime, day value is outside expected range',
    });
  });

  it("from missing → 422 at ['query','from']; until missing → at ['query','until']", async () => {
    expect(issues(await get('/suppliers/x/statement?until=2026-06-30'))[0]).toMatchObject({ type: 'missing', loc: ['query', 'from'] });
    expect(issues(await get('/suppliers/x/statement?from=2026-06-01'))[0]).toMatchObject({ type: 'missing', loc: ['query', 'until'] });
  });

  it('a NUL in supplierId → 422; 101 characters → 414', async () => {
    expect((await stmt('a%00b', '2026-06-01', '2026-06-30')).statusCode).toBe(422);
    expect((await stmt('x'.repeat(101), '2026-06-01', '2026-06-30')).statusCode).toBe(414);
  });
});
