import { describe, expect, it } from 'vitest';
import { negativeField, normaliseLine, swapLine, validateBalanced, type Denomination, type GlLineIn } from '../../../src/core/gl-lines.js';
import { Dec } from '../../../src/core/money.js';

// Port of test_gl_validate.py, through normaliseLine as postEntry does.
const line = (denomination: Denomination, l: GlLineIn) => ({ ...normaliseLine(l), denomination });
const money = (accountId: string, debit = '0', credit = '0') =>
  line('MONEY', { accountId, baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });

describe('validateBalanced', () => {
  it('balanced money only → []', () => {
    expect(validateBalanced([money('cash', '100'), money('rev', '0', '100')])).toEqual([]);
  });

  it("unbalanced → ['money dimension unbalanced: base debits 100.00 != base credits 90.00']", () => {
    expect(validateBalanced([money('cash', '100'), money('rev', '0', '90')])).toEqual([
      'money dimension unbalanced: base debits 100.00 != base credits 90.00',
    ]);
  });

  it("empty → ['at least one line is required']", () => {
    expect(validateBalanced([])).toEqual(['at least one line is required']);
  });

  it('dual sale balances money and K21 metal → []', () => {
    expect(
      validateBalanced([
        money('cash', '100'),
        money('revenue', '0', '100'),
        line('DUAL', { accountId: 'cogs', baseDebit: '60', metalDebitGrams: '10.000', karat: 'K21' }),
        line('DUAL', { accountId: 'inventory', baseCredit: '60', metalCreditGrams: '10.000', karat: 'K21' }),
      ]),
    ).toEqual([]);
  });

  it("K21 10 vs 9 → ['metal dimension unbalanced for K21: debit grams 10.000 != credit grams 9.000']", () => {
    expect(
      validateBalanced([
        line('DUAL', { accountId: 'cogs', baseDebit: '60', metalDebitGrams: '10', karat: 'K21' }),
        line('DUAL', { accountId: 'inventory', baseCredit: '60', metalCreditGrams: '9', karat: 'K21' }),
      ]),
    ).toEqual(['metal dimension unbalanced for K21: debit grams 10.000 != credit grams 9.000']);
  });

  it("MONEY account with grams → 'MONEY account cash cannot carry a metal component'", () => {
    expect(
      validateBalanced([
        line('MONEY', { accountId: 'cash', baseDebit: '60', metalDebitGrams: '10.000', karat: 'K21' }),
        line('DUAL', { accountId: 'inv', baseCredit: '60', metalCreditGrams: '10.000', karat: 'K21' }),
      ]),
    ).toEqual(['MONEY account cash cannot carry a metal component']);
  });

  it("metal without karat → two 'requires a karat' texts, no metal-unbalanced text", () => {
    // unbalanced grams too: a null karat forms no bucket, so nothing compares them (Python's "None" bucket)
    expect(
      validateBalanced([
        line('DUAL', { accountId: 'cogs', baseDebit: '60', metalDebitGrams: '10.000' }),
        line('DUAL', { accountId: 'inv', baseCredit: '60', metalCreditGrams: '9.000', karat: null }),
      ]),
    ).toEqual(['metal line on cogs requires a karat', 'metal line on inv requires a karat']);
  });

  it("three errors keep Python's order (metal K24, METAL money, MONEY metal)", () => {
    expect(
      validateBalanced([
        line('METAL', { accountId: 'vault', moneyDebit: '5', metalDebitGrams: '1', karat: 'K24' }),
        line('MONEY', { accountId: 'cash', metalCreditGrams: '2', karat: 'K24' }),
      ]),
    ).toEqual([
      'metal dimension unbalanced for K24: debit grams 1.000 != credit grams 2.000',
      'METAL account vault cannot carry a money component',
      'MONEY account cash cannot carry a metal component',
    ]);
  });

  it('money error first, then karats in code-point order, then each line in line order', () => {
    expect(
      validateBalanced([
        line('DUAL', { accountId: 'a', baseDebit: '1', metalDebitGrams: '1', karat: 'K24' }),
        line('DUAL', { accountId: 'b', metalDebitGrams: '1', karat: 'K18' }),
        line('MONEY', { accountId: 'c', metalDebitGrams: '1', karat: '' }),
      ]),
    ).toEqual([
      'money dimension unbalanced: base debits 1.00 != base credits 0.00',
      'metal dimension unbalanced for : debit grams 1.000 != credit grams 0.000',
      'metal dimension unbalanced for K18: debit grams 1.000 != credit grams 0.000',
      'metal dimension unbalanced for K24: debit grams 1.000 != credit grams 0.000',
      'MONEY account c cannot carry a metal component',
      'metal line on c requires a karat',
    ]);
  });

  it('a karat on a money-only line forms no bucket; fx alone is not money', () => {
    expect(
      validateBalanced([
        line('METAL', { accountId: 'vault', fxRate: '89500', metalDebitGrams: '2', karat: 'K21' }),
        line('METAL', { accountId: 'pool', metalCreditGrams: '2', karat: 'K21' }),
        line('MONEY', { accountId: 'cash', baseDebit: '3', moneyDebit: '3', karat: 'K18' }),
        line('MONEY', { accountId: 'rev', baseCredit: '3', moneyCredit: '3', karat: 'K18' }),
      ]),
    ).toEqual([]);
  });

  it('each money column counts as money on a METAL account', () => {
    for (const key of ['baseDebit', 'baseCredit', 'moneyDebit', 'moneyCredit'] as const) {
      expect(validateBalanced([line('METAL', { accountId: 'vault', [key]: '0.01' })]).at(-1), key).toBe('METAL account vault cannot carry a money component');
    }
  });

  it('either gram column counts as metal on a MONEY account', () => {
    for (const key of ['metalDebitGrams', 'metalCreditGrams'] as const) {
      expect(validateBalanced([line('MONEY', { accountId: 'cash', [key]: '0.001', karat: 'K21' })]).at(-1), key).toBe(
        'MONEY account cash cannot carry a metal component',
      );
    }
  });
});

