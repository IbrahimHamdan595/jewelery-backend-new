import { describe, expect, it } from 'vitest';
import { negativeField, normaliseLine, validateBalanced, type GlLineIn } from '../../../src/core/gl-lines.js';
import { arReceiptLines, vendorBillLines, vendorPaymentLegs, type VendorBillDoc, type VendorPaymentDoc } from '../../../src/core/gl-postings.js';

// System keys stand for their ids; expense lines carry their account ids (here the expense names).
const IDS = { VENDOR_AP: 'VENDOR_AP', VAT_RECEIVABLE: 'VAT_RECEIVABLE', CASH: 'CASH', CASH_LBP: 'CASH_LBP', FX_GAIN: 'FX_GAIN', FX_LOSS: 'FX_LOSS' };

const usd = (over: Partial<VendorBillDoc>): VendorBillDoc => ({
  id: 'B1', billDate: '2026-12-01', vendorName: 'V', memo: '', currency: 'USD', fxRate: '1.000000', lines: [], vatAmount: '0.00', total: '0.00', baseTotal: '0.00',
  paidFrom: null, tenderCurrency: 'USD', tenderFxRate: '1.000000', ...over,
});
const lbp = (over: Partial<VendorBillDoc>): VendorBillDoc => usd({ currency: 'LBP', fxRate: '89500.000000', tenderCurrency: 'LBP', tenderFxRate: '89500.000000', ...over });
const line = (accountId: string, amount: string, description = '') => ({ accountId, amount, description });

/** Each line at its stored scale: account, money D/C, currency, fx, base D/C, memo. */
const rows = (lines: GlLineIn[]) =>
  lines.map(normaliseLine).map((l) => [l.accountId, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.memo]);
const balanced = (lines: GlLineIn[]) => validateBalanced(lines.map(normaliseLine).map((l) => ({ ...l, denomination: 'MONEY' as const })));

