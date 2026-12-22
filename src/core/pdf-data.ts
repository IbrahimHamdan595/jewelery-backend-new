import { asc, eq, sql } from 'drizzle-orm';
import { readSnapshot, type Db, type DbOrTx } from '../db/client.js';
import { arInvoiceLines, arInvoices, customers, vendorBillLines, vendorBills } from '../db/schema.js';
import type { BillPdfData, InvoicePdfData } from './pdf-documents.js';

export async function customerName(q: DbOrTx, id: string): Promise<string | null> {
  const [c] = await q.select({ name: customers.name }).from(customers).where(eq(customers.id, id));
  return c?.name ?? null;
}

/** The invoice with its customer's name (the id when the customer is missing) and its lines, in one snapshot. */
export function invoicePdfData(db: Db, id: string): Promise<InvoicePdfData | undefined> {
  return readSnapshot(db, async (tx) => {
    const [i] = await tx
      .select({ inv: arInvoices, name: customers.name })
      .from(arInvoices)
      .leftJoin(customers, eq(customers.id, arInvoices.customerId))
      .where(eq(arInvoices.id, id));
    if (!i) return undefined;
    // shortcut: lines are never updated, so ctid is insertion order; add a line number if they ever are
    const lines = await tx.select().from(arInvoiceLines).where(eq(arInvoiceLines.invoiceId, id)).orderBy(asc(sql`ctid`));
    const { inv } = i;
    return {
      invoiceNo: inv.invoiceNo, invoiceDate: inv.invoiceDate, currency: inv.currency, status: inv.status, customerName: i.name ?? inv.customerId,
      subtotal: inv.subtotal, vatAmount: inv.vatAmount, total: inv.total, amountPaid: inv.amountPaid,
      lines: lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, lineTotal: l.lineTotal })),
    };
  });
}

/** The bill with its lines, in one snapshot. */
export function billPdfData(db: Db, id: string): Promise<BillPdfData | undefined> {
  return readSnapshot(db, async (tx) => {
    const [b] = await tx.select().from(vendorBills).where(eq(vendorBills.id, id));
    if (!b) return undefined;
    // shortcut: lines are never updated, so ctid is insertion order; add a line number if they ever are
    const lines = await tx.select().from(vendorBillLines).where(eq(vendorBillLines.billId, id)).orderBy(asc(sql`ctid`));
    return {
      billNo: b.billNo, vendorName: b.vendorName, billDate: b.billDate, currency: b.currency, status: b.status,
      subtotal: b.subtotal, vatAmount: b.vatAmount, total: b.total, amountPaid: b.amountPaid,
      lines: lines.map((l) => ({ description: l.description, amount: l.amount })),
    };
  });
}
