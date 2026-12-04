import { eq } from 'drizzle-orm';
import { readSnapshot, type Db, type DbOrTx } from '../db/client.js';
import { glJournalChainHead, glJournalEntries, glJournalLines } from '../db/schema.js';
import type { CanonicalValue } from './canonical.js';
import { chainReport, stampOrRaw, type ChainReport, type ChainRow } from './chain.js';
import type { GlLine } from './gl-lines.js';

type GlChainHeader = {
  entryNo: string;
  entryDate: string;
  memo: string;
  sourceType: string;
  sourceId: string | null;
  reversesEntryId: string | null;
  actorUserId: string;
  occurredAt: string;
};

/** Python's GL protocol field set (header plus lines in line_no order), in Node's canonical format (design §7). period_id and line ids are not hashed. */
export function glChainFields(e: GlChainHeader, lines: GlLine[]): Record<string, CanonicalValue> {
  return {
    entry_no: e.entryNo,
    entry_date: e.entryDate,
    memo: e.memo,
    source_type: e.sourceType,
    source_id: e.sourceId,
    reverses_entry_id: e.reversesEntryId,
    actor_user_id: e.actorUserId,
    occurred_at: e.occurredAt,
    lines: lines.map((l) => ({
      account_id: l.accountId,
      money_debit: l.moneyDebit,
      money_credit: l.moneyCredit,
      currency: l.currency,
      fx_rate: l.fxRate,
      base_debit: l.baseDebit,
      base_credit: l.baseCredit,
      metal_debit_grams: l.metalDebitGrams,
      metal_credit_grams: l.metalCreditGrams,
      karat: l.karat,
      memo: l.memo,
    })),
  };
}

/** [SCALE] Every entry, then every line, in two queries (G6); never one query per entry. */
async function glChainRows(q: DbOrTx): Promise<ChainRow[]> {
  const entries = await q.select().from(glJournalEntries).orderBy(glJournalEntries.id);
  const lines = await q.select().from(glJournalLines).orderBy(glJournalLines.entryId, glJournalLines.lineNo);
  const byEntry = new Map<string, GlLine[]>();
  for (const l of lines) {
    const own = byEntry.get(l.entryId);
    if (own) own.push(l);
    else byEntry.set(l.entryId, [l]);
  }
  return entries.map((e) => ({
    id: e.id,
    prevHash: e.prevHash,
    entryHash: e.entryHash,
    fields: glChainFields({ ...e, occurredAt: stampOrRaw(e.occurredAt) }, byEntry.get(e.id) ?? []),
  }));
}

async function glChainReport(q: DbOrTx): Promise<ChainReport> {
  const rows = await glChainRows(q);
  const [head] = await q.select().from(glJournalChainHead).where(eq(glJournalChainHead.id, 1));
  if (!head) throw new Error('gl_journal_chain_head row missing; run the seed');
  return chainReport(rows, { latestEntryHash: head.latestEntryHash, rowCount: head.rowCount });
}

/** The GL chain checked by its links from one snapshot (D2). */
export function verifyGlChain(db: Db): Promise<ChainReport> {
  // shortcut: loads the whole journal into memory; fine to ~1M lines, stream by prev_hash beyond that
  return readSnapshot(db, glChainReport);
}

/** Readiness's chain check. Unlike Python it also needs the head to match, so a truncated tail is not "intact". Call it under lockGlChain (or in one snapshot): rows and head are two reads. */
// shortcut: hashes the whole journal under the GL lock on every period close; on a very large ledger move to an incremental check
export async function glChainIntact(q: DbOrTx): Promise<boolean> {
  const r = await glChainReport(q);
  return r.status !== 'broken' && r.head_matches;
}
