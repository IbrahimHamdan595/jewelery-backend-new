import { asc, eq, inArray, sql } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/client.js';
import { coinTypes, customers, orderItems, orders, products, users } from '../db/schema.js';
import type { Config } from '../config.js';
import { UNIT, productStatusAfter } from './adjustments.js';
import { createSaleInvoice, lockCreditCustomer, lockSaleInvoice, voidSaleInvoice, type SaleInvoiceIn, type SaleInvoiceLock } from './ar.js';
import { beirutDate } from './daterange.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { nextDocNo, type PostedEntry } from './gl.js';
import { postItemRefund, postSale, postSaleVoid, type PaymentMethod } from './gl-postings.js';
import { assertRateAcceptable, recordStaleRateAck, type StaleRateAck } from './gold-guard.js';
import { currentRate, readRateRow, type CurrentRate } from './gold-rate.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { KARAT_PURITY, type Karat } from './karat.js';
import { PRICE_MAX } from './lots.js';
import { Dec, fixedHalfEven, money, roundHalfEven } from './money.js';
import { priceProduct, priceUnit } from './pricing.js';
import { getSettings, type SettingsRow } from './settings.js';

export type OrderRow = typeof orders.$inferSelect;
export type LineRow = typeof orderItems.$inferSelect;
export type LoadedOrder = OrderRow & { cashier: { id: string; name: string; email: string }; items: LineRow[] };

/** The order, its cashier and its lines in cart order; Python-era lines (no line_no) follow, in a stable but arbitrary order. */
export async function loadOrder(q: DbOrTx, id: string): Promise<LoadedOrder | undefined> {
  const [row] = await q
    .select({ order: orders, cashier: { id: users.id, name: users.name, email: users.email } })
    .from(orders)
    .innerJoin(users, eq(users.id, orders.cashierId))
    .where(eq(orders.id, id));
  if (!row) return undefined;
  const items = await q
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, id))
    .orderBy(sql`${orderItems.lineNo} ASC NULLS LAST`, asc(orderItems.createdAt), asc(orderItems.id));
  return { ...row.order, cashier: row.cashier, items };
}

export type ProductRow = typeof products.$inferSelect;
export type UnitRow = typeof coinTypes.$inferSelect;
type StockRows = { products: Map<string, ProductRow>; coins: Map<string, UnitRow>; ounces: Map<string, UnitRow> };

const byId = <T extends { id: string }>(rows: T[]): Map<string, T> => new Map(rows.map((r) => [r.id, r]));

/**
 * Locks every named stock row FOR NO KEY UPDATE (order lines, purchase items and buybacks point at them by FK), one statement per
 * table in the order products, coin types, bars, each de-duplicated and sorted by id in the statement. Phase 11's purchases
 * rely on this order; do not change it. Rows that do not exist are simply absent from the maps.
 */
export async function lockStockRows(tx: Tx, ids: { products: string[]; coins: string[]; ounces: string[] }): Promise<StockRows> {
  const some = (xs: string[]) => [...new Set(xs)];
  const lockUnits = async (table: typeof coinTypes, want: string[]): Promise<Map<string, UnitRow>> =>
    want.length === 0 ? new Map() : byId(await tx.select().from(table).where(inArray(table.id, some(want))).orderBy(table.id).for('no key update'));
  const prods = some(ids.products);
  const found = prods.length === 0 ? [] : await tx.select().from(products).where(inArray(products.id, prods)).orderBy(products.id).for('no key update');
  return { products: byId(found), coins: await lockUnits(UNIT.COIN_STOCK.table, ids.coins), ounces: await lockUnits(UNIT.OUNCE_STOCK.table, ids.ounces) };
}

/** Python's `_cogs_cost_for_item`: a product's tracked cost × quantity, else the rate × grams × purity × quantity; half-even 2. */
export function lineCost(
  line: { itemKind: 'PRODUCT' | 'COIN' | 'OUNCE'; karat: Karat; weightGrams: string; goldRateAtSale: string; quantity: number },
  productCost: string | null,
): string {
  const base = line.itemKind === 'PRODUCT' && productCost !== null ? new Dec(productCost) : new Dec(line.goldRateAtSale).times(line.weightGrams).times(KARAT_PURITY[line.karat]);
  return fixedHalfEven(base.times(line.quantity), 2);
}

