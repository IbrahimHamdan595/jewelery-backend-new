import { describe, expect, it } from 'vitest';
import { entryHash, GENESIS, type CanonicalValue } from '../../../src/core/canonical.js';
import { verifyByLinks, type ChainRow } from '../../../src/core/chain.js';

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
});
