import type { Tx } from '../db/client.js';
import { goldLots } from '../db/schema.js';
import type { CanonicalValue } from './canonical.js';
import type { Karat } from './karat.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';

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
  acquiredAt?: string;
};

/** The one lot insert and its LOT_CREATED row; `from` adds the origin's ids to the payload. */
export async function createLot(tx: Tx, v: NewLot, from: Record<string, CanonicalValue>, actorId: string): Promise<LotRow> {
  const [lot] = await tx
    .insert(goldLots)
    .values({
      id: newId(), karat: v.karat, weightGrams: v.grams, weightRemainingGrams: v.grams, source: v.source,
      ...(v.refType ? { sourceRefType: v.refType, sourceRefId: v.refId } : {}),
      costBasisUsd: v.cost, ...(v.acquiredAt ? { acquiredAt: v.acquiredAt } : {}), notes: v.notes, isDepleted: false,
    })
    .returning();
  if (!lot) throw new Error('lot not inserted');
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.LOT_CREATED, actorUserId: actorId, refType: 'gold_lot', refId: lot.id,
    payload: { karat: lot.karat, weight_grams: lot.weightGrams, source: lot.source, cost_basis_usd: lot.costBasisUsd, ...from },
  });
  return lot;
}