type CheckoutLine = {
  item_kind: string;
  product_id: string | null;
  coin_type_id: string | null;
  ounce_type_id: string | null;
  quantity: number;
};
export type CheckoutIn = {
  items: CheckoutLine[];
  payment_method: PaymentMethod;
  customer_name: string | null;
  customer_id: string | null;
  /** `value` the exact decimal, `text` as sent (it prints in the 422). */
  discount_percent: { value: string; text: string };
  stale_rate_ack?: StaleRateAck | null;
};
type CheckoutCtx = { actorId: string; gold: Config['gold'] };

const UNIT_LINE = {
  COIN: { idKey: 'coin_type_id', pool: 'coins', ref: 'coin_type', event: INVENTORY_EVENT.SALE_COIN },
  OUNCE: { idKey: 'ounce_type_id', pool: 'ounces', ref: 'ounce_type', event: INVENTORY_EVENT.SALE_OUNCE },
} as const;
const UNIT_QTY_CAP = 100;

type Sold = {
  item: Omit<typeof orderItems.$inferInsert, 'id' | 'orderId' | 'lineNo'>;
  total: Dec;
  stock: { table: Pool; id: string };
  event: { eventType: string; refType: string; refId: string; payload: Record<string, string | number> };
};
type Pool = 'products' | 'coins' | 'ounces';
type Walk = { st: StockRows; counts: Record<Pool, Map<string, number>>; rate24k: string; settings: SettingsRow };

const bad = (status: number, msg: string) => new HttpError(status, msg);

/** Takes `q` from the running count of one row (the same row twice sees the first line's sale); returns the count left. */
function take(w: Walk, pool: Pool, id: string, onHand: number, q: number, code: string): number {
  const have = w.counts[pool].get(id) ?? onHand;
  if (have < q) throw bad(409, `Insufficient stock for ${code}: requested ${q}, on hand ${have}`);
  w.counts[pool].set(id, have - q);
  return have - q;
}

function sellProduct(l: CheckoutLine, w: Walk): Sold {
  if (!l.product_id) throw bad(400, 'PRODUCT line requires product_id');
  if (l.quantity < 1) throw bad(400, 'quantity must be >= 1');
  const p = w.st.products.get(l.product_id);
  if (!p || !p.isActive) throw bad(400, `Invalid product ${l.product_id}`);
  if (p.status === 'MELTED' || p.status === 'INACTIVE') throw bad(409, `Product ${p.code} is not available (status=${p.status})`);
  const left = take(w, 'products', p.id, p.onHandQty, l.quantity, p.code);
  const unit = priceProduct(p, w.rate24k, w.settings).finalPrice;
  const total = new Dec(unit).times(l.quantity);
  const rate = money(w.rate24k);
  const cols = { itemKind: 'PRODUCT', productId: p.id, quantity: l.quantity, productCode: p.code, productName: p.nameEn, karat: p.karat, weightGrams: p.weightGrams, goldRateAtSale: rate } as const;
  const status = productStatusAfter(left);
  return {
    item: {
      ...cols, marginPercent: p.marginPercent, makingCharge: p.makingCharge, finalPrice: total.toFixed(2),
      stoneValueAtSale: p.stoneValueUsd, stoneCostAtSale: p.stoneCostUsd, costBasisUsd: lineCost(cols, p.costBasisUsd),
    },
    total,
    stock: { table: 'products', id: p.id },
    event: {
      eventType: INVENTORY_EVENT.SALE_PRODUCT, refType: 'product', refId: p.id,
      payload: {
        product_code: p.code, karat: p.karat, weight_grams: p.weightGrams, quantity: l.quantity, unit_price: unit, line_total: total.toFixed(2),
        gold_rate_at_sale: rate, stone_value: money(p.stoneValueUsd ?? '0'), qty_after: left, status_after: status,
      },
    },
  };
}

