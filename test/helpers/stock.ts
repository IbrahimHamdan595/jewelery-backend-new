import type { TakeRow } from '../../src/core/stock-take.js';
import { newId } from '../../src/core/ids.js';
import type { Db } from '../../src/db/client.js';
import { firstUserId } from './catalog.js';
import { manualAdjustments, orderItems, orders, stockTakeLines, stockTakes, supplierBalances, supplierPayments, supplierPurchaseItems, supplierPurchases, suppliers, walkinBuybacks } from '../../src/db/schema.js';

export type OrderRow = typeof orders.$inferSelect;

/** Inserts directly: a COMPLETED cash order of USD 10.00, cashier = the first user, unless overridden. */
export async function addOrder(db: Db, over: Partial<typeof orders.$inferInsert> = {}): Promise<OrderRow> {
  const id = newId();
  const [row] = await db
    .insert(orders)
    .values({
      id, orderNumber: `ORD-${id}`, status: 'COMPLETED', paymentMethod: 'CASH', cashierId: await firstUserId(db),
      subtotal: '10.00', vatPercent: '0.00', vatAmount: '0.00', totalUsd: '10.00', totalLbp: '900000.00', lbpExchangeRate: '90000.00',
      ...over,
    })
    .returning();
  if (!row) throw new Error('order not inserted');
  return row;
}

/** Inserts directly one line of the order: a K18 1.000 g piece at USD 10.00, no product or unit type unless `over` names one. */
export async function addOrderLine(db: Db, orderId: string, over: Partial<typeof orderItems.$inferInsert> = {}) {
  const [row] = await db
    .insert(orderItems)
    .values({
      id: newId(), orderId, productCode: 'T-REF', productName: 'Ref', karat: 'K18', weightGrams: '1.000',
      goldRateAtSale: '100.00', marginPercent: '0.00', makingCharge: '0.00', finalPrice: '10.00', ...over,
    })
    .returning();
  if (!row) throw new Error('order line not inserted');
  return row;
}

let supplierCount = 0;
export type SupplierRow = typeof suppliers.$inferSelect;

/** Inserts directly a supplier named "Supplier <n>" unless overridden. */
export async function addSupplier(db: Db, over: Partial<typeof suppliers.$inferInsert> = {}): Promise<SupplierRow> {
  supplierCount++;
  const [row] = await db.insert(suppliers).values({ id: newId(), name: `Supplier ${supplierCount} ${newId()}`, ...over }).returning();
  if (!row) throw new Error('supplier not inserted');
  return row;
}

/** Inserts directly a CASH purchase from `over.supplierId` (a new supplier by default) and one item per entry of `items`. */
export async function addPurchase(
  db: Db,
  over: Partial<typeof supplierPurchases.$inferInsert> = {},
  items: Array<Omit<typeof supplierPurchaseItems.$inferInsert, 'id' | 'purchaseId'>> = [],
) {
  const supplierId = over.supplierId ?? (await addSupplier(db)).id;
  const [purchase] = await db
    .insert(supplierPurchases)
    .values({ id: newId(), supplierId, paymentMode: 'CASH', createdByUserId: await firstUserId(db), ...over })
    .returning();
  if (!purchase) throw new Error('purchase not inserted');
  if (items.length > 0) await db.insert(supplierPurchaseItems).values(items.map((i) => ({ id: newId(), purchaseId: purchase.id, ...i })));
  return purchase;
}

/** Inserts directly a DRAFT stock take by the first user, unless overridden. */
export async function addTake(db: Db, over: Partial<typeof stockTakes.$inferInsert> = {}): Promise<TakeRow> {
  const [row] = await db.insert(stockTakes).values({ id: newId(), startedByUserId: await firstUserId(db), ...over }).returning();
  if (!row) throw new Error('stock take not inserted');
  return row;
}

/** Inserts directly a line (counted 1) with no count-time number: the shape of a row older than the migration. */
export async function addTakeLine(db: Db, takeId: string, over: Partial<typeof stockTakeLines.$inferInsert> & { refId: string }) {
  const [row] = await db.insert(stockTakeLines).values({ id: newId(), stockTakeId: takeId, refType: 'COIN_STOCK', countedQty: 1, ...over }).returning();
  if (!row) throw new Error('stock take line not inserted');
  return row;
}

/** Inserts directly a USED_PRODUCT buyback by the first user (USD 10.00, MANUAL price), unless overridden. */
export async function addBuyback(db: Db, over: Partial<typeof walkinBuybacks.$inferInsert> = {}) {
  const [row] = await db
    .insert(walkinBuybacks)
    .values({
      id: newId(), sellerName: 'Seller', sellerPhone: '000', cashierId: await firstUserId(db), kind: 'USED_PRODUCT',
      buyPriceUsd: '10.00', goldRateAtBuy: '100.00', priceMode: 'MANUAL', ...over,
    })
    .returning();
  if (!row) throw new Error('buyback not inserted');
  return row;
}

/** Inserts directly a CASH payment of 1.000 by the first user, unless overridden. */
export async function addSupplierPayment(db: Db, over: Partial<typeof supplierPayments.$inferInsert> & { supplierId: string }) {
  const [row] = await db.insert(supplierPayments).values({ id: newId(), unit: 'CASH', amount: '1.000', paidByUserId: await firstUserId(db), ...over }).returning();
  if (!row) throw new Error('supplier payment not inserted');
  return row;
}

/** Inserts directly a CASH balance row (karat '') of 0.000, unless overridden. */
export async function addSupplierBalance(db: Db, over: Partial<typeof supplierBalances.$inferInsert> & { supplierId: string }) {
  const [row] = await db.insert(supplierBalances).values({ unit: 'CASH', karat: '', balance: '0.000', ...over }).returning();
  if (!row) throw new Error('supplier balance not inserted');
  return row;
}

/** Inserts directly a CORRECTION adjustment of `delta` on a coin or bar (no history entry, no stock change). */
export async function addAdjustment(db: Db, over: Partial<typeof manualAdjustments.$inferInsert> & { targetId: string; delta: string }) {
  const [row] = await db
    .insert(manualAdjustments)
    .values({ id: newId(), targetType: 'COIN_STOCK', reason: 'CORRECTION', notes: 'test', actorUserId: await firstUserId(db), ...over })
    .returning();
  if (!row) throw new Error('adjustment not inserted');
  return row;
}
