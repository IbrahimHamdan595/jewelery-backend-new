import { eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { products, supplierPurchaseItems, supplierPurchases, supplieritemkindEnum, supplierpurchasemodeEnum } from '../db/schema.js';
import { UNIT } from './adjustments.js';
import { INT4_MAX, parseChoice } from './fields.js';
import { postSupplierPurchase, type SupplierPurchaseDoc } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { nextItemCode } from './item-code.js';
import { parseKarat, type Karat } from './karat.js';
import { LOT_GRAMS_MAX, checkDraw, consumeFromLot, createLot, lockLots, type Draw, type LotLeft, type LotRow } from './lots.js';
import { Dec, toScale } from './money.js';
import { lockStockRows } from './orders.js';
import { balanceRef, growBalance, lockSupplier, type BalanceKey, type SupplierRow } from './supplier-balances.js';

export type PurchaseRow = typeof supplierPurchases.$inferSelect;
export type PurchaseItemRow = typeof supplierPurchaseItems.$inferSelect;
type Mode = (typeof supplierpurchasemodeEnum.enumValues)[number];
type ItemKind = (typeof supplieritemkindEnum.enumValues)[number];
type UnitRow = (typeof UNIT)['COIN_STOCK']['table']['$inferSelect'];
/** Grams by karat at scale 3, in the order the keys were first seen. */
type Grams = Record<string, string>;

/** The PRODUCT item's spec: Phase 5's create rules, every key optional and no defaults. Python's presence texts are raised here. */
export type ProductSpec = {
  name_en?: string;
  name_ar?: string;
  category?: string;
  category_id?: string | null;
  karat?: string;
  weight_grams?: string;
  margin_percent?: string;
  making_charge?: string;
  photos?: { url: string; isHero?: boolean; order?: number }[];
  stone_cost_usd?: string | null;
};
type PurchaseItemIn = {
  item_kind: string;
  unit_cost_usd: string;
  notes: string | null;
  product: ProductSpec | null;
  coin_type_id: string | null;
  ounce_type_id: string | null;
  quantity: number | null;
  weight_grams: string | null;
  karat: string | null;
  lot_label?: string | null;
};
/** The parsed body: cash at 2 places, grams at 3. */
export type PurchaseIn = {
  occurred_at: string | null;
  payment_mode: string;
  trade_markup_per_gram: string | null;
  total_cash_due: string;
  total_grams_due_by_karat: Record<string, string>;
  cash_paid_at_creation: string;
  gold_payments_at_creation: Draw[];
  items: PurchaseItemIn[];
  notes: string | null;
};

const PRODUCT_KEYS = ['name_en', 'category', 'karat', 'weight_grams', 'margin_percent', 'making_charge'] as const;
type FullSpec = ProductSpec & Required<Pick<ProductSpec, (typeof PRODUCT_KEYS)[number]>>;

/** One checked line: what its stock-in writes and what its item row carries (Python sets quantity on coins and bars only). */
type Line = { it: PurchaseItemIn; kind: ItemKind; karat: Karat; grams: string; quantity: number | null; typeId: string | null; spec: FullSpec | null; stone: string | null };
type Plan = { supplier: SupplierRow; mode: Mode; gramsDue: Grams; gramsPaid: Grams; lines: Line[] };

const UNIT_KIND = {
  COIN: { idKey: 'coin_type_id', label: 'Coin type', stock: 'COIN_STOCK', rows: 'coins' },
  OUNCE: { idKey: 'ounce_type_id', label: 'Ounce type', stock: 'OUNCE_STOCK', rows: 'ounces' },
} as const;
type Units = { coins: Map<string, UnitRow>; ounces: Map<string, UnitRow> };

const typeIds = (items: readonly PurchaseItemIn[], kind: 'COIN' | 'OUNCE'): string[] =>
  items.flatMap((i) => {
    const id = i[UNIT_KIND[kind].idKey];
    return i.item_kind === kind && id ? [id] : [];
  });

function checkMode(b: PurchaseIn): Mode {
  const mode = parseChoice(supplierpurchasemodeEnum.enumValues, b.payment_mode, `Invalid payment_mode '${b.payment_mode}'`);
  const due = new Dec(b.total_cash_due);
  const paid = new Dec(b.cash_paid_at_creation);
  if (paid.gt(due)) throw new HttpError(422, `cash_paid_at_creation (${b.cash_paid_at_creation}) exceeds total_cash_due (${b.total_cash_due})`);
  // Python's truthiness: any due key, even "0", is a gold due
  if (mode === 'CASH' && (b.gold_payments_at_creation.length > 0 || Object.keys(b.total_grams_due_by_karat).length > 0)) {
    throw new HttpError(422, 'CASH payment_mode rejects any gold payments or gold dues');
  }
  if (mode === 'GOLD' && !(paid.isZero() && due.isZero())) throw new HttpError(422, 'GOLD payment_mode rejects any cash dues or cash payments');
  return mode;
}

/** The draws in the order sent, then each karat's overpay check; grams paid per karat, first seen first. */
function checkDraws(draws: readonly Draw[], lots: Map<string, LotRow>, due: Grams): Grams {
  const left: LotLeft = new Map();
  const paid = new Map<Karat, Dec>();
  for (const g of draws) {
    const karat = checkDraw(g, lots, left);
    paid.set(karat, (paid.get(karat) ?? new Dec(0)).plus(g.grams));
  }
  for (const [k, p] of paid) {
    const d = due[k] ?? '0.000';
    if (p.gt(d)) throw new HttpError(422, `Gold paid ${toScale(p, 3)} ${k} exceeds total due ${d} ${k} on this purchase`);
  }
  return Object.fromEntries([...paid].map(([k, p]) => [k, toScale(p, 3)]));
}

const line = (it: PurchaseItemIn, kind: ItemKind, karat: Karat, grams: string, more: Partial<Line> = {}): Line => ({
  it, kind, karat, grams, quantity: null, typeId: null, spec: null, stone: null, ...more,
});

function pureGoldLine(it: PurchaseItemIn): Line {
  // Python's `not karat`: null and '' alike
  if (it.weight_grams === null || !it.karat) throw new HttpError(422, 'PURE_GOLD item requires weight_grams and karat');
  return line(it, 'PURE_GOLD', parseKarat(it.karat), it.weight_grams);
}

/** Python wrote past the item's numeric(10,3) weight or the type's int4 stock and answered 500; refused before anything is written. */
function assertFits(grams: string, qtyAfter: number): void {
  const tooLarge = (field: string, value: string, max: string) => new HttpError(422, `Purchase is too large: ${field} ${value} is above ${max}.`);
  if (new Dec(grams).gt(LOT_GRAMS_MAX)) throw tooLarge('weight_grams', grams, LOT_GRAMS_MAX);
  if (qtyAfter > INT4_MAX) throw tooLarge('on_hand_qty', String(qtyAfter), String(INT4_MAX));
}

/** `onHand` carries each type's stock after the earlier lines of this purchase. */
function unitLine(kind: 'COIN' | 'OUNCE', it: PurchaseItemIn, units: Units, onHand: Map<string, number>): Line {
  const u = UNIT_KIND[kind];
  const typeId = it[u.idKey];
  const q = it.quantity;
  if (!typeId || !q) throw new HttpError(422, `${kind} item requires ${u.idKey} and quantity`);
  const t = units[u.rows].get(typeId);
  if (!t) throw new HttpError(404, `${u.label} ${typeId} not found`);
  const grams = toScale(new Dec(t.weightGrams).times(q), 3);
  const key = `${kind}:${t.id}`;
  const qtyAfter = (onHand.get(key) ?? t.onHandQty) + q;
  assertFits(grams, qtyAfter);
  onHand.set(key, qtyAfter);
  return line(it, kind, t.karat, grams, { quantity: q, typeId: t.id });
}

function fullSpec(spec: ProductSpec | null): FullSpec {
  // Python's `not product`: null and {} alike (unknown keys are kept by the schema, so {"x": 1} is not empty, as in Python)
  if (!spec || Object.keys(spec).length === 0) throw new HttpError(422, 'PRODUCT item requires `product` spec');
  const missing = PRODUCT_KEYS.find((k) => spec[k] === undefined);
  if (missing) throw new HttpError(422, `PRODUCT item \`product\` missing '${missing}'`);
  return spec as FullSpec;
}

function productLine(it: PurchaseItemIn): Line {
  const spec = fullSpec(it.product);
  const karat = parseKarat(spec.karat);
  const stone = spec.stone_cost_usd ?? null;
  if (stone !== null && new Dec(stone).gt(it.unit_cost_usd)) throw new HttpError(422, `Stone cost ${stone} is above the item's cost ${it.unit_cost_usd}.`);
  return line(it, 'PRODUCT', karat, spec.weight_grams, { spec, stone });
}

function checkLine(it: PurchaseItemIn, units: Units, onHand: Map<string, number>): Line {
  const kind = parseChoice(supplieritemkindEnum.enumValues, it.item_kind, `Invalid item_kind '${it.item_kind}'`);
  if (kind === 'PURE_GOLD') return pureGoldLine(it);
  if (kind === 'PRODUCT') return productLine(it);
  return unitLine(kind, it, units, onHand);
}

/** R1: a stone is booked against cash, so the pieces' stones cannot pass the cash due (in GOLD mode the due is 0). */
function assertStonesFit(lines: readonly Line[], cashDue: string): void {
  const stones = lines.reduce((sum, l) => sum.plus(l.stone ?? 0), new Dec(0));
  if (stones.gt(cashDue)) throw new HttpError(422, `Stone cost ${toScale(stones, 2)} is above the purchase's cash due ${cashDue}.`);
}

/**
 * CASH buys the goods for the cash due: the ledger books the due, the stock carries the item costs, so they must agree
 * (a gap would sit in metal inventory with no gold behind it). A purchase with no items stays a plain cash bill.
 */
function assertCostsMatchDue(lines: readonly Line[], due: string): void {
  if (lines.length === 0) return;
  const items = lines.reduce((sum, l) => sum.plus(new Dec(l.it.unit_cost_usd).times(l.quantity ?? 1)), new Dec(0));
  if (!items.eq(due)) throw new HttpError(422, `The item costs add up to ${toScale(items, 2)}, but total_cash_due is ${due}. They must match.`);
}

/** Every lock (R4: lots, coin types, ounce types, then the supplier), then every check in Python's refusal order. Writes nothing. */
async function checkPurchase(tx: Tx, supplierId: string, b: PurchaseIn): Promise<Plan> {
  const lots = await lockLots(tx, b.gold_payments_at_creation.map((g) => g.lot_id));
  // an absent type is missing from the map; its 404 comes at its item's turn
  const { coins, ounces } = await lockStockRows(tx, { products: [], coins: typeIds(b.items, 'COIN'), ounces: typeIds(b.items, 'OUNCE') });
  const units = { coins, ounces };
  const supplier = await lockSupplier(tx, supplierId);
  if (!supplier?.isActive) throw new HttpError(404, 'Supplier not found or inactive');
  const mode = checkMode(b);
  const gramsDue = Object.fromEntries(Object.entries(b.total_grams_due_by_karat).map(([k, v]) => [parseKarat(k), v]));
  const gramsPaid = checkDraws(b.gold_payments_at_creation, lots, gramsDue);
  const onHand = new Map<string, number>();
  const lines = b.items.map((it) => checkLine(it, units, onHand));
  assertStonesFit(lines, b.total_cash_due);
  if (mode === 'CASH') assertCostsMatchDue(lines, b.total_cash_due);
  return { supplier, mode, gramsDue, gramsPaid, lines };
}

async function insertPurchase(tx: Tx, p: Plan, b: PurchaseIn, actorId: string): Promise<PurchaseRow> {
  const [row] = await tx
    .insert(supplierPurchases)
    .values({
      id: newId(), supplierId: p.supplier.id, paymentMode: p.mode, tradeMarkupPerGram: b.trade_markup_per_gram, totalCashDue: b.total_cash_due,
      totalGramsDueByKarat: p.gramsDue, cashPaidAtCreation: b.cash_paid_at_creation, gramsPaidAtCreationByKarat: p.gramsPaid, notes: b.notes,
      createdByUserId: actorId,
      // R24: null means the column default (Python sets it only `if body.occurred_at`)
      occurredAt: b.occurred_at ?? undefined,
    })
    .returning();
  if (!row) throw new Error('purchase not inserted');
  return row;
}

/**
 * Python's fields. The stone (open point 2 (a)) is copied and taken out of the cost, so a sale relieves exactly what came in.
 * No PRODUCT_CREATED row: the purchase item is the history row, as in Python.
 */
async function insertPiece(tx: Tx, l: Line, spec: FullSpec, purchaseId: string): Promise<string> {
  const id = newId();
  await tx.insert(products).values({
    id, code: await nextItemCode(tx, 'PRODUCT', l.karat), nameEn: spec.name_en, nameAr: spec.name_ar ?? '', category: spec.category,
    categoryId: spec.category_id ?? null, karat: l.karat, weightGrams: spec.weight_grams, marginPercent: spec.margin_percent,
    makingCharge: spec.making_charge, photos: spec.photos ?? [], isActive: true, isUsed: false,
    costBasisUsd: toScale(new Dec(l.it.unit_cost_usd).minus(l.stone ?? 0), 2), stoneCostUsd: l.stone, status: 'AVAILABLE', onHandQty: 1,
    sourceRefType: 'supplier_purchase', sourceRefId: purchaseId,
  });
  return id;
}

/** R2: every piece before the first ledger append, so a purchase waiting on its category's FK lock holds no inventory head. */
async function insertPieces(tx: Tx, lines: readonly Line[], purchaseId: string): Promise<Array<string | null>> {
  const ids: Array<string | null> = [];
  for (const l of lines) ids.push(l.spec ? await insertPiece(tx, l, l.spec, purchaseId) : null);
  return ids;
}

type Owed = { key: BalanceKey; delta: string; before: string; after: string };

/** CASH, then each GOLD karat in the body's order, positive amounts only (Python's `> 0`). The upserts lock the rows before the first append (S11). */
async function growBalances(tx: Tx, p: Plan, b: PurchaseIn): Promise<Owed[]> {
  const supplierId = p.supplier.id;
  const deltas: Array<[BalanceKey, Dec]> = [[{ supplierId, unit: 'CASH', karat: '' }, new Dec(b.total_cash_due).minus(b.cash_paid_at_creation)]];
  for (const [k, due] of Object.entries(p.gramsDue)) deltas.push([{ supplierId, unit: 'GOLD', karat: k }, new Dec(due).minus(p.gramsPaid[k] ?? 0)]);
  const owed: Owed[] = [];
  for (const [key, d] of deltas.filter(([, x]) => x.gt(0))) {
    const delta = toScale(d, 3);
    owed.push({ key, delta, ...(await growBalance(tx, key, delta)) });
  }
  return owed;
}

/** The line's stock: a new SUPPLIER lot (carry d), more coins or bars under the type lock, or the piece inserted earlier. Returns the item row's reference. */
async function stockIn(tx: Tx, l: Line, pieceId: string | null, purchaseId: string, actorId: string): Promise<Partial<PurchaseItemRow>> {
  if (l.kind === 'PRODUCT') return { productId: pieceId };
  if (l.kind === 'PURE_GOLD') {
    const lot = await createLot(
      tx,
      { karat: l.karat, grams: l.grams, cost: l.it.unit_cost_usd, source: 'SUPPLIER', refType: 'supplier_purchase', refId: purchaseId, notes: `From supplier purchase ${purchaseId}`, label: l.it.lot_label },
      { from_purchase_id: purchaseId },
      actorId,
    );
    return { lotId: lot.id };
  }
  const { table } = UNIT[UNIT_KIND[l.kind].stock];
  await tx.update(table).set({ onHandQty: sql`${table.onHandQty} + ${l.quantity}`, updatedAt: sql`now()` }).where(eq(table.id, l.typeId!));
  return l.kind === 'COIN' ? { coinTypeId: l.typeId } : { ounceTypeId: l.typeId };
}

/** Each line's stock-in in the order sent, then the item rows (the coin and bar history Phase 7's unitDrifts reads, carry e). */
async function insertItems(tx: Tx, lines: readonly Line[], pieceIds: Array<string | null>, purchaseId: string, actorId: string): Promise<PurchaseItemRow[]> {
  const rows: Array<typeof supplierPurchaseItems.$inferInsert> = [];
  for (const [i, l] of lines.entries()) {
    const ref = await stockIn(tx, l, pieceIds[i] ?? null, purchaseId, actorId);
    rows.push({ id: newId(), purchaseId, itemKind: l.kind, unitCostUsd: l.it.unit_cost_usd, notes: l.it.notes, karat: l.karat, weightGrams: l.grams, quantity: l.quantity, ...ref });
  }
  if (rows.length === 0) return [];
  // Postgres does not promise RETURNING order: put the rows back in the order sent
  const byId = new Map((await tx.insert(supplierPurchaseItems).values(rows).returning()).map((r) => [r.id, r]));
  return rows.map((r) => byId.get(r.id)!);
}

async function appendEvents(tx: Tx, p: Plan, b: PurchaseIn, owed: readonly Owed[], purchaseId: string, actorId: string): Promise<void> {
  for (const o of owed) {
    await appendInventoryEvent(tx, {
      eventType: INVENTORY_EVENT.SUPPLIER_BALANCE_CHANGED, actorUserId: actorId, refType: 'supplier_balance', refId: balanceRef(o.key),
      payload: {
        supplier_id: o.key.supplierId, unit: o.key.unit, karat: o.key.karat || null, delta: o.delta, before: o.before, after: o.after,
        reason: 'purchase', purchase_id: purchaseId,
      },
    });
  }
  const markup = b.trade_markup_per_gram;
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.SUPPLIER_PURCHASE, actorUserId: actorId, refType: 'supplier_purchase', refId: purchaseId,
    payload: {
      supplier_id: p.supplier.id, supplier_name: p.supplier.name, payment_mode: p.mode, total_cash_due: b.total_cash_due,
      total_grams_due_by_karat: p.gramsDue, cash_paid_at_creation: b.cash_paid_at_creation, grams_paid_at_creation_by_karat: p.gramsPaid,
      // Python's truthiness: absent and zero both print null
      trade_markup_per_gram: markup !== null && !new Dec(markup).isZero() ? markup : null,
      items: b.items.length,
    },
  });
}

