import { eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { walkinBuybacks, type buybackkindEnum } from '../db/schema.js';
import { UNIT } from './adjustments.js';
import { buybackPrice, resolveMargin } from './buyback-price.js';
import { INT4_MAX } from './fields.js';
import { postBuyback } from './gl-postings.js';
import { recordStaleRateAck, type StaleRateAck } from './gold-guard.js';
import type { CurrentRate } from './gold-rate.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { parseKarat, type Karat } from './karat.js';
import { LOT_GRAMS_MAX, PRICE_MAX, createLot } from './lots.js';
import { Dec, money, toScale } from './money.js';
import type { SettingsRow } from './settings.js';

export type BuybackRow = typeof walkinBuybacks.$inferSelect;
export type BuybackKind = (typeof buybackkindEnum.enumValues)[number];
/** The parsed body, its kind already checked. */
export type BuybackIn = {
  seller_name: string;
  seller_phone: string;
  kind: BuybackKind;
  karat: string | null;
  weight_grams: string | null;
  coin_type_id: string | null;
  ounce_type_id: string | null;
  quantity: number | null;
  manual_price: string | null;
  margin_mode: string | null;
  margin_value: string | null;
  notes: string | null;
  lot_label?: string | null;
  stale_rate_ack?: StaleRateAck | null;
};
export type BuyCtx = { actorId: string; rate: CurrentRate; settings: SettingsRow };

export const BUYBACK_UNIT = {
  COIN: { unit: 'COIN_STOCK', label: 'Coin type', idKey: 'coin_type_id', codeKey: 'coin_code', event: INVENTORY_EVENT.BUYBACK_COIN },
  OUNCE: { unit: 'OUNCE_STOCK', label: 'Ounce type', idKey: 'ounce_type_id', codeKey: 'ounce_code', event: INVENTORY_EVENT.BUYBACK_OUNCE },
} as const;

/** Python wrote past its columns and answered 500; refused here before anything is written. */
function assertFits(f: { weight: string; price: string; qtyAfter?: number }): void {
  const tooLarge = (field: string, value: string, max: string) => new HttpError(422, `Buyback is too large: ${field} ${value} is above ${max}.`);
  if (new Dec(f.weight).gt(LOT_GRAMS_MAX)) throw tooLarge('weight_grams', f.weight, LOT_GRAMS_MAX);
  if (new Dec(f.price).gt(PRICE_MAX)) throw tooLarge('buy_price_usd', f.price, PRICE_MAX);
  if (f.qtyAfter !== undefined && f.qtyAfter > INT4_MAX) throw tooLarge('on_hand_qty', String(f.qtyAfter), String(INT4_MAX));
}

/** A manual price is the total as typed (owner 5a: a payout above the formula is typed by hand); else Python's price of one piece × pieces. */
function priceFor(b: BuybackIn, ctx: BuyCtx, karat: Karat, weightGrams: string, pieces = 1) {
  const margin = resolveMargin(b, ctx.settings);
  if (b.manual_price !== null) return { margin, price: b.manual_price };
  // FORMULA: resolveMargin filled both
  const one = buybackPrice({ rate24k: ctx.rate.rate24k, karat, weightGrams, marginMode: margin.marginMode!, marginValue: margin.marginValue! });
  return { margin, price: toScale(new Dec(one.buyPrice).times(pieces), 2) };
}

const marginCols = (m: ReturnType<typeof resolveMargin>) => ({ priceMode: m.priceMode, buybackMarginMode: m.marginMode, buybackMarginValue: m.marginValue });
const seller = (b: BuybackIn) => ({ seller_name: b.seller_name, seller_phone: b.seller_phone });

type OwnCols = Omit<typeof walkinBuybacks.$inferInsert, 'sellerName' | 'sellerPhone' | 'cashierId' | 'goldRateAtBuy' | 'notes'>;
async function insertBuyback(tx: Tx, b: BuybackIn, ctx: BuyCtx, cols: OwnCols): Promise<BuybackRow> {
  const [row] = await tx
    .insert(walkinBuybacks)
    .values({ sellerName: b.seller_name, sellerPhone: b.seller_phone, cashierId: ctx.actorId, goldRateAtBuy: money(ctx.rate.rate24k), notes: b.notes, ...cols })
    .returning();
  if (!row) throw new Error('buyback not inserted');
  return row;
}

/** A lot of the weight, costing the price; the lot goes in first so the buyback's result_lot_id holds with no UPDATE. */
async function buyPureGold(tx: Tx, b: BuybackIn, ctx: BuyCtx): Promise<BuybackRow> {
  if (b.karat === null || b.weight_grams === null) throw new HttpError(422, 'PURE_GOLD buyback requires karat and weight_grams');
  const karat = parseKarat(b.karat);
  const weight = b.weight_grams;
  const { margin, price } = priceFor(b, ctx, karat, weight);
  assertFits({ weight, price });
  const id = newId();
  const lot = await createLot(
    tx, { karat, grams: weight, cost: price, source: 'BUYBACK', refType: 'walkin_buyback', refId: id, notes: `From walk-in buyback ${id}`, label: b.lot_label }, { from_buyback_id: id }, ctx.actorId,
  );
  const lotId = lot.id;
  const row = await insertBuyback(tx, b, ctx, { id, kind: 'PURE_GOLD', karat, weightGrams: weight, resultLotId: lotId, buyPriceUsd: price, ...marginCols(margin) });
  const actorUserId = ctx.actorId;
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.BUYBACK_PURE_GOLD, actorUserId, refType: 'walkin_buyback', refId: id,
    payload: { ...seller(b), karat, weight_grams: weight, buy_price_usd: price, rate_24k: money(ctx.rate.rate24k), price_mode: margin.priceMode, result_lot_id: lotId },
  });
  return row;
}

