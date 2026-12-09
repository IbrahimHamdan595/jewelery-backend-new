import { describe, expect, it } from 'vitest';
import { buybackReceipt, type BuybackReceiptRow } from '../../../src/core/receipt.js';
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
