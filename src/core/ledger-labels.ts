import { eq, inArray, sql } from 'drizzle-orm';
import type { Db, Tx } from '../db/client.js';
import {
  categories, coinTypes, customers, goldLots, orders, ounceTypes, products, supplierPayments, supplierPurchases, suppliers, users, walkinBuybacks,
} from '../db/schema.js';
import { KARAT_LABEL } from './karat.js';

type Pairs = Promise<{ id: string; label: string }[]>;
type Resolve = (tx: Tx | Db, ids: string[]) => Pairs;

const supplierName = (tx: Tx | Db, ids: string[]) => tx.select({ id: suppliers.id, label: suppliers.name }).from(suppliers).where(inArray(suppliers.id, ids));

/** A readable name for each ref_type the ledger points at; types with no name (stock takes, GL rows) are left out. */
const RESOLVERS: Record<string, Resolve> = {
  product: (tx, ids) =>
    tx.select({ id: products.id, label: sql<string>`${products.code} || ' · ' || ${products.nameEn}` }).from(products).where(inArray(products.id, ids)),
  coin_type: (tx, ids) =>
    tx.select({ id: coinTypes.id, label: sql<string>`${coinTypes.code} || ' · ' || ${coinTypes.nameEn}` }).from(coinTypes).where(inArray(coinTypes.id, ids)),
  ounce_type: (tx, ids) =>
    tx.select({ id: ounceTypes.id, label: sql<string>`${ounceTypes.code} || ' · ' || ${ounceTypes.nameEn}` }).from(ounceTypes).where(inArray(ounceTypes.id, ids)),
  category: (tx, ids) => tx.select({ id: categories.id, label: categories.nameEn }).from(categories).where(inArray(categories.id, ids)),
  gold_lot: async (tx, ids) =>
    (await tx.select().from(goldLots).where(inArray(goldLots.id, ids))).map((l) => ({
      id: l.id,
      label: l.label ?? `${KARAT_LABEL[l.karat]} · ${l.weightGrams}g`,
    })),
  walkin_buyback: (tx, ids) => tx.select({ id: walkinBuybacks.id, label: walkinBuybacks.sellerName }).from(walkinBuybacks).where(inArray(walkinBuybacks.id, ids)),
  order: (tx, ids) => tx.select({ id: orders.id, label: orders.orderNumber }).from(orders).where(inArray(orders.id, ids)),
  supplier: supplierName,
  supplier_purchase: (tx, ids) =>
    tx.select({ id: supplierPurchases.id, label: suppliers.name }).from(supplierPurchases)
      .innerJoin(suppliers, eq(suppliers.id, supplierPurchases.supplierId)).where(inArray(supplierPurchases.id, ids)),
  supplier_payment: (tx, ids) =>
    tx.select({ id: supplierPayments.id, label: suppliers.name }).from(supplierPayments)
      .innerJoin(suppliers, eq(suppliers.id, supplierPayments.supplierId)).where(inArray(supplierPayments.id, ids)),
  // ref_id is `${supplierId}:${unit}:${karat}` (balanceRef)
  supplier_balance: async (tx, refs) => {
    const names = new Map((await supplierName(tx, refs.map((r) => r.split(':')[0]!))).map((s) => [s.id, s.label]));
    return refs.flatMap((r) => {
      const name = names.get(r.split(':')[0]!);
      return name ? [{ id: r, label: name }] : [];
    });
  },
  user: (tx, ids) => tx.select({ id: users.id, label: users.name }).from(users).where(inArray(users.id, ids)),
  customer: (tx, ids) => tx.select({ id: customers.id, label: customers.name }).from(customers).where(inArray(customers.id, ids)),
};

type Row = { refType: string; refId: string; actorUserId: string | null };

/**
 * Names for a page of ledger rows (Node only): the actor's name and the referenced thing's name, keyed so the route can look them up.
 * One query per ref_type present on the page, so a 200-row page costs at most a dozen small lookups.
 */
export async function ledgerLabels(tx: Tx | Db, rows: Row[]) {
  const byType = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!RESOLVERS[r.refType]) continue;
    byType.set(r.refType, (byType.get(r.refType) ?? new Set()).add(r.refId));
  }
  const refs = new Map<string, string>();
  for (const [type, ids] of byType) {
    for (const p of await RESOLVERS[type]!(tx, [...ids])) refs.set(`${type}:${p.id}`, p.label);
  }
  const actorIds = [...new Set(rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])))];
  const actors = new Map(actorIds.length ? (await RESOLVERS.user!(tx, actorIds)).map((u) => [u.id, u.label]) : []);
  return {
    actorName: (r: Row) => (r.actorUserId ? actors.get(r.actorUserId) ?? null : null),
    refLabel: (r: Row) => refs.get(`${r.refType}:${r.refId}`) ?? null,
  };
}
