import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { goldLots, inventoryLedger, products, walkinBuybacks } from '../db/schema.js';
import { productStatusAfter } from './adjustments.js';
import type { CanonicalValue } from './canonical.js';
import { beirutDate } from './daterange.js';
import { SOURCE, findLiveEntry, findReversal, lockGlChain, reverseEntry } from './gl.js';
import { postMelt } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { KARAT_PURITY, parseKarat, type Karat } from './karat.js';
import { readRateRow } from './gold-rate.js';
import { LOT_GRAMS_MAX, PRICE_MAX, createLot, type LotRow } from './lots.js';
import { Dec, fixedHalfEven, toScale } from './money.js';

/** The parsed body. `quantity` undefined means 1 (ruling 13: the route passes null as undefined). */
export type MeltIn = {
  productId: string | null;
  buybackId: string | null;
  quantity: number | undefined;
  overrideWeightGrams: string | null;
  overrideKarat: string | null;
  notes: string | null;
  label?: string | null;
  actorId: string;
};
/** `from` is the karat and grams that left the source (the whole batch for a product), as the posting takes them. */
export type MeltResult = {
  lot: LotRow;
  occurredAt: string;
  sourceType: 'product' | 'walkin_buyback';
  sourceId: string;
  from: { karat: Karat; grams: string };
};

/** Python's `override_karat or source karat`: '' keeps the source's karat, yet still flags karat_override (ruling 17). */
const meltKarat = (m: MeltIn, own: Karat): Karat => (m.overrideKarat ? parseKarat(m.overrideKarat) : own);
/** Python's `is not None` flags. */
const overrides = (m: MeltIn) => ({ weight_override: m.overrideWeightGrams !== null, karat_override: m.overrideKarat !== null });
const lotFacts = (lot: LotRow) => ({ lot_id: lot.id, karat: lot.karat, weight_grams: lot.weightGrams, cost_basis_usd: lot.costBasisUsd });

type Melted = Omit<MeltResult, 'occurredAt'> & { melt: Record<string, CanonicalValue> };
/** The MELT row (the lot's LOT_CREATED is already in), then the posting dated by the MELT row: the inventory head after the business row, the GL head last. */
async function recordMelt(tx: Tx, actorId: string, r: Melted): Promise<MeltResult> {
  const { lot, sourceType, sourceId, from } = r;
  const { occurredAt } = await appendInventoryEvent(tx, { eventType: INVENTORY_EVENT.MELT, actorUserId: actorId, refType: sourceType, refId: sourceId, payload: r.melt });
  const doc = { id: lot.id, occurredAt, fromKarat: from.karat, fromGrams: from.grams, toKarat: lot.karat, toGrams: lot.weightGrams, costUsd: lot.costBasisUsd };
  await postMelt(tx, doc, actorId);
  return { lot, occurredAt, sourceType, sourceId, from };
}

type ProductRow = typeof products.$inferSelect;

/** A piece with no tracked cost is carried at market, as a sale costs it (orders.ts lineCost): rate × grams × purity. */
async function marketCost(tx: Tx, p: ProductRow): Promise<string> {
  const row = await readRateRow(tx);
  if (!row) throw new HttpError(503, `No gold rate to value ${p.code}, which has no cost; set a rate first.`);
  return new Dec(row.rate24k).times(p.weightGrams).times(KARAT_PURITY[p.karat]).toString();
}
/** I3's figures for the pieces melted: the batch's grams, the lot's grams (the scale reading when given) and cost; or the 409/422. */
function batchOf(p: ProductRow, m: MeltIn, unitCost: string) {
  const q = m.quantity ?? 1;
  if (q > p.onHandQty) throw new HttpError(409, `Cannot melt ${q} of ${p.code}: only ${p.onHandQty} on hand.`);
  const karat = meltKarat(m, p.karat);
  // shortcut: batch grams = unit weight × pieces when no scale reading is given; a piece is not re-weighed per batch (owner decision 4a)
  const batch = toScale(new Dec(p.weightGrams).times(q), 3);
  const grams = m.overrideWeightGrams ?? batch;
  if (new Dec(grams).gt(LOT_GRAMS_MAX)) throw new HttpError(422, `Melted weight ${grams} is above ${LOT_GRAMS_MAX}.`);
  // half-even on the batch, as lineCost rounds a sale's cost; a tracked cost has 2 places already, so only market cost rounds
  const cost = fixedHalfEven(new Dec(unitCost).times(q), 2);
  if (new Dec(cost).gt(PRICE_MAX)) throw new HttpError(422, `Melted cost ${cost} is above ${PRICE_MAX}.`);
  return { q, karat, batch, grams, cost };
}

