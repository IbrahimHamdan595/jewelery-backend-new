import { and, asc, desc, eq, ilike, inArray, like, ne, or, sql, type SQL } from 'drizzle-orm';
import { readSnapshot, type Db, type DbOrTx, type Tx } from '../db/client.js';
import { arInvoiceLines, arInvoices, arReceiptAllocations, arReceipts, customers, glAccounts } from '../db/schema.js';
import { applyPayment, checkAllocations, fifoAllocate, type OpenDoc, type Pick as Alloc } from './allocations.js';
import { phoneKey } from './customers.js';
import { escapeLike } from './fields.js';
import { beirutDate } from './daterange.js';
import { nextDocNo } from './gl.js';
import { assertTender, type TenderKey } from './gl-fx.js';
import { COLUMN_MAX, postArInvoice, postArReceipt } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { Dec, fixedHalfEven } from './money.js';
import { agingBucket, bucketsOut, daysBetween, emptyBuckets, runningStatement, type AgingBucket } from './subledger.js';
import { getSettings } from './settings.js';

export type CustomerRow = typeof customers.$inferSelect;
export type CustomerIn = { name: string; phone: string | null; email: string | null; notes: string | null; currency: string; credit_limit: string | null };

export async function createCustomer(q: DbOrTx, b: CustomerIn): Promise<CustomerRow> {
  const [row] = await q
    .insert(customers)
    .values({ id: newId(), name: b.name, phone: b.phone, phoneKey: phoneKey(b.phone), email: b.email, notes: b.notes, currency: b.currency, creditLimit: b.credit_limit, isActive: true })
    .returning();
  if (!row) throw new Error('customer not inserted');
  return row;
}

/**
 * Each customer's open balance in USD at 2 places; a customer with nothing open is absent. One statement: open invoices'
 * total - amount_paid (always / fx_rate, as Python) and receipts' unapplied amount (negative; USD as is, else / fx_rate),
 * summed per (customer, currency, rate). Each customer's total is rounded once, half-even (R1). A zero rate divides as 1 (R14).
 */
export async function openBalances(q: DbOrTx, customerId?: string): Promise<Map<string, string>> {
  const only = (col: string) => (customerId === undefined ? sql`` : sql` AND ${sql.raw(col)} = ${customerId}`);
  const { rows } = await q.execute<{ customer_id: string; as_is: boolean; fx_rate: string; amt: string }>(sql`
    SELECT customer_id, as_is, fx_rate, sum(amt) AS amt FROM (
      SELECT customer_id, false AS as_is, COALESCE(NULLIF(fx_rate, 0), 1) AS fx_rate, total - amount_paid AS amt
        FROM ar_invoices WHERE status IN ('OPEN', 'PARTIAL')${only('customer_id')}
      UNION ALL
      SELECT customer_id, currency = 'USD' AS as_is, COALESCE(NULLIF(fx_rate, 0), 1) AS fx_rate, -unapplied_amount AS amt
        FROM ar_receipts WHERE unapplied_amount <> 0${only('customer_id')}
    ) d GROUP BY customer_id, as_is, fx_rate`);
  const sums = new Map<string, Dec>();
  for (const r of rows) {
    const usd = r.as_is ? new Dec(r.amt) : new Dec(r.amt).div(r.fx_rate);
    sums.set(r.customer_id, (sums.get(r.customer_id) ?? new Dec(0)).plus(usd));
  }
  return new Map([...sums].map(([id, v]) => [id, fixedHalfEven(v, 2)]));
}

type ListedCustomer = CustomerRow & { openBalance: string };

/** `search` matches the name anywhere, or the start of the phone's digits. */
function customerWhere(search = '') {
  const term = search.trim();
  const digits = phoneKey(term);
  return term ? or(ilike(customers.name, `%${escapeLike(term)}%`), digits ? like(customers.phoneKey, `${digits}%`) : undefined) : undefined;
}

