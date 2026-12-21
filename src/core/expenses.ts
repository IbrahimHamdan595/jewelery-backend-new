import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/client.js';
import { glAccounts, suppliers, taxCodes, vendorBillLines, vendorBills, vendorPaymentAllocations, vendorPayments } from '../db/schema.js';
import { applyPayment, checkAllocations, fifoAllocate, type OpenDoc, type Pick as Alloc } from './allocations.js';
import { nextDocNo, SOURCE } from './gl.js';
import { assertTender, type TenderKey } from './gl-fx.js';
import { total } from './gl-lines.js';
import { compareCodePoints } from './canonical.js';
import { COLUMN_MAX, postVendorBill, postVendorPayment } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { Dec, fixedHalfEven, roundHalfEven } from './money.js';
import { getSettings, type SettingsRow } from './settings.js';

export type BillRow = typeof vendorBills.$inferSelect;
/** The parsed body; the route has already checked `currency` and `payment_system_key` (null: on credit). */
export type BillIn = {
  vendor_name: string;
  supplier_id: string | null;
  bill_date: string;
  due_date: string | null;
  memo: string;
  payment_system_key: TenderKey | null;
  tax_code_id: string | null;
  currency: 'USD' | 'LBP';
  fx_rate: string | null;
  lines: Array<{ description: string; expense_account_id: string | null; expense_system_key: string | null; amount: string }>;
};

/** Active EXPENSE accounts by code (codes are unique). */
export function listExpenseAccounts(q: DbOrTx) {
  return q
    .select({ id: glAccounts.id, code: glAccounts.code, name: glAccounts.name, systemKey: glAccounts.systemKey })
    .from(glAccounts)
    .where(and(eq(glAccounts.type, 'EXPENSE'), eq(glAccounts.isActive, true)))
    .orderBy(asc(glAccounts.code));
}

/** USD allows only 1 (as Phase 9's invoices, R7); LBP takes the given rate, else the settings' LBP rate, else 1. */
function billRate(currency: string, given: string | null, s: SettingsRow | undefined): string {
  if (currency === 'USD') {
    if (given !== null && !new Dec(given).eq(1)) throw new HttpError(422, 'fx_rate must be 1 for a USD bill.');
    return '1.000000';
  }
  return fixedHalfEven(given ?? s?.lbpExchangeRate ?? '1', 6);
}

/**
 * [SCALE] Every line's account in one query, then Python's checks line by line: by `expense_account_id` when it is
 * truthy, else by `expense_system_key` (both null: not found; Python answered 500).
 */
