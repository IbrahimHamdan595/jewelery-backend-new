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

export type FirstBreak = {
  id: string;
  expected_prev_hash: string;
  actual_prev_hash: string;
  expected_entry_hash: string | null;
  actual_entry_hash: string;
};

/** The body of a chain verify endpoint (Python's GET /auth-audit/verify shape). */
export type ChainReport = {
  status: 'intact' | 'empty' | 'broken';
  total_rows: number;
  first_break: FirstBreak | null;
  head_row_count: number;
  head_latest_hash: string;
  computed_latest_hash: string;
  head_matches: boolean;
};

type Failure = Extract<VerifyResult, { ok: false }>;
// a bad row; head_mismatch and count_mismatch leave the rows intact and show up as head_matches: false
const BROKEN = new Set<Failure['reason']>(['hash_mismatch', 'broken_link', 'fork']);

// Python's first_break for the row verifyByLinks named. Behind a broken link or a fork that row should have followed the chain end the walk reached.
function firstBreak(rows: ChainRow[], f: Failure, end: string): FirstBreak | null {
  const row = rows.find((r) => r.id === f.rowId);
  if (!row) return null;
  return {
    id: row.id,
    expected_prev_hash: f.reason === 'broken_link' || f.reason === 'fork' ? end : row.prevHash,
    actual_prev_hash: row.prevHash,
    expected_entry_hash: rehash(row),
    actual_entry_hash: row.entryHash,
  };
}

/** One chain's verify report, from rows read in one snapshot with its head. */
export function chainReport(rows: ChainRow[], head: ChainHead): ChainReport {
  const result = verifyByLinks(rows, head);
  const failure = result.ok || !BROKEN.has(result.reason) ? null : result;
  const end = chainEnd(rows);
  return {
    status: failure ? 'broken' : rows.length > 0 ? 'intact' : 'empty',
    total_rows: rows.length,
    first_break: failure && firstBreak(rows, failure, end),
    head_row_count: head.rowCount,
    head_latest_hash: head.latestEntryHash,
    computed_latest_hash: end,
    head_matches: head.latestEntryHash === end && head.rowCount === rows.length,
  };
}