async function customerRows(tx: Tx, where: SQL | undefined, limit: number, offset = 0): Promise<ListedCustomer[]> {
  // whoever owes (or is owed) comes first, so the capped list never hides a balance behind 200 names
  const owes = sql`(EXISTS (SELECT 1 FROM ar_invoices i WHERE i.customer_id = ${customers.id} AND i.status IN ('OPEN', 'PARTIAL'))
    OR EXISTS (SELECT 1 FROM ar_receipts r WHERE r.customer_id = ${customers.id} AND r.unapplied_amount <> 0))`;
  const rows = await tx.select().from(customers).where(where).orderBy(desc(owes), customers.name, customers.id).limit(limit).offset(offset);
  const balances = await openBalances(tx);
  return rows.map((c) => ({ ...c, openBalance: balances.get(c.id) ?? '0.00' }));
}

/** By name, at most `limit`. */
export async function listCustomers(db: Db, q: { search?: string; limit?: number } = {}): Promise<ListedCustomer[]> {
  return readSnapshot(db, (tx) => customerRows(tx, customerWhere(q.search), q.limit ?? 200));
}

/** One page of the same list, and how many customers match in all. */
export async function customerPage(db: Db, q: { search: string; limit: number; offset: number }): Promise<{ rows: ListedCustomer[]; total: number }> {
  const where = customerWhere(q.search);
  return readSnapshot(db, async (tx) => ({ total: await tx.$count(customers, where), rows: await customerRows(tx, where, q.limit, q.offset) }));
}

/** NO KEY UPDATE: invoices, receipts and orders reference the customer by FK, and their KEY SHARE must not wait on us. */
async function lockCustomer(tx: Tx, id: string): Promise<CustomerRow> {
  const [c] = await tx.select().from(customers).where(eq(customers.id, id)).for('no key update');
  if (!c) throw new HttpError(404, 'Customer not found');
  return c;
}

/** Python's check_credit_limit: balance + additional above the limit → 422. No limit passes. */
export function assertCreditLimit(c: Pick<CustomerRow, 'name' | 'creditLimit'>, balance: string, additional: string): void {
  if (c.creditLimit === null) return;
  if (new Dec(balance).plus(additional).gt(c.creditLimit)) {
    throw new HttpError(422, `Credit limit exceeded for ${c.name}: balance ${balance} + ${fixedHalfEven(additional, 2)} > limit ${c.creditLimit}`);
  }
}

/** Locks the customer, then checks the limit under that lock; Phase 10's credit sales call this. */
export async function lockCreditCustomer(tx: Tx, customerId: string, additionalUsd: string): Promise<CustomerRow> {
  const c = await lockCustomer(tx, customerId);
  await checkCredit(tx, c, additionalUsd);
  return c;
}

async function checkCredit(tx: Tx, c: CustomerRow, additionalUsd: string): Promise<void> {
  if (c.creditLimit !== null) assertCreditLimit(c, (await openBalances(tx, c.id)).get(c.id) ?? '0.00', additionalUsd);
}

export type InvoiceIn = {
  customer_id: string;
  invoice_date: string;
  due_date: string | null;
  vat_percent: string;
  memo: string;
  fx_rate: string | null;
  lines: Array<{ description: string; quantity: number; unit_price: string }>;
};
export type ArInvoiceRow = typeof arInvoices.$inferSelect;

/** Global Constraints' rounding, half-even: exact line totals and subtotal; vat and each base amount rounded once. */
export function invoiceAmounts(lines: readonly { quantity: number; unitPrice: string }[], vatPercent: string, rate: string) {
  const exact = lines.map((l) => new Dec(l.unitPrice).times(l.quantity));
  const subtotal = exact.reduce((a, b) => a.plus(b), new Dec(0));
  const vat = new Dec(fixedHalfEven(subtotal.times(vatPercent).div(100), 2));
  const baseSubtotal = new Dec(fixedHalfEven(subtotal.div(rate), 2));
  const baseVat = new Dec(fixedHalfEven(vat.div(rate), 2));
  const f = (d: Dec) => d.toFixed(2);
  return {
    lineTotals: exact.map(f), subtotal: f(subtotal), vat: f(vat), total: f(subtotal.plus(vat)),
    baseSubtotal: f(baseSubtotal), baseVat: f(baseVat), baseTotal: f(baseSubtotal.plus(baseVat)),
  };
}

function assertInvoiceFits(a: ReturnType<typeof invoiceAmounts>): void {
  const fields = [...a.lineTotals.map((v) => ['line_total', v] as const), ['total', a.total], ['base_total', a.baseTotal]] as const;
  for (const [field, v] of fields) {
    if (new Dec(v).gt(COLUMN_MAX)) throw new HttpError(422, `Invoice is too large: ${field} ${v} is above ${COLUMN_MAX}.`);
  }
}