describe('normaliseLine', () => {
  it("rounds half-even: '10.005' → '10.00', '10.015' → '10.02'; grams '1.0005' → '1.000'; '-0.001' → '0.00'", () => {
    expect(normaliseLine({ accountId: 'a', baseDebit: '10.005', baseCredit: '10.015', metalDebitGrams: '1.0005', moneyDebit: '-0.001' })).toMatchObject({
      baseDebit: '10.00',
      baseCredit: '10.02',
      metalDebitGrams: '1.000',
      moneyDebit: '0.00',
    });
  });

  it('defaults every column and prints each at its scale; fx keeps 6 places', () => {
    expect(normaliseLine({ accountId: 'a' })).toEqual({
      accountId: 'a',
      moneyDebit: '0.00',
      moneyCredit: '0.00',
      currency: 'USD',
      fxRate: '1.000000',
      baseDebit: '0.00',
      baseCredit: '0.00',
      metalDebitGrams: '0.000',
      metalCreditGrams: '0.000',
      karat: null,
      memo: '',
    });
    expect(normaliseLine({ accountId: 'a', fxRate: '89500.0000005', moneyCredit: new Dec('2.225'), currency: 'LBP', karat: 'K18', memo: 'm' })).toMatchObject({
      fxRate: '89500.000000',
      moneyCredit: '2.22',
      currency: 'LBP',
      karat: 'K18',
      memo: 'm',
    });
  });

  it('keeps every column apart (all seven distinct)', () => {
    expect(
      normaliseLine({
        accountId: 'a',
        moneyDebit: '1.11',
        moneyCredit: '2.22',
        fxRate: '3.333333',
        baseDebit: '4.44',
        baseCredit: '5.55',
        metalDebitGrams: '6.666',
        metalCreditGrams: '7.777',
      }),
    ).toMatchObject({
      moneyDebit: '1.11',
      moneyCredit: '2.22',
      fxRate: '3.333333',
      baseDebit: '4.44',
      baseCredit: '5.55',
      metalDebitGrams: '6.666',
      metalCreditGrams: '7.777',
    });
  });
});

describe('negativeField', () => {
  it("names base_credit for '-5'", () => {
    expect(negativeField({ accountId: 'a', baseDebit: '5', baseCredit: '-5' })).toEqual({ field: 'base_credit', value: '-5' });
  });

  it("reads the raw sign: '-0.004' is refused although it rounds to 0.00", () => {
    expect(negativeField({ accountId: 'a', baseDebit: '-0.004' })).toEqual({ field: 'base_debit', value: '-0.004' });
  });

  it('minus zero and zero pass; a Dec input is read too', () => {
    expect(negativeField({ accountId: 'a', moneyDebit: '-0', baseDebit: '-0.00', metalDebitGrams: new Dec('-0'), baseCredit: '0' })).toBeNull();
    expect(negativeField({ accountId: 'a', metalCreditGrams: new Dec('-1.5') })).toEqual({ field: 'metal_credit_grams', value: '-1.5' });
  });

  it('checks every amount column and fx, first in column order', () => {
    const cases = [
      ['moneyDebit', 'money_debit'],
      ['moneyCredit', 'money_credit'],
      ['fxRate', 'fx_rate'],
      ['baseDebit', 'base_debit'],
      ['baseCredit', 'base_credit'],
      ['metalDebitGrams', 'metal_debit_grams'],
      ['metalCreditGrams', 'metal_credit_grams'],
    ] as const;
    for (const [key, field] of cases) expect(negativeField({ accountId: 'a', [key]: '-1' }), key).toEqual({ field, value: '-1' });
    expect(negativeField({ accountId: 'a', metalCreditGrams: '-2', moneyCredit: '-3' })).toEqual({ field: 'money_credit', value: '-3' });
  });
});

describe('swapLine', () => {
  it('swaps both dimensions and prefixes the memo', () => {
    const l = normaliseLine({
      accountId: 'a',
      moneyDebit: '1.11',
      moneyCredit: '2.22',
      currency: 'LBP',
      fxRate: '3.333333',
      baseDebit: '4.44',
      baseCredit: '5.55',
      metalDebitGrams: '6.666',
      metalCreditGrams: '7.777',
      karat: 'K21',
      memo: 'sale',
    });
    expect(swapLine(l)).toEqual({
      accountId: 'a',
      moneyDebit: '2.22',
      moneyCredit: '1.11',
      currency: 'LBP',
      fxRate: '3.333333',
      baseDebit: '5.55',
      baseCredit: '4.44',
      metalDebitGrams: '7.777',
      metalCreditGrams: '6.666',
      karat: 'K21',
      memo: 'reversal of sale',
    });
    expect(swapLine({ ...l, memo: '' }).memo).toBe('reversal');
  });
});