// The figures are Python's post_vendor_bill lines for the same input (run in its .venv), except the planned G5 and S2 rows.
describe('vendorBillLines', () => {
  it("on credit: RENT 1500.00 → DR RENT 1500.00 'June rent'; CR VENDOR_AP 1500.00 'vendor AP'", () => {
    const d = usd({ lines: [line('RENT', '1500.00', 'June rent')], total: '1500.00', baseTotal: '1500.00' });
    expect(rows(vendorBillLines(d, IDS))).toEqual([
      ['RENT', '1500.00', '0.00', 'USD', '1.000000', '1500.00', '0.00', 'June rent'],
      ['VENDOR_AP', '0.00', '1500.00', 'USD', '1.000000', '0.00', '1500.00', 'vendor AP'],
    ]);
  });

  it("paid now USD 40.00 from CASH → DR OFFICE 40.00; CR CASH 40.00 'paid'", () => {
    const d = usd({ lines: [line('OFFICE', '40.00', 'snacks')], total: '40.00', baseTotal: '40.00', paidFrom: 'CASH' });
    expect(rows(vendorBillLines(d, IDS))).toEqual([
      ['OFFICE', '40.00', '0.00', 'USD', '1.000000', '40.00', '0.00', 'snacks'],
      ['CASH', '0.00', '40.00', 'USD', '1.000000', '0.00', '40.00', 'paid'],
    ]);
  });

  it("STANDARD 11% on 1000.00 → DR RENT 1000.00, DR VAT_RECEIVABLE 110.00 'input VAT', CR VENDOR_AP 1110.00", () => {
    const d = usd({ lines: [line('RENT', '1000.00', 'rent')], vatAmount: '110.00', total: '1110.00', baseTotal: '1110.00' });
    expect(rows(vendorBillLines(d, IDS))).toEqual([
      ['RENT', '1000.00', '0.00', 'USD', '1.000000', '1000.00', '0.00', 'rent'],
      ['VAT_RECEIVABLE', '110.00', '0.00', 'USD', '1.000000', '110.00', '0.00', 'input VAT'],
      ['VENDOR_AP', '0.00', '1110.00', 'USD', '1.000000', '0.00', '1110.00', 'vendor AP'],
    ]);
  });

  it('G5: three 10,000 LBP lines at 89500 → bases 0.12, 0.11, 0.11; VENDOR_AP 0.34 base / 30000.00 money; balanced', () => {
    const d = lbp({ lines: [line('RENT', '10000.00'), line('OFFICE', '10000.00'), line('MISC', '10000.00')], total: '30000.00', baseTotal: '0.34' });
    const l = vendorBillLines(d, IDS);
    expect(rows(l)).toEqual([
      ['RENT', '10000.00', '0.00', 'LBP', '89500.000000', '0.12', '0.00', 'expense'],
      ['OFFICE', '10000.00', '0.00', 'LBP', '89500.000000', '0.11', '0.00', 'expense'],
      ['MISC', '10000.00', '0.00', 'LBP', '89500.000000', '0.11', '0.00', 'expense'],
      ['VENDOR_AP', '0.00', '30000.00', 'LBP', '89500.000000', '0.00', '0.34', 'vendor AP'],
    ]);
    expect(balanced(l)).toEqual([]);
  });

  it('G5: the largest line takes the cent: 10,000 and 20,000 and 10,000 → the second', () => {
    const d = lbp({ lines: [line('RENT', '10000.00'), line('OFFICE', '20000.00'), line('MISC', '10000.00')], total: '40000.00', baseTotal: '0.45' });
    const l = vendorBillLines(d, IDS);
    expect(rows(l).map((r) => r[5])).toEqual(['0.11', '0.23', '0.11', '0.00']);
    expect(balanced(l)).toEqual([]);
  });

  it('G5: VAT keeps its own rounding: 100,000 + 200,000 LBP at 11% → VAT base 0.37', () => {
    const d = lbp({ lines: [line('RENT', '100000.00'), line('OFFICE', '200000.00')], vatAmount: '33000.00', total: '333000.00', baseTotal: '3.72' });
    const l = vendorBillLines(d, IDS);
    expect(rows(l)).toEqual([
      ['RENT', '100000.00', '0.00', 'LBP', '89500.000000', '1.12', '0.00', 'expense'],
      ['OFFICE', '200000.00', '0.00', 'LBP', '89500.000000', '2.23', '0.00', 'expense'],
      ['VAT_RECEIVABLE', '33000.00', '0.00', 'LBP', '89500.000000', '0.37', '0.00', 'input VAT'],
      ['VENDOR_AP', '0.00', '333000.00', 'LBP', '89500.000000', '0.00', '3.72', 'vendor AP'],
    ]);
    expect(balanced(l)).toEqual([]);
  });

  it('S2: 8,950,000 LBP at 89500 paid from CASH_LBP → CR CASH_LBP base 100.00, money 8950000.00, LBP, fx 89500.000000; no FX line', () => {
    const d = lbp({ lines: [line('UTILITIES', '8950000.00', 'power')], total: '8950000.00', baseTotal: '100.00', paidFrom: 'CASH_LBP' });
    expect(rows(vendorBillLines(d, IDS))).toEqual([
      ['UTILITIES', '8950000.00', '0.00', 'LBP', '89500.000000', '100.00', '0.00', 'power'],
      ['CASH_LBP', '0.00', '8950000.00', 'LBP', '89500.000000', '0.00', '100.00', 'paid'],
    ]);
  });

  it('S2: a USD 100.00 bill paid from CASH_LBP at 89500 → CR CASH_LBP money 8950000.00 base 100.00, no FX', () => {
    const d = usd({ lines: [line('OFFICE', '100.00')], total: '100.00', baseTotal: '100.00', paidFrom: 'CASH_LBP', tenderCurrency: 'LBP', tenderFxRate: '89500.000000' });
    const l = vendorBillLines(d, IDS);
    expect(rows(l)).toEqual([
      ['OFFICE', '100.00', '0.00', 'USD', '1.000000', '100.00', '0.00', 'expense'],
      ['CASH_LBP', '0.00', '8950000.00', 'LBP', '89500.000000', '0.00', '100.00', 'paid'],
    ]);
    expect(balanced(l)).toEqual([]);
  });

  it("S2: an LBP bill paid from CASH (USD) → 422 'cannot settle a LBP document with USD cash; use a LBP cash account'", () => {
    const d = lbp({ lines: [line('UTILITIES', '8950000.00')], total: '8950000.00', baseTotal: '100.00', paidFrom: 'CASH', tenderCurrency: 'USD', tenderFxRate: '1.000000' });
    expect(() => vendorBillLines(d, IDS)).toThrow(expect.objectContaining({ status: 422, detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }));
  });

  it("S2: the tender's rounding residual is kept: USD 0.05 from CASH_LBP at 0.30 → CR CASH_LBP 0.02 / base 0.07; DR FX_LOSS 0.02", () => {
    const d = usd({ lines: [line('OFFICE', '0.05')], total: '0.05', baseTotal: '0.05', paidFrom: 'CASH_LBP', tenderCurrency: 'LBP', tenderFxRate: '0.300000' });
    const l = vendorBillLines(d, IDS);
    expect(rows(l)).toEqual([
      ['OFFICE', '0.05', '0.00', 'USD', '1.000000', '0.05', '0.00', 'expense'],
      ['CASH_LBP', '0.00', '0.02', 'LBP', '0.300000', '0.00', '0.07', 'paid'],
      ['FX_LOSS', '0.02', '0.00', 'USD', '1.000000', '0.02', '0.00', 'realized FX loss'],
    ]);
    expect(balanced(l)).toEqual([]);
  });

  it('R15: a 4 × 448 LBP bill at 89500: line bases 0.01, total 0.02, the plug −0.01 lands on line 0 (negativeField: base_debit -0.01)', () => {
    const d = lbp({ lines: [line('RENT', '448.00'), line('RENT', '448.00'), line('RENT', '448.00'), line('RENT', '448.00')], total: '1792.00', baseTotal: '0.02' });
    const l = vendorBillLines(d, IDS);
    expect(l.map((x) => x.baseDebit ?? x.baseCredit)).toEqual(['-0.01', '0.01', '0.01', '0.01', '0.02']);
    expect(negativeField(l[0]!)).toEqual({ field: 'base_debit', value: '-0.01' });
    expect(l.slice(1).map(negativeField)).toEqual([null, null, null, null]);
  });
});