/** The customer's own currency; the rate is the body's, else the settings' LBP rate, else 1. USD allows only 1 (R7). */
async function invoiceRate(tx: Tx, c: CustomerRow, given: string | null): Promise<string> {
  if (c.currency === 'USD') {
    if (given !== null && !new Dec(given).eq(1)) throw new HttpError(422, 'fx_rate must be 1 for a USD invoice.');
    return '1.000000';
  }
  return fixedHalfEven(given ?? (await getSettings(tx))?.lbpExchangeRate ?? '1', 6);
}

/** Customer lock first (G4): the credit-limit check and the numbering run under it, so two invoices cannot both pass the limit. */
export async function createStandaloneInvoice(tx: Tx, b: InvoiceIn, actorId: string): Promise<ArInvoiceRow> {
  const c = await lockCustomer(tx, b.customer_id);
  const rate = await invoiceRate(tx, c, b.fx_rate);
  const a = invoiceAmounts(b.lines.map((l) => ({ quantity: l.quantity, unitPrice: l.unit_price })), b.vat_percent, rate);
  assertInvoiceFits(a);
  await checkCredit(tx, c, a.baseTotal);
  const id = newId();
  const posted = await postArInvoice(
    tx,
    { id, invoiceDate: b.invoice_date, memo: b.memo, currency: c.currency, fxRate: rate, subtotal: a.subtotal, vatAmount: a.vat, total: a.total, baseSubtotal: a.baseSubtotal, baseVat: a.baseVat, baseTotal: a.baseTotal },
    actorId,
  );
  const invoiceNo = await nextDocNo(tx, 'AR', b.invoice_date);
  const [row] = await tx
    .insert(arInvoices)
    .values({
      id, invoiceNo, customerId: c.id, invoiceDate: b.invoice_date, dueDate: b.due_date, currency: c.currency, fxRate: rate,
      subtotal: a.subtotal, vatAmount: a.vat, total: a.total, amountPaid: '0.00', status: 'OPEN', glEntryId: posted?.entry.id ?? null, memo: b.memo,
    })
    .returning();
  if (!row) throw new Error('invoice not inserted');
  const lines = b.lines.map((l, i) => ({ id: newId(), invoiceId: id, description: l.description, quantity: l.quantity, unitPrice: l.unit_price, lineTotal: a.lineTotals[i]! }));
  // Postgres takes at most 65,535 parameters per statement (6 per line)
  for (let i = 0; i < lines.length; i += 1000) await tx.insert(arInvoiceLines).values(lines.slice(i, i + 1000));
  return row;
}

export type SaleInvoiceIn = {
  order: { id: string; orderNumber: string; createdAt: string; customerId: string; subtotal: string; vatAmount: string; totalUsd: string };
  items: { productName: string; quantity: number; finalPrice: string }[];
  glEntryId: string | null;
};

/** Phase 10's credit checkout, after postSale (ar_invoices has no creator column, so the actor is unused): the customer is already locked (lockCreditCustomer). Posts nothing: postSale's CREDIT line debits AR. */
export async function createSaleInvoice(tx: Tx, s: SaleInvoiceIn, actorId: string): Promise<ArInvoiceRow> {
  void actorId;
  const o = s.order;
  const day = beirutDate(o.createdAt); // G9
  const id = newId();
  const invoiceNo = await nextDocNo(tx, 'AR', day);
  const [row] = await tx
    .insert(arInvoices)
    .values({
      id, invoiceNo, customerId: o.customerId, orderId: o.id, invoiceDate: day, currency: 'USD', fxRate: '1.000000',
      subtotal: o.subtotal, vatAmount: o.vatAmount, total: o.totalUsd, amountPaid: '0.00', status: 'OPEN', glEntryId: s.glEntryId,
      memo: `Credit sale ${o.orderNumber}`,
    })
    .returning();
  if (!row) throw new Error('invoice not inserted');
  await tx.insert(arInvoiceLines).values(
    s.items.map((i) => ({ id: newId(), invoiceId: id, description: i.productName, quantity: i.quantity, unitPrice: i.quantity ? fixedHalfEven(new Dec(i.finalPrice).div(i.quantity), 2) : i.finalPrice, lineTotal: i.finalPrice })),
  );
  return row;
}

