import { entryHash, GENESIS, type CanonicalValue } from './canonical.js';

export type ChainRow = { id: string; prevHash: string; entryHash: string; fields: Record<string, CanonicalValue> };
export type ChainHead = { latestEntryHash: string; rowCount: number };
export type VerifyResult =
  | { ok: true; count: number }
  | { ok: false; reason: 'hash_mismatch' | 'broken_link' | 'fork' | 'head_mismatch' | 'count_mismatch'; rowId?: string };

// Walks prev_hash links from GENESIS; never orders by time.
export function verifyByLinks(rows: ChainRow[], head: ChainHead): VerifyResult {
  const byPrev = new Map<string, ChainRow>();
  for (const r of rows) {
    if (byPrev.has(r.prevHash)) return { ok: false, reason: 'fork', rowId: r.id };
    byPrev.set(r.prevHash, r);
  }
  let last = GENESIS;
  let count = 0;
  for (let r = byPrev.get(last); r; r = byPrev.get(last)) {
    if (entryHash(r.fields, r.prevHash) !== r.entryHash) return { ok: false, reason: 'hash_mismatch', rowId: r.id };
    last = r.entryHash;
    count++;
  }
  if (count !== rows.length) {
    const reached = new Set<string>([GENESIS]);
    for (let r = byPrev.get(GENESIS); r; r = byPrev.get(r.entryHash)) reached.add(r.entryHash);
    const orphan = rows.find((r) => !reached.has(r.prevHash));
    return { ok: false, reason: 'broken_link', rowId: orphan?.id };
  }
  if (last !== head.latestEntryHash) return { ok: false, reason: 'head_mismatch' };
  if (count !== head.rowCount) return { ok: false, reason: 'count_mismatch' };
  return { ok: true, count };
}
