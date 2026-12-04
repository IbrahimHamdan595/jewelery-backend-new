import { describe, expect, it } from 'vitest';
import { entryHash, GENESIS, type CanonicalValue } from '../../../src/core/canonical.js';
import { chainEnd, chainReport, rehash, stampOrRaw, verifyByLinks, type ChainRow } from '../../../src/core/chain.js';

function build(n: number): ChainRow[] {
  const rows: ChainRow[] = [];
  let prev = GENESIS;
  for (let i = 0; i < n; i++) {
    const fields: Record<string, CanonicalValue> = { n: i, payload: { x: i } };
    const h = entryHash(fields, prev);
    rows.push({ id: `r${i}`, prevHash: prev, entryHash: h, fields });
    prev = h;
  }
  return rows;
}
const headOf = (rows: ChainRow[]) => ({ latestEntryHash: rows.at(-1)!.entryHash, rowCount: rows.length });

describe('verifyByLinks', () => {
  it('intact chain verifies, even in reverse order', () => {
    const rows = build(3);
    expect(verifyByLinks(rows, headOf(rows))).toEqual({ ok: true, count: 3 });
    expect(verifyByLinks([...rows].reverse(), headOf(rows))).toEqual({ ok: true, count: 3 });
  });

  it('empty chain verifies against the genesis head', () => {
    expect(verifyByLinks([], { latestEntryHash: GENESIS, rowCount: 0 })).toEqual({ ok: true, count: 0 });
  });

  it('edited payload gives hash_mismatch at that row', () => {
    const rows = build(3);
    rows[1] = { ...rows[1]!, fields: { n: 1, payload: { x: 99 } } };
    expect(verifyByLinks(rows, headOf(rows))).toEqual({ ok: false, reason: 'hash_mismatch', rowId: 'r1' });
  });

  it('two rows with the same prev give fork', () => {
    const rows = build(3);
    rows.push({ ...rows[1]!, id: 'dup' });
    expect(verifyByLinks(rows, headOf(rows))).toEqual({ ok: false, reason: 'fork', rowId: 'dup' });
  });

  it('head hash differs gives head_mismatch', () => {
    const rows = build(3);
    expect(verifyByLinks(rows, { latestEntryHash: 'x', rowCount: 3 })).toEqual({ ok: false, reason: 'head_mismatch' });
  });

  it('row_count differs gives count_mismatch', () => {
    const rows = build(3);
    expect(verifyByLinks(rows, { latestEntryHash: rows[2]!.entryHash, rowCount: 4 })).toEqual({
      ok: false,
      reason: 'count_mismatch',
    });
  });

  it('a prev pointing at no known row gives broken_link', () => {
    const rows = build(3);
    const stray = { id: 'stray', prevHash: 'nowhere', entryHash: 'z', fields: {} };
    expect(verifyByLinks([...rows, stray], headOf(rows))).toEqual({ ok: false, reason: 'broken_link', rowId: 'stray' });
  });

  it('a missing middle row gives broken_link', () => {
    const rows = build(3);
    expect(verifyByLinks([rows[0]!, rows[2]!], headOf(rows))).toEqual({ ok: false, reason: 'broken_link', rowId: 'r2' });
  });

  it('names the row whose link is broken when ids run against chain order', () => {
    const rows = build(6); // chain order r0..r5; ids sort the other way
    const flipped = rows.map((r, i) => ({ ...r, id: `z${5 - i}` }));
    const without = (i: number) => flipped.filter((_r, k) => k !== i);
    const head = headOf(rows);
    expect(verifyByLinks(without(2), head)).toEqual({ ok: false, reason: 'broken_link', rowId: 'z2' }); // row after the gap
    expect(verifyByLinks(without(0), head)).toEqual({ ok: false, reason: 'broken_link', rowId: 'z4' });
    expect(verifyByLinks([...without(2)].reverse(), head)).toEqual({ ok: false, reason: 'broken_link', rowId: 'z2' });
  });

  it('a tampered cycle still names some row', () => {
    const a: ChainRow = { id: 'a', prevHash: 'hb', entryHash: 'ha', fields: {} };
    const b: ChainRow = { id: 'b', prevHash: 'ha', entryHash: 'hb', fields: {} };
    expect(verifyByLinks([a, b], { latestEntryHash: 'x', rowCount: 2 })).toEqual({ ok: false, reason: 'broken_link', rowId: 'a' });
  });

  it('a tampered cycle after an intact start names a cycle row, never an intact one', () => {
    const rows = build(2);
    const c: ChainRow = { id: 'c', prevHash: 'hd', entryHash: 'hc', fields: {} };
    const d: ChainRow = { id: 'd', prevHash: 'hc', entryHash: 'hd', fields: {} };
    expect(verifyByLinks([...rows, c, d], { latestEntryHash: 'x', rowCount: 4 })).toEqual({ ok: false, reason: 'broken_link', rowId: 'c' });
  });

  it('a cycle after a good prefix: the walked rows are reached, so the first row of the cycle is named, not a good row', () => {
    const [r0, r1] = build(2) as [ChainRow, ChainRow];
    const c1: ChainRow = { id: 'c1', prevHash: 'hc2', entryHash: 'hc1', fields: {} };
    const c2: ChainRow = { id: 'c2', prevHash: 'hc1', entryHash: 'hc2', fields: {} };
    expect(verifyByLinks([r1, r0, c1, c2], { latestEntryHash: 'x', rowCount: 4 })).toEqual({ ok: false, reason: 'broken_link', rowId: 'c1' });
  });

  it('fields that cannot be hashed give hash_mismatch instead of throwing', () => {
    const rows = build(2);
    rows[1] = { ...rows[1]!, fields: { n: 1.5 } };
    expect(verifyByLinks(rows, headOf(rows))).toEqual({ ok: false, reason: 'hash_mismatch', rowId: 'r1' });
  });

  it('an unexpected error while hashing is a bug, not tampering: it is thrown', () => {
    const rows = build(1);
    const fields = Object.defineProperty({}, 'boom', {
      enumerable: true,
      get: () => {
        throw new Error('bug');
      },
    }) as Record<string, CanonicalValue>;
    rows[0] = { ...rows[0]!, fields };
    expect(() => verifyByLinks(rows, headOf(rows))).toThrow('bug');
  });
});