/**
 * I3: `quantity` pieces of a product become one lot of their total weight (or the scale reading for the batch) and cost.
 * The product keeps its other pieces and reads MELTED only at 0 (owner decision 1a). Lock first, then check (G4).
 */
export async function meltProduct(tx: Tx, m: MeltIn): Promise<MeltResult> {
  const id = m.productId!; // the route sends exactly one id
  // NO KEY UPDATE: order items, purchase items and buybacks reference the product by FK; their KEY SHARE must not wait on us
  const [p] = await tx.select().from(products).where(eq(products.id, id)).for('no key update');
  if (!p) throw new HttpError(404, `Product ${id} not found`);
  // RESERVED is refused, as Python does (carry d)
  if (p.status !== 'AVAILABLE' && p.status !== 'INACTIVE') {
    throw new HttpError(409, `Cannot melt product ${p.code} (status=${p.status}). Only AVAILABLE or INACTIVE products can be melted.`);
  }
  const { q, karat, batch, grams, cost } = batchOf(p, m, p.costBasisUsd ?? (await marketCost(tx, p)));
  const lot = await createLot(
    tx, { karat, grams, cost, source: 'MELT', refType: 'product', refId: p.id, notes: m.notes || `Melted from product ${p.code}`, label: m.label },
    { from_product_id: p.id, from_product_code: p.code }, m.actorId,
  );
  const qtyAfter = p.onHandQty - q;
  const status = qtyAfter === 0 ? 'MELTED' : p.status;
  await tx.update(products).set({ onHandQty: qtyAfter, status, updatedAt: sql`now()` }).where(eq(products.id, p.id));
  return recordMelt(tx, m.actorId, {
    lot, sourceType: 'product', sourceId: p.id, from: { karat: p.karat, grams: batch },
    melt: {
      product_code: p.code, quantity: q, qty_before: p.onHandQty, qty_after: qtyAfter, status_before: p.status, status_after: status,
      ...lotFacts(lot), ...overrides(m),
    },
  });
}

/** A pending used piece becomes a lot costing what was paid for it; the buyback points at the lot from then on. */
export async function meltBuyback(tx: Tx, m: MeltIn): Promise<MeltResult> {
  const id = m.buybackId!; // the route sends exactly one id
  // no FK points at walkin_buybacks; NO KEY UPDATE for one rule everywhere
  const [b] = await tx.select().from(walkinBuybacks).where(eq(walkinBuybacks.id, id)).for('no key update');
  if (!b) throw new HttpError(404, `Buyback ${id} not found`);
  // Python's order and truthiness
  if (b.kind !== 'USED_PRODUCT') throw new HttpError(409, `Only USED_PRODUCT buybacks can be melted from this endpoint; this buyback is kind=${b.kind}.`);
  if (b.productId) throw new HttpError(409, 'This buyback was already polished into a product — cannot melt.');
  if (b.resultLotId) throw new HttpError(409, 'This buyback was already melted.');
  if (b.weightGrams === null || b.karat === null) throw new HttpError(422, 'USED_PRODUCT buyback missing weight or karat — cannot melt');
  const karat = meltKarat(m, b.karat);
  // both numeric(10,3): the lot's column holds either
  const grams = m.overrideWeightGrams ?? b.weightGrams;
  const lot = await createLot(
    tx, { karat, grams, cost: b.buyPriceUsd, source: 'MELT', refType: 'walkin_buyback', refId: b.id, notes: m.notes || `Melted from used-product buyback ${b.id}`, label: m.label },
    { from_buyback_id: b.id }, m.actorId,
  );
  await tx.update(walkinBuybacks).set({ resultLotId: lot.id }).where(eq(walkinBuybacks.id, b.id));
  return recordMelt(tx, m.actorId, {
    lot, sourceType: 'walkin_buyback', sourceId: b.id, from: { karat: b.karat, grams: b.weightGrams },
    melt: { ...lotFacts(lot), seller_name: b.sellerName, ...overrides(m) },
  });
}

