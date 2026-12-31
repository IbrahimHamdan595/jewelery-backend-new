import { describe, expect, it } from 'vitest';
import { buybackReceipt, kindTitle, saleReceipt, supplierReceipt, type BuybackReceiptRow, type SupplierReceiptRow } from '../../../src/core/receipt.js';
import type { LoadedOrder } from '../../../src/core/orders.js';
import type { SettingsRow } from '../../../src/core/settings.js';

const s = {
  storeName: 'Shop', storeNameAr: 'متجر', logoUrl: null, address: '1 Main St', phone: '01 234', vatNumber: 'V1', receiptFooter: 'Thanks',
} as SettingsRow;
const row = (over: Partial<BuybackReceiptRow> = {}): BuybackReceiptRow =>
  ({
    id: 'bb1', occurredAt: '2026-02-03 10:00:00+00', sellerName: 'Sam', sellerPhone: '555', cashierId: 'c1', kind: 'PURE_GOLD', karat: 'K21',
    weightGrams: '10.000', quantity: null, buyPriceUsd: '1200.00', notes: 'n', description: null, cashierName: 'Cora', ...over,
  }) as BuybackReceiptRow;

// port of test_buyback_receipt_shape (the unit_price differs: Python prints 28 digits, see the registered planned difference)
describe('buybackReceipt', () => {
  it('shape: reference, party seller with phone, one line, totals, VAT fields null', () => {
    expect(buybackReceipt(row(), s)).toEqual({
      type: 'BUYBACK', reference: 'bb1', issued_at: '2026-02-03T10:00:00Z',
      store: { name: 'Shop', name_ar: 'متجر', logo_url: null, address: '1 Main St', phone: '01 234', vat_number: 'V1', footer: 'Thanks' },
      cashier_name: 'Cora', party: { role: 'seller', name: 'Sam', phone: '555' },
      lines: [{
        description: 'Pure Gold', description_ar: null, code: null, karat: '21K', weight_grams: '10.000', quantity: '1', unit_price: '1200.00',
        stone_value: null, line_total: '1200.00',
      }],
      totals: {
        subtotal: '1200.00', discount_percent: null, discount_amount: null, vat_percent: null, vat_amount: null, total_usd: '1200.00',
        total_lbp: null, lbp_exchange_rate: null,
      },
      payment_method: null, notes: 'n',
    });
  });

  it("description falls back to 'Pure Gold' / 'Used Product'; a name wins; '' falls back too", () => {
    const d = (over: Partial<BuybackReceiptRow>) => buybackReceipt(row(over), s).lines[0]?.description;
    expect([d({}), d({ kind: 'USED_PRODUCT' }), d({ kind: 'COIN', description: 'Lira' }), d({ description: '' })]).toEqual([
      'Pure Gold', 'Used Product', 'Lira', 'Pure Gold',
    ]);
  });

  it("karat 'K21' prints '21K'; no karat prints null", () => {
    const k = (karat: BuybackReceiptRow['karat']) => buybackReceipt(row({ karat }), s).lines[0]?.karat;
    expect([k('K21'), k('K24'), k(null)]).toEqual(['21K', '24K', null]);
  });

  // Python (venv): 100.00/3 = 33.33333333333333333333333333, 90.00/3 = 30.00, 1200.00/1 = 1200.00
  it("unit_price: 100.00 over 3 → '33.33'; 90.00 over 3 → '30.00'; no quantity → '1' and the full price; 0 → the price", () => {
    const u = (quantity: number | null, buyPriceUsd: string) => {
      const l = buybackReceipt(row({ quantity, buyPriceUsd }), s).lines[0];
      return [l?.quantity, l?.unit_price, l?.line_total];
    };
    expect([u(3, '100.00'), u(3, '90.00'), u(null, '100.00'), u(0, '100.00')]).toEqual([
      ['3', '33.33', '100.00'], ['3', '30.00', '90.00'], ['1', '100.00', '100.00'], ['0', '100.00', '100.00'],
    ]);
  });

  it('address and phone null → empty strings', () => {
    expect(buybackReceipt(row(), { ...s, address: null, phone: null } as unknown as SettingsRow).store).toMatchObject({ address: '', phone: '' });
  });
});

const line = (over: Record<string, unknown> = {}) => ({
  id: 'i1', quantity: 1, productCode: 'FN-RING', productName: 'Diamond Ring', productNameAr: 'خاتم ألماس', karat: 'K18', weightGrams: '5.000', finalPrice: '1500.00',
  stoneValueAtSale: '300.00', refundedQty: 0, ...over,
});
const order = (over: Record<string, unknown> = {}, items: unknown[] = [line()]) =>
  ({
    orderNumber: 'ORD-1', status: 'COMPLETED', paymentMethod: 'CARD', customerName: 'Jane', createdAt: '2026-06-01 09:00:00+00',
    cashier: { id: 'u1', name: 'Cora', email: 'c@x.test' }, subtotal: '1500.00', discountPercent: '0.00', discountAmount: '0.00',
    vatPercent: '11.00', vatAmount: '165.00', totalUsd: '1665.00', totalLbp: '149017500.00', lbpExchangeRate: '89500.00', items, ...over,
  }) as unknown as LoadedOrder;