const purchaseDoc = (row: PurchaseRow, p: Plan): SupplierPurchaseDoc => ({
  // occurred_at is nullable in the schema but comes from RETURNING on a defaultNow() column
  id: row.id, occurredAt: row.occurredAt!, totalCashDue: row.totalCashDue, cashPaid: row.cashPaidAtCreation, gramsDue: p.gramsDue, gramsPaid: p.gramsPaid,
  items: p.lines.map((l) => ({ karat: l.karat, grams: l.grams, cost: toScale(new Dec(l.it.unit_cost_usd).times(l.quantity ?? 1), 2), stone: l.stone ?? '0.00' })),
});

/**
 * A supplier purchase: every lock and check first (nothing written on a refusal), then the purchase, the pieces (R2), the balance
 * upserts (S11), the draws, the stock-in and item rows, and the ledger rows in Python's order, then the GL entry.
 */
export async function createPurchase(
  tx: Tx,
  supplierId: string,
  b: PurchaseIn,
  actorId: string,
): Promise<{ purchase: PurchaseRow; items: PurchaseItemRow[]; doc: SupplierPurchaseDoc }> {
  const plan = await checkPurchase(tx, supplierId, b);
  const purchase = await insertPurchase(tx, plan, b, actorId);
  const pieceIds = await insertPieces(tx, plan.lines, purchase.id);
  const owed = await growBalances(tx, plan, b);
  for (const g of b.gold_payments_at_creation) {
    await consumeFromLot(tx, { lotId: g.lot_id, grams: g.grams, refType: 'supplier_purchase', refId: purchase.id, actorId });
  }
  const items = await insertItems(tx, plan.lines, pieceIds, purchase.id, actorId);
  await appendEvents(tx, plan, b, owed, purchase.id, actorId);
  const doc = purchaseDoc(purchase, plan);
  await postSupplierPurchase(tx, doc, actorId);
  return { purchase, items, doc };
}