export type SaleInvoiceLock = { id: string; invoiceNo: string; status: 'OPEN' | 'PARTIAL' | 'PAID' | 'VOID'; amountPaid: string; paymentApplied: boolean };

/** The void's lock on the order's invoice, FOR NO KEY UPDATE (allocations and lines point at it); undefined for a cash order. */
export async function lockSaleInvoice(tx: Tx, orderId: string): Promise<SaleInvoiceLock | undefined> {
  const [r] = await tx.select().from(arInvoices).where(eq(arInvoices.orderId, orderId)).for('no key update');
  return r && { id: r.id, invoiceNo: r.invoiceNo, status: r.status, amountPaid: r.amountPaid, paymentApplied: new Dec(r.amountPaid).gt(0) };
}

/** Posts nothing (postSaleVoid reverses the sale). Zero rows is a caller bug: it must lock and check paymentApplied first. */
export async function voidSaleInvoice(tx: Tx, invoiceId: string): Promise<void> {
  const rows = await tx.update(arInvoices).set({ status: 'VOID' }).where(and(eq(arInvoices.id, invoiceId), eq(arInvoices.amountPaid, '0.00'), ne(arInvoices.status, 'VOID'))).returning({ id: arInvoices.id });
  if (rows.length === 0) throw new Error(`invoice ${invoiceId} cannot be voided: missing, paid or already void`);
}

// shortcut: the newest `limit` (default 200) with no page links; add paging if one customer ever holds more
export function listInvoices(db: Db, customerId: string | null, limit = 200): Promise<ArInvoiceRow[]> {
  return db
    .select()
    .from(arInvoices)
    .where(customerId === null ? undefined : eq(arInvoices.customerId, customerId))
    .orderBy(desc(arInvoices.invoiceDate), desc(arInvoices.invoiceNo))
    .limit(limit);
}

export type ReceiptIn = {
  customer_id: string;
  receipt_date: string;
  amount: string;
  payment_system_key: string;
  memo: string;
  allocations: Array<{ invoice_id: string; amount: string }> | null;
  currency: string;
  fx_rate: string | null;
};
export type ArReceiptRow = typeof arReceipts.$inferSelect;

const asDoc = (i: ArInvoiceRow): OpenDoc => ({ id: i.id, number: i.invoiceNo, currency: i.currency, total: i.total, amountPaid: i.amountPaid, status: i.status });

/** Python's rate (the given one, else the settings' LBP rate for a non-USD tender), widened by R13: also when the receipt itself is not USD. */
function receiptRate(b: ReceiptIn, tenderCurrency: string, lbpRate: string | null | undefined): string {
  const bothUsd = b.currency === 'USD' && tenderCurrency === 'USD';
  if (bothUsd && b.fx_rate !== null && !new Dec(b.fx_rate).eq(1)) {
    throw new HttpError(422, 'fx_rate must be 1 when the receipt and the cash account are both in USD.');
  }
  return fixedHalfEven(b.fx_rate ?? (bothUsd ? '1' : (lbpRate ?? '1')), 6);
}

/** Locks the invoices the payment may touch (the customer's lock is held), and returns the picks. */
async function pickInvoices(tx: Tx, b: ReceiptIn, autoPost: boolean, tender: string): Promise<{ picks: Alloc[]; remaining: string; locked: Map<string, ArInvoiceRow> }> {
  const given = b.allocations ?? [];
  const picked = given.length > 0;
  const where = picked
    ? and(inArray(arInvoices.id, given.map((a) => a.invoice_id)), eq(arInvoices.customerId, b.customer_id))
    : and(eq(arInvoices.customerId, b.customer_id), eq(arInvoices.currency, b.currency), inArray(arInvoices.status, ['OPEN', 'PARTIAL']));
  const order = picked ? [asc(arInvoices.id)] : [asc(arInvoices.invoiceDate), asc(arInvoices.invoiceNo)];
  const rows = await tx.select().from(arInvoices).where(where).orderBy(...order).for('no key update');
  const locked = new Map(rows.map((r) => [r.id, r]));
  if (!picked) return { ...fifoAllocate(rows.map(asDoc), b.amount), locked };
  const picks = given.map((a) => ({ docId: a.invoice_id, amount: a.amount }));
  checkAllocations(picks, new Map(rows.map((r) => [r.id, asDoc(r)])), { amount: b.amount, currency: b.currency }, 'invoice', autoPost ? () => assertTender(b.currency, tender) : undefined);
  return { picks, remaining: fixedHalfEven(new Dec(b.amount).minus(picks.reduce((s, p) => s.plus(p.amount), new Dec(0))), 2), locked };
}

