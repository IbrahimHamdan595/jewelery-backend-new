import { newId } from '../../src/core/ids.js';
import type { Db } from '../../src/db/client.js';
import { arInvoiceLines, arInvoices, arReceiptAllocations, arReceipts, customers } from '../../src/db/schema.js';

const AT = '2026-06-01T00:00:00.000Z';

/** Inserts directly: an active USD customer without a credit limit, created_at fixed. */
export async function addCustomer(db: Db, over: Partial<typeof customers.$inferInsert> = {}) {
  const [row] = await db.insert(customers).values({ id: newId(), name: 'Test Customer', currency: 'USD', isActive: true, createdAt: AT, ...over }).returning();
  if (!row) throw new Error('customer not inserted');
  return row;
}

/** Inserts directly: an OPEN USD invoice of 100.00 (no VAT, rate 1) with one line of the same amount; the customer is `over.customerId` or a new one. */
export async function addArInvoice(db: Db, over: Partial<typeof arInvoices.$inferInsert> = {}) {
  const id = over.id ?? newId();
  const [row] = await db
    .insert(arInvoices)
    .values({
      id, invoiceNo: `AR-${id}`, customerId: over.customerId ?? (await addCustomer(db)).id, invoiceDate: '2026-06-01', currency: 'USD',
      subtotal: '100.00', vatAmount: '0.00', total: '100.00', amountPaid: '0.00', status: 'OPEN', fxRate: '1', createdAt: AT,
      ...over,
    })
    .returning();
  if (!row) throw new Error('invoice not inserted');
  await db.insert(arInvoiceLines).values({ id: newId(), invoiceId: id, description: 'Item', quantity: 1, unitPrice: row.subtotal, lineTotal: row.subtotal });
  return row;
}

/** Inserts directly: a USD receipt of 100.00 into CASH, nothing unapplied, rate 1, with the given allocations. */
export async function addArReceipt(
  db: Db,
  over: Partial<typeof arReceipts.$inferInsert> = {},
  allocations: ReadonlyArray<{ invoiceId: string; amount: string }> = [],
) {
  const id = over.id ?? newId();
  const [row] = await db
    .insert(arReceipts)
    .values({
      id, receiptNo: `RC-${id}`, customerId: over.customerId ?? (await addCustomer(db)).id, receiptDate: '2026-06-01', currency: 'USD',
      amount: '100.00', paymentSystemKey: 'CASH', unappliedAmount: '0.00', fxRate: '1', createdAt: AT,
      ...over,
    })
    .returning();
  if (!row) throw new Error('receipt not inserted');
  for (const a of allocations) await db.insert(arReceiptAllocations).values({ id: newId(), receiptId: id, ...a });
  return row;
}
