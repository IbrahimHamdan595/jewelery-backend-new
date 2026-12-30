import { and, eq, sql } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/client.js';
import { products, stockTakeLines, stockTakes, type stocktakereftypeEnum } from '../db/schema.js';
import { UNIT } from './adjustments.js';
import { epochMicros, pydanticJsonOrNull } from './datetime-out.js';
import { HttpError } from './http-errors.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';

export type TakeRow = typeof stockTakes.$inferSelect;
type LineRow = typeof stockTakeLines.$inferSelect;
export type StockTakeRefType = (typeof stocktakereftypeEnum.enumValues)[number];

// An explicit table, no name matching (app/core/stock_take.py): a new ref type must be added here by hand.
const TARGET = { COIN_STOCK: 'COIN_STOCK', OUNCE_STOCK: 'OUNCE_STOCK', PRODUCT: 'PRODUCT' } as const satisfies Record<StockTakeRefType, string>;
export const toAdjustmentTarget = <R extends StockTakeRefType>(ref: R): (typeof TARGET)[R] => TARGET[ref];

/**
 * The item's on-hand count now (one primary-key read), or null when there is no such item. A product is read FOR KEY SHARE:
 * products can be hard-deleted, and the line about to name this one must not lose it to a delete in between.
 */
// A PENDING order took its pieces off on_hand at checkout, but they are still on the shelf until it is paid or cancelled.
const held = (col: string) =>
  sql.raw(`(SELECT COALESCE(SUM(oi.quantity), 0)::int FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.status = 'PENDING' AND oi.${col} = `);
const HELD_BY: Record<StockTakeRefType, string> = { PRODUCT: 'product_id', COIN_STOCK: 'coin_type_id', OUNCE_STOCK: 'ounce_type_id' };

/** What should be on the shelf: on hand, plus what PENDING orders hold (see lineTargetQty). */
export async function unitQty(q: DbOrTx, ref: StockTakeRefType, id: string): Promise<number | null> {
  let base: number | null;
  if (ref === 'PRODUCT') {
    const [p] = await q.select({ qty: products.onHandQty }).from(products).where(eq(products.id, id)).for('key share');
    base = p ? p.qty : null;
  } else {
    const { table } = UNIT[toAdjustmentTarget(ref)];
    const [row] = await q.select({ qty: table.onHandQty }).from(table).where(eq(table.id, id));
    base = row ? row.qty : null;
  }
  if (base === null) return null;
  const { rows } = await q.execute<{ n: number }>(sql`SELECT ${held(HELD_BY[ref])}${id}) AS n`);
  return base + (rows[0]?.n ?? 0);
}

/**
 * The take, locked. NO KEY UPDATE: the lines reference it by FK, and those inserts' KEY SHARE must not wait on us.
 * Lines are reachable only under this lock.
 */
export async function lockTake(tx: Tx, id: string): Promise<TakeRow> {
  const [take] = await tx.select().from(stockTakes).where(eq(stockTakes.id, id)).for('no key update');
  if (!take) throw new HttpError(404, `Stock-take ${id} not found`);
  return take;
}

/**
 * The current quantity of the type each line names (on hand plus what PENDING orders hold), as a subquery over `stock_take_lines` (for an UPDATE of the line;
 * submit wraps it as `COALESCE(expected_qty_at_count, ...)`). Null when the type is missing.
 */
export const lineTargetQty = sql`CASE ${stockTakeLines.refType}
  WHEN 'COIN_STOCK' THEN (SELECT on_hand_qty FROM coin_types WHERE id = ${stockTakeLines.refId}) + ${held('coin_type_id')}${stockTakeLines.refId})
  WHEN 'PRODUCT' THEN (SELECT on_hand_qty FROM products WHERE id = ${stockTakeLines.refId}) + ${held('product_id')}${stockTakeLines.refId})
  ELSE (SELECT on_hand_qty FROM ounce_types WHERE id = ${stockTakeLines.refId}) + ${held('ounce_type_id')}${stockTakeLines.refId}) END`;

/**
 * Freezes each line's expected quantity (the count-time number, else the type's quantity now) and its variance, in one
 * UPDATE. A zero variance resolves to NO_VARIANCE. A line whose type is gone → 404, and the caller's transaction ends
 * with nothing written. Returns the lines as they now stand. The caller holds the take lock.
 */
export async function submitTake(tx: Tx, take: TakeRow, actorId: string): Promise<LineRow[]> {
  const exp = tx
    .select({ id: stockTakeLines.id, expected: sql<number | null>`COALESCE(${stockTakeLines.expectedQtyAtCount}, ${lineTargetQty})`.as('expected') })
    .from(stockTakeLines)
    .where(eq(stockTakeLines.stockTakeId, take.id))
    .as('exp');
  const zero = sql`${stockTakeLines.countedQty} = ${exp.expected}`;
  const lines = await tx
    .update(stockTakeLines)
    .set({
      expectedQtyAtSubmit: sql`${exp.expected}`,
      variance: sql`${stockTakeLines.countedQty} - ${exp.expected}`,
      resolution: sql`CASE WHEN ${zero} THEN 'NO_VARIANCE'::stocktakelineresolution_enum ELSE 'PENDING'::stocktakelineresolution_enum END`,
      resolvedAt: sql`CASE WHEN ${zero} THEN now() END`,
      resolvedByUserId: sql`CASE WHEN ${zero} THEN ${actorId}::varchar END`,
    })
    .from(exp)
    .where(eq(stockTakeLines.id, exp.id))
    .returning();
  lines.sort((a, b) => epochMicros(a.createdAt) - epochMicros(b.createdAt) || (a.id < b.id ? -1 : 1));
  const gone = lines.find((l) => l.expectedQtyAtSubmit === null);
  if (gone) throw new HttpError(404, `${gone.refType} ${gone.refId} not found at submit time`);
  return lines;
}

