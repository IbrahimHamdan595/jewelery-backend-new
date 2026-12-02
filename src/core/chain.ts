import { entryHash, formatTimestamp, GENESIS, type CanonicalValue } from './canonical.js';

export type ChainRow = { id: string; prevHash: string; entryHash: string; fields: Record<string, CanonicalValue> };
export type ChainHead = { latestEntryHash: string; rowCount: number };
export type VerifyResult =
  | { ok: true; count: number }
  | { ok: false; reason: 'hash_mismatch' | 'broken_link' | 'fork' | 'head_mismatch' | 'count_mismatch'; rowId?: string };

/** The row's hash worked out again; null when its fields cannot be hashed (tampered payload, odd timestamp). */
export function rehash(r: ChainRow): string | null {
  try {
    return entryHash(r.fields, r.prevHash);
  } catch (e) {
    // only the canonical format's own refusals mean tampered data; any other error is a bug and must surface
    if (e instanceof TypeError || e instanceof RangeError) return null;
    throw e;
  }
}

/** A stored timestamp in canonical form, or its raw text when it has none (NULL, sub-millisecond digits): the hash then differs, which is the point. */
export function stampOrRaw(v: string | null): string {
  try {
    return formatTimestamp(v as string);
  } catch (e) {
    if (e instanceof RangeError) return String(v);
    throw e;
  }
}

// The row whose link is broken points at a hash no row owns; later rows of the cut-off tail only point at other unreached rows.
function findBrokenLink(rows: ChainRow[], reached: Set<string>): ChainRow | undefined {
  const owned = new Set(rows.map((r) => r.entryHash));
  const unreached = rows.filter((r) => !reached.has(r.prevHash));
  return unreached.find((r) => !owned.has(r.prevHash)) ?? unreached[0];
}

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
    if (rehash(r) !== r.entryHash) return { ok: false, reason: 'hash_mismatch', rowId: r.id };
    last = r.entryHash;
    count++;
  }
  if (count !== rows.length) {
    const reached = new Set<string>([GENESIS]);
    for (let r = byPrev.get(GENESIS); r; r = byPrev.get(r.entryHash)) reached.add(r.entryHash);
    return { ok: false, reason: 'broken_link', rowId: findBrokenLink(rows, reached)?.id };
  }
  if (last !== head.latestEntryHash) return { ok: false, reason: 'head_mismatch' };
  if (count !== head.rowCount) return { ok: false, reason: 'count_mismatch' };
  return { ok: true, count };
}

/** Where the links from GENESIS lead: the latest hash of an intact chain, or the last good one before a gap. */
export function chainEnd(rows: ChainRow[]): string {
  const byPrev = new Map(rows.map((r) => [r.prevHash, r]));
  let end = GENESIS;
  // at most one step per row: tampered hashes could lead back to GENESIS
  for (let i = 0; i < rows.length; i++) {
    const next = byPrev.get(end);
    if (!next) break;
    end = next.entryHash;
  }
  return end;
}