async function lineAccounts(tx: Tx, lines: BillIn['lines']): Promise<string[]> {
  const ids = lines.flatMap((l) => (l.expense_account_id ? [l.expense_account_id] : []));
  const keys = lines.flatMap((l) => (!l.expense_account_id && l.expense_system_key !== null ? [l.expense_system_key] : []));
  const rows = await tx
    .select({ id: glAccounts.id, code: glAccounts.code, type: glAccounts.type, systemKey: glAccounts.systemKey })
    .from(glAccounts)
    .where(or(inArray(glAccounts.id, ids), inArray(glAccounts.systemKey, keys)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  // only real keys: an account found by id may have none, and must not answer a line whose key is null
  const byKey = new Map(rows.flatMap((r) => (r.systemKey === null ? [] : [[r.systemKey, r] as const])));
  const find = (l: BillIn['lines'][number]) => {
    if (l.expense_account_id) return byId.get(l.expense_account_id);
    return l.expense_system_key === null ? undefined : byKey.get(l.expense_system_key);
  };
  return lines.map((l) => {
    const a = find(l);
    if (!a) throw new HttpError(422, 'Expense account not found');
    if (a.type !== 'EXPENSE') throw new HttpError(422, `Account ${a.code} is not an EXPENSE account`);
    return a.id;
  });
}

/** The tax code's rate, 0 without one. */
async function vatPercent(tx: Tx, taxCodeId: string | null): Promise<string> {
  if (taxCodeId === null) return '0';
  const [tc] = await tx.select({ rate: taxCodes.rate }).from(taxCodes).where(eq(taxCodes.id, taxCodeId));
  if (!tc) throw new HttpError(422, 'Tax code not found');
  return tc.rate;
}

// Python had no check: its foreign key answered 500
async function assertSupplier(tx: Tx, supplierId: string | null): Promise<void> {
  if (supplierId === null) return;
  const [s] = await tx.select({ id: suppliers.id }).from(suppliers).where(eq(suppliers.id, supplierId));
  if (!s) throw new HttpError(422, 'Supplier not found');
}

/** Global Constraints' rounding, half-even: the subtotal exact, the VAT and the base total each rounded once. */
function billAmounts(lines: BillIn['lines'], percent: string, rate: string) {
  const subtotal = total(lines.map((l) => l.amount));
  const vat = roundHalfEven(subtotal.times(percent).div(100), 2);
  const sum = subtotal.plus(vat);
  return { subtotal: subtotal.toFixed(2), vat: vat.toFixed(2), total: sum.toFixed(2), baseTotal: fixedHalfEven(sum.div(rate), 2) };
}

function assertBillFits(a: ReturnType<typeof billAmounts>): void {
  for (const [field, v] of [['subtotal', a.subtotal], ['total', a.total], ['base_total', a.baseTotal]] as const) {
    if (new Dec(v).gt(COLUMN_MAX)) throw new HttpError(422, `Bill is too large: ${field} ${v} is above ${COLUMN_MAX}.`);
  }
}

type Tender = { paidFrom: TenderKey | null; tenderCurrency: string; tenderFxRate: string };

/**
 * Paid now: the paying account and its currency. Owner decision 4 (R5) refuses an LBP bill from USD cash whatever the
 * auto-posting switch, so the account is read even with posting off (Python read it only to post).
 */
async function billTender(tx: Tx, b: BillIn, rate: string, s: SettingsRow | undefined): Promise<Tender> {
  const key = b.payment_system_key;
  if (key === null) return { paidFrom: null, tenderCurrency: b.currency, tenderFxRate: rate };
  const [cash] = await tx.select({ currency: glAccounts.currency }).from(glAccounts).where(eq(glAccounts.systemKey, key));
  if (!cash) throw new HttpError(422, `GL account ${key} not seeded`);
  const tenderCurrency = cash.currency ?? 'USD';
  assertTender(b.currency, tenderCurrency);
  return { paidFrom: key, tenderCurrency, tenderFxRate: tenderCurrency === b.currency ? rate : fixedHalfEven(s?.lbpExchangeRate ?? '1', 6) };
}

/** Python's order with Node's checks where they fall. The posting (under the GL lock) comes before the BILL number, so a refusal burns none. */
export async function createBill(tx: Tx, b: BillIn, actorId: string): Promise<BillRow> {
  const s = await getSettings(tx);
  const rate = billRate(b.currency, b.fx_rate, s);
  const accountIds = await lineAccounts(tx, b.lines);
  const percent = await vatPercent(tx, b.tax_code_id);
  await assertSupplier(tx, b.supplier_id);
  const a = billAmounts(b.lines, percent, rate);
  assertBillFits(a);
  const tender = await billTender(tx, b, rate, s);
  const id = newId();
  const lines = b.lines.map((l, i) => ({ accountId: accountIds[i]!, amount: l.amount, description: l.description }));
  const doc = { id, billDate: b.bill_date, vendorName: b.vendor_name, memo: b.memo, currency: b.currency, fxRate: rate, lines, vatAmount: a.vat, total: a.total, baseTotal: a.baseTotal };
  const posted = await postVendorBill(tx, { ...doc, ...tender }, actorId);
  const paid = tender.paidFrom !== null;
  const billNo = await nextDocNo(tx, 'BILL', b.bill_date);
  const [row] = await tx
    .insert(vendorBills)
    .values({
      id, billNo, vendorName: b.vendor_name, supplierId: b.supplier_id, billDate: b.bill_date, dueDate: b.due_date, currency: b.currency, fxRate: rate,
      subtotal: a.subtotal, vatAmount: a.vat, total: a.total, taxCodeId: b.tax_code_id, amountPaid: paid ? a.total : '0.00', status: paid ? 'PAID' : 'OPEN',
      paymentSystemKey: b.payment_system_key, glEntryId: posted?.entry.id ?? null, memo: b.memo,
    })
    .returning();
  if (!row) throw new Error('bill not inserted');
  // one insert: the body allows at most 500 lines (5 parameters each)
  await tx.insert(vendorBillLines).values(lines.map((l) => ({ id: newId(), billId: id, description: l.description, expenseAccountId: l.accountId, amount: l.amount })));
  return row;
}

// shortcut: unpaged, as Python; page past ~10k bills
export function listBills(q: DbOrTx, vendorName: string | null): Promise<BillRow[]> {
  return q
    .select()
    .from(vendorBills)
    .where(vendorName === null ? undefined : eq(vendorBills.vendorName, vendorName))
    .orderBy(desc(vendorBills.billDate), desc(vendorBills.billNo));
}

export type VendorPaymentRow = typeof vendorPayments.$inferSelect;
/** The parsed body; the route has already checked `currency` and `payment_system_key`. Null or [] allocations: oldest first. */
export type VendorPaymentIn = {
  vendor_name: string;
  payment_date: string;
  amount: string;
  payment_system_key: TenderKey;
  memo: string;
  allocations: Array<{ bill_id: string; amount: string }> | null;
  currency: 'USD' | 'LBP';
  fx_rate: string | null;
};

const asDoc = (b: BillRow): OpenDoc => ({ id: b.id, number: b.billNo, currency: b.currency, total: b.total, amountPaid: b.amountPaid, status: b.status });
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Phase 9's receiptRate with its own text: 1 only when the payment and the cash account are both USD, else the given rate, else the settings' (R14). */
function paymentRate(currency: string, tender: string, given: string | null, lbpRate: string | null | undefined): string {
  const bothUsd = currency === 'USD' && tender === 'USD';
  if (bothUsd && given !== null && !new Dec(given).eq(1)) {
    throw new HttpError(422, 'fx_rate must be 1 when the payment and the cash account are both in USD.');
  }
  return fixedHalfEven(given ?? (bothUsd ? '1' : (lbpRate ?? '1')), 6);
}

type Picked = { picks: Alloc[]; remaining: string; locked: Map<string, BillRow> };

/**
 * [SCALE] 12: the bills the payment may touch, locked in id order whichever way it pays (FIFO order would deadlock against a
 * hand-picked payment on the same bills), then the checks (G4). Oldest first sorts them by bill date, then number, in memory.
 * Owner decision 4 (controller ruling, as the bill's R5): the tender check runs whatever the auto-posting switch.
 */
async function pickBills(tx: Tx, b: VendorPaymentIn, tender: string): Promise<Picked> {
  const chosen = b.allocations?.length ? b.allocations : null;
  const where = chosen
    ? and(inArray(vendorBills.id, chosen.map((a) => a.bill_id)), eq(vendorBills.vendorName, b.vendor_name))
    : and(eq(vendorBills.vendorName, b.vendor_name), eq(vendorBills.currency, b.currency), inArray(vendorBills.status, ['OPEN', 'PARTIAL']));
  const rows = await tx.select().from(vendorBills).where(where).orderBy(asc(vendorBills.id)).for('no key update');
  const locked = new Map(rows.map((r) => [r.id, r]));
  if (!chosen) {
    assertTender(b.currency, tender);
    const oldest = rows.toSorted((x, y) => cmp(x.billDate, y.billDate) || cmp(x.billNo, y.billNo));
    return { ...fifoAllocate(oldest.map(asDoc), b.amount), locked };
  }
  const picks = chosen.map((a) => ({ docId: a.bill_id, amount: a.amount }));
  // S1; owner decision 4 through Phase 9's `between`
  checkAllocations(picks, new Map(rows.map((r) => [r.id, asDoc(r)])), { amount: b.amount, currency: b.currency }, 'bill', () => assertTender(b.currency, tender));
  return { picks, remaining: fixedHalfEven(new Dec(b.amount).minus(total(picks.map((p) => p.amount))), 2), locked };
}

/** Phase 9's createReceipt shape: the bills (id order), then the posting under the GL lock, then the VP number, so a refusal burns none. */
export async function createVendorPayment(tx: Tx, b: VendorPaymentIn, actorId: string): Promise<VendorPaymentRow> {
  const key = b.payment_system_key;
  const [cash] = await tx.select({ currency: glAccounts.currency }).from(glAccounts).where(eq(glAccounts.systemKey, key));
  if (!cash) throw new HttpError(422, `GL account ${key} not seeded`);
  const tender = cash.currency ?? 'USD';
  const s = await getSettings(tx);
  const rate = paymentRate(b.currency, tender, b.fx_rate, s?.lbpExchangeRate);
  const { picks, remaining, locked } = await pickBills(tx, b, tender);
  for (const p of picks) await tx.update(vendorBills).set(applyPayment(asDoc(locked.get(p.docId)!), p.amount)).where(eq(vendorBills.id, p.docId));
  const id = newId();
  const applied = picks.map((p) => ({ currency: locked.get(p.docId)!.currency, fxRate: locked.get(p.docId)!.fxRate, amount: p.amount }));
  const doc = { id, paymentDate: b.payment_date, vendorName: b.vendor_name, memo: b.memo, currency: b.currency, fxRate: rate, cashKey: key, tenderCurrency: tender, applied, unapplied: remaining };
  const posted = await postVendorPayment(tx, doc, actorId);
  const paymentNo = await nextDocNo(tx, 'VP', b.payment_date);
  const [row] = await tx
    .insert(vendorPayments)
    .values({
      id, paymentNo, vendorName: b.vendor_name, paymentDate: b.payment_date, currency: b.currency, fxRate: rate, amount: b.amount, paymentSystemKey: key,
      unappliedAmount: remaining, glEntryId: posted?.entry.id ?? null, memo: b.memo,
    })
    .returning();
  if (!row) throw new Error('payment not inserted');
  // shortcut: one insert (4 parameters a row); oldest first can pass 16,000 picks only for a vendor with that many open bills, chunk then
  if (picks.length) await tx.insert(vendorPaymentAllocations).values(picks.map((p) => ({ id: newId(), paymentId: id, billId: p.docId, amount: p.amount })));
  return row;
}

/**
 * [SCALE] 8: the VENDOR_AP balance (0 without the account) against the open bills less the unapplied payments, in USD, in two
 * reads; the caller gives the snapshot. Each bill divides by its rate (0 as 1); a USD payment's rest counts as it is (Python divided it).
 */
export async function verifyVendorAp(q: DbOrTx): Promise<{ gl: string; subledger: string; matches: boolean }> {
  const { rows: [g] } = await q.execute<{ bal: string }>(sql`
    SELECT COALESCE(sum(l.base_credit - l.base_debit), 0) AS bal FROM gl_journal_lines l JOIN gl_accounts a ON a.id = l.account_id WHERE a.system_key = 'VENDOR_AP'`);
  const { rows } = await q.execute<{ as_is: boolean; fx_rate: string; amt: string }>(sql`
    SELECT as_is, fx_rate, sum(amt) AS amt FROM (
      SELECT false AS as_is, COALESCE(NULLIF(fx_rate, 0), 1) AS fx_rate, total - amount_paid AS amt FROM vendor_bills WHERE status IN ('OPEN', 'PARTIAL')
      UNION ALL
      SELECT currency = 'USD', COALESCE(NULLIF(fx_rate, 0), 1), -unapplied_amount FROM vendor_payments WHERE unapplied_amount <> 0
    ) d GROUP BY as_is, fx_rate`);
  const gl = fixedHalfEven(g!.bal, 2);
  const subledger = fixedHalfEven(rows.reduce((sum, r) => sum.plus(r.as_is ? r.amt : new Dec(r.amt).div(r.fx_rate)), new Dec(0)), 2);
  // shortcut: GL rounds per line, the subledger once — a cent per LBP document can differ (Python parity); redesign with AR's check after launch
  return { gl, subledger, matches: gl === subledger };
}

/** [SCALE] 6: one GROUP BY over the EXPENSE accounts, inactive ones too. The year close is left out (C4), so a range holding 31 December keeps its expenses. */
export async function expenseByCategory(q: DbOrTx, from: string, until: string) {
  const { rows } = await q.execute<{ code: string; name: string; system_key: string | null; amount: string }>(sql`SELECT a.code, a.name, a.system_key, sum(l.base_debit - l.base_credit) AS amount
    FROM gl_journal_lines l
    JOIN gl_journal_entries e ON e.id = l.entry_id
    JOIN gl_accounts a ON a.id = l.account_id
    WHERE a.type = 'EXPENSE' AND e.entry_date BETWEEN ${from} AND ${until} AND e.source_type <> ${SOURCE.YEAR_CLOSE}
    GROUP BY a.id, a.code, a.name, a.system_key
    HAVING sum(l.base_debit - l.base_credit) <> 0
    ORDER BY a.code COLLATE "C"`);
  const accounts = rows.map((r) => ({ code: r.code, name: r.name, system_key: r.system_key, amount: fixedHalfEven(r.amount, 2) }));
  return { from, until, accounts, total: fixedHalfEven(total(rows.map((r) => r.amount)), 2) };
}

/** C3: each bill's total in dollars at its own rate (USD as it is, else divided by the rate), summed per vendor; the rounding comes last. */
export async function vendorSpend(q: DbOrTx, from: string, until: string) {
  const { rows } = await q.execute<{ vendor_name: string; currency: string; fx_rate: string; amt: string }>(sql`SELECT vendor_name, currency, fx_rate, sum(total) AS amt FROM vendor_bills
    WHERE bill_date BETWEEN ${from} AND ${until} GROUP BY vendor_name, currency, fx_rate`);
  const byVendor = new Map<string, Dec>();
  for (const r of rows) {
    const usd = r.currency === 'USD' ? new Dec(r.amt) : new Dec(r.amt).div(r.fx_rate);
    byVendor.set(r.vendor_name, (byVendor.get(r.vendor_name) ?? new Dec(0)).plus(usd));
  }
  const vendors = [...byVendor].sort(([a], [b]) => compareCodePoints(a, b)).map(([vendor_name, t]) => ({ vendor_name, total: fixedHalfEven(t, 2) }));
  return { from, until, vendors, total: fixedHalfEven([...byVendor.values()].reduce((a, b) => a.plus(b), new Dec(0)), 2) };
}
