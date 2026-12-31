import { and, asc, count, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { adjustProductStock, adjustUnitStock, type AdjustmentIn } from '../../core/adjustments.js';
import { parseChoice } from '../../core/fields.js';
import { HttpError } from '../../core/http-errors.js';
import { newId } from '../../core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from '../../core/inventory-ledger.js';
import { toScale } from '../../core/money.js';
import {
  closeIfResolved, findTake, lineOut, lineTargetQty, lockPendingLine, lockTake, submitTake, takeListItem, takeOut, toAdjustmentTarget, unitQty,
  type StockTakeRefType, type TakeRow,
} from '../../core/stock-take.js';
import { readSnapshot, type Db, type Tx } from '../../db/client.js';
import { stockTakeLines as l, stockTakes as t, stocktakereftypeEnum, stocktakestatusEnum } from '../../db/schema.js';
import { signedIn, type AuthHooks } from '../../plugins/auth.js';
import { pageOffset } from '../query.js';
import { lineCreateBody, lineParams, lineUpdateBody, rejectBody, takeCreateBody, takeListQuery, takeParams } from './schemas.js';

const parseRef = (raw: string): StockTakeRefType =>
  parseChoice(stocktakereftypeEnum.enumValues, raw, `Invalid ref_type '${raw}'; expected COIN_STOCK, OUNCE_STOCK or PRODUCT`);

/** The approved variance applied to the line's item: the product or the coin / bar type. */
const adjustFor = (tx: Tx, ref: StockTakeRefType, a: AdjustmentIn, lineId: string) => {
  const extra = { stock_take_line_id: lineId };
  return ref === 'PRODUCT' ? adjustProductStock(tx, a, extra) : adjustUnitStock(tx, toAdjustmentTarget(ref), a, extra);
};

/** The take locked and still a DRAFT, or 409 `Cannot {what} stock-take in status {S}`. */
async function lockDraft(tx: Tx, id: string, what: string): Promise<TakeRow> {
  const take = await lockTake(tx, id);
  if (take.status !== 'DRAFT') throw new HttpError(409, `Cannot ${what} stock-take in status ${take.status}`);
  return take;
}

const lineNotFound = (id: string) => new HttpError(404, `Line ${id} not found`);

export const stockTakeRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }> = async (app, { db, auth }) => {
  const admin = { preValidation: auth.requireAdmin };
  const slashless = { prefixTrailingSlash: 'no-slash' as const, ...admin };

  app.post('/', { ...slashless, schema: { body: takeCreateBody } }, async (req, reply) => {
    const actor = signedIn(req).id;
    const take = await db.transaction(async (tx) => {
      const [row] = await tx.insert(t).values({ id: newId(), startedByUserId: actor, notes: req.body.notes }).returning();
      if (!row) throw new Error('stock take not inserted');
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.STOCK_TAKE_STARTED,
        actorUserId: actor,
        refType: 'stock_take',
        refId: row.id,
        payload: { notes: row.notes },
      });
      return row;
    });
    return reply.code(201).send(takeOut(take, []));
  });

  app.get('/', { ...slashless, schema: { querystring: takeListQuery } }, async (req) => {
    const q = req.query;
    const where = q.status ? eq(t.status, parseChoice(stocktakestatusEnum.enumValues, q.status, `Invalid status '${q.status}'`)) : undefined;
    return readSnapshot(db, async (tx) => {
      const [total] = await tx.select({ n: count() }).from(t).where(where);
      const rows = await tx
        .select({
          take: getTableColumns(t),
          lineCount: sql<number>`count(${l.id})::int`,
          varianceLineCount: sql<number>`(count(*) FILTER (WHERE ${l.variance} <> 0))::int`,
          approvedCount: sql<number>`(count(*) FILTER (WHERE ${l.resolution} = 'APPROVED'))::int`,
          rejectedCount: sql<number>`(count(*) FILTER (WHERE ${l.resolution} = 'REJECTED'))::int`,
        })
        .from(t)
        .leftJoin(l, eq(l.stockTakeId, t.id))
        .where(where)
        .groupBy(t.id)
        .orderBy(desc(t.startedAt), desc(t.id))
        .limit(q.page_size)
        .offset(pageOffset(q.page, q.page_size));
      return { items: rows.map(({ take, ...c }) => takeListItem(take, c)), total: total?.n ?? 0, page: q.page, page_size: q.page_size };
    });
  });

  app.get('/:takeId', { ...admin, schema: { params: takeParams } }, async (req) =>
    readSnapshot(db, async (tx) => {
      const take = await findTake(tx, req.params.takeId);
      return takeOut(take, await tx.select().from(l).where(eq(l.stockTakeId, take.id)).orderBy(asc(l.createdAt), asc(l.id)));
    }),
  );

  app.post('/:takeId/lines', { ...admin, schema: { params: takeParams, body: lineCreateBody } }, async (req, reply) => {
    const b = req.body;
    const line = await db.transaction(async (tx) => {
      await lockDraft(tx, req.params.takeId, 'add lines to');
      const ref = parseRef(b.ref_type);
      const qty = await unitQty(tx, ref, b.ref_id);
      if (qty === null) throw new HttpError(404, `${ref} ${b.ref_id} not found at submit time`);
      const [row] = await tx
        .insert(l)
        .values({ id: newId(), stockTakeId: req.params.takeId, refType: ref, refId: b.ref_id, countedQty: b.counted_qty, expectedQtyAtCount: qty })
        .onConflictDoNothing({ target: [l.stockTakeId, l.refType, l.refId] })
        .returning();
      if (!row) throw new HttpError(409, `A line for (${b.ref_type}, ${b.ref_id}) already exists in this stock-take.`);
      return row;
    });
    return reply.code(201).send(lineOut(line));
  });

  app.patch('/:takeId/lines/:lineId', { ...admin, schema: { params: lineParams, body: lineUpdateBody } }, async (req) => {
    const { takeId, lineId } = req.params;
    const line = await db.transaction(async (tx) => {
      await lockDraft(tx, takeId, 'edit lines on');
      // one statement: the count and its count time together (a re-count is a new count time)
      const [row] = await tx
        .update(l)
        .set({ countedQty: req.body.counted_qty, expectedQtyAtCount: lineTargetQty })
        .where(and(eq(l.id, lineId), eq(l.stockTakeId, takeId)))
        .returning();
      if (!row) throw lineNotFound(lineId);
      return row;
    });
    return lineOut(line);
  });

  app.delete('/:takeId/lines/:lineId', { ...admin, schema: { params: lineParams } }, async (req, reply) => {
    const { takeId, lineId } = req.params;
    await db.transaction(async (tx) => {
      await lockDraft(tx, takeId, 'delete lines on');
      const gone = await tx.delete(l).where(and(eq(l.id, lineId), eq(l.stockTakeId, takeId))).returning({ id: l.id });
      if (gone.length === 0) throw lineNotFound(lineId);
    });
    return reply.code(204).send();
  });

  app.post('/:takeId/submit', { ...admin, schema: { params: takeParams } }, async (req) => {
    const actor = signedIn(req).id;
    return db.transaction(async (tx) => {
      const take = await lockDraft(tx, req.params.takeId, 'submit');
      const lines = await submitTake(tx, take, actor);
      if (lines.length === 0) throw new HttpError(422, 'Cannot submit a stock-take with zero lines');
      const moved = lines.filter((x) => x.variance !== 0);
      const [submitted] = await tx.update(t).set({ status: 'SUBMITTED', submittedAt: sql`now()` }).where(eq(t.id, take.id)).returning();
      if (!submitted) throw new Error('stock take vanished under its lock');
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.STOCK_TAKE_SUBMITTED,
        actorUserId: actor,
        refType: 'stock_take',
        refId: take.id,
        payload: { line_count: lines.length, variance_count: moved.length, total_variance_abs: moved.reduce((n, x) => n + Math.abs(x.variance ?? 0), 0) },
      });
      return takeOut((await closeIfResolved(tx, submitted, actor)) ?? submitted, lines);
    });
  });

  app.post('/:takeId/lines/:lineId/approve', { ...admin, schema: { params: lineParams } }, async (req) => {
    const actor = signedIn(req).id;
    const line = await db.transaction(async (tx) => {
      const { take, line: pending } = await lockPendingLine(tx, req.params.takeId, req.params.lineId, 'approve');
      if (!pending.variance) throw new HttpError(409, 'Line has no variance to approve (should have been NO_VARIANCE).');
      const adj = await adjustFor(
        tx,
        pending.refType,
        {
          targetId: pending.refId,
          delta: toScale(String(pending.variance), 3),
          reason: 'CORRECTION',
          notes: `Stock-take ${take.id} approval (line ${pending.id})`,
          actorId: actor,
        },
        pending.id,
      );
      const done = await resolveLine(tx, pending.id, actor, { resolution: 'APPROVED', adjustmentId: adj.id });
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.STOCK_TAKE_LINE_APPROVED,
        actorUserId: actor,
        refType: 'stock_take_line',
        refId: done.id,
        payload: { ...linePayload(take.id, done), adjustment_id: adj.id },
      });
      await closeIfResolved(tx, take, actor);
      return done;
    });
    return lineOut(line);
  });

  app.post('/:takeId/lines/:lineId/reject', { ...admin, schema: { params: lineParams, body: rejectBody } }, async (req) => {
    const actor = signedIn(req).id;
    const { reason } = req.body;
    const line = await db.transaction(async (tx) => {
      const { take, line: pending } = await lockPendingLine(tx, req.params.takeId, req.params.lineId, 'reject');
      const done = await resolveLine(tx, pending.id, actor, { resolution: 'REJECTED', rejectionReason: reason });
      await appendInventoryEvent(tx, {
        eventType: INVENTORY_EVENT.STOCK_TAKE_LINE_REJECTED,
        actorUserId: actor,
        refType: 'stock_take_line',
        refId: done.id,
        payload: { ...linePayload(take.id, done), reason },
      });
      await closeIfResolved(tx, take, actor);
      return done;
    });
    return lineOut(line);
  });
};

/** The line resolved by `actor` now. */
async function resolveLine(tx: Tx, id: string, actor: string, set: Partial<typeof l.$inferInsert>) {
  const [row] = await tx.update(l).set({ ...set, resolvedAt: sql`now()`, resolvedByUserId: actor }).where(eq(l.id, id)).returning();
  if (!row) throw new Error('stock take line vanished under its take lock');
  return row;
}

const linePayload = (takeId: string, x: typeof l.$inferSelect) => ({
  stock_take_id: takeId,
  ref_type: x.refType,
  ref_id: x.refId,
  counted_qty: x.countedQty,
  expected_qty: x.expectedQtyAtSubmit,
  variance: x.variance,
});