function sellUnit(kind: 'COIN' | 'OUNCE', l: CheckoutLine, w: Walk): Sold {
  const u = UNIT_LINE[kind];
  const id = l[u.idKey];
  if (!id) throw bad(400, `${kind} line requires ${u.idKey}`);
  if (l.quantity < 1) throw bad(400, 'quantity must be >= 1');
  if (l.quantity > UNIT_QTY_CAP) throw bad(422, `quantity must be <= ${UNIT_QTY_CAP} per line`);
  const row = w.st[u.pool].get(id);
  if (!row || !row.isActive) throw bad(400, `Invalid ${u.ref} ${id}`);
  const left = take(w, u.pool, row.id, row.onHandQty, l.quantity, row.code);
  const unit = priceUnit(row, w.rate24k).finalPrice;
  const total = new Dec(unit).times(l.quantity);
  const rate = money(w.rate24k);
  const cols = { itemKind: kind, quantity: l.quantity, productCode: row.code, productName: row.nameEn, karat: row.karat, weightGrams: row.weightGrams, goldRateAtSale: rate } as const;
  return {
    item: {
      ...cols, ...(kind === 'COIN' ? { coinTypeId: row.id } : { ounceTypeId: row.id }),
      marginPercent: row.marginMode === 'PERCENT' ? row.marginValue : '0', makingCharge: '0', finalPrice: total.toFixed(2), costBasisUsd: lineCost(cols, null),
    },
    total,
    stock: { table: u.pool, id: row.id },
    event: {
      eventType: u.event, refType: u.ref, refId: row.id,
      payload: { code: row.code, quantity: l.quantity, unit_price: unit, line_total: total.toFixed(2), gold_rate_at_sale: rate, qty_after: left },
    },
  };
}

function sellLine(l: CheckoutLine, w: Walk): Sold {
  if (l.item_kind === 'PRODUCT') return sellProduct(l, w);
  if (l.item_kind === 'COIN' || l.item_kind === 'OUNCE') return sellUnit(l.item_kind, l, w);
  throw bad(400, `Unknown item_kind '${l.item_kind}'`);
}

/** The stock ids a line names, by table (a line of an unknown kind names none). */
function stockIds(items: CheckoutLine[]): { products: string[]; coins: string[]; ounces: string[] } {
  const pick = (kind: string, id: (l: CheckoutLine) => string | null) => items.filter((l) => l.item_kind === kind).flatMap((l) => (id(l) ? [id(l)!] : []));
  return { products: pick('PRODUCT', (l) => l.product_id), coins: pick('COIN', (l) => l.coin_type_id), ounces: pick('OUNCE', (l) => l.ounce_type_id) };
}

/** VAT and discount on the pre-discount subtotal, half-even 2 (Python's quantize); the LBP total from the settings' rate. */
function orderTotals(subtotal: Dec, s: { vatPercent: string; lbpExchangeRate: string }, discountPercent: string) {
  const vat = roundHalfEven(subtotal.times(s.vatPercent).div(100), 2);
  const discount = roundHalfEven(subtotal.times(discountPercent).div(100), 2);
  const total = subtotal.plus(vat).minus(discount);
  return { vat: vat.toFixed(2), discount: discount.toFixed(2), total: total.toFixed(2), lbp: roundHalfEven(total.times(s.lbpExchangeRate), 2).toFixed(2) };
}

function assertDiscount(d: CheckoutIn['discount_percent'], max: string): void {
  if (new Dec(d.value).lt(0)) throw bad(422, 'discount_percent must be >= 0');
  if (new Dec(d.value).gt(max)) throw bad(422, `Discount ${d.text}% exceeds the maximum allowed ${max}%`);
}

/** The gold rate is read here, uncached, so a sale never prices off a rate older than its own transaction. */
async function readRate(tx: Tx, gold: Config['gold'], ack: StaleRateAck | null | undefined): Promise<CurrentRate> {
  const rate = currentRate(await readRateRow(tx), gold);
  assertRateAcceptable(rate, ack);
  return rate;
}

