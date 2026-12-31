import { eq } from 'drizzle-orm';
import { readSnapshot, type Db, type Tx } from '../db/client.js';
import { inventoryLedger, inventoryLedgerChainHead } from '../db/schema.js';
import type { CanonicalValue } from './canonical.js';
import { appendChainRow } from './chain-append.js';
import { chainReport, stampOrRaw, verifyByLinks, type ChainHead, type ChainReport, type ChainRow, type VerifyResult } from './chain.js';

export const INVENTORY_EVENT = {
  STAFF_CREATED: 'STAFF_CREATED',
  STAFF_UPDATED: 'STAFF_UPDATED',
  STAFF_FORCE_LOGOUT: 'STAFF_FORCE_LOGOUT',
  SETTINGS_CHANGED: 'SETTINGS_CHANGED',
  SALE_ON_STALE_RATE_ACK: 'SALE_ON_STALE_RATE_ACK',
  GOLD_RATE_REFRESH_TRIGGERED: 'GOLD_RATE_REFRESH_TRIGGERED',
  GOLD_RATE_OVERRIDE_SET: 'GOLD_RATE_OVERRIDE_SET',
  GOLD_RATE_OVERRIDE_CLEARED: 'GOLD_RATE_OVERRIDE_CLEARED',
  CATEGORY_CREATED: 'CATEGORY_CREATED',
  CATEGORY_UPDATED: 'CATEGORY_UPDATED',
  CATEGORY_DELETED: 'CATEGORY_DELETED',
  CATEGORY_HARD_DELETED: 'CATEGORY_HARD_DELETED',
  PRODUCT_CREATED: 'PRODUCT_CREATED',
  PRODUCT_UPDATED: 'PRODUCT_UPDATED',
  PRODUCT_DELETED: 'PRODUCT_DELETED',
  PRODUCT_HARD_DELETED: 'PRODUCT_HARD_DELETED',
  COIN_TYPE_CREATED: 'COIN_TYPE_CREATED',
  COIN_TYPE_UPDATED: 'COIN_TYPE_UPDATED',
  OUNCE_TYPE_CREATED: 'OUNCE_TYPE_CREATED',
  OUNCE_TYPE_UPDATED: 'OUNCE_TYPE_UPDATED',
  LOT_CREATED: 'LOT_CREATED',
  GL_ENTRY_POSTED: 'GL_ENTRY_POSTED',
  GL_PERIOD_CLOSED: 'GL_PERIOD_CLOSED',
  GL_PERIOD_REOPENED: 'GL_PERIOD_REOPENED',
  GL_YEAR_CLOSED: 'GL_YEAR_CLOSED',
  GL_ACCOUNT_CREATED: 'GL_ACCOUNT_CREATED',
  GL_ACCOUNT_UPDATED: 'GL_ACCOUNT_UPDATED',
  MANUAL_ADJUSTMENT: 'MANUAL_ADJUSTMENT',
  COIN_STOCK_ADJUSTED: 'COIN_STOCK_ADJUSTED',
  OUNCE_STOCK_ADJUSTED: 'OUNCE_STOCK_ADJUSTED',
  PRODUCT_STOCK_ADJUSTED: 'PRODUCT_STOCK_ADJUSTED',
  STOCK_TAKE_STARTED: 'STOCK_TAKE_STARTED',
  STOCK_TAKE_SUBMITTED: 'STOCK_TAKE_SUBMITTED',
  STOCK_TAKE_LINE_APPROVED: 'STOCK_TAKE_LINE_APPROVED',
  STOCK_TAKE_LINE_REJECTED: 'STOCK_TAKE_LINE_REJECTED',
  STOCK_TAKE_CLOSED: 'STOCK_TAKE_CLOSED',
  ZAKAT_SNAPSHOT_CREATED: 'ZAKAT_SNAPSHOT_CREATED',
  BUYBACK_PURE_GOLD: 'BUYBACK_PURE_GOLD',
  BUYBACK_COIN: 'BUYBACK_COIN',
  BUYBACK_OUNCE: 'BUYBACK_OUNCE',
  BUYBACK_USED_PRODUCT: 'BUYBACK_USED_PRODUCT',
  MELT: 'MELT',
  POLISH: 'POLISH',
  MELT_UNDONE: 'MELT_UNDONE',
  SALE_PRODUCT: 'SALE_PRODUCT',
  SALE_COIN: 'SALE_COIN',
  SALE_OUNCE: 'SALE_OUNCE',
  ORDER_VOID: 'ORDER_VOID',
  ORDER_ITEM_REFUND: 'ORDER_ITEM_REFUND',
  // showroom → cashier: SALE_* when the order is created (stock leaves the shelf), ORDER_PAID when the money is taken,
  // ORDER_CANCEL (one for the order, one per line returned) when a pending order is closed unpaid
  ORDER_PAID: 'ORDER_PAID',
  ORDER_CANCEL: 'ORDER_CANCEL',
  CUSTOMER_UPDATED: 'CUSTOMER_UPDATED',
  LOT_CONSUMED: 'LOT_CONSUMED',
  LOT_DEPLETED: 'LOT_DEPLETED',
  SUPPLIER_CREATED: 'SUPPLIER_CREATED',
  SUPPLIER_UPDATED: 'SUPPLIER_UPDATED',
  SUPPLIER_BALANCE_CHANGED: 'SUPPLIER_BALANCE_CHANGED',
  SUPPLIER_PURCHASE: 'SUPPLIER_PURCHASE',
  SUPPLIER_PAYMENT_CASH: 'SUPPLIER_PAYMENT_CASH',
  SUPPLIER_PAYMENT_GOLD: 'SUPPLIER_PAYMENT_GOLD',
} as const;

