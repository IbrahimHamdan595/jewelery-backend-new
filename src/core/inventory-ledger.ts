import { eq, sql } from 'drizzle-orm';
import type { Db, Tx } from '../db/client.js';
import { inventoryLedger, inventoryLedgerChainHead } from '../db/schema.js';
import { newId } from './ids.js';
import { entryHash, formatTimestamp, type CanonicalValue } from './canonical.js';
import { verifyByLinks, type ChainRow, type VerifyResult } from './chain.js';

export type InventoryEvent = {
  eventType: string;
  actorUserId: string;
  refType: string;
  refId: string;
  payload: Record<string, CanonicalValue>;
};

// Raw text when the stored value cannot be normalised (NULL, extra precision): the hash then differs, which is the point.
function stampOrRaw(v: string | null): string {
  try {
    return formatTimestamp(v as string);
  } catch {
    return String(v);
  }
}

// Call only after every business row is locked and before any GL posting (house lock order).
// Caller supplies the transaction; the head row lock serialises every writer.
export async function appendInventoryEvent(
  tx: Tx,
  e: InventoryEvent,
): Promise<{ id: string; entryHash: string; occurredAt: string }> {
  const [head] = await tx.select().from(inventoryLedgerChainHead).where(eq(inventoryLedgerChainHead.id, 1)).for('update');
  if (!head) throw new Error('inventory_ledger_chain_head row missing; run the seed');
  const occurredAt = formatTimestamp(new Date());
  const fields = {
    event_type: e.eventType,
    actor_user_id: e.actorUserId,
    occurred_at: occurredAt,
    ref_type: e.refType,
    ref_id: e.refId,
    payload: e.payload,
  };
  const hash = entryHash(fields, head.latestEntryHash);
  const id = newId();
  await tx.insert(inventoryLedger).values({
    id,
    eventType: e.eventType,
    actorUserId: e.actorUserId,
    occurredAt,
    refType: e.refType,
    refId: e.refId,
    payload: e.payload,
    prevHash: head.latestEntryHash,
    entryHash: hash,
  });
  await tx
    .update(inventoryLedgerChainHead)
    .set({ latestEntryHash: hash, rowCount: head.rowCount + 1, updatedAt: sql`now()` })
    .where(eq(inventoryLedgerChainHead.id, 1));
  return { id, entryHash: hash, occurredAt };
}

export async function verifyInventoryChain(db: Db): Promise<VerifyResult> {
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
