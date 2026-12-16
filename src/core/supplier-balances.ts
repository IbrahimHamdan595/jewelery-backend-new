import { and, asc, eq, ne, sql } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/client.js';
import { supplierBalances, suppliers } from '../db/schema.js';
import { Dec, toScale } from './money.js';

export type SupplierRow = typeof suppliers.$inferSelect;
export type BalanceRow = typeof supplierBalances.$inferSelect;

/** The party-row lock: FOR NO KEY UPDATE, so a purchase, payment or balance row can still reference the supplier. */
export async function lockSupplier(tx: Tx, id: string): Promise<SupplierRow | undefined> {
  const [row] = await tx.select().from(suppliers).where(eq(suppliers.id, id)).for('no key update');
  return row;
}

/** The balance row `FOR NO KEY UPDATE`, taken after the supplier and before any write (S11); a payment checks the figure it read here. */
export async function lockBalance(tx: Tx, k: BalanceKey): Promise<BalanceRow | undefined> {
  const [row] = await tx
    .select()
    .from(supplierBalances)
    .where(and(eq(supplierBalances.supplierId, k.supplierId), eq(supplierBalances.unit, k.unit), eq(supplierBalances.karat, k.karat)))
    .for('no key update');
  return row;
}

/** The supplier's balance rows that are not zero: CASH first, then GOLD by karat. */
export const nonZeroBalances = (q: DbOrTx, supplierId: string): Promise<BalanceRow[]> =>
  q
    .select()
    .from(supplierBalances)
    .where(and(eq(supplierBalances.supplierId, supplierId), ne(supplierBalances.balance, '0')))
    .orderBy(asc(supplierBalances.unit), asc(supplierBalances.karat));

/** One balance row's key; a CASH row's karat is ''. */
export type BalanceKey = { supplierId: string; unit: 'CASH' | 'GOLD'; karat: string };

/** Python's ref ids: `{id}:CASH:` and `{id}:GOLD:{K}`. */
export const balanceRef = (k: BalanceKey): string => `${k.supplierId}:${k.unit}:${k.karat}`;

/**
 * [SCALE] 2, S11: adds `delta` in one upsert, so a second writer of a new key waits on the first and then adds, instead of a 23505.
 * The upsert takes the row lock; `before` is `after − delta`, both at the column's scale 3.
 */
export async function growBalance(tx: Tx, k: BalanceKey, delta: string): Promise<{ before: string; after: string }> {
  const [row] = await tx
    .insert(supplierBalances)
    .values({ ...k, balance: delta })
    .onConflictDoUpdate({
      target: [supplierBalances.supplierId, supplierBalances.unit, supplierBalances.karat],
      set: { balance: sql`${supplierBalances.balance} + excluded.balance`, updatedAt: sql`now()` },
    })
    .returning({ balance: supplierBalances.balance });
  const after = row!.balance;
  return { before: toScale(new Dec(after).minus(delta), 3), after };
}
