import { getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Tx } from '../db/client.js';
import { entryHash, formatTimestamp, type CanonicalValue } from './canonical.js';
import { newId } from './ids.js';

/** What an append decided: the new row's id, stamp and both hashes. */
export type ChainStamp = { id: string; occurredAt: string; prevHash: string; entryHash: string };

/**
 * Lock the head, stamp, hash, insert, advance the head. Every chain head has the same columns
 * (latest_entry_hash, row_count, updated_at) and row id 1. The caller supplies the transaction, so the head lock
 * holds until it commits, and the table's own insert.
 */
export async function appendChainRow(
  tx: Tx,
  head: PgTable,
  fieldsAt: (occurredAt: string) => Record<string, CanonicalValue>,
  insert: (row: ChainStamp) => Promise<unknown>,
): Promise<ChainStamp> {
  // The stamp is computed in the locking statement from the database clock and the head's updated_at (which holds the
  // last stamp issued): strictly greater than the previous row's, across every app instance. date_trunc: formatTimestamp
  // rejects microseconds.
  const locked = await tx.execute<{ latest_entry_hash: string; stamp: string }>(
    sql`SELECT latest_entry_hash,
          greatest(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', updated_at) + interval '1 millisecond') AS stamp
        FROM ${head} WHERE id = 1 FOR UPDATE`,
  );
  const prevHash = locked.rows[0]?.latest_entry_hash;
  if (prevHash === undefined) throw new Error(`${getTableName(head)} row missing; run the seed`);
  const occurredAt = formatTimestamp(locked.rows[0]!.stamp);
  const row = { id: newId(), occurredAt, prevHash, entryHash: entryHash(fieldsAt(occurredAt), prevHash) };
  await insert(row);
  await tx.execute(
    sql`UPDATE ${head} SET latest_entry_hash = ${row.entryHash}, row_count = row_count + 1, updated_at = ${occurredAt}::timestamptz WHERE id = 1`,
  );
  return row;
}
