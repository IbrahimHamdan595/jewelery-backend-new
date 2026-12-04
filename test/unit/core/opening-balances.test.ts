import { describe, expect, it } from 'vitest';
import { validateBalanced, type Denomination, type GlLine } from '../../../src/core/gl-lines.js';
import { lotCost, openingLines, type OpeningIds, type OpeningState } from '../../../src/core/opening-balances.js';

const IDS: OpeningIds = { METAL_INVENTORY: 'inv', METAL_AP: 'metal-ap', AP: 'ap', OPENING_BALANCE_EQUITY: 'obe' };
const DENOMINATION: Record<string, Denomination> = { inv: 'DUAL', 'metal-ap': 'DUAL', ap: 'MONEY', obe: 'DUAL', cash: 'MONEY', bank: 'MONEY' };
const EMPTY: OpeningState = { lots: [], products: [], units: [], balances: [] };

/** A whole line: every column is compared, so a value in the wrong one (money on a DUAL stock line, say) fails (R16). */
const ZERO = { moneyDebit: '0.00', moneyCredit: '0.00', currency: 'USD', fxRate: '1.000000', baseDebit: '0.00', baseCredit: '0.00', metalDebitGrams: '0.000', metalCreditGrams: '0.000', karat: null };
const L = (accountId: string, memo: string, cols: Partial<GlLine>): GlLine => ({ accountId, ...ZERO, ...cols, memo });
/** The engine's own balance check, with each test account's denomination. */
const errors = (lines: GlLine[]) => validateBalanced(lines.map((l) => ({ ...l, denomination: DENOMINATION[l.accountId]! })));

const lot = (id: string, karat: 'K18' | 'K21' | 'K22' | 'K24', weightGrams: string, weightRemainingGrams: string, costBasisUsd: string) => ({ id, karat, weightGrams, weightRemainingGrams, costBasisUsd });

