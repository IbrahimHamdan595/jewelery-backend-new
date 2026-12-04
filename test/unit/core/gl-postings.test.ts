import { describe, expect, it } from 'vitest';
import { SYSTEM_ACCOUNTS, type SystemKey } from '../../../src/core/coa.js';
import { normaliseLine, validateBalanced, type GlLineIn } from '../../../src/core/gl-lines.js';
import {
  adjustmentLines,
  buybackLines,
  itemRefundLines,
  meltLines,
  saleLines,
  supplierPaymentLines,
  type ItemRefundDoc,
  type PaymentMethod,
  type SaleDoc,
  type SaleItem,
} from '../../../src/core/gl-postings.js';

/** Fake ids: each system account's id is its key, so a line reads like Python's dump (system_key first). */
const IDS = Object.fromEntries(SYSTEM_ACCOUNTS.map((a) => [a.systemKey, a.systemKey])) as Record<SystemKey, string>;
const DENOMINATION = new Map(SYSTEM_ACCOUNTS.map((a) => [a.systemKey as string, a.denomination]));

/** Every column at its stored scale, in Python's dump order: key, money D/C, currency, fx, base D/C, grams D/C, karat, memo (R16). */
type Row = [string, string, string, string, string, string, string, string, string, string | null, string];
const rows = (lines: GlLineIn[]): Row[] =>
  lines.map(normaliseLine).map((l) => [l.accountId, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.metalDebitGrams, l.metalCreditGrams, l.karat, l.memo]);
/** The engine's own balance check (money, then grams per karat), with each account's seeded denomination. */
const errors = (lines: GlLineIn[]) => validateBalanced(lines.map(normaliseLine).map((l) => ({ ...l, denomination: DENOMINATION.get(l.accountId)! })));
/** The memos of the lines that differ from Python's rows, position by position. */
const differing = (node: Row[], python: Row[]) => node.flatMap((r, i) => (JSON.stringify(r) === JSON.stringify(python[i]) ? [] : [r[10]]));

const M = (key: string, debit: string, credit: string, memo: string): Row => [key, debit, credit, 'USD', '1.000000', debit, credit, '0.000', '0.000', null, memo];
const DUAL = (key: string, base: [string, string], grams: [string, string], karat: string, memo: string): Row => [key, '0.00', '0.00', 'USD', '1.000000', ...base, ...grams, karat, memo];

const K21: SaleItem = { karat: 'K21', weightGrams: '10.000', quantity: 1, makingCharge: '0.00', costBasisUsd: '525.00', stoneCostAtSale: null };
const sale = (over: Partial<SaleDoc>): SaleDoc => ({
  id: 'O1',
  orderNumber: 'ORD-O1',
  createdAt: '2026-06-15T10:00:00Z',
  paymentMethod: 'CASH',
  subtotal: '100.00',
  discountAmount: '0.00',
  vatAmount: '11.00',
  totalUsd: '111.00',
  items: [K21],
  ...over,
});

// The rows below were printed by Python's mappers (app/core/gl_postings.py) on the jewelry_backend venv for the same input.
const PY_CASH_SALE: Row[] = [
  M('CASH', '111.00', '0.00', 'sale cash'),
  M('SALES_REVENUE', '0.00', '100.00', 'sale revenue'),
  M('VAT_PAYABLE', '0.00', '11.00', 'output VAT'),
  DUAL('METAL_COGS', ['525.00', '0.00'], ['10.000', '0.000'], 'K21', 'metal COGS'),
  DUAL('METAL_INVENTORY', ['0.00', '525.00'], ['0.000', '10.000'], 'K21', 'metal out'),
];