/** Customer lock first (G4), then the invoices, then the posting and the RC number: the global lock order. */
export async function createReceipt(tx: Tx, b: ReceiptIn, actorId: string): Promise<ArReceiptRow> {
  const c = await lockCustomer(tx, b.customer_id);
  const [cash] = await tx.select({ currency: glAccounts.currency }).from(glAccounts).where(eq(glAccounts.systemKey, b.payment_system_key));
  if (!cash) throw new HttpError(422, `GL account ${b.payment_system_key} not seeded`);
  const tender = cash.currency ?? 'USD';
  const settings = await getSettings(tx);
  const rate = receiptRate(b, tender, settings?.lbpExchangeRate);
  const { picks, remaining, locked } = await pickInvoices(tx, b, settings?.accountingAutoPostEnabled === true, tender);
  for (const p of picks) {
    const inv = locked.get(p.docId)!;
    await tx.update(arInvoices).set(applyPayment(asDoc(inv), p.amount)).where(eq(arInvoices.id, inv.id));
  }
  const id = newId();
  const posted = await postArReceipt(
    tx,
    {
      id, receiptDate: b.receipt_date, memo: b.memo, currency: b.currency, fxRate: rate, cashKey: b.payment_system_key as TenderKey, tenderCurrency: tender, unapplied: remaining,
      applied: picks.map((p) => ({ currency: locked.get(p.docId)!.currency, fxRate: locked.get(p.docId)!.fxRate, amount: p.amount })),
    },
    actorId,
  );
  const receiptNo = await nextDocNo(tx, 'RC', b.receipt_date);
  const [row] = await tx
    .insert(arReceipts)
    .values({
      id, receiptNo, customerId: c.id, receiptDate: b.receipt_date, currency: b.currency, fxRate: rate, amount: b.amount,
      paymentSystemKey: b.payment_system_key, unappliedAmount: remaining, glEntryId: posted?.entry.id ?? null, memo: b.memo,
    })
    .returning();
  if (!row) throw new Error('receipt not inserted');
  // shortcut: one insert; allocations need 16,384 distinct open invoices of one customer to pass the parameter limit, chunk then
  if (picks.length) await tx.insert(arReceiptAllocations).values(picks.map((p) => ({ id: newId(), receiptId: id, invoiceId: p.docId, amount: p.amount })));
  return row;
}

export type AgingOut = { as_of: string; totals: Record<AgingBucket, string>; by_customer: Record<string, Record<AgingBucket, string>>; grand_total: string };

/**
 * Aging as of a date (S8), in USD: invoices dated on or before it, owed = total less allocations of receipts dated on or before it.
 * A credit sale voided after `as_of` still counts (R8). Each invoice is divided by its own rate (R14), summed unrounded, rounded half-even per bucket.
 */
export async function arAging(q: DbOrTx, asOf: string, customerId?: string): Promise<AgingOut> {
  const { rows } = await q.execute<{ customer_id: string; invoice_date: string; fx_rate: string; owed: string }>(sql`
    SELECT i.customer_id, i.invoice_date::text AS invoice_date, COALESCE(NULLIF(i.fx_rate, 0), 1) AS fx_rate,
           i.total - COALESCE(p.paid, 0) AS owed
      FROM ar_invoices i
      LEFT JOIN orders o ON o.id = i.order_id
      LEFT JOIN (SELECT a.invoice_id, sum(a.amount) AS paid FROM ar_receipt_allocations a JOIN ar_receipts r ON r.id = a.receipt_id
                  WHERE r.receipt_date <= ${asOf}::date GROUP BY a.invoice_id) p ON p.invoice_id = i.id
     WHERE i.invoice_date <= ${asOf}::date
       AND i.total - COALESCE(p.paid, 0) > 0
       AND (i.status <> 'VOID' OR (o.voided_at AT TIME ZONE 'Asia/Beirut')::date > ${asOf}::date)${customerId === undefined ? sql`` : sql` AND i.customer_id = ${customerId}`}`);
  const totals = emptyBuckets();
  const per = new Map<string, ReturnType<typeof emptyBuckets>>();
  let grand = new Dec(0);
  for (const r of rows) {
    const usd = new Dec(r.owed).div(r.fx_rate);
    const bucket = agingBucket(daysBetween(r.invoice_date, asOf));
    const mine = per.get(r.customer_id) ?? emptyBuckets();
    per.set(r.customer_id, mine);
    totals[bucket] = totals[bucket].plus(usd);
    mine[bucket] = mine[bucket].plus(usd);
    grand = grand.plus(usd);
  }
  return { as_of: asOf, totals: bucketsOut(totals), by_customer: Object.fromEntries([...per].map(([id, b]) => [id, bucketsOut(b)])), grand_total: fixedHalfEven(grand, 2) };
}

