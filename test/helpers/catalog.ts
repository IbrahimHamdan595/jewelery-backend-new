import { newId } from '../../src/core/ids.js';
import type { Db } from '../../src/db/client.js';
import { categories, coinTypes, goldLots, manualAdjustments, orderItems, ounceTypes, orders, products, suppliers, supplierPurchaseItems, supplierPurchases, users, walkinBuybacks } from '../../src/db/schema.js';

let n = 0;
export type CategoryRow = typeof categories.$inferSelect;
export type ProductRow = typeof products.$inferSelect;

export async function addCategory(db: Db, over: Partial<typeof categories.$inferInsert> = {}): Promise<CategoryRow> {
  n++;
  const [row] = await db
    .insert(categories)
    .values({ id: newId(), nameEn: `Category ${n}`, nameAr: '', slug: `category-${n}`, isActive: true, ...over })
    .returning();
  if (!row) throw new Error('category not inserted');
  return row;
}

export type LotRow = typeof goldLots.$inferSelect;

/** Inserts directly: K18, SEED, 10.000 g all remaining, cost 0.00, not depleted, unless overridden. */
export async function addLot(db: Db, over: Partial<typeof goldLots.$inferInsert> = {}): Promise<LotRow> {
  const [row] = await db
    .insert(goldLots)
    .values({ id: newId(), karat: 'K18', weightGrams: '10.000', weightRemainingGrams: '10.000', source: 'SEED', costBasisUsd: '0.00', isDepleted: false, ...over })
    .returning();
  if (!row) throw new Error('lot not inserted');
  return row;
}

/** Inserts directly: code T-<n>, K18, 1.000 g, AVAILABLE, quantity 1, unless overridden. */
export async function addProduct(db: Db, over: Partial<typeof products.$inferInsert> = {}): Promise<ProductRow> {
  n++;
  const [row] = await db
    .insert(products)
    .values({
      id: newId(),
      code: `T-${n}`,
      nameEn: `Product ${n}`,
      nameAr: '',
      category: 'Rings',
      karat: 'K18',
      weightGrams: '1.000',
      marginPercent: '0.00',
      makingCharge: '0.00',
      photos: [],
      isActive: true,
      status: 'AVAILABLE',
      onHandQty: 1,
      ...over,
    })
    .returning();
  if (!row) throw new Error('product not inserted');
  return row;
}

/** The R2 settings for a stub (tools/ref/s3-stub.ts): public URLs read https://cdn.example.test/products/<id><ext>. */
export const r2Env = (stub: { endpoint: string; bucket: string }): NodeJS.ProcessEnv => ({
  R2_ACCOUNT_ID: 'test-account',
  R2_ACCESS_KEY_ID: 'test-key-id',
  R2_SECRET_ACCESS_KEY: 'test-secret',
  R2_BUCKET_NAME: stub.bucket,
  R2_PUBLIC_URL: 'https://cdn.example.test/',
  R2_ENDPOINT: stub.endpoint,
});

export type ReferenceKind = 'order' | 'buyback' | 'purchase' | 'melt-lot' | 'adjustment';

/** Inserts the minimal parent rows and one row that points at the product; the first user (the seeded admin) is the actor. */
export async function addReference(db: Db, productId: string, kind: ReferenceKind): Promise<void> {
  const [user] = await db.select({ id: users.id }).from(users).limit(1);
  if (!user) throw new Error('no user to act as');
  if (kind === 'order') {
    const orderId = newId();
    await db.insert(orders).values({
      id: orderId, orderNumber: `ORD-${orderId}`, status: 'COMPLETED', paymentMethod: 'CASH', cashierId: user.id,
      subtotal: '10.00', vatPercent: '0.00', vatAmount: '0.00', totalUsd: '10.00', totalLbp: '900000.00', lbpExchangeRate: '90000.00',
    });
    await db.insert(orderItems).values({
      id: newId(), orderId, productId, productCode: 'T-REF', productName: 'Ref', karat: 'K18', weightGrams: '1.000',
      goldRateAtSale: '100.00', marginPercent: '0.00', makingCharge: '0.00', finalPrice: '10.00',
    });
  } else if (kind === 'buyback') {
    await db.insert(walkinBuybacks).values({
      id: newId(), sellerName: 'Seller', sellerPhone: '000', cashierId: user.id, kind: 'USED_PRODUCT', productId,
      buyPriceUsd: '10.00', goldRateAtBuy: '100.00', priceMode: 'MANUAL',
    });
  } else if (kind === 'purchase') {
    const supplierId = newId();
    const purchaseId = newId();
    await db.insert(suppliers).values({ id: supplierId, name: `Supplier ${supplierId}` });
    await db.insert(supplierPurchases).values({ id: purchaseId, supplierId, paymentMode: 'CASH', createdByUserId: user.id });
    await db.insert(supplierPurchaseItems).values({ id: newId(), purchaseId, itemKind: 'PRODUCT', productId });
  } else if (kind === 'melt-lot') {
    await addLot(db, { source: 'MELT', sourceRefType: 'product', sourceRefId: productId });
  } else {
    await db.insert(manualAdjustments).values({ id: newId(), targetType: 'PRODUCT', targetId: productId, delta: '-1.000', reason: 'LOSS', notes: 'ref', actorUserId: user.id });
  }
}

export type UnitTypeRow = typeof coinTypes.$inferSelect;

/** Inserts directly a coin (or ounce bar): code U-<n>, K22, 8.000 g, markup 1.5000, USD 10.00, no stock, unless overridden. */
export async function addUnitType(db: Db, kind: 'COIN' | 'OUNCE', over: Partial<typeof coinTypes.$inferInsert> = {}): Promise<UnitTypeRow> {
  n++;
  const table = kind === 'COIN' ? coinTypes : ounceTypes;
  const [row] = await db
    .insert(table)
    .values({
      id: newId(), code: `U-${n}`, nameEn: `Unit ${n}`, nameAr: '', karat: 'K22', weightGrams: '8.000', markupPerGram: '1.5000',
      marginMode: 'USD', marginValue: '10.00', isActive: true, ...over,
    })
    .returning();
  if (!row) throw new Error('unit type not inserted');
  return row;
}
