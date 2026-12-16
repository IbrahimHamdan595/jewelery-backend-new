import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { debtunitEnum, supplierBalances, supplierPayments } from '../db/schema.js';
import { parseChoice } from './fields.js';
import { postSupplierPayment } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { parseKarat, type Karat } from './karat.js';
import { checkDraw, consumeFromLot, lockLots, type Draw, type LotLeft } from './lots.js';
import { Dec, toScale } from './money.js';
import { balanceRef, lockBalance, lockSupplier, type BalanceKey } from './supplier-balances.js';

export type PaymentRow = typeof supplierPayments.$inferSelect;
type Unit = (typeof debtunitEnum.enumValues)[number];

/** The parsed body: a CASH amount at 2 places, a GOLD amount and its draws' grams at 3. */
export type PaymentIn = { unit: string; karat: string | null; amount: string; gold_payments: Draw[]; notes: string | null };
type Plan = { unit: Unit; karat: Karat | null; key: BalanceKey; before: string; after: string };

/** Python's checks on the body's shape, in its order. Returns the karat of a GOLD payment. */
function checkShape(unit: Unit, b: PaymentIn): Karat | null {
  if (unit === 'CASH') {
    // Python's truthiness: '' is no karat
    if (b.karat) throw new HttpError(422, 'CASH payment must not specify karat');
    if (b.gold_payments.length > 0) throw new HttpError(422, 'CASH payment must not specify gold_payments');
    return null;
  }
  if (!b.karat) throw new HttpError(422, 'GOLD payment requires karat');
  const karat = parseKarat(b.karat);
  if (b.gold_payments.length === 0) throw new HttpError(422, 'GOLD payment requires gold_payments (which lots to draw)');
  const drawn = b.gold_payments.reduce((sum, g) => sum.plus(g.grams), new Dec(0));
  if (!drawn.eq(b.amount)) throw new HttpError(422, `GOLD payment amount (${b.amount}) must equal sum of grams drawn (${toScale(drawn, 3)})`);
  if (b.gold_payments.some((g) => g.karat !== karat)) throw new HttpError(422, `All gold_payments must match payment karat ${karat}`);
  return karat;
}

/** The balance row's lock, then Python's two refusals; the figures print at the scale of the rule that accepted the amount (R6). */
async function checkBalance(tx: Tx, supplierId: string, unit: Unit, karat: Karat | null, amount: string): Promise<Plan> {
  const key: BalanceKey = { supplierId, unit, karat: karat ?? '' };
  const row = await lockBalance(tx, key);
  const of = `${unit}${karat ? ` ${karat}` : ''}`;
  if (!row) throw new HttpError(422, `Cannot repay ${amount} of ${of} — no outstanding balance`);
  const after = new Dec(row.balance).minus(amount);
  if (after.lt(0)) throw new HttpError(422, `Repayment of ${amount} ${of} exceeds outstanding balance ${row.balance}. Refusing to overpay.`);
  return { unit, karat, key, before: row.balance, after: toScale(after, 3) };
}

/** Every lock (R4: lots, supplier, balance row) and every check; the draws are planned in memory from the locked lots. Writes nothing. */
async function checkPayment(tx: Tx, supplierId: string, b: PaymentIn): Promise<Plan> {
  const lots = await lockLots(tx, b.gold_payments.map((g) => g.lot_id));
  // no active check, as Python
  if (!(await lockSupplier(tx, supplierId))) throw new HttpError(404, 'Supplier not found');
  const unit = parseChoice(debtunitEnum.enumValues, b.unit, `Invalid unit '${b.unit}'`);
  const karat = checkShape(unit, b);
  const plan = await checkBalance(tx, supplierId, unit, karat, b.amount);
  const left: LotLeft = new Map();
  for (const g of b.gold_payments) checkDraw(g, lots, left);
  return plan;
}

async function insertPayment(tx: Tx, p: Plan, b: PaymentIn, actorId: string): Promise<PaymentRow> {
  const [row] = await tx
    .insert(supplierPayments)
    .values({
      id: newId(), supplierId: p.key.supplierId, unit: p.unit, karat: p.karat, amount: b.amount, paidByUserId: actorId, notes: b.notes,
      sourceLotIds: p.unit === 'GOLD' ? b.gold_payments.map((g) => g.lot_id) : null,
    })
    .returning();
  if (!row) throw new Error('payment not inserted');
  return row;
}

async function appendEvents(tx: Tx, p: Plan, pay: PaymentRow, notes: string | null, actorId: string): Promise<void> {
  const { supplierId } = p.key;
  const amount = pay.amount;
  const at = { actorUserId: actorId, refType: 'supplier_payment', refId: pay.id };
  const figures = { balance_before: p.before, balance_after: p.after, notes };
  if (p.unit === 'CASH') {
    await appendInventoryEvent(tx, { ...at, eventType: INVENTORY_EVENT.SUPPLIER_PAYMENT_CASH, payload: { supplier_id: supplierId, amount, ...figures } });
  } else {
    const lots_consumed = { [p.karat!]: amount };
    await appendInventoryEvent(tx, {
      ...at, eventType: INVENTORY_EVENT.SUPPLIER_PAYMENT_GOLD, payload: { supplier_id: supplierId, karat: p.karat, amount_grams: amount, lots_consumed, ...figures },
    });
  }
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.SUPPLIER_BALANCE_CHANGED, actorUserId: actorId, refType: 'supplier_balance', refId: balanceRef(p.key),
    payload: {
      supplier_id: supplierId, unit: p.unit, karat: p.karat, delta: toScale(new Dec(amount).neg(), 3), before: p.before, after: p.after,
      reason: 'payment', payment_id: pay.id,
    },
  });
}

/**
 * A supplier payment: every lock and check first (nothing written on a refusal), then the payment, the balance, the draws, the ledger
 * rows in Python's order and the posting.
 */
export async function createPayment(tx: Tx, supplierId: string, b: PaymentIn, actorId: string): Promise<PaymentRow> {
  const plan = await checkPayment(tx, supplierId, b);
  const pay = await insertPayment(tx, plan, b, actorId);
  const k = plan.key;
  await tx
    .update(supplierBalances)
    .set({ balance: plan.after, updatedAt: sql`now()` })
    .where(and(eq(supplierBalances.supplierId, k.supplierId), eq(supplierBalances.unit, k.unit), eq(supplierBalances.karat, k.karat)));
  for (const g of b.gold_payments) await consumeFromLot(tx, { lotId: g.lot_id, grams: g.grams, refType: 'supplier_payment', refId: pay.id, actorId });
  await appendEvents(tx, plan, pay, b.notes, actorId);
  await postSupplierPayment(tx, { id: pay.id, paidAt: pay.paidAt!, unit: plan.unit, karat: plan.karat, amount: pay.amount }, actorId);
  return pay;
}
