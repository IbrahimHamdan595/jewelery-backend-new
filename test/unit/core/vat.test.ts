import { describe, expect, it } from 'vitest';
import { quarterRange, vatNet } from '../../../src/core/vat.js';

const NOTE = 'Crisis-era 75/25 cash split — verify current MoF instructions; not enforced in GL.';

describe('quarterRange', () => {
  it('quarterRange(2026, 1..4) and (2024, 1) ends 2024-03-31', () => {
    expect(([1, 2, 3, 4] as const).map((q) => quarterRange(2026, q))).toEqual([
      { from: '2026-01-01', until: '2026-03-31' },
      { from: '2026-04-01', until: '2026-06-30' },
      { from: '2026-07-01', until: '2026-09-30' },
      { from: '2026-10-01', until: '2026-12-31' },
    ]);
    expect(quarterRange(2024, 1)).toEqual({ from: '2024-01-01', until: '2024-03-31' });
  });

  it("year 5 → '0005-…' (Python's isoformat); quarter 0 or 5 → RangeError (Python's 'quarter must be 1–4')", () => {
    expect(quarterRange(5, 4)).toEqual({ from: '0005-10-01', until: '0005-12-31' });
    expect(() => quarterRange(2026, 0 as never)).toThrow(new RangeError('quarter must be 1–4, not 0'));
    expect(() => quarterRange(2026, 5 as never)).toThrow(RangeError);
  });
});

describe('vatNet', () => {
  it('direction and split: net 90.00 → PAYABLE, 67.50 / 22.50', () => {
    const out = vatNet('200.00', '110.00');
    expect(out).toEqual({ net_payable: '90.00', direction: 'PAYABLE', cash_split: { cash_75: '67.50', transfer_25: '22.50', bdl_account: '700361115', note: NOTE } });
    expect(Object.keys(out.cash_split!)).toEqual(['cash_75', 'transfer_25', 'bdl_account', 'note']);
  });

  it('net 0.02 → 0.02 / 0.00, each rounded on its own', () => {
    // 0.015 and 0.005 to even: half up would give 0.02 / 0.01, one cent more than the net
    expect(vatNet('0.02', '0.00').cash_split).toMatchObject({ cash_75: '0.02', transfer_25: '0.00' });
  });

  it('net −5.00 → REFUNDABLE, cash_split null', () => {
    expect(vatNet('0.00', '5.00')).toEqual({ net_payable: '-5.00', direction: 'REFUNDABLE', cash_split: null });
    expect(vatNet('7.00', '7.00')).toEqual({ net_payable: '0.00', direction: 'NIL', cash_split: null });
  });
});
