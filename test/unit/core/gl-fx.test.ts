import { describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import { Dec } from '../../../src/core/money.js';
import { TENDER_KEYS, settlementLegs, type Leg } from '../../../src/core/gl-fx.js';

type P = Parameters<typeof settlementLegs>[0];
const lbp = (rate: string, amount = '89500000.00') => ({ currency: 'LBP', fxRate: rate, amount });
const base = (over: Partial<P>): P => ({
  kind: 'receipt',
  recordedCurrency: 'LBP',
  allocations: [lbp('89500.000000')],
  controlKey: 'AR',
  cashKey: 'CASH_LBP',
  tenderCurrency: 'LBP',
  tenderFxRate: '92000.000000',
  ...over,
});
const balanced = (legs: Leg[]) => {
  const sum = (d: boolean) => legs.filter((l) => l.debit === d).reduce((s, l) => s.plus(l.base), new Dec(0));
  return sum(true).equals(sum(false));
};

describe('settlementLegs', () => {
  it('LBP invoice 89,500,000 at 89,500 paid at 92,000 → AR CR 1000.00, CASH_LBP DR money 89500000.00 base 972.83, FX_LOSS DR 27.17', () => {
    const legs = settlementLegs(base({}));
    expect(legs).toEqual([
      { key: 'AR', debit: false, money: '89500000.00', base: '1000.00', currency: 'LBP', fxRate: '89500.000000', memo: 'relieve AR' },
      { key: 'CASH_LBP', debit: true, money: '89500000.00', base: '972.83', currency: 'LBP', fxRate: '92000.000000', memo: 'receipt' },
      { key: 'FX_LOSS', debit: true, money: '27.17', base: '27.17', currency: 'USD', fxRate: '1.000000', memo: 'realized FX loss' },
    ]);
    expect(balanced(legs)).toBe(true);
  });

  it('paid at 87,000 → FX_GAIN CR 28.74', () => {
    const legs = settlementLegs(base({ tenderFxRate: '87000.000000' }));
    expect(legs[1]).toMatchObject({ key: 'CASH_LBP', base: '1028.74' });
    expect(legs[2]).toEqual({ key: 'FX_GAIN', debit: false, money: '28.74', base: '28.74', currency: 'USD', fxRate: '1.000000', memo: 'realized FX gain' });
    expect(balanced(legs)).toBe(true);
  });

  it('USD invoice 1000 paid with LBP cash at 92,000 → cash money 92000000.00, base 1000.00, no FX leg', () => {
    const legs = settlementLegs(
      base({ recordedCurrency: 'USD', allocations: [{ currency: 'USD', fxRate: '1.000000', amount: '1000.00' }], tenderCurrency: 'LBP' }),
    );
    expect(legs).toHaveLength(2);
    expect(legs[1]).toMatchObject({ key: 'CASH_LBP', debit: true, money: '92000000.00', base: '1000.00', currency: 'LBP', fxRate: '92000.000000' });
    expect(balanced(legs)).toBe(true);
  });

  it('USD invoice paid with USD cash at rate 1 keeps base = money', () => {
    const legs = settlementLegs(
      base({ recordedCurrency: 'USD', allocations: [{ currency: 'USD', fxRate: '1.000000', amount: '10.00' }], cashKey: 'CASH', tenderCurrency: 'USD', tenderFxRate: '1.000000' }),
    );
    expect(legs.map((l) => [l.key, l.money, l.base])).toEqual([['AR', '10.00', '10.00'], ['CASH', '10.00', '10.00']]);
  });

  it("cross-currency allocation → 422 with Python's text", () => {
    const err = (() => {
      try {
        settlementLegs(base({ recordedCurrency: 'USD', allocations: [lbp('89500.000000')] }));
      } catch (e) {
        return e as HttpError;
      }
    })();
    expect(err).toBeInstanceOf(HttpError);
    expect(err?.status).toBe(422);
    expect(err?.detail).toBe('settlement recorded in USD cannot be applied to a LBP document — record it in LBP');
  });

  it("LBP document with USD cash → 422 with Python's text", () => {
    const err = (() => {
      try {
        settlementLegs(base({ cashKey: 'CASH', tenderCurrency: 'USD', tenderFxRate: '1.000000' }));
      } catch (e) {
        return e as HttpError;
      }
    })();
    expect(err).toBeInstanceOf(HttpError);
    expect(err?.status).toBe(422);
    expect(err?.detail).toBe('cannot settle a LBP document with USD cash; use a LBP cash account');
  });

  it('no allocation → Error', () => {
    expect(() => settlementLegs(base({ allocations: [] }))).toThrow(new Error('settlement requires at least one allocation'));
  });

  it('AP mirror (payment, VENDOR_AP) → FX_GAIN 27.17', () => {
    const legs = settlementLegs(base({ kind: 'payment', controlKey: 'VENDOR_AP' }));
    expect(legs[0]).toMatchObject({ key: 'VENDOR_AP', debit: true, memo: 'relieve AP' });
    expect(legs[1]).toMatchObject({ key: 'CASH_LBP', debit: false, memo: 'cash out' });
    expect(legs[2]).toMatchObject({ key: 'FX_GAIN', debit: false, money: '27.17' });
    expect(balanced(legs)).toBe(true);
  });

  it('awkward rates 89,537 → 91,123 → one FX_LOSS leg of 17.40', () => {
    const legs = settlementLegs(base({ allocations: [lbp('89537.000000')], tenderFxRate: '91123.000000' }));
    expect(legs.map((l) => l.base)).toEqual(['999.59', '982.19', '17.40']);
    expect(legs[2]).toMatchObject({ key: 'FX_LOSS', debit: true });
    expect(balanced(legs)).toBe(true);
  });

  it('two allocations at different rates → two control legs, each at its own rate', () => {
    const legs = settlementLegs(base({ allocations: [lbp('89500.000000', '89500000.00'), lbp('90000.000000', '45000000.00')] }));
    expect(legs.slice(0, 2).map((l) => [l.money, l.base, l.fxRate])).toEqual([
      ['89500000.00', '1000.00', '89500.000000'],
      ['45000000.00', '500.00', '90000.000000'],
    ]);
    expect(legs[2]).toMatchObject({ key: 'CASH_LBP', money: '134500000.00' });
    expect(balanced(legs)).toBe(true);
  });

  it('lists the five tender keys', () => {
    expect(TENDER_KEYS).toEqual(['CASH', 'CASH_LBP', 'BANK', 'CASH_PETTY', 'CREDIT_CARD_CLEARING']);
  });
});
