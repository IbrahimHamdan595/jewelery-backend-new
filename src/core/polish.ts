import { eq } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { products, walkinBuybacks } from '../db/schema.js';
import type { BuybackRow } from './buybacks.js';
import { postMelt } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { nextItemCode } from './item-code.js';
import { parseKarat, type Karat } from './karat.js';

export type ProductRow = typeof products.$inferSelect;
/** The parsed body (Python's PolishCreate) and who polishes. */
export type PolishIn = {
  walkin_buyback_id: string;
  name_en: string;
  name_ar: string;
  category: string;
  category_id: string | null;
  margin_percent: string;
  making_charge: string;
  photos: unknown[];
  override_weight_grams: string | null;
  override_karat: string | null;
  notes: string | null;
  actorId: string;
};
/** `buyback` is the row as locked, before the change; `from` is its checked karat and grams, the posting's source side (ruling 4). */
export type PolishResult = { buyback: BuybackRow; product: ProductRow; occurredAt: string; from: { karat: Karat; grams: string } };

/** Python's checks after the 404, in its order and truthiness; the karat and grams the piece was bought at. */
function pendingPiece(b: BuybackRow): PolishResult['from'] {
  if (b.kind !== 'USED_PRODUCT') throw new HttpError(409, `Only USED_PRODUCT buybacks can be polished; this buyback is kind=${b.kind}.`);
  if (b.productId) throw new HttpError(409, 'This buyback has already been polished');
  if (b.resultLotId) throw new HttpError(409, 'This buyback was already melted — cannot polish');
  if (b.weightGrams === null || b.karat === null) throw new HttpError(422, 'USED_PRODUCT buyback missing weight or karat — cannot polish');
  return { karat: b.karat, grams: b.weightGrams };
}

/**
 * A pending used piece becomes a saleable product costing what was paid for it; the buyback points at the product from then on.
 * Lock first, then check (G4): the buyback row, then the inventory head, then the GL heads (inside the posting).
 */
export async function polishBuyback(tx: Tx, p: PolishIn): Promise<PolishResult> {
  const id = p.walkin_buyback_id;
  // the same lock as meltBuyback, so a melt and a polish of one piece queue (owner decision 4a); no FK points at walkin_buybacks
  const [b] = await tx.select().from(walkinBuybacks).where(eq(walkinBuybacks.id, id)).for('no key update');
  if (!b) throw new HttpError(404, `Buyback ${id} not found`);
  const from = pendingPiece(b);
  // Python's `override_karat or buyback.karat`: '' keeps the karat, yet still flags karat_override (ruling 17)
  const karat = p.override_karat ? parseKarat(p.override_karat) : from.karat;
  const weightGrams = p.override_weight_grams ?? from.grams;
  const code = await nextItemCode(tx, 'PRODUCT', karat);
  const [product] = await tx
    .insert(products)
    .values({
      id: newId(), code, nameEn: p.name_en, nameAr: p.name_ar, category: p.category, categoryId: p.category_id, karat, weightGrams,
      marginPercent: p.margin_percent, makingCharge: p.making_charge, photos: p.photos, isActive: true, isUsed: true,
      costBasisUsd: b.buyPriceUsd, status: 'AVAILABLE', onHandQty: 1, sourceRefType: 'walkin_buyback', sourceRefId: b.id,
    })
    .returning();
  if (!product) throw new Error('product not inserted');
  await tx.update(walkinBuybacks).set({ productId: product.id }).where(eq(walkinBuybacks.id, b.id));
  const { occurredAt } = await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.POLISH, actorUserId: p.actorId, refType: 'walkin_buyback', refId: b.id,
    payload: {
      product_id: product.id, product_code: product.code, karat, weight_grams: product.weightGrams, cost_basis_usd: b.buyPriceUsd, seller_name: b.sellerName,
      // Python's `is not None` flags
      weight_override: p.override_weight_grams !== null, karat_override: p.override_karat !== null, notes: p.notes,
    },
  });
  // I8 (owner 3a): a weight or karat change is booked as a melt under the product's id, dated by the POLISH row; none when unchanged
  const doc = { id: product.id, occurredAt, fromKarat: from.karat, fromGrams: from.grams, toKarat: product.karat, toGrams: product.weightGrams, costUsd: b.buyPriceUsd };
  await postMelt(tx, doc, p.actorId);
  return { buyback: b, product, occurredAt, from };
}