export type InventoryEvent = {
  eventType: string;
  actorUserId: string;
  refType: string;
  refId: string;
  payload: Record<string, CanonicalValue>;
};

// Call only after every business row is locked and before any GL posting (house lock order).
// Caller supplies the transaction; the head row lock serialises every writer.
export async function appendInventoryEvent(
  tx: Tx,
  e: InventoryEvent,
): Promise<{ id: string; entryHash: string; occurredAt: string }> {
  const fieldsAt = (occurredAt: string): Record<string, CanonicalValue> => ({
    event_type: e.eventType,
    actor_user_id: e.actorUserId,
    occurred_at: occurredAt,
    ref_type: e.refType,
    ref_id: e.refId,
    payload: e.payload,
  });
  const { id, entryHash, occurredAt } = await appendChainRow(tx, inventoryLedgerChainHead, fieldsAt, (row) =>
    tx.insert(inventoryLedger).values({
      id: row.id,
      eventType: e.eventType,
      actorUserId: e.actorUserId,
      occurredAt: row.occurredAt,
      refType: e.refType,
      refId: e.refId,
      payload: e.payload,
      prevHash: row.prevHash,
      entryHash: row.entryHash,
    }),
  );
  return { id, entryHash, occurredAt };
}

const toChainRow = (r: typeof inventoryLedger.$inferSelect): ChainRow => ({
  id: r.id,
  prevHash: r.prevHash,
  entryHash: r.entryHash,
  fields: {
    event_type: r.eventType,
    actor_user_id: r.actorUserId,
    occurred_at: stampOrRaw(r.occurredAt),
    ref_type: r.refType,
    ref_id: r.refId,
    payload: r.payload as CanonicalValue,
  },
});

/** Every row and the head from one snapshot: an append committing between the two reads must not look like tampering. `head` is null on an unseeded database. */
async function readInventoryChain(db: Db): Promise<{ chain: ChainRow[]; head: ChainHead | null }> {
  // shortcut: loads every row into memory; fine to ~1M rows, stream by prev_hash index beyond that
  const { rows, heads } = await readSnapshot(db, async (tx) => ({
    rows: await tx.select().from(inventoryLedger).orderBy(inventoryLedger.id),
    heads: await tx.select().from(inventoryLedgerChainHead).where(eq(inventoryLedgerChainHead.id, 1)),
  }));
  const h = heads[0];
  return { chain: rows.map(toChainRow), head: h ? { latestEntryHash: h.latestEntryHash, rowCount: h.rowCount } : null };
}

export async function verifyInventoryChain(db: Db): Promise<VerifyResult> {
  const { chain, head } = await readInventoryChain(db);
  return head ? verifyByLinks(chain, head) : { ok: false, reason: 'head_mismatch' };
}

/** The body of GET /api/ledger/verify. */
export async function inventoryChainReport(db: Db): Promise<ChainReport> {
  const { chain, head } = await readInventoryChain(db);
  if (!head) throw new Error('inventory_ledger_chain_head row missing; run the seed');
  return chainReport(chain, head);
}