describe('openingLines: G3 values', () => {
  it("G3: a 100 g lot costing 5000 with 60 g left → METAL_INVENTORY debit '3000.00' and 60.000 g K21", () => {
    const lines = openingLines({ ...EMPTY, lots: [lot('L1', 'K21', '100.000', '60.000', '5000.00')] }, IDS, [], null);
    expect(lines).toEqual([
      L('inv', 'opening lot L1', { baseDebit: '3000.00', metalDebitGrams: '60.000', karat: 'K21' }),
      L('obe', 'opening balance equity', { baseCredit: '3000.00', moneyCredit: '3000.00' }),
      L('obe', 'opening metal equity', { metalCreditGrams: '60.000', karat: 'K21' }),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it("G3: 5 coins of 8 g K21 at rate 60 → '2100.00' and 40.000 g", () => {
    const units = [{ kind: 'coin' as const, code: 'C1', karat: 'K21' as const, weightGrams: '8.000', onHandQty: 5 }];
    const [coin] = openingLines({ ...EMPTY, units }, IDS, [], '60.00');
    expect(coin).toEqual(L('inv', 'opening coin C1', { baseDebit: '2100.00', metalDebitGrams: '40.000', karat: 'K21' }));
  });

  it("untracked product, 2 × 4 g K18 at 60 → '360.00'", () => {
    const products = [{ code: 'P1', karat: 'K18' as const, weightGrams: '4.000', onHandQty: 2, costBasisUsd: null }];
    const [p] = openingLines({ ...EMPTY, products }, IDS, [], '60.00');
    expect(p).toEqual(L('inv', 'opening product P1', { baseDebit: '360.00', metalDebitGrams: '8.000', karat: 'K18' }));
  });

  it("tracked product cost 150 × 3 → '450.00' (no rate needed; a rate given is ignored)", () => {
    const products = [{ code: 'P2', karat: 'K21' as const, weightGrams: '5.000', onHandQty: 3, costBasisUsd: '150.00' }];
    const expected = L('inv', 'opening product P2', { baseDebit: '450.00', metalDebitGrams: '15.000', karat: 'K21' });
    expect(openingLines({ ...EMPTY, products }, IDS, [], null)[0]).toEqual(expected);
    expect(openingLines({ ...EMPTY, products }, IDS, [], '60.00')[0]).toEqual(expected);
  });

  it("half-even to the cent: a lot's 0.125 → '0.12', a proxy's 0.045 → '0.04'", () => {
    expect(lotCost(lot('L', 'K21', '8.000', '1.000', '1.00'))).toBe('0.12');
    const products = [{ code: 'P3', karat: 'K18' as const, weightGrams: '0.060', onHandQty: 1, costBasisUsd: null }];
    expect(openingLines({ ...EMPTY, products }, IDS, [], '1.00')[0]!.baseDebit).toBe('0.04');
  });

  it("a lot of weight 0 is worth '0.00' (no division)", () => {
    expect(lotCost(lot('L', 'K21', '0.000', '0.000', '10.00'))).toBe('0.00');
  });

  it('an untracked item and no rate is a programming error (postOpeningBalances answers 422 first)', () => {
    const units = [{ kind: 'ounce' as const, code: 'O1', karat: 'K24' as const, weightGrams: '31.103', onHandQty: 1 }];
    expect(() => openingLines({ ...EMPTY, units }, IDS, [], null)).toThrow(new RangeError('gold_rate_24k is required to value O1'));
  });
});

describe('openingLines: the equity plug', () => {
  it("a 100 g K21 lot with 100 g left costing 5000, cash 1500, AP 2000 and metal AP 30 g K21 → equity credit '4500.00' and metal equity credit 70.000 g K21", () => {
    const state: OpeningState = {
      ...EMPTY,
      lots: [lot('L1', 'K21', '100.000', '100.000', '5000.00')],
      balances: [
        { unit: 'CASH', karat: '', balance: '2000.000' },
        { unit: 'GOLD', karat: 'K21', balance: '30.000' },
      ],
    };
    const lines = openingLines(state, IDS, [{ accountId: 'cash', amount: '1500.00' }], null);
    expect(lines).toEqual([
      L('inv', 'opening lot L1', { baseDebit: '5000.00', metalDebitGrams: '100.000', karat: 'K21' }),
      L('ap', 'opening AP', { baseCredit: '2000.00', moneyCredit: '2000.00' }),
      L('metal-ap', 'opening metal AP', { metalCreditGrams: '30.000', karat: 'K21' }),
      L('cash', 'opening cash', { baseDebit: '1500.00', moneyDebit: '1500.00' }),
      L('obe', 'opening balance equity', { baseCredit: '4500.00', moneyCredit: '4500.00' }),
      L('obe', 'opening metal equity', { metalCreditGrams: '70.000', karat: 'K21' }),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it("owing more grams than on hand → metal equity debit 'net owed'; owing more money than on hand → equity money debit", () => {
    const state: OpeningState = {
      ...EMPTY,
      lots: [lot('L1', 'K21', '10.000', '10.000', '500.00')],
      balances: [
        { unit: 'CASH', karat: '', balance: '800.000' },
        { unit: 'GOLD', karat: 'K21', balance: '30.000' },
      ],
    };
    const lines = openingLines(state, IDS, [], null);
    expect(lines.slice(3)).toEqual([
      L('obe', 'opening balance equity', { baseDebit: '300.00', moneyDebit: '300.00' }),
      L('obe', 'opening metal equity (net owed)', { metalDebitGrams: '20.000', karat: 'K21' }),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it('a supplier balance of 100.005 is booked 100.00 (half-even) and the entry still balances', () => {
    // cash with odd cents: summing the raw 100.005 and rounding after would give 1400.00 here, one cent off
    const lines = openingLines({ ...EMPTY, balances: [{ unit: 'CASH', karat: '', balance: '100.005' }] }, IDS, [{ accountId: 'cash', amount: '1500.01' }], null);
    expect(lines).toEqual([
      L('ap', 'opening AP', { baseCredit: '100.00', moneyCredit: '100.00' }),
      L('cash', 'opening cash', { baseDebit: '1500.01', moneyDebit: '1500.01' }),
      L('obe', 'opening balance equity', { baseCredit: '1400.01', moneyCredit: '1400.01' }),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it('R2: a −200.00 CASH and a −5.000 g K21 GOLD balance (supplier credits) are debits, balanced in both dimensions', () => {
    const balances = [
      { unit: 'CASH' as const, karat: '', balance: '-200.000' },
      { unit: 'GOLD' as const, karat: 'K21', balance: '-5.000' },
    ];
    const lines = openingLines({ ...EMPTY, balances }, IDS, [], null);
    expect(lines).toEqual([
      L('ap', 'opening AP', { baseDebit: '200.00', moneyDebit: '200.00' }),
      L('metal-ap', 'opening metal AP', { metalDebitGrams: '5.000', karat: 'K21' }),
      L('obe', 'opening balance equity', { baseCredit: '200.00', moneyCredit: '200.00' }),
      L('obe', 'opening metal equity', { metalCreditGrams: '5.000', karat: 'K21' }),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it('nothing on hand and no cash → no lines (the engine answers "at least one line is required")', () => {
    expect(openingLines(EMPTY, IDS, [], null)).toEqual([]);
  });
});

describe("openingLines: Python's order and memos", () => {
  it("lines keep Python's order and memos: lots, products, coins, ounces, supplier balances, cash, the money plug, then metal plugs in first-seen karat order", () => {
    const state: OpeningState = {
      lots: [lot('L-B', 'K22', '10.000', '10.000', '400.00')],
      products: [{ code: 'P-1', karat: 'K18', weightGrams: '2.000', onHandQty: 1, costBasisUsd: '100.00' }],
      units: [
        { kind: 'coin', code: 'C-1', karat: 'K24', weightGrams: '1.000', onHandQty: 1 },
        { kind: 'ounce', code: 'O-1', karat: 'K22', weightGrams: '31.103', onHandQty: 1 },
      ],
      balances: [
        { unit: 'CASH', karat: '', balance: '10.000' },
        { unit: 'GOLD', karat: 'K24', balance: '5.000' },
        { unit: 'GOLD', karat: '', balance: '1.000' }, // no karat: K21, as Python books it
      ],
    };
    const lines = openingLines(state, IDS, [{ accountId: 'cash', amount: '1.00' }, { accountId: 'bank', amount: '2.00' }], '60.00');
    expect(lines).toEqual([
      L('inv', 'opening lot L-B', { baseDebit: '400.00', metalDebitGrams: '10.000', karat: 'K22' }),
      L('inv', 'opening product P-1', { baseDebit: '100.00', metalDebitGrams: '2.000', karat: 'K18' }),
      L('inv', 'opening coin C-1', { baseDebit: '59.94', metalDebitGrams: '1.000', karat: 'K24' }), // 60 × 1 × 0.999
      L('inv', 'opening ounce O-1', { baseDebit: '1711.29', metalDebitGrams: '31.103', karat: 'K22' }), // 60 × 31.103 × 0.917 = 1711.28706
      L('ap', 'opening AP', { baseCredit: '10.00', moneyCredit: '10.00' }),
      L('metal-ap', 'opening metal AP', { metalCreditGrams: '5.000', karat: 'K24' }),
      L('metal-ap', 'opening metal AP', { metalCreditGrams: '1.000', karat: 'K21' }),
      L('cash', 'opening cash', { baseDebit: '1.00', moneyDebit: '1.00' }),
      L('bank', 'opening cash', { baseDebit: '2.00', moneyDebit: '2.00' }),
      L('obe', 'opening balance equity', { baseCredit: '2264.23', moneyCredit: '2264.23' }),
      L('obe', 'opening metal equity', { metalCreditGrams: '41.103', karat: 'K22' }),
      L('obe', 'opening metal equity', { metalCreditGrams: '2.000', karat: 'K18' }),
      L('obe', 'opening metal equity (net owed)', { metalDebitGrams: '4.000', karat: 'K24' }),
      L('obe', 'opening metal equity (net owed)', { metalDebitGrams: '1.000', karat: 'K21' }),
    ]);
    expect(errors(lines)).toEqual([]);
  });
});