describe('saleLines (Python post_sale)', () => {
  it("cash sale (test_post_sale_posts_balanced_entry_with_cogs): CASH D 111.00, SALES C 100.00, VAT C 11.00, METAL_COGS D 525.00 10.000 K21, METAL_INVENTORY C 525.00 10.000 K21; DUAL lines carry no money", () => {
    const lines = saleLines(sale({}), IDS);
    expect(rows(lines)).toEqual(PY_CASH_SALE);
    expect(errors(lines)).toEqual([]);
  });

  it('discount goes to contra revenue: subtotal 100, discount 10, VAT 11, total 101 → SALES C 100.00, DISCOUNTS D 10.00, CASH D 101.00', () => {
    const lines = saleLines(sale({ discountAmount: '10.00', totalUsd: '101.00' }), IDS);
    expect(rows(lines)).toEqual([
      M('CASH', '101.00', '0.00', 'sale cash'),
      M('SALES_REVENUE', '0.00', '100.00', 'sale revenue'),
      M('VAT_PAYABLE', '0.00', '11.00', 'output VAT'),
      M('SALES_DISCOUNTS', '10.00', '0.00', 'discount allowed'),
      ...PY_CASH_SALE.slice(3),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it('card → CREDIT_CARD_CLEARING; credit → AR; mixed → CASH (only the cash line moves)', () => {
    const cashKey = (paymentMethod: PaymentMethod) => rows(saleLines(sale({ paymentMethod }), IDS));
    expect(cashKey('CARD')).toEqual([M('CREDIT_CARD_CLEARING', '111.00', '0.00', 'sale cash'), ...PY_CASH_SALE.slice(1)]);
    expect(cashKey('CREDIT')).toEqual([M('AR', '111.00', '0.00', 'sale cash'), ...PY_CASH_SALE.slice(1)]);
    expect(cashKey('MIXED')).toEqual(PY_CASH_SALE);
  });

  it("making and stone: the oracle's sale-cash document, all 11 lines as Python posts them", () => {
    const lines = saleLines(
      sale({
        subtotal: '1000.00',
        discountAmount: '50.00',
        vatAmount: '104.50',
        totalUsd: '1054.50',
        items: [
          { karat: 'K21', weightGrams: '10.000', quantity: 1, makingCharge: '5.00', costBasisUsd: '525.00', stoneCostAtSale: null },
          { karat: 'K18', weightGrams: '4.000', quantity: 2, makingCharge: '10.00', costBasisUsd: '360.00', stoneCostAtSale: '25.00' },
        ],
      }),
      IDS,
    );
    expect(rows(lines)).toEqual([
      M('CASH', '1054.50', '0.00', 'sale cash'),
      M('SALES_REVENUE', '0.00', '975.00', 'sale revenue'),
      M('MAKING_CHARGE_REVENUE', '0.00', '25.00', 'making charge'),
      M('VAT_PAYABLE', '0.00', '104.50', 'output VAT'),
      M('SALES_DISCOUNTS', '50.00', '0.00', 'discount allowed'),
      DUAL('METAL_COGS', ['525.00', '0.00'], ['10.000', '0.000'], 'K21', 'metal COGS'),
      DUAL('METAL_INVENTORY', ['0.00', '525.00'], ['0.000', '10.000'], 'K21', 'metal out'),
      DUAL('METAL_COGS', ['360.00', '0.00'], ['8.000', '0.000'], 'K18', 'metal COGS'),
      DUAL('METAL_INVENTORY', ['0.00', '360.00'], ['0.000', '8.000'], 'K18', 'metal out'),
      M('STONE_COGS', '50.00', '0.00', 'stone COGS'),
      M('STONE_INVENTORY', '0.00', '50.00', 'stone out'),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it('two karats aggregate per karat in first-seen order: K24, K21, K24 → the K24 pair (239.76, 4.000) first', () => {
    const item = (karat: 'K21' | 'K24', weightGrams: string, costBasisUsd: string): SaleItem => ({ ...K21, karat, weightGrams, costBasisUsd });
    const lines = saleLines(
      sale({ subtotal: '500.00', vatAmount: '0', totalUsd: '500.00', items: [item('K24', '1.000', '59.94'), item('K21', '2.000', '105.00'), item('K24', '3.000', '179.82')] }),
      IDS,
    );
    expect(rows(lines)).toEqual([
      M('CASH', '500.00', '0.00', 'sale cash'),
      M('SALES_REVENUE', '0.00', '500.00', 'sale revenue'),
      DUAL('METAL_COGS', ['239.76', '0.00'], ['4.000', '0.000'], 'K24', 'metal COGS'),
      DUAL('METAL_INVENTORY', ['0.00', '239.76'], ['0.000', '4.000'], 'K24', 'metal out'),
      DUAL('METAL_COGS', ['105.00', '0.00'], ['2.000', '0.000'], 'K21', 'metal COGS'),
      DUAL('METAL_INVENTORY', ['0.00', '105.00'], ['0.000', '2.000'], 'K21', 'metal out'),
    ]);
  });
});

const refund = (over: Partial<ItemRefundDoc>, item: Partial<ItemRefundDoc['item']> = {}): ItemRefundDoc => ({
  order: { id: 'O1', orderNumber: 'ORD-O1', paymentMethod: 'CASH' },
  item: { ...K21, id: 'I1', quantity: 2, costBasisUsd: '1050.00', ...item },
  qty: 1,
  seq: 1,
  value: '50.00',
  discount: '5.00',
  vat: '4.95',
  cash: '49.95',
  at: '2026-06-16T10:00:00Z',
  ...over,
});

describe('itemRefundLines (P3 posting half: Python line set and order, the handler amounts)', () => {
  // Python's post_order_refund for the same line with refund_value 50 on a 100.00 order with a 10.00 discount (VAT 11 %)
  const PY_REFUND: Row[] = [
    M('SALES_REVENUE', '50.00', '0.00', 'refund revenue'),
    M('VAT_PAYABLE', '5.50', '0.00', 'refund VAT'),
    M('CASH', '0.00', '50.50', 'refund cash out'),
    DUAL('METAL_INVENTORY', ['525.00', '0.00'], ['10.000', '0.000'], 'K21', 'metal back'),
    DUAL('METAL_COGS', ['0.00', '525.00'], ['0.000', '10.000'], 'K21', 'reverse COGS'),
    M('SALES_DISCOUNTS', '0.00', '5.00', 'reverse discount'),
  ];

  it('refund 1 of a 2-unit K21 line of 10 g each costing 1050.00, making 0, handler amounts value 50, discount 5, vat 4.95, cash 49.95 → SALES D 50.00, VAT D 4.95, CASH C 49.95, INV D 525.00 10.000 K21, COGS C 525.00 10.000 K21, DISCOUNTS C 5.00', () => {
    const lines = itemRefundLines(refund({}), IDS);
    const node = rows(lines);
    expect(node).toEqual([
      M('SALES_REVENUE', '50.00', '0.00', 'refund revenue'),
      M('VAT_PAYABLE', '4.95', '0.00', 'refund VAT'),
      M('CASH', '0.00', '49.95', 'refund cash out'),
      ...PY_REFUND.slice(3),
    ]);
    // against Python's mapper: the same lines, columns and order; only VAT and cash, which P3 takes from the handler
    expect(differing(node, PY_REFUND)).toEqual(['refund VAT', 'refund cash out']);
    expect(errors(lines)).toEqual([]);
  });

  it("the audit's example: value 1000, discount 100, vat 110, cash 1010 → CASH C 1010.00", () => {
    const lines = itemRefundLines(refund({ value: '1000.00', discount: '100.00', vat: '110.00', cash: '1010.00' }, { quantity: 1, costBasisUsd: '525.00' }), IDS);
    expect(rows(lines)).toEqual([
      M('SALES_REVENUE', '1000.00', '0.00', 'refund revenue'),
      M('VAT_PAYABLE', '110.00', '0.00', 'refund VAT'),
      M('CASH', '0.00', '1010.00', 'refund cash out'),
      ...PY_REFUND.slice(3, 5),
      M('SALES_DISCOUNTS', '0.00', '100.00', 'reverse discount'),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it("no discount: discount '0' → no 'reverse discount' line (Python posts none when its slice is 0)", () => {
    const lines = itemRefundLines(refund({ discount: '0', vat: '5.50', cash: '55.50' }), IDS);
    const node = rows(lines);
    expect(node).toEqual([
      M('SALES_REVENUE', '50.00', '0.00', 'refund revenue'),
      M('VAT_PAYABLE', '5.50', '0.00', 'refund VAT'),
      M('CASH', '0.00', '55.50', 'refund cash out'),
      ...PY_REFUND.slice(3, 5),
    ]);
    expect(node.map((r) => r[10])).not.toContain('reverse discount');
    expect(errors(lines)).toEqual([]);
  });

  it("making and stone: the oracle's item-refund (1 of 2 K18, value 300, discount 15, vat 31.35, cash 316.35); Python differs only in VAT 33.00 and cash 318.00", () => {
    const PY: Row[] = [
      M('SALES_REVENUE', '290.00', '0.00', 'refund revenue'),
      M('VAT_PAYABLE', '33.00', '0.00', 'refund VAT'),
      M('MAKING_CHARGE_REVENUE', '10.00', '0.00', 'refund making'),
      M('CASH', '0.00', '318.00', 'refund cash out'),
      DUAL('METAL_INVENTORY', ['180.00', '0.00'], ['4.000', '0.000'], 'K18', 'metal back'),
      DUAL('METAL_COGS', ['0.00', '180.00'], ['0.000', '4.000'], 'K18', 'reverse COGS'),
      M('SALES_DISCOUNTS', '0.00', '15.00', 'reverse discount'),
      M('STONE_INVENTORY', '25.00', '0.00', 'stone back'),
      M('STONE_COGS', '0.00', '25.00', 'reverse stone COGS'),
    ];
    const lines = itemRefundLines(
      refund(
        { value: '300.00', discount: '15.00', vat: '31.35', cash: '316.35', at: '2026-11-20T10:00:00Z' },
        { id: 'I2', karat: 'K18', weightGrams: '4.000', quantity: 2, makingCharge: '10.00', costBasisUsd: '360.00', stoneCostAtSale: '25.00' },
      ),
      IDS,
    );
    const node = rows(lines);
    expect(node).toEqual([PY[0]!, M('VAT_PAYABLE', '31.35', '0.00', 'refund VAT'), PY[2]!, M('CASH', '0.00', '316.35', 'refund cash out'), ...PY.slice(4)]);
    expect(differing(node, PY)).toEqual(['refund VAT', 'refund cash out']);
    expect(errors(lines)).toEqual([]);
  });

  it("R19: the refund leaves through the sale's own cash account: card → CREDIT_CARD_CLEARING C, credit → AR C, mixed → CASH C (Python: always CASH)", () => {
    const cashLine = (paymentMethod: PaymentMethod) => rows(itemRefundLines(refund({ order: { id: 'O1', orderNumber: 'ORD-O1', paymentMethod } }), IDS))[2];
    expect(cashLine('CARD')).toEqual(M('CREDIT_CARD_CLEARING', '0.00', '49.95', 'refund cash out'));
    expect(cashLine('CREDIT')).toEqual(M('AR', '0.00', '49.95', 'refund cash out'));
    expect(cashLine('MIXED')).toEqual(M('CASH', '0.00', '49.95', 'refund cash out'));
    expect(cashLine('CASH')).toEqual(M('CASH', '0.00', '49.95', 'refund cash out'));
  });

  it('cumulative cost slices: a 3-unit line costing 100.00 refunded one at a time → 33.33, 33.34, 33.33 (sum 100.00); 2 then 1 → 66.67, 33.33', () => {
    const slice = (qty: number, seq: number) => {
      const r = rows(itemRefundLines(refund({ qty, seq }, { quantity: 3, costBasisUsd: '100.00' }), IDS));
      const [inv, cogs] = [r[3]!, r[4]!];
      expect(cogs[6]).toBe(inv[5]); // the COGS credit is the same slice
      return inv[5];
    };
    expect([slice(1, 1), slice(1, 2), slice(1, 3)]).toEqual(['33.33', '33.34', '33.33']);
    expect([slice(2, 2), slice(1, 3)]).toEqual(['66.67', '33.33']);
  });

  it('R18: 1 ≤ qty ≤ seq ≤ quantity, whole numbers, else a RangeError', () => {
    const build = (qty: number, seq: number, quantity = 3) => () => itemRefundLines(refund({ qty, seq }, { quantity }), IDS);
    expect(build(0, 1)).toThrow(new RangeError('refund of 0 at seq 1 on a line of 3'));
    expect(build(2, 1)).toThrow(RangeError);
    expect(build(1, 4)).toThrow(new RangeError('refund of 1 at seq 4 on a line of 3'));
    expect(build(1, 1, 0)).toThrow(RangeError);
    expect(build(1.5, 2)).toThrow(RangeError);
    expect(build(1, 2.5)).toThrow(RangeError);
    expect(build(1, 1, 2.5)).toThrow(RangeError);
    expect(build(3, 3)).not.toThrow();
    expect(build(1, 1, 1)).not.toThrow();
  });
});

describe('buyback, melt, adjustment, supplier payment (Python post_buyback, post_melt, post_adjustment, post_supplier_payment)', () => {
  it('buyback: 500 for 10 g K21 → INV D 500.00 10.000, CASH C 500.00 (money and base), CLEARING C 10.000', () => {
    const lines = buybackLines({ karat: 'K21', weightGrams: '10.000', buyPriceUsd: '500' }, IDS);
    expect(rows(lines)).toEqual([
      DUAL('METAL_INVENTORY', ['500.00', '0.00'], ['10.000', '0.000'], 'K21', 'buyback in'),
      M('CASH', '0.00', '500.00', 'buyback cash out'),
      DUAL('METAL_CLEARING', ['0.00', '0.00'], ['0.000', '10.000'], 'K21', 'metal acquired (clearing)'),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it('melt K21 20 g → K24 17 g at 1200: four lines, each karat balanced', () => {
    const melt = { id: 'M1', occurredAt: '2026-06-15T10:00:00Z', fromKarat: 'K21', fromGrams: '20.000', toKarat: 'K24', toGrams: '17.000', costUsd: '1200' } as const;
    const lines = meltLines(melt, IDS);
    expect(rows(lines)).toEqual([
      DUAL('METAL_INVENTORY', ['0.00', '1200.00'], ['0.000', '20.000'], 'K21', 'melt consume'),
      DUAL('METAL_CLEARING', ['0.00', '0.00'], ['20.000', '0.000'], 'K21', 'melt clearing A'),
      DUAL('METAL_INVENTORY', ['1200.00', '0.00'], ['17.000', '0.000'], 'K24', 'melt result'),
      DUAL('METAL_CLEARING', ['0.00', '0.00'], ['0.000', '17.000'], 'K24', 'melt clearing B'),
    ]);
    expect(errors(lines)).toEqual([]);
    // Python's quantize is half-even: 800.005 → 800.00
    expect(rows(meltLines({ ...melt, toKarat: 'K21', toGrams: '9.500', costUsd: '800.005' }, IDS)).map((r) => [r[5], r[6]])).toEqual([
      ['0.00', '800.00'],
      ['0.00', '0.00'],
      ['800.00', '0.00'],
      ['0.00', '0.00'],
    ]);
  });

  it('adjustment K24 1 g at 60 → ADJUSTMENT_EXPENSE D 60.00, INV C 60.00 1.000 K24, CLEARING D 1.000 K24', () => {
    const lines = adjustmentLines({ karat: 'K24', grams: '1.000', costUsd: '60' }, IDS);
    expect(rows(lines)).toEqual([
      M('ADJUSTMENT_EXPENSE', '60.00', '0.00', 'inventory loss'),
      DUAL('METAL_INVENTORY', ['0.00', '60.00'], ['0.000', '1.000'], 'K24', 'metal written off'),
      DUAL('METAL_CLEARING', ['0.00', '0.00'], ['1.000', '0.000'], 'K24', 'metal loss (clearing)'),
    ]);
    expect(errors(lines)).toEqual([]);
  });

  it('supplier cash 2000.000 → AP D 2000.00 / CASH C 2000.00 (10.125 → 10.12 half-even); gold 30 g K21 → METAL_AP D 30.000 / INV C 30.000', () => {
    const pay = (unit: 'CASH' | 'GOLD', amount: string, karat: 'K21' | null = null) => supplierPaymentLines({ id: 'P1', paidAt: '2026-06-15T10:00:00Z', unit, karat, amount }, IDS);
    expect(rows(pay('CASH', '2000.000'))).toEqual([M('AP', '2000.00', '0.00', 'pay AP'), M('CASH', '0.00', '2000.00', 'cash out')]);
    expect(rows(pay('CASH', '10.125'))).toEqual([M('AP', '10.12', '0.00', 'pay AP'), M('CASH', '0.00', '10.12', 'cash out')]);
    const gold = pay('GOLD', '30.000', 'K21');
    expect(rows(gold)).toEqual([
      DUAL('METAL_AP', ['0.00', '0.00'], ['30.000', '0.000'], 'K21', 'pay metal AP'),
      DUAL('METAL_INVENTORY', ['0.00', '0.00'], ['0.000', '30.000'], 'K21', 'metal out'),
    ]);
    expect(errors(gold)).toEqual([]);
  });
});
