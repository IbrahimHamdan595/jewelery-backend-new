import { describe, expect, it } from 'vitest';
import { SYSTEM_ACCOUNTS, type SystemKey } from '../../../src/core/coa.js';
import { normaliseLine, validateBalanced, type GlLineIn } from '../../../src/core/gl-lines.js';
import { supplierPurchaseLines, type SupplierPurchaseDoc } from '../../../src/core/gl-postings.js';

const IDS = Object.fromEntries(SYSTEM_ACCOUNTS.map((a) => [a.systemKey, a.systemKey])) as Record<SystemKey, string>;
const DENOMINATION = new Map(SYSTEM_ACCOUNTS.map((a) => [a.systemKey as string, a.denomination]));
const KEYS = ['METAL_INVENTORY', 'METAL_AP', 'PRODUCT_INVENTORY', 'AP', 'CASH', 'STONE_INVENTORY', 'METAL_CLEARING'] as const;
const ids = Object.fromEntries(KEYS.map((k) => [k, IDS[k]])) as Record<(typeof KEYS)[number], string>;

/** "DR KEY base [grams g karat]" per line, with base and grams as stored. */
const show = (lines: GlLineIn[]): string[] =>
  lines.map(normaliseLine).map((l) => {
    const dr = l.baseDebit !== '0.00' || l.metalDebitGrams !== '0.000';
    const grams = dr ? l.metalDebitGrams : l.metalCreditGrams;
    return `${dr ? 'DR' : 'CR'} ${l.accountId} ${dr ? l.baseDebit : l.baseCredit}${grams === '0.000' ? '' : ` ${grams} g ${l.karat}`}`;
  });
const balanced = (lines: GlLineIn[]) => validateBalanced(lines.map(normaliseLine).map((l) => ({ ...l, denomination: DENOMINATION.get(l.accountId)! })));

const doc = (over: Partial<SupplierPurchaseDoc> = {}): SupplierPurchaseDoc => ({
  id: 'P1', occurredAt: '2026-06-15T10:00:00Z', totalCashDue: '0.00', cashPaid: '0.00', gramsDue: {}, gramsPaid: {}, items: [], ...over,
});
const item = (karat: 'K18' | 'K21' | 'K22', grams: string, cost: string, stone = '0.00') => ({ karat, grams, cost, stone });
const lines = (d: SupplierPurchaseDoc) => supplierPurchaseLines(d, ids);