async function updateStock(tx: Tx, w: Pick<Walk, 'counts'>): Promise<void> {
  for (const [id, left] of w.counts.products) {
    await tx.update(products).set({ onHandQty: left, status: productStatusAfter(left), updatedAt: sql`now()` }).where(eq(products.id, id));
  }
  for (const [pool, t] of [['coins', UNIT.COIN_STOCK.table], ['ounces', UNIT.OUNCE_STOCK.table]] as const) {
    for (const [id, left] of w.counts[pool]) await tx.update(t).set({ onHandQty: left, updatedAt: sql`now()` }).where(eq(t.id, id));
  }
}

/** Point-of-sale checkout in Python's check order; every check runs before the first write. Returns the new order's id. */
export async function checkout(tx: Tx, b: CheckoutIn, ctx: CheckoutCtx): Promise<string> {
  const settings = await getSettings(tx);
  if (!settings) throw bad(500, 'Settings not configured');
  if (b.items.length === 0) throw bad(400, 'Order must have at least one item');
  const rate = await readRate(tx, ctx.gold, b.stale_rate_ack);
  const w: Walk = { st: await lockStockRows(tx, stockIds(b.items)), counts: { products: new Map(), coins: new Map(), ounces: new Map() }, rate24k: rate.rate24k, settings };
  const sold = b.items.map((l) => sellLine(l, w));
  assertDiscount(b.discount_percent, settings.maxDiscountPercent);
  const subtotal = sold.reduce((sum, s) => sum.plus(s.total), new Dec(0));
  const t = orderTotals(subtotal, settings, b.discount_percent.value);
  if (subtotal.gt(PRICE_MAX)) throw bad(422, `Order total ${subtotal.toFixed(2)} is above ${PRICE_MAX}.`);
  if (new Dec(t.total).gt(PRICE_MAX)) throw bad(422, `Order total ${t.total} is above ${PRICE_MAX}.`); // total_usd is numeric(12,2) too; VAT can push a legal subtotal over
  await checkCustomer(tx, b, t.total);
  const { rows } = await tx.execute<{ now: string }>(sql`SELECT now() AS now`);
  const orderNumber = await nextDocNo(tx, 'ORD', beirutDate(rows[0]!.now));
  const [order] = await tx
    .insert(orders)
    .values({
      id: newId(), orderNumber, status: 'COMPLETED', paymentMethod: b.payment_method, customerName: b.customer_name, customerId: b.customer_id,
      cashierId: ctx.actorId, subtotal: subtotal.toFixed(2), vatPercent: settings.vatPercent, vatAmount: t.vat, discountPercent: b.discount_percent.value,
      discountAmount: t.discount, totalUsd: t.total, totalLbp: t.lbp, lbpExchangeRate: settings.lbpExchangeRate,
    })
    .returning();
  if (!order) throw new Error('order not inserted');
  const lines = (await tx
    .insert(orderItems)
    .values(sold.map((s, i) => ({ ...s.item, id: newId(), orderId: order.id, lineNo: i + 1 })))
    .returning()).sort((a, c) => a.lineNo! - c.lineNo!);
  await updateStock(tx, w);
  for (const s of sold) {
    await appendInventoryEvent(tx, { ...s.event, actorUserId: ctx.actorId, payload: { ...s.event.payload, order_id: order.id, order_number: orderNumber } });
  }
  await recordStaleRateAck(tx, { actorUserId: ctx.actorId, rate, refType: 'order', refId: order.id, context: 'ORDER', ack: b.stale_rate_ack });
  const posted = await postSale(tx, saleDoc(order, lines), ctx.actorId);
  if (order.paymentMethod === 'CREDIT') await createSaleInvoice(tx, saleInvoice(order, lines, posted), ctx.actorId);
  return order.id;
}

/**
 * A credit sale needs a customer (`''` is missing too, Python's `not`) and passes its limit under the customer's lock (Phase 9),
 * after the stock rows and before the ORD counter. Any other sale only needs a named customer to exist.
 */