/** `quantityRestored` is null for a buyback; `occurredAt` is the MELT_UNDONE row's (Task 8 dates the reversal by it). */
export type UndoResult = { lot: LotRow; sourceType: 'product' | 'walkin_buyback'; sourceId: string; quantityRestored: number | null; occurredAt: string };

const usedSinceMelt = (id: string) => new HttpError(409, `Lot ${id} has been used since the melt; correct it with an adjustment instead.`);
const noMeltRecord = (id: string) => new HttpError(409, `Lot ${id} has no melt record; correct it with an adjustment instead.`);

/** Owner 2a's "untouched": whole and not depleted, and (ruling 8) never adjusted or consumed, even by moves that net to zero. */
async function assertUntouched(tx: Tx, lot: LotRow): Promise<void> {
  if (lot.isDepleted || !new Dec(lot.weightRemainingGrams).eq(lot.weightGrams)) throw usedSinceMelt(lot.id);
  // ix_manual_adjustments_target and ix_lot_consumptions_lot
  const { rows } = await tx.execute<{ used: boolean }>(sql`SELECT
    EXISTS (SELECT 1 FROM manual_adjustments WHERE target_type = 'LOT' AND target_id = ${lot.id})
    OR EXISTS (SELECT 1 FROM gold_lot_consumptions WHERE lot_id = ${lot.id}) AS used`);
  if (rows[0]?.used) throw usedSinceMelt(lot.id);
}

/** Ruling 9: the pieces a Node melt took off the product; a Python-era MELT row has no quantity, and its pieces never left. */
function piecesOf(payload: unknown): number | null {
  const q = (payload as { quantity?: unknown }).quantity;
  // a number in the chain is a safe integer (canonicalJson refuses any other)
  return typeof q === 'number' && q > 0 ? q : null;
}

type MeltTook = { sourceType: 'product'; sourceId: string; pieces: number } | { sourceType: 'walkin_buyback'; sourceId: string; pieces: null };
/** The lot's own MELT row ([SCALE] 5: ix_inventory_ledger_ref) and what it took from its source; else 409. */
async function meltRecord(tx: Tx, lot: LotRow): Promise<MeltTook> {
  const { sourceRefType: refType, sourceRefId: refId } = lot;
  if ((refType !== 'product' && refType !== 'walkin_buyback') || refId === null) throw noMeltRecord(lot.id);
  const [melt] = await tx
    .select({ payload: inventoryLedger.payload })
    .from(inventoryLedger)
    .where(and(
      eq(inventoryLedger.refType, refType), eq(inventoryLedger.refId, refId), eq(inventoryLedger.eventType, INVENTORY_EVENT.MELT),
      sql`${inventoryLedger.payload}->>'lot_id' = ${lot.id}`,
    ))
    .limit(1);
  if (!melt) throw noMeltRecord(lot.id);
  if (refType === 'walkin_buyback') return { sourceType: refType, sourceId: refId, pieces: null };
  const pieces = piecesOf(melt.payload);
  if (pieces === null) throw noMeltRecord(lot.id);
  return { sourceType: refType, sourceId: refId, pieces };
}

type Restored = { quantity_restored: number | null; qty_before: number | null; qty_after: number | null };
/** The pieces go back on the product; its status follows the count, so a MELTED last piece reads AVAILABLE again (owner 1a). */
async function restorePieces(tx: Tx, id: string, q: number): Promise<Restored> {
  // NO KEY UPDATE: order items, purchase items and buybacks reference the product by FK; their KEY SHARE must not wait on us
  const [p] = await tx.select().from(products).where(eq(products.id, id)).for('no key update');
  // Phase 5 refuses to hard-delete a product with a melt lot (I11)
  if (!p) throw new Error(`melted product ${id} missing`);
  // shortcut: on_hand + q above INT4_MAX would 500; it restores units the product held
  const qtyAfter = p.onHandQty + q;
  await tx.update(products).set({ onHandQty: qtyAfter, status: productStatusAfter(qtyAfter), updatedAt: sql`now()` }).where(eq(products.id, id));
  return { quantity_restored: q, qty_before: p.onHandQty, qty_after: qtyAfter };
}

