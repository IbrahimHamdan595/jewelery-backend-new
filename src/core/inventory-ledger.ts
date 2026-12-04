import { eq } from 'drizzle-orm';
import type { Db, Tx } from '../db/client.js';
import { inventoryLedger, inventoryLedgerChainHead } from '../db/schema.js';
import type { CanonicalValue } from './canonical.js';
import { appendChainRow } from './chain-append.js';
import { stampOrRaw, verifyByLinks, type ChainRow, type VerifyResult } from './chain.js';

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

export async function verifyInventoryChain(db: Db): Promise<VerifyResult> {
  // shortcut: loads every row into memory; fine to ~1M rows, stream by prev_hash index beyond that
  // one snapshot: an append committing between the two reads must not look like tampering
  const { rows, heads } = await db.transaction(
    async (tx) => ({
      rows: await tx.select().from(inventoryLedger).orderBy(inventoryLedger.id),
      heads: await tx.select().from(inventoryLedgerChainHead).where(eq(inventoryLedgerChainHead.id, 1)),
    }),
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
  const head = heads[0];
  if (!head) return { ok: false, reason: 'head_mismatch' };
  const chain: ChainRow[] = rows.map((r) => ({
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
  }));
  return verifyByLinks(chain, { latestEntryHash: head.latestEntryHash, rowCount: head.rowCount });
}