export type StatementOut = {
  customer_id: string; from: string; until: string; currency: string; opening_balance: string;
  events: Array<{ date: string; kind: 'invoice' | 'receipt'; ref: string; debit: string; credit: string; balance: string }>;
  closing_balance: string;
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Statement in one currency (S3): four queries in one snapshot (R17), the opening balance carrying everything dated before `from`.
 * shortcut: no index on ar_receipt_allocations.invoice_id / ar_receipts.customer_id; add them in a migration if AR passes ~100k rows
 */
export function customerStatement(db: Db, customerId: string, from: string, until: string, currency: string | null): Promise<StatementOut> {
  return readSnapshot(db, async (tx) => {
    const [c] = await tx.select({ currency: customers.currency }).from(customers).where(eq(customers.id, customerId));
    const cur = currency || c?.currency || 'USD';
    const { rows: [open] } = await tx.execute<{ opening: string }>(sql`
      SELECT (SELECT COALESCE(sum(total), 0) FROM ar_invoices WHERE customer_id = ${customerId} AND currency = ${cur} AND status <> 'VOID' AND invoice_date < ${from}::date)
           - (SELECT COALESCE(sum(amount), 0) FROM ar_receipts WHERE customer_id = ${customerId} AND currency = ${cur} AND receipt_date < ${from}::date) AS opening`);
    const invs = await tx.execute<{ date: string; ref: string; amt: string }>(sql`
      SELECT invoice_date::text AS date, invoice_no AS ref, total AS amt FROM ar_invoices
       WHERE customer_id = ${customerId} AND currency = ${cur} AND status <> 'VOID' AND invoice_date BETWEEN ${from}::date AND ${until}::date`);
    const recs = await tx.execute<{ date: string; ref: string; amt: string }>(sql`
      SELECT receipt_date::text AS date, receipt_no AS ref, amount AS amt FROM ar_receipts
       WHERE customer_id = ${customerId} AND currency = ${cur} AND receipt_date BETWEEN ${from}::date AND ${until}::date`);
    const events = [
      ...invs.rows.map((r) => ({ date: r.date, kind: 'invoice' as const, ref: r.ref, debit: r.amt, credit: '0' })),
      ...recs.rows.map((r) => ({ date: r.date, kind: 'receipt' as const, ref: r.ref, debit: '0', credit: r.amt })),
    ].sort((a, b) => cmp(a.date, b.date) || cmp(a.kind, b.kind) || cmp(a.ref, b.ref));
    const opening = fixedHalfEven(open!.opening, 2);
    const run = runningStatement(opening, events);
    return { customer_id: customerId, from, until, currency: cur, opening_balance: opening, events: run.events, closing_balance: run.closing };
  });
}

/** The AR account's GL balance against the sum of the customers' rounded balances: two queries. */
export function verifyArControl(db: Db): Promise<{ gl_ar_balance: string; subledger_balance: string; matches: boolean }> {
  return readSnapshot(db, async (tx) => {
    const { rows: [gl] } = await tx.execute<{ bal: string }>(sql`
      SELECT COALESCE(sum(l.base_debit - l.base_credit), 0) AS bal FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id WHERE a.system_key = 'AR'`);
    const glBalance = fixedHalfEven(gl!.bal, 2);
    const sub = fixedHalfEven([...(await openBalances(tx)).values()].reduce((s, v) => s.plus(v), new Dec(0)), 2);
    return { gl_ar_balance: glBalance, subledger_balance: sub, matches: glBalance === sub };
  });
}