async function checkCustomer(tx: Tx, b: CheckoutIn, totalUsd: string): Promise<void> {
  if (b.payment_method === 'CREDIT') {
    if (!b.customer_id) throw bad(422, 'Credit sale requires a customer_id');
    await lockCreditCustomer(tx, b.customer_id, totalUsd);
    return;
  }
  if (b.customer_id === null) return;
  const [c] = await tx.select({ id: customers.id }).from(customers).where(eq(customers.id, b.customer_id));
  if (!c) throw bad(404, 'Customer not found');
}

/** The credit sale's AR invoice as stored: lines in cart order, linked to the sale's entry when auto-posting made one. */
function saleInvoice(o: OrderRow, lines: LineRow[], posted: PostedEntry | null): SaleInvoiceIn {
  return {
    order: { id: o.id, orderNumber: o.orderNumber, createdAt: o.createdAt, customerId: o.customerId!, subtotal: o.subtotal, vatAmount: o.vatAmount, totalUsd: o.totalUsd },
    items: lines.map((l) => ({ productName: l.productName, quantity: l.quantity, finalPrice: l.finalPrice })),
    glEntryId: posted?.entry.id ?? null,
  };
}

function saleDoc(o: OrderRow, lines: LineRow[]) {
  return {
    id: o.id, orderNumber: o.orderNumber, createdAt: o.createdAt, paymentMethod: o.paymentMethod, subtotal: o.subtotal, discountAmount: o.discountAmount,
    vatAmount: o.vatAmount, totalUsd: o.totalUsd,
    items: lines.map((l) => ({ karat: l.karat, weightGrams: l.weightGrams, quantity: l.quantity, makingCharge: l.makingCharge, costBasisUsd: l.costBasisUsd!, stoneCostAtSale: l.stoneCostAtSale })),
  };
}

type Restored = { line: LineRow; pool: Pool; row: ProductRow | UnitRow; qty: number; after: number };

const stockOf = (l: LineRow): { pool: Pool; id: string } | undefined => {
  if (l.itemKind === 'PRODUCT' && l.productId) return { pool: 'products', id: l.productId };
  if (l.itemKind === 'COIN' && l.coinTypeId) return { pool: 'coins', id: l.coinTypeId };
  if (l.itemKind === 'OUNCE' && l.ounceTypeId) return { pool: 'ounces', id: l.ounceTypeId };
  return undefined;
};

/** What each line puts back (`quantity − refunded_qty`), with running counts so one row named twice reads in sequence. A hard-deleted stock row restores nothing. */
function planRestore(st: StockRows, lines: LineRow[]): { counts: Walk['counts']; restored: Restored[] } {
  const counts: Walk['counts'] = { products: new Map(), coins: new Map(), ounces: new Map() };
  const restored: Restored[] = [];
  for (const line of lines) {
    const s = stockOf(line);
    const row = s && st[s.pool].get(s.id);
    if (!s || !row) continue;
    const qty = line.quantity - line.refundedQty;
    const after = (counts[s.pool].get(s.id) ?? row.onHandQty) + qty;
    counts[s.pool].set(s.id, after);
    restored.push({ line, pool: s.pool, row, qty, after });
  }
  return { counts, restored };
}

function voidLineEvent(r: Restored, order: { id: string; orderNumber: string }) {
  const tail = { reversal_of: `SALE_${r.line.itemKind}`, quantity_returned: r.qty, qty_after: r.after };
  const ids = { voided_order_id: order.id, voided_order_number: order.orderNumber };
  if (r.pool === 'products') {
    return { refType: 'product', payload: { product_code: r.row.code, ...tail, status_after: productStatusAfter(r.after), ...ids } };
  }
  return { refType: r.pool === 'coins' ? 'coin_type' : 'ounce_type', payload: { code: r.row.code, ...tail, ...ids } };
}

/** P5: a credit sale's invoice, locked after the stock rows (R1); a payment applied → 409. A credit order with no invoice (imported) voids like a cash one. */
async function lockCreditInvoice(tx: Tx, o: OrderRow): Promise<SaleInvoiceLock | undefined> {
  if (o.paymentMethod !== 'CREDIT') return undefined;
  const invoice = await lockSaleInvoice(tx, o.id);
  if (invoice?.paymentApplied) throw bad(409, 'Cannot void a credit sale after a payment has been applied to its invoice');
  return invoice;
}

