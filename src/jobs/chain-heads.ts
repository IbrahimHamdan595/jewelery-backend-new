import type { FastifyBaseLogger } from 'fastify';
import type { Notify } from '../core/notify.js';
import { readSnapshot, type Db } from '../db/client.js';
import { authAuditChainHead, glJournalChainHead, inventoryLedgerChainHead } from '../db/schema.js';

const DAY_MS = 24 * 3600_000;

/** One line, the three heads read in one snapshot: `Chain heads {ISO now}: inventory {N} {hash}; journal …; logins …`. */
export async function chainHeadReport(db: Db): Promise<string> {
  // one after another: a transaction's client runs one query at a time
  const [inv, gl, auth] = await readSnapshot(db, async (tx) => [
    await tx.select().from(inventoryLedgerChainHead).limit(1),
    await tx.select().from(glJournalChainHead).limit(1),
    await tx.select().from(authAuditChainHead).limit(1),
  ]);
  const part = (name: string, rows: { rowCount: number; latestEntryHash: string }[]) =>
    `${name} ${rows[0]?.rowCount ?? '?'} ${rows[0]?.latestEntryHash ?? '?'}`;
  return `Chain heads ${new Date().toISOString()}: ${part('inventory', inv ?? [])}; ${part('journal', gl ?? [])}; ${part('logins', auth ?? [])}`;
}

/**
 * Posts the heads to the log and Discord so a later rewrite of history in the database can be caught against a copy held outside it.
 * Posted at every start (each deploy) and every 24 h of uptime, so at least once a day. A failure is logged, never thrown.
 */
export function startChainHeadExport(o: { db: Db; notify: Notify; log: FastifyBaseLogger; everyMs?: number }): { stop(): void } {
  const run = async (): Promise<void> => {
    try {
      const line = await chainHeadReport(o.db);
      o.log.info(line);
      o.notify.alert(line);
    } catch (e) {
      o.log.error({ err: e }, 'chain head export failed');
    }
  };
  void run();
  const timer = setInterval(() => void run(), o.everyMs ?? DAY_MS);
  return { stop: () => clearInterval(timer) };
}
