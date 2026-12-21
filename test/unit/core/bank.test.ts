import { describe, expect, it } from 'vitest';
import { transferLines, usdBase } from '../../../src/core/bank.js';
import { normaliseLine, type GlLineIn } from '../../../src/core/gl-lines.js';

const FX = { FX_GAIN: 'FX_GAIN', FX_LOSS: 'FX_LOSS' };
const usd = { glAccountId: 'USD_CASH', currency: 'USD' };
const vault = { glAccountId: 'VAULT', currency: 'USD' };
const lbp = { glAccountId: 'LBP_CASH', currency: 'LBP' };
const transfer = (from: typeof usd, to: typeof usd, amount: string, destAmount: string) => ({ from, to, amount, destAmount, memo: 'fx', lbpRate: '89500.00' });

/** Each line at its stored scale: account, money D/C, currency, fx, base D/C, memo. */
const rows = (lines: GlLineIn[]) =>
  lines.map(normaliseLine).map((l) => [l.accountId, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.memo]);

describe('usdBase', () => {
  it("usdBase: 100 USD → '100.00'; 89500 LBP at 89500 → '1.00'", () => {
    expect(usdBase('100', 'USD', '89500')).toBe('100.00');
    expect(usdBase('89500', 'LBP', '89500')).toBe('1.00');
  });

  it("usdBase half-even: 447.5 LBP at 89500 → '0.00'", () => {
    expect(usdBase('447.5', 'LBP', '89500')).toBe('0.00');
    // the other tie rounds up, so this is half-even and not a truncation
    expect(usdBase('1342.5', 'LBP', '89500')).toBe('0.02');
  });

  it('usdBase refuses EUR', () => {
    expect(() => usdBase('100', 'EUR', '89500')).toThrow(RangeError);
    expect(() => usdBase('100', 'EUR', '89500')).toThrow('usdBase: EUR is neither USD nor LBP');
  });
});

// The figures are Python's post_transfer lines for the same input (run in its .venv); Node's LBP leg stores the rate, Python's 1.
describe('transferLines', () => {
  it('100.00 USD → 9,000,000 LBP: DR LBP 100.56 / 9000000.00 fx 89500.000000; CR USD 100.00; CR FX_GAIN 0.56', () => {
    expect(rows(transferLines(transfer(usd, lbp, '100.00', '9000000.00'), FX))).toEqual([
      ['LBP_CASH', '9000000.00', '0.00', 'LBP', '89500.000000', '100.56', '0.00', 'transfer in: fx'],
      ['USD_CASH', '0.00', '100.00', 'USD', '1.000000', '0.00', '100.00', 'transfer out: fx'],
      ['FX_GAIN', '0.00', '0.56', 'USD', '1.000000', '0.00', '0.56', 'transfer FX'],
    ]);
  });

  it('9,000,000 LBP → 100.00 USD: CR LBP 100.56; DR FX_LOSS 0.56', () => {
    expect(rows(transferLines(transfer(lbp, usd, '9000000.00', '100.00'), FX))).toEqual([
      ['USD_CASH', '100.00', '0.00', 'USD', '1.000000', '100.00', '0.00', 'transfer in: fx'],
      ['LBP_CASH', '0.00', '9000000.00', 'LBP', '89500.000000', '0.00', '100.56', 'transfer out: fx'],
      ['FX_LOSS', '0.56', '0.00', 'USD', '1.000000', '0.56', '0.00', 'transfer FX'],
    ]);
  });

  it('same currency: two lines, no FX', () => {
    expect(rows(transferLines(transfer(usd, vault, '500.00', '500.00'), {}))).toEqual([
      ['VAULT', '500.00', '0.00', 'USD', '1.000000', '500.00', '0.00', 'transfer in: fx'],
      ['USD_CASH', '0.00', '500.00', 'USD', '1.000000', '0.00', '500.00', 'transfer out: fx'],
    ]);
  });

  it('8,950,000 LBP → 100.00 USD: no FX', () => {
    expect(rows(transferLines(transfer(lbp, usd, '8950000.00', '100.00'), {}))).toEqual([
      ['USD_CASH', '100.00', '0.00', 'USD', '1.000000', '100.00', '0.00', 'transfer in: fx'],
      ['LBP_CASH', '0.00', '8950000.00', 'LBP', '89500.000000', '0.00', '100.00', 'transfer out: fx'],
    ]);
  });

  it('a residual without its FX account id → throws (the caller resolves it first)', () => {
    expect(() => transferLines(transfer(usd, lbp, '100.00', '9000000.00'), { FX_LOSS: 'FX_LOSS' })).toThrow('FX_GAIN');
  });
});