/** Cancels a sale: the order → its stock rows → (credit) its invoice are locked, the stock goes back, the order is VOIDED, the ledger and the books follow (carries a, c, h). */
export async function voidOrder(tx: Tx, d: { orderId: string; reason: string; actorId: string }): Promise<void> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, d.orderId)).for('no key update');
  if (!order) throw bad(404, 'Order not found');
  if (order.status === 'VOIDED') throw bad(400, 'Order already voided');
  if (order.status !== 'COMPLETED') throw bad(400, 'Cannot void a refunded or partially-refunded order; refund the remaining items instead');
  const { items } = (await loadOrder(tx, order.id))!;
  const named = items.flatMap((l) => stockOf(l) ?? []);
  const idsOf = (pool: Pool) => named.filter((n) => n.pool === pool).map((n) => n.id);
  const st = await lockStockRows(tx, { products: idsOf('products'), coins: idsOf('coins'), ounces: idsOf('ounces') });
  const invoice = await lockCreditInvoice(tx, order);
  const { counts, restored } = planRestore(st, items);
  await updateStock(tx, { counts });
  const [done] = await tx
    .update(orders)
    .set({ status: 'VOIDED', voidedAt: sql`now()`, voidedBy: d.actorId, voidReason: d.reason })
    .where(eq(orders.id, order.id))
    .returning({ voidedAt: orders.voidedAt });
  if (invoice) await voidSaleInvoice(tx, invoice.id);
  const ev = { actorUserId: d.actorId };
  await appendInventoryEvent(tx, { ...ev, eventType: INVENTORY_EVENT.ORDER_VOID, refType: 'order', refId: order.id, payload: { order_number: order.orderNumber, reason: d.reason, items_reversed: restored.length } });
  for (const r of restored) {
    await appendInventoryEvent(tx, { ...ev, eventType: INVENTORY_EVENT.ORDER_VOID, refId: r.row.id, ...voidLineEvent(r, order) });
  }
  await postSaleVoid(tx, { order: { id: order.id, orderNumber: order.orderNumber }, at: done!.voidedAt! }, d.actorId);
}

/** Python's `_recompute_order_totals`: the order's own VAT %, discount % and LBP rate on what is left of each line. */
export function recomputeTotals(
  o: { vatPercent: string; discountPercent: string; lbpExchangeRate: string },
  lines: { finalPrice: string; refundedAmount: string }[],
) {
  const left = lines.reduce((sum, l) => sum.plus(l.finalPrice).minus(l.refundedAmount), new Dec(0));
  const t = orderTotals(left, o, o.discountPercent);
  return { subtotal: left.toFixed(2), vatAmount: t.vat, discountAmount: t.discount, totalUsd: t.total, totalLbp: t.lbp };
}

/** What the refund event wrote to the stock row, as the ledger payload's stock part; nothing when the row is gone. */
function refundStock(pool: Pool, row: ProductRow | UnitRow, qty: number): { counts: Walk['counts']; payload: Record<string, string | number> } {
  const counts: Walk['counts'] = { products: new Map(), coins: new Map(), ounces: new Map() };
  const after = row.onHandQty + qty;
  counts[pool].set(row.id, after);
  const payload: Record<string, string | number> = pool === 'products' ? { product_code: row.code, quantity_returned: qty, qty_after: after, status_after: productStatusAfter(after) } : { code: row.code, quantity_returned: qty, qty_after: after };
  return { counts, payload };
}

/** The quantity to refund, judged against what the locked line has left. */
function refundQty(line: LineRow, asked: number | null): number {
  const remaining = line.quantity - line.refundedQty;
  if (remaining <= 0) throw bad(400, 'This line item is already fully refunded');
  const qty = asked ?? remaining;
  if (qty < 1) throw bad(422, 'quantity must be >= 1');
  if (qty > remaining) throw bad(409, `Cannot refund ${qty}; only ${remaining} unit(s) remaining on this line`);
  return qty;
}