describe('supplierPurchaseLines', () => {
  it('a K18 ring, 10.000 g, 800.00 due, 300.00 paid → DR METAL_INVENTORY 800.00 10.000 g K18; CR AP 500.00; CR CASH 300.00; CR METAL_CLEARING 10.000 g K18', () => {
    const l = lines(doc({ totalCashDue: '800.00', cashPaid: '300.00', items: [item('K18', '10.000', '800.00')] }));
    expect(show(l)).toEqual(['DR METAL_INVENTORY 800.00 10.000 g K18', 'CR AP 500.00', 'CR CASH 300.00', 'CR METAL_CLEARING 0.00 10.000 g K18']);
    expect(balanced(l)).toEqual([]);
  });

  it("the port of test_ap_posting (cash 1000 paid 300): METAL_INVENTORY 1000.00 with the coins' grams, not PRODUCT_INVENTORY", () => {
    const l = lines(doc({ totalCashDue: '1000.00', cashPaid: '300.00', items: [item('K22', '40.000', '1000.00')] }));
    expect(show(l)).toEqual(['DR METAL_INVENTORY 1000.00 40.000 g K22', 'CR AP 700.00', 'CR CASH 300.00', 'CR METAL_CLEARING 0.00 40.000 g K22']);
    expect(l.some((x) => x.accountId === 'PRODUCT_INVENTORY')).toBe(false);
  });

  it('the port of the gold case: 50.000 g K21 due, 20.000 paid, a 50.000 g pure-gold item → DR METAL_INVENTORY 0.00 50.000 g; CR METAL_INVENTORY 20.000 g; CR METAL_AP 30.000 g; no clearing', () => {
    const l = lines(doc({ gramsDue: { K21: '50.000' }, gramsPaid: { K21: '20.000' }, items: [item('K21', '50.000', '2500.00')] }));
    expect(show(l)).toEqual(['DR METAL_INVENTORY 0.00 50.000 g K21', 'CR METAL_AP 0.00 30.000 g K21', 'CR METAL_INVENTORY 0.00 20.000 g K21']);
    expect(balanced(l)).toEqual([]);
  });

  it('the port of test_gl_supplier_stone: 500.00 due, stone 200.00 → STONE_INVENTORY 200.00, METAL_INVENTORY 300.00; without a stone, no stone line', () => {
    const d = doc({ totalCashDue: '500.00', cashPaid: '500.00', items: [item('K21', '5.000', '500.00', '200.00')] });
    expect(show(lines(d))).toEqual(['DR METAL_INVENTORY 300.00 5.000 g K21', 'DR STONE_INVENTORY 200.00', 'CR CASH 500.00', 'CR METAL_CLEARING 0.00 5.000 g K21']);
    expect(lines(doc({ ...d, items: [item('K21', '5.000', '500.00')] })).some((x) => x.accountId === 'STONE_INVENTORY')).toBe(false);
  });

  it('1000.00 over a K18 item costing 300.00 and a K21 item costing 400.00 → 428.57 and 571.43', () => {
    const l = lines(doc({ totalCashDue: '1000.00', items: [item('K18', '1.000', '300.00'), item('K21', '1.000', '400.00')] }));
    expect(show(l).slice(0, 2)).toEqual(['DR METAL_INVENTORY 428.57 1.000 g K18', 'DR METAL_INVENTORY 571.43 1.000 g K21']);
  });

  it('every cost 0 → split by grams', () => {
    const l = lines(doc({ totalCashDue: '100.00', items: [item('K18', '1.000', '0.00'), item('K21', '3.000', '0.00')] }));
    expect(show(l).slice(0, 2)).toEqual(['DR METAL_INVENTORY 25.00 1.000 g K18', 'DR METAL_INVENTORY 75.00 3.000 g K21']);
  });

  it('a K18 ring at 1000.00 with stone 200.00 and 5 K22 Liras at 100.00, due 1500.00 → STONE_INVENTORY 200.00; METAL_INVENTORY 800.00 K18 and 500.00 K22', () => {
    // weights: 800 and 500 (the stone is out of the ring's), value 1300 → exactly 800 and 500
    const l = lines(doc({ totalCashDue: '1500.00', items: [item('K18', '10.000', '1000.00', '200.00'), item('K22', '20.000', '500.00')] }));
    expect(show(l).slice(0, 3)).toEqual(['DR METAL_INVENTORY 800.00 10.000 g K18', 'DR METAL_INVENTORY 500.00 20.000 g K22', 'DR STONE_INVENTORY 200.00']);
  });

  it('0.02 over four karats weighted 1, 1, 1, 0 → 0.01, 0.00, 0.01, 0.00', () => {
    const l = lines(doc({
      totalCashDue: '0.02',
      items: [item('K18', '1.000', '1.00'), item('K21', '1.000', '1.00'), item('K22', '1.000', '1.00'), { karat: 'K24', grams: '1.000', cost: '0.00', stone: '0.00' }],
    }));
    expect(show(l).slice(0, 4).map((s) => s.split(' ')[2])).toEqual(['0.01', '0.00', '0.01', '0.00']);
  });

  it('a stone above the cash due → RangeError (R1: Task 3 refuses it first)', () => {
    expect(() => lines(doc({ totalCashDue: '100.00', items: [item('K21', '1.000', '300.00', '150.00')] }))).toThrow(RangeError);
  });

  it("cash with no items → PRODUCT_INVENTORY (Python's line)", () => {
    const l = lines(doc({ totalCashDue: '90.00', cashPaid: '40.00' }));
    expect(show(l)).toEqual(['DR PRODUCT_INVENTORY 90.00', 'CR AP 50.00', 'CR CASH 40.00']);
    expect(l[0]!.memo).toBe('product purchase');
  });

  it('items of zero grams and zero cost → each karat carries 0.00, no division by zero', () => {
    const l = lines(doc({ totalCashDue: '10.00', items: [item('K18', '0.000', '0.00'), item('K21', '0.000', '0.00')] }));
    expect(l.slice(0, 2).map((x) => [x.accountId, x.karat, x.baseDebit])).toEqual([['METAL_INVENTORY', 'K18', '0.00'], ['METAL_INVENTORY', 'K21', '0.00']]);
  });

  it('a mixed purchase: a cash ring K21 10.000 g and 12.000 g K21 due for gold → clearing DR 2.000 g', () => {
    const l = lines(doc({ totalCashDue: '500.00', gramsDue: { K21: '12.000' }, items: [item('K21', '10.000', '500.00')] }));
    expect(show(l)).toEqual(['DR METAL_INVENTORY 500.00 10.000 g K21', 'CR AP 500.00', 'CR METAL_AP 0.00 12.000 g K21', 'DR METAL_CLEARING 0.00 2.000 g K21']);
    expect(balanced(l)).toEqual([]);
  });

  it('gold due for a karat with no item: clearing debits the whole due', () => {
    expect(show(lines(doc({ gramsDue: { K22: '3.000' } })))).toEqual(['CR METAL_AP 0.00 3.000 g K22', 'DR METAL_CLEARING 0.00 3.000 g K22']);
  });

  it('every line carries its memo; a stone above the due names both amounts', () => {
    const l = lines(doc({
      totalCashDue: '500.00', cashPaid: '100.00', gramsDue: { K21: '12.000' }, gramsPaid: { K21: '2.000' },
      items: [item('K21', '10.000', '400.00', '50.00'), item('K18', '1.000', '100.00')],
    }));
    expect(l.map((x) => [x.accountId, x.memo])).toEqual([
      ['METAL_INVENTORY', 'goods in'], ['METAL_INVENTORY', 'goods in'], ['STONE_INVENTORY', 'stone inventory in'], ['AP', 'AP (net owed)'],
      ['CASH', 'paid at creation'], ['METAL_AP', 'metal AP (net owed)'], ['METAL_INVENTORY', 'metal out (paid at creation)'],
      ['METAL_CLEARING', 'metal clearing'], ['METAL_CLEARING', 'metal clearing'],
    ]);
    expect(() => lines(doc({ totalCashDue: '100.00', items: [item('K21', '1.000', '300.00', '150.00')] }))).toThrow('stone 150.00 is above the cash due 100.00');
  });

  it('nothing to post → []', () => {
    expect(lines(doc())).toEqual([]);
    expect(lines(doc({ gramsDue: { K21: '0.000' } }))).toEqual([]);
  });
});