const payment = (over: Partial<VendorPaymentDoc>): VendorPaymentDoc => ({
  id: 'P1', paymentDate: '2026-12-10', vendorName: 'V', memo: '', currency: 'USD', fxRate: '1.000000', cashKey: 'CASH', tenderCurrency: 'USD', applied: [], unapplied: '0.00', ...over,
});
const paid = (d: VendorPaymentDoc) => arReceiptLines(vendorPaymentLegs(d), IDS);

// The figures are Python's post_vendor_payment legs (gl_fx.settlement_legs with its overpayment rule) for the same input, run in its .venv.
describe('vendorPaymentLegs', () => {
  it('the FX port: an 89,500,000 LBP bill at 89500 paid with CASH_LBP at 92000 → DR VENDOR_AP 1000.00; CR CASH_LBP 972.83 base; CR FX_GAIN 27.17', () => {
    const l = paid(payment({ currency: 'LBP', fxRate: '92000.000000', cashKey: 'CASH_LBP', tenderCurrency: 'LBP', applied: [{ currency: 'LBP', fxRate: '89500.000000', amount: '89500000.00' }] }));
    expect(rows(l)).toEqual([
      ['VENDOR_AP', '89500000.00', '0.00', 'LBP', '89500.000000', '1000.00', '0.00', 'relieve AP'],
      ['CASH_LBP', '0.00', '89500000.00', 'LBP', '92000.000000', '0.00', '972.83', 'cash out'],
      ['FX_GAIN', '0.00', '27.17', 'USD', '1.000000', '0.00', '27.17', 'realized FX gain'],
    ]);
    expect(balanced(l)).toEqual([]);
  });

  it('an overpayment of 20.00 USD adds a VENDOR_AP debit at rate 1', () => {
    const l = paid(payment({ applied: [{ currency: 'USD', fxRate: '1.000000', amount: '100.00' }], unapplied: '20.00' }));
    expect(rows(l)).toEqual([
      ['VENDOR_AP', '100.00', '0.00', 'USD', '1.000000', '100.00', '0.00', 'relieve AP'],
      ['VENDOR_AP', '20.00', '0.00', 'USD', '1.000000', '20.00', '0.00', 'relieve AP'],
      ['CASH', '0.00', '120.00', 'USD', '1.000000', '0.00', '120.00', 'cash out'],
    ]);
  });

  it("an LBP overpayment takes the payment's rate: 9,500,000 at 92000 on 8,950,000 owed at 89500 → the rest 550,000 at 92000 (5.98), FX_GAIN 2.72", () => {
    const l = paid(payment({ currency: 'LBP', fxRate: '92000.000000', cashKey: 'CASH_LBP', tenderCurrency: 'LBP', applied: [{ currency: 'LBP', fxRate: '89500.000000', amount: '8950000.00' }], unapplied: '550000.00' }));
    expect(rows(l)).toEqual([
      ['VENDOR_AP', '8950000.00', '0.00', 'LBP', '89500.000000', '100.00', '0.00', 'relieve AP'],
      ['VENDOR_AP', '550000.00', '0.00', 'LBP', '92000.000000', '5.98', '0.00', 'relieve AP'],
      ['CASH_LBP', '0.00', '9500000.00', 'LBP', '92000.000000', '0.00', '103.26', 'cash out'],
      ['FX_GAIN', '0.00', '2.72', 'USD', '1.000000', '0.00', '2.72', 'realized FX gain'],
    ]);
    expect(balanced(l)).toEqual([]);
  });

  it('a USD payment from CASH_LBP at 89500 with 20.00 unapplied → CR CASH_LBP 10740000.00 / base 120.00, no FX', () => {
    const l = paid(payment({ fxRate: '89500.000000', cashKey: 'CASH_LBP', tenderCurrency: 'LBP', applied: [{ currency: 'USD', fxRate: '1.000000', amount: '100.00' }], unapplied: '20.00' }));
    expect(rows(l).map((r) => r.slice(0, 7))).toEqual([
      ['VENDOR_AP', '100.00', '0.00', 'USD', '1.000000', '100.00', '0.00'],
      ['VENDOR_AP', '20.00', '0.00', 'USD', '1.000000', '20.00', '0.00'],
      ['CASH_LBP', '0.00', '10740000.00', 'LBP', '89500.000000', '0.00', '120.00'],
    ]);
  });

  it("an LBP payment from CASH (USD) → 422 'cannot settle a LBP document with USD cash; use a LBP cash account'", () => {
    const d = payment({ currency: 'LBP', fxRate: '89500.000000', unapplied: '895000.00' });
    expect(() => vendorPaymentLegs(d)).toThrow(expect.objectContaining({ status: 422, detail: 'cannot settle a LBP document with USD cash; use a LBP cash account' }));
  });

  it("R8: a cash leg above the column → 422 'Payment is too large: cash 19999999999999999.98 is above 9999999999999999.99.'", () => {
    const d = payment({ fxRate: '2.000000', cashKey: 'CASH_LBP', tenderCurrency: 'LBP', unapplied: '9999999999999999.99' });
    expect(() => vendorPaymentLegs(d)).toThrow(expect.objectContaining({ status: 422, detail: 'Payment is too large: cash 19999999999999999.98 is above 9999999999999999.99.' }));
  });

  it("R8: a base above the column → 422 naming the leg: 10,000,000,000 LBP at 0.000001 → 'VENDOR_AP base 10000000000000000.00'", () => {
    const d = payment({ currency: 'LBP', fxRate: '0.000001', cashKey: 'CASH_LBP', tenderCurrency: 'LBP', unapplied: '10000000000.00' });
    expect(() => vendorPaymentLegs(d)).toThrow(
      expect.objectContaining({ status: 422, detail: 'Payment is too large: VENDOR_AP base 10000000000000000.00 is above 9999999999999999.99.' }),
    );
  });

  it('R8: figures at the column pass: 9,999,999,999,999,999.99 USD from CASH', () => {
    const l = vendorPaymentLegs(payment({ unapplied: '9999999999999999.99' }));
    expect(l.map((x) => [x.key, x.money, x.base])).toEqual([['VENDOR_AP', '9999999999999999.99', '9999999999999999.99'], ['CASH', '9999999999999999.99', '9999999999999999.99']]);
  });
});