/** Coins or bars into stock under the type's row lock; the buyback row is the history row Phase 7's unitDrifts reads (carry b). */
async function buyUnit(tx: Tx, kind: 'COIN' | 'OUNCE', b: BuybackIn, ctx: BuyCtx): Promise<BuybackRow> {
  const u = BUYBACK_UNIT[kind];
  const typeId = b[u.idKey];
  const q = b.quantity;
  // Python's `not …`: null and '' alike (a quantity of 0 never gets here: the field is gt 0)
  if (!typeId || !q) throw new HttpError(422, `${kind} buyback requires ${u.idKey} and quantity`);
  const { table } = UNIT[u.unit];
  // NO KEY UPDATE: order items, purchase items and buybacks reference the type by FK; their KEY SHARE must not wait on us
  const [t] = await tx.select().from(table).where(eq(table.id, typeId)).for('no key update');
  if (!t) throw new HttpError(404, `${u.label} ${typeId} not found`);
  const { margin, price } = priceFor(b, ctx, t.karat, t.weightGrams, q);
  const weight = toScale(new Dec(t.weightGrams).times(q), 3);
  const qtyAfter = t.onHandQty + q;
  assertFits({ weight, price, qtyAfter });
  await tx.update(table).set({ onHandQty: qtyAfter, updatedAt: sql`now()` }).where(eq(table.id, t.id));
  const typeCol = kind === 'COIN' ? { coinTypeId: t.id } : { ounceTypeId: t.id };
  const row = await insertBuyback(tx, b, ctx, { id: newId(), kind, ...typeCol, quantity: q, karat: t.karat, weightGrams: weight, buyPriceUsd: price, ...marginCols(margin) });
  await appendInventoryEvent(tx, {
    eventType: u.event, actorUserId: ctx.actorId, refType: 'walkin_buyback', refId: row.id,
    payload: {
      ...seller(b), [u.idKey]: t.id, [u.codeKey]: t.code, quantity: q, buy_price_usd: price, rate_24k: money(ctx.rate.rate24k),
      price_mode: margin.priceMode, qty_after: qtyAfter,
    },
  });
  return row;
}

/** The row only: the piece waits for a polish or a melt. Always priced by hand. */
async function buyUsedProduct(tx: Tx, b: BuybackIn, ctx: BuyCtx): Promise<BuybackRow> {
  const { weight_grams: weight, manual_price: price } = b;
  if (b.karat === null || weight === null || price === null) {
    throw new HttpError(422, 'USED_PRODUCT buyback requires karat, weight_grams, and manual_price. Used pieces are priced by hand.');
  }
  const karat = parseKarat(b.karat);
  const row = await insertBuyback(tx, b, ctx, {
    id: newId(), kind: 'USED_PRODUCT', karat, weightGrams: weight, buyPriceUsd: price, priceMode: 'MANUAL', buybackMarginMode: null, buybackMarginValue: null,
  });
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.BUYBACK_USED_PRODUCT, actorUserId: ctx.actorId, refType: 'walkin_buyback', refId: row.id,
    payload: { ...seller(b), karat, weight_grams: weight, buy_price_usd: price, rate_24k: money(ctx.rate.rate24k), pending_polish: true },
  });
  return row;
}

const WRITERS: Record<BuybackKind, (tx: Tx, b: BuybackIn, ctx: BuyCtx) => Promise<BuybackRow>> = {
  PURE_GOLD: buyPureGold,
  COIN: (tx, b, ctx) => buyUnit(tx, 'COIN', b, ctx),
  OUNCE: (tx, b, ctx) => buyUnit(tx, 'OUNCE', b, ctx),
  USED_PRODUCT: buyUsedProduct,
};

/**
 * Python's order inside the transaction: the kind's rows and ledger rows, the stale-rate ack (chained right after them), then
 * the posting. Lock order: the coin or bar row, the inventory head (the appends), the GL head (inside postBuyback).
 */
export async function createBuyback(tx: Tx, b: BuybackIn, ctx: BuyCtx): Promise<BuybackRow> {
  const row = await WRITERS[b.kind](tx, b, ctx);
  await recordStaleRateAck(tx, { actorUserId: ctx.actorId, rate: ctx.rate, refType: 'walkin_buyback', refId: row.id, context: 'BUYBACK', ack: b.stale_rate_ack });
  // occurred_at is nullable in the schema but comes from RETURNING on a defaultNow() column
  const doc = { id: row.id, occurredAt: row.occurredAt!, karat: row.karat, weightGrams: row.weightGrams, buyPriceUsd: row.buyPriceUsd };
  await postBuyback(tx, doc, ctx.actorId);
  return row;
}