/** The used piece is pending again (meltable or polishable). The UPDATE locks NO KEY UPDATE: result_lot_id is in no unique index. */
async function restoreBuyback(tx: Tx, id: string, lotId: string): Promise<Restored> {
  const [b] = await tx
    .update(walkinBuybacks)
    .set({ resultLotId: null })
    .where(and(eq(walkinBuybacks.id, id), eq(walkinBuybacks.resultLotId, lotId)))
    .returning({ id: walkinBuybacks.id });
  // only inconsistent imported data: the buyback is gone or points at another lot; never unlink that one
  if (!b) throw new Error(`melted buyback ${id} missing or not pointing at lot ${lotId}`);
  return { quantity_restored: null, qty_before: null, qty_after: null };
}

/**
 * The melt's standing MELT entry leaves the books, dated on the undo's Beirut day. Whatever the auto-post flag says now:
 * an entry posted while it was on must go when the stock comes back. None posted, or already reversed by hand: nothing.
 */
async function reverseMeltEntry(tx: Tx, lotId: string, undoneAt: string, actorId: string): Promise<void> {
  await lockGlChain(tx);
  // a polish posts under its product's id, so only a melt's own entry is found by the lot id
  const live = await findLiveEntry(tx, SOURCE.MELT, lotId);
  if (!live || (await findReversal(tx, live.id))) return;
  await reverseEntry(tx, { originalId: live.id, actorId, entryDate: beirutDate(undoneAt), openPeriod: true });
}

/**
 * Owner decision 2a: takes back a melt recorded by mistake while its lot is untouched. Lock first, then check (G4): the lot,
 * then its source (no path locks a product or buyback before a lot), then the inventory head, then the GL heads.
 * The lot stays as history, emptied.
 */
export async function undoMelt(tx: Tx, u: { lotId: string; reason: string; actorId: string }): Promise<UndoResult> {
  // NO KEY UPDATE: consumptions, purchase items and buybacks reference the lot by FK; their KEY SHARE must not wait on us
  const [lot] = await tx.select().from(goldLots).where(eq(goldLots.id, u.lotId)).for('no key update');
  if (!lot) throw new HttpError(404, `Lot ${u.lotId} not found`);
  if (lot.source !== 'MELT') throw new HttpError(409, `Lot ${lot.id} was not made by a melt.`);
  const [undone] = await tx
    .select({ id: inventoryLedger.id })
    .from(inventoryLedger)
    .where(and(eq(inventoryLedger.refType, 'gold_lot'), eq(inventoryLedger.refId, lot.id), eq(inventoryLedger.eventType, INVENTORY_EVENT.MELT_UNDONE)))
    .limit(1);
  if (undone) throw new HttpError(409, 'This melt was already undone.');
  await assertUntouched(tx, lot);
  const m = await meltRecord(tx, lot);
  const r = m.sourceType === 'product' ? await restorePieces(tx, m.sourceId, m.pieces) : await restoreBuyback(tx, m.sourceId, lot.id);
  // the lot is locked above, so the update finds it
  const emptied = (await tx.update(goldLots).set({ weightRemainingGrams: '0', isDepleted: true, updatedAt: sql`now()` }).where(eq(goldLots.id, lot.id)).returning())[0]!;
  const { occurredAt } = await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.MELT_UNDONE, actorUserId: u.actorId, refType: 'gold_lot', refId: lot.id,
    payload: {
      source_type: m.sourceType, source_id: m.sourceId, quantity_restored: r.quantity_restored, karat: lot.karat, weight_grams: lot.weightGrams,
      reason: u.reason, qty_before: r.qty_before, qty_after: r.qty_after,
    },
  });
  await reverseMeltEntry(tx, lot.id, occurredAt, u.actorId);
  return { lot: emptied, sourceType: m.sourceType, sourceId: m.sourceId, quantityRestored: r.quantity_restored, occurredAt };
}
