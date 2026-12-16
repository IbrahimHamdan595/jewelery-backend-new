import { describe, expect, it } from 'vitest';
import { purchaseListOut, type PurchaseListRow } from '../../../src/routes/suppliers/schemas.js';

describe('purchaseListOut', () => {
  const purchase = { id: 'P1', supplierId: 'S1', occurredAt: null, paymentMode: 'CASH', totalCashDue: '1.00', totalGramsDueByKarat: {}, notes: null } as unknown as PurchaseListRow['purchase'];

  it("no supplier name (unreachable with the FK) → '—', as Python; a name is kept", () => {
    expect(purchaseListOut({ purchase, supplierName: null, itemCount: 0 }).supplier_name).toBe('—');
    expect(purchaseListOut({ purchase, supplierName: 'Acme', itemCount: 0 }).supplier_name).toBe('Acme');
  });
});
