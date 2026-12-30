import { eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { goldLotConsumptions, goldLots } from '../db/schema.js';
import type { CanonicalValue } from './canonical.js';
import { parseKarat, type Karat } from './karat.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { Dec, fixedHalfEven, toScale } from './money.js';

/** gold_lots.weight_remaining_grams is numeric(10,3). */
export const LOT_GRAMS_MAX = '9999999.999';
/** buy_price_usd and the lot's cost_basis_usd are numeric(12,2). */
export const PRICE_MAX = '9999999999.99';

export type LotRow = typeof goldLots.$inferSelect;
export type NewLot = {
  karat: Karat;
  grams: string;
  cost: string;
  source: LotRow['source'];
  refType?: string;
  refId?: string;
  notes: string | null;
  /** The owner's name for the lot, shown wherever a lot is picked (Node only). */
  label?: string | null;
  acquiredAt?: string;
};

/** The one lot insert and its LOT_CREATED row; `from` adds the origin's ids to the payload. */
export async function createLot(tx: Tx, v: NewLot, from: Record<string, CanonicalValue>, actorId: string): Promise<LotRow> {
  const [lot] = await tx
    .insert(goldLots)
    .values({
      id: newId(), karat: v.karat, weightGrams: v.grams, weightRemainingGrams: v.grams, source: v.source,
      ...(v.refType ? { sourceRefType: v.refType, sourceRefId: v.refId } : {}),
      costBasisUsd: v.cost, ...(v.acquiredAt ? { acquiredAt: v.acquiredAt } : {}), notes: v.notes, label: v.label ?? null, isDepleted: false,
    })
    .returning();
  if (!lot) throw new Error('lot not inserted');
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.LOT_CREATED, actorUserId: actorId, refType: 'gold_lot', refId: lot.id,
    payload: { karat: lot.karat, weight_grams: lot.weightGrams, source: lot.source, cost_basis_usd: lot.costBasisUsd, ...from },
  });
  return lot;
}

export type ConsumptionRow = typeof goldLotConsumptions.$inferSelect;

/**
 * Takes `grams` out of one existing lot (I1). The lot is locked FOR NO KEY UPDATE before anything is read or written, also when
 * the caller holds it already, so undo-melt's "untouched lot" check sees a consumption in flight. The lot's new remaining is
 * written from the locked row, not as relative SQL.
 */
export async function consumeFromLot(tx: Tx, c: { lotId: string; grams: string; refType: string; refId: string; actorId: string }): Promise<ConsumptionRow> {
  if (new Dec(c.grams).lte(0)) throw new HttpError(422, 'grams must be positive');
  // NO KEY UPDATE: consumptions and purchase items reference the lot by FK; their KEY SHARE must not wait on us
  const [lot] = await tx.select().from(goldLots).where(eq(goldLots.id, c.lotId)).for('no key update');
  if (!lot) throw new HttpError(404, `Lot ${c.lotId} not found`);
  if (lot.isDepleted) throw new HttpError(422, `Lot ${lot.id} is depleted`);
  const grams = toScale(c.grams, 3);
  if (new Dec(grams).gt(lot.weightRemainingGrams)) {
    throw new HttpError(422, `Insufficient grams in lot ${lot.id}: requested ${grams}, remaining ${toScale(lot.weightRemainingGrams, 3)}`);
  }
  const cost = new Dec(lot.weightGrams).gt(0) ? fixedHalfEven(new Dec(lot.costBasisUsd).times(grams).div(lot.weightGrams), 2) : '0.00';
  const [consumption] = await tx
    .insert(goldLotConsumptions)
    .values({ id: newId(), lotId: lot.id, grams, costBasisConsumedUsd: cost, refType: c.refType, refId: c.refId, createdByUserId: c.actorId })
    .returning();
  if (!consumption) throw new Error('consumption not inserted');
  const after = new Dec(lot.weightRemainingGrams).minus(grams);
  const remaining = toScale(after, 3);
  const depleted = after.lte(0);
  await tx.update(goldLots).set({ weightRemainingGrams: remaining, isDepleted: depleted, updatedAt: sql`now()` }).where(eq(goldLots.id, lot.id));
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.LOT_CONSUMED, actorUserId: c.actorId, refType: 'gold_lot', refId: lot.id,
    payload: {
      consumption_id: consumption.id, grams, cost_basis_consumed_usd: cost, remaining_after: remaining,
      consumer_ref_type: c.refType, consumer_ref_id: c.refId,
    },
  });
  if (depleted) {
    await appendInventoryEvent(tx, {
      eventType: INVENTORY_EVENT.LOT_DEPLETED, actorUserId: c.actorId, refType: 'gold_lot', refId: lot.id,
      payload: { depleted_at_consumption_id: consumption.id },
    });
  }
  return consumption;
}

/** WHERE id IN (…) ORDER BY id FOR NO KEY UPDATE: one statement, so two requests with the same lots in another order queue instead of deadlocking. A missing id is absent from the map. */
export async function lockLots(tx: Tx, ids: readonly string[]): Promise<Map<string, LotRow>> {
  const distinct = [...new Set(ids)];
  if (distinct.length === 0) return new Map();
  const rows = await tx.select().from(goldLots).where(inArray(goldLots.id, distinct)).orderBy(goldLots.id).for('no key update');
  return new Map(rows.map((r) => [r.id, r]));
}

/** One gold draw as the request sends it. */
export type Draw = { lot_id: string; grams: string; karat: string };

export type LotLeft = Map<string, { remaining: Dec; depleted: boolean }>;

/** One draw (a purchase's or a payment's) against its locked lot as this request's earlier draws left it (Python consumed in turn). Returns the draw's karat. */
export function checkDraw(g: Draw, lots: Map<string, LotRow>, left: LotLeft): Karat {
  const karat = parseKarat(g.karat);
  const lot = lots.get(g.lot_id);
  if (!lot) throw new HttpError(404, `Lot ${g.lot_id} not found`);
  if (lot.karat !== karat) throw new HttpError(422, `Lot ${lot.id} is ${lot.karat}, payment claims ${karat}`);
  const now = left.get(lot.id) ?? { remaining: new Dec(lot.weightRemainingGrams), depleted: lot.isDepleted };
  if (now.depleted) throw new HttpError(422, `Lot ${lot.id} is depleted`);
  if (now.remaining.lt(g.grams)) throw new HttpError(422, `Insufficient grams in lot ${lot.id}: requested ${g.grams}, remaining ${toScale(now.remaining, 3)}`);
  const remaining = now.remaining.minus(g.grams);
  left.set(lot.id, { remaining, depleted: remaining.lte(0) });
  return karat;
}