describe('rehash', () => {
  it('is the stored hash for an untouched row, and null for fields the format refuses', () => {
    const [row] = build(1);
    expect(rehash(row!)).toBe(row!.entryHash);
    expect(rehash({ ...row!, fields: { n: 1.5 } })).toBeNull();
  });
});

describe('stampOrRaw', () => {
  it('gives the canonical stamp, or the raw text when there is none', () => {
    expect(stampOrRaw('2026-12-01 12:00:00.5+02')).toBe('2026-12-01T10:00:00.500Z');
    expect(stampOrRaw('2026-12-01 10:00:00.0001+00')).toBe('2026-12-01 10:00:00.0001+00');
    expect(stampOrRaw(null)).toBe('null');
  });

  it('only the canonical format refusals fall back to the raw text; any other error surfaces', () => {
    expect(() => stampOrRaw(Symbol('x') as never)).toThrow(TypeError);
  });
});

describe('chainEnd', () => {
  it('is GENESIS for no rows, and the latest hash of an intact chain in any order', () => {
    expect(chainEnd([])).toBe(GENESIS);
    const rows = build(3);
    expect(chainEnd([...rows].reverse())).toBe(rows[2]!.entryHash);
  });

  it('stops at the last hash reached before a gap', () => {
    const rows = build(4);
    expect(chainEnd([rows[0]!, rows[1]!, rows[3]!])).toBe(rows[1]!.entryHash);
  });

  it('a two-row loop back to GENESIS ends at GENESIS: one step per row, no more', () => {
    const a: ChainRow = { id: 'a', prevHash: GENESIS, entryHash: 'X', fields: {} };
    const b: ChainRow = { id: 'b', prevHash: 'X', entryHash: GENESIS, fields: {} };
    expect(chainEnd([a, b])).toBe(GENESIS);
  });

  it('a loop back to GENESIS does not hang', () => {
    expect(chainEnd([{ id: 'a', prevHash: GENESIS, entryHash: GENESIS, fields: {} }])).toBe(GENESIS);
  });
});

describe('chainReport', () => {
  const hashOf = (r: ChainRow) => r.entryHash;
  it('empty', () => {
    expect(chainReport([], { latestEntryHash: GENESIS, rowCount: 0 })).toEqual({
      status: 'empty',
      total_rows: 0,
      first_break: null,
      head_row_count: 0,
      head_latest_hash: GENESIS,
      computed_latest_hash: GENESIS,
      head_matches: true,
    });
  });

  it('intact', () => {
    const rows = build(3);
    expect(chainReport(rows, headOf(rows))).toEqual({
      status: 'intact',
      total_rows: 3,
      first_break: null,
      head_row_count: 3,
      head_latest_hash: hashOf(rows[2]!),
      computed_latest_hash: hashOf(rows[2]!),
      head_matches: true,
    });
  });

  it('broken link: expected_prev_hash is the chain end the walk reached', () => {
    const rows = build(4);
    const cut = [rows[0]!, rows[1]!, rows[3]!];
    const r = chainReport(cut, headOf(rows));
    expect(r.status).toBe('broken');
    expect(r.first_break).toEqual({
      id: 'r3',
      expected_prev_hash: rows[1]!.entryHash,
      actual_prev_hash: rows[2]!.entryHash,
      expected_entry_hash: rehash(rows[3]!),
      actual_entry_hash: rows[3]!.entryHash,
    });
    expect(r.computed_latest_hash).toBe(rows[1]!.entryHash);
    expect(r.head_matches).toBe(false);
  });

  it('tampered row: expected_entry_hash is the rehash, not the stored hash', () => {
    const rows = build(3);
    const bad = rows.map((r) => (r.id === 'r1' ? { ...r, fields: { n: 99 } } : r));
    const r = chainReport(bad, headOf(rows));
    expect(r.status).toBe('broken');
    expect(r.first_break).toEqual({
      id: 'r1',
      expected_prev_hash: rows[1]!.prevHash,
      actual_prev_hash: rows[1]!.prevHash,
      expected_entry_hash: rehash(bad[1]!),
      actual_entry_hash: rows[1]!.entryHash,
    });
    expect(r.first_break?.expected_entry_hash).not.toBe(rows[1]!.entryHash);
  });

  it('a head that disagrees leaves the status intact and head_matches false', () => {
    const rows = build(3);
    const r = chainReport(rows, { latestEntryHash: rows[1]!.entryHash, rowCount: 2 });
    expect(r.status).toBe('intact');
    expect(r.first_break).toBeNull();
    expect(r.head_matches).toBe(false);
    expect(r.head_row_count).toBe(2);
  });

  it('a head with the right hash and a wrong count also mismatches', () => {
    const rows = build(3);
    expect(chainReport(rows, { latestEntryHash: rows[2]!.entryHash, rowCount: 7 }).head_matches).toBe(false);
  });
});