/** Locks the line's one stock row and puts `qty` back; the row and the ledger payload's stock part (empty when the row is gone). */
async function returnStock(tx: Tx, line: LineRow, qty: number): Promise<{ row?: ProductRow | UnitRow; payload?: Record<string, string | number> }> {
  const named = stockOf(line);
  if (!named) return {};
  const st = await lockStockRows(tx, { products: [], coins: [], ounces: [], [named.pool]: [named.id] });
  const row = st[named.pool].get(named.id);
  if (!row) return {};
  const stock = refundStock(named.pool, row, qty);
  await updateStock(tx, stock);
  return { row, payload: stock.payload };
}

const drop = (a: string, b: string) => new Dec(a).minus(b).toFixed(2);

/** Refunds `quantity` units (null: the rest) of one line: stock back, totals recomputed, ledger row, books (carries b, f, g). */
export async function refundItem(tx: Tx, d: { orderId: string; itemId: string; quantity: number | null; actorId: string }): Promise<void> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, d.orderId)).for('no key update');
  if (!order) throw bad(404, 'Order not found');
  if (order.status !== 'COMPLETED' && order.status !== 'PARTIALLY_REFUNDED') throw bad(400, 'Only completed or partially-refunded orders can have items refunded');
  if (order.paymentMethod === 'CREDIT') throw bad(409, 'Credit sales cannot be refunded by item; void the sale instead');
  const { items } = (await loadOrder(tx, order.id))!;
  const line = items.find((l) => l.id === d.itemId);
  if (!line) throw bad(404, 'Order item not found on this order');
  const qty = refundQty(line, d.quantity);
  const stock = await returnStock(tx, line, qty);
  const value = fixedHalfEven(new Dec(line.finalPrice).div(line.quantity).times(qty), 2);
  const [done] = await tx
    .update(orderItems)
    .set({ refundedQty: line.refundedQty + qty, refundedAmount: new Dec(line.refundedAmount).plus(value).toFixed(2), refundedAt: sql`now()` })
    .where(eq(orderItems.id, line.id))
    .returning();
  const lines = items.map((l) => (l.id === done!.id ? done! : l));
  const after = recomputeTotals(order, lines);
  const status = lines.every((l) => l.refundedQty >= l.quantity) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
  await tx
    .update(orders)
    .set({ status, subtotal: after.subtotal, vatAmount: after.vatAmount, discountAmount: after.discountAmount, totalUsd: after.totalUsd, totalLbp: after.totalLbp })
    .where(eq(orders.id, order.id));
  const cash = drop(order.totalUsd, after.totalUsd);
  await appendInventoryEvent(tx, {
    actorUserId: d.actorId, eventType: INVENTORY_EVENT.ORDER_ITEM_REFUND, refType: 'order_item', refId: line.id,
    payload: {
      order_id: order.id, order_number: order.orderNumber, item_kind: line.itemKind, code: line.productCode, refunded_qty: qty, refunded_qty_total: done!.refundedQty,
      line_quantity: line.quantity, refund_amount: value, cash_refunded_usd: cash, order_status_after: status, order_total_usd_after: after.totalUsd, ...stock.payload,
    },
  });
  // a NULL cost falls back to the whole line's cost from the product's current cost (Python's `_cogs_cost_for_item`)
  const productCost = stock.row && 'costBasisUsd' in stock.row ? stock.row.costBasisUsd : null;
  const item = { id: line.id, karat: line.karat, weightGrams: line.weightGrams, quantity: line.quantity, makingCharge: line.makingCharge, costBasisUsd: line.costBasisUsd ?? lineCost(line, productCost), stoneCostAtSale: line.stoneCostAtSale };
  const money = { value: drop(order.subtotal, after.subtotal), discount: drop(order.discountAmount, after.discountAmount), vat: drop(order.vatAmount, after.vatAmount), cash };
  await postItemRefund(tx, { order: { id: order.id, orderNumber: order.orderNumber, paymentMethod: order.paymentMethod }, item, qty, seq: done!.refundedQty, ...money, at: done!.refundedAt! }, d.actorId);
}