// port of the sale half of test_receipt_builders and test_sale_receipt_stone_value_propagated
describe('saleReceipt', () => {
  it('shape: keys in order, customer party, status and refunded_qty last, discount fields null', () => {
    const r = saleReceipt(order(), s);
    expect(Object.keys(r)).toEqual(['type', 'reference', 'issued_at', 'store', 'cashier_name', 'party', 'lines', 'totals', 'payment_method', 'notes', 'status']);
    expect(Object.keys(r.lines[0] ?? {}).at(-1)).toBe('refunded_qty');
    expect(r).toEqual({
      type: 'SALE', reference: 'ORD-1', issued_at: '2026-06-01T09:00:00Z',
      store: { name: 'Shop', name_ar: 'متجر', logo_url: null, address: '1 Main St', phone: '01 234', vat_number: 'V1', footer: 'Thanks' },
      cashier_name: 'Cora', party: { role: 'customer', name: 'Jane', phone: null },
      lines: [{
        description: 'Diamond Ring', description_ar: 'خاتم ألماس', code: 'FN-RING', karat: '18K', weight_grams: '5.000', quantity: '1', unit_price: '1500.00',
        stone_value: '300.00', line_total: '1500.00', refunded_qty: 0,
      }],
      totals: {
        subtotal: '1500.00', discount_percent: null, discount_amount: null, vat_percent: '11.00', vat_amount: '165.00', total_usd: '1665.00',
        total_lbp: '149017500.00', lbp_exchange_rate: '89500.00',
      },
      payment_method: 'CARD', notes: null, status: 'COMPLETED',
    });
  });

  it('a line with no stone value prints stone_value null; no customer prints a null name', () => {
    const r = saleReceipt(order({ customerName: null }, [line({ stoneValueAtSale: null })]), s);
    expect([r.lines[0]?.stone_value, r.party.name]).toEqual([null, null]);
  });

  it('a discount prints its percent and amount; none prints null', () => {
    const d = saleReceipt(order({ discountPercent: '10.00', discountAmount: '100.00' }), s).totals;
    expect([d.discount_percent, d.discount_amount]).toEqual(['10.00', '100.00']);
  });

  it("unit_price: 100.00 over 3 → '33.33'; quantity 0 → the price itself", () => {
    const u = (quantity: number) => saleReceipt(order({}, [line({ quantity, finalPrice: '100.00' })]), s).lines[0];
    expect([u(3)?.unit_price, u(3)?.quantity, u(0)?.unit_price, u(0)?.quantity]).toEqual(['33.33', '3', '100.00', '0']);
  });

  it('status and refunded_qty come from the order and the line', () => {
    const r = saleReceipt(order({ status: 'PARTIALLY_REFUNDED' }, [line({ quantity: 3, refundedQty: 2 }), line({ id: 'i2' })]), s);
    expect([r.status, r.lines.map((l) => l.refunded_qty)]).toEqual(['PARTIALLY_REFUNDED', [2, 0]]);
    expect(['REFUNDED', 'VOIDED'].map((status) => saleReceipt(order({ status }), s).status)).toEqual(['REFUNDED', 'VOIDED']);
  });
});

const purchase = (items: Array<Partial<SupplierReceiptRow['items'][number]>>): SupplierReceiptRow =>
  ({
    purchase: { id: 'p1', occurredAt: '2026-02-03 10:00:00+00', paymentMode: 'MIXED', notes: 'n' },
    supplierName: 'Acme Gold', cashierName: 'Cora',
    items: items.map((i, n) => ({ id: `i${n}`, itemKind: 'PRODUCT', quantity: null, weightGrams: null, karat: null, unitCostUsd: '0.00', description: null, ...i })),
  }) as SupplierReceiptRow;

// port of test_supplier_purchase_receipt_shape
describe('supplierReceipt', () => {
  it("a 3000.00 piece and 5 coins at 600.00 → lines 3000.00 and 3000.00, subtotal = total_usd 6000.00, party supplier, payment_method MIXED", () => {
    const r = supplierReceipt(
      purchase([
        { itemKind: 'PRODUCT', description: 'Ring', unitCostUsd: '3000.00', weightGrams: '5.000', karat: 'K21' },
        { itemKind: 'COIN', description: 'Lira', quantity: 5, unitCostUsd: '600.00' },
      ]),
      s,
    );
    expect(r).toEqual({
      type: 'SUPPLIER_PURCHASE', reference: 'p1', issued_at: '2026-02-03T10:00:00Z',
      store: { name: 'Shop', name_ar: 'متجر', logo_url: null, address: '1 Main St', phone: '01 234', vat_number: 'V1', footer: 'Thanks' },
      cashier_name: 'Cora', party: { role: 'supplier', name: 'Acme Gold', phone: null },
      lines: [
        { description: 'Ring', description_ar: null, code: null, karat: '21K', weight_grams: '5.000', quantity: '1', unit_price: '3000.00', stone_value: null, line_total: '3000.00' },
        { description: 'Lira', description_ar: null, code: null, karat: null, weight_grams: null, quantity: '5', unit_price: '600.00', stone_value: null, line_total: '3000.00' },
      ],
      totals: {
        subtotal: '6000.00', discount_percent: null, discount_amount: null, vat_percent: null, vat_amount: null, total_usd: '6000.00',
        total_lbp: null, lbp_exchange_rate: null,
      },
      payment_method: 'MIXED', notes: 'n',
    });
  });

  it("no items → subtotal '0'", () => {
    const t = supplierReceipt(purchase([]), s).totals;
    expect([t.subtotal, t.total_usd]).toEqual(['0', '0']);
  });

  it("a pure-gold line reads 'Pure Gold', karat '21K'", () => {
    const l = supplierReceipt(purchase([{ itemKind: 'PURE_GOLD', karat: 'K21', weightGrams: '10.000', unitCostUsd: '70.50' }]), s).lines[0];
    expect([l?.description, l?.karat, l?.line_total]).toEqual(['Pure Gold', '21K', '70.50']);
  });

  it('kindTitle title-cases a kind with underscores', () => {
    expect(kindTitle('USED_PRODUCT')).toBe('Used Product');
  });
});
