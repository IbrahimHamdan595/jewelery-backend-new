import { describe, expect, it } from 'vitest';
import { supplierDriftAlert, unitDriftAlert, type SupplierDrift, type UnitDrift } from '../../../src/core/reconcile.js';

const sd = (over: Partial<SupplierDrift> = {}): SupplierDrift => ({
  supplier_id: 's1', unit: 'GOLD', karat: 'K21', stored: '12.500', computed: '0.000', drift: '12.500', supplier_name: 'Beirut Bullion', ...over,
});
const ud = (over: Partial<UnitDrift> = {}): UnitDrift => ({ kind: 'COIN', id: 'c1', code: 'C-1', name_en: 'Lira', stored: 10, computed: 8, drift: 2, ...over });

describe('supplierDriftAlert', () => {
  it("the gold drift line names the karat once: 'Beirut Bullion (GOLD K21)', never 'KK21'", () => {
    const text = supplierDriftAlert([sd()]);
    expect(text).toBe('⚠️ Supplier-balance drift detected (1 row(s)).\n  • Beirut Bullion (GOLD K21): stored=12.500, expected=0.000, drift=12.500');
    expect(text).not.toContain('KK21');
  });

  it('a CASH line has no karat', () => {
    expect(supplierDriftAlert([sd({ unit: 'CASH', karat: null, supplier_name: 'Acme' })])).toContain('  • Acme (CASH): stored=');
  });

  it('only the first 10 rows, under the count of all', () => {
    const rows = Array.from({ length: 12 }, (_, i) => sd({ supplier_name: `S${i}` }));
    const lines = supplierDriftAlert(rows).split('\n');
    expect(lines[0]).toBe('⚠️ Supplier-balance drift detected (12 row(s)).');
    expect(lines).toHaveLength(11);
    expect(lines[10]).toContain('S9 (');
  });
});

describe('unitDriftAlert', () => {
  it('unit drift prints +2 and -3', () => {
    expect(unitDriftAlert([ud(), ud({ kind: 'OUNCE', code: 'B-1', name_en: 'Bar', stored: 5, computed: 8, drift: -3 })])).toBe(
      '⚠️ Coin/ounce stock drift detected (2 row(s)).\n  • COIN C-1 (Lira): stored=10, expected=8, drift=+2\n  • OUNCE B-1 (Bar): stored=5, expected=8, drift=-3',
    );
  });

  it('only the first 10 rows, under the count of all', () => {
    const lines = unitDriftAlert(Array.from({ length: 11 }, (_, i) => ud({ code: `C${i}` }))).split('\n');
    expect(lines[0]).toContain('(11 row(s))');
    expect(lines).toHaveLength(11);
  });
});