/**
 * Closes the take when no line is PENDING; returns the closed row, else null. The caller has locked the take and seen
 * it DRAFT or SUBMITTED: that lock is what makes the close happen once.
 */
export async function closeIfResolved(tx: Tx, take: TakeRow, actorId: string): Promise<TakeRow | null> {
  // an aggregate with no GROUP BY always returns one row
  const c = (
    await tx.select({
      pending: sql<number>`(count(*) FILTER (WHERE ${stockTakeLines.resolution} = 'PENDING'))::int`,
      approved: sql<number>`(count(*) FILTER (WHERE ${stockTakeLines.resolution} = 'APPROVED'))::int`,
      rejected: sql<number>`(count(*) FILTER (WHERE ${stockTakeLines.resolution} = 'REJECTED'))::int`,
      noVariance: sql<number>`(count(*) FILTER (WHERE ${stockTakeLines.resolution} = 'NO_VARIANCE'))::int`,
    })
    .from(stockTakeLines)
    .where(eq(stockTakeLines.stockTakeId, take.id))
  )[0]!;
  if (c.pending > 0) return null;
  // the caller holds the take row, so the update finds it
  const closed = (await tx.update(stockTakes).set({ status: 'CLOSED', closedAt: sql`now()` }).where(eq(stockTakes.id, take.id)).returning())[0]!;
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.STOCK_TAKE_CLOSED,
    actorUserId: actorId,
    refType: 'stock_take',
    refId: take.id,
    payload: { approved_count: c.approved, rejected_count: c.rejected, no_variance_count: c.noVariance },
  });
  return closed;
}

/** The line of a SUBMITTED take, locked through its take, still PENDING; 409 and 404 texts as Python's. */
export async function lockPendingLine(tx: Tx, takeId: string, lineId: string, verb: 'approve' | 'reject'): Promise<{ take: TakeRow; line: LineRow }> {
  const take = await lockTake(tx, takeId);
  if (take.status !== 'SUBMITTED') throw new HttpError(409, `Cannot ${verb} lines on stock-take in status ${take.status}`);
  const [line] = await tx.select().from(stockTakeLines).where(and(eq(stockTakeLines.id, lineId), eq(stockTakeLines.stockTakeId, takeId)));
  if (!line) throw new HttpError(404, `Line ${lineId} not found`);
  if (line.resolution !== 'PENDING') throw new HttpError(409, `Line is already ${line.resolution}; cannot ${verb}.`);
  return { take, line };
}

/** The take with no lock, for a read in a snapshot. */
export async function findTake(q: DbOrTx, id: string): Promise<TakeRow> {
  const [take] = await q.select().from(stockTakes).where(eq(stockTakes.id, id));
  if (!take) throw new HttpError(404, `Stock-take ${id} not found`);
  return take;
}

/** StockTakeLineOut, in Python's field order. `expected_qty_at_count` is not part of the contract. */
export const lineOut = (l: LineRow) => ({
  id: l.id,
  stock_take_id: l.stockTakeId,
  ref_type: l.refType,
  ref_id: l.refId,
  counted_qty: l.countedQty,
  expected_qty_at_submit: l.expectedQtyAtSubmit,
  variance: l.variance,
  resolution: l.resolution,
  rejection_reason: l.rejectionReason,
  adjustment_id: l.adjustmentId,
  resolved_at: pydanticJsonOrNull(l.resolvedAt),
  resolved_by_user_id: l.resolvedByUserId,
  created_at: pydanticJsonOrNull(l.createdAt),
});

/** The take fields every reply starts with, in Python's order. */
const takeHead = (t: TakeRow) => ({
  id: t.id,
  started_at: pydanticJsonOrNull(t.startedAt),
  started_by_user_id: t.startedByUserId,
  submitted_at: pydanticJsonOrNull(t.submittedAt),
  closed_at: pydanticJsonOrNull(t.closedAt),
  status: t.status,
  notes: t.notes,
});

/** StockTakeOut. */
export const takeOut = (t: TakeRow, lines: LineRow[]) => ({ ...takeHead(t), lines: lines.map(lineOut) });

/** StockTakeListItem: the head and four counts. */
export const takeListItem = (t: TakeRow, c: { lineCount: number; varianceLineCount: number; approvedCount: number; rejectedCount: number }) => ({
  ...takeHead(t),
  line_count: c.lineCount,
  variance_line_count: c.varianceLineCount,
  approved_count: c.approvedCount,
  rejected_count: c.rejectedCount,
});
