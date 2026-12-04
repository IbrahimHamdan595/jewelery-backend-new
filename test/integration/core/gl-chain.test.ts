import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { GENESIS } from '../../../src/core/canonical.js';
import { glChainIntact, verifyGlChain } from '../../../src/core/gl-chain.js';
import { systemAccountIds, type PostedEntry } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import type { Tx } from '../../../src/db/client.js';
import { glJournalChainHead, glJournalEntries, glJournalLines } from '../../../src/db/schema.js';
import { addUser, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, maintain as maintainTx, openPeriodRow, postManual } from '../../helpers/gl.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** A fresh database with the chart and November 2026 open; `post(n)` posts n entries. */
async function fresh() {
  h = await accountingHarness();
  const db = h.db;
  const admin = await adminId(db);
  const ids = await systemAccountIds(db, ['CASH', 'SALES_REVENUE', 'METAL_COGS', 'METAL_INVENTORY']);
  const period = await openPeriodRow(db, 2026, 11);
  const lines: GlLineIn[] = [
    { accountId: ids.METAL_COGS, moneyDebit: '1.11', moneyCredit: '2.22', fxRate: '3.333333', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777', karat: 'K21', memo: 'one' },
    { accountId: ids.METAL_INVENTORY, baseDebit: '5.55', baseCredit: '4.44', metalDebitGrams: '7.777', metalCreditGrams: '6.666', karat: 'K21' },
  ];
  const post = async (n: number): Promise<PostedEntry[]> => {
    const out: PostedEntry[] = [];
    for (let i = 0; i < n; i++) out.push(await postManual(db, admin, '2026-11-15', lines));
    return out;
  };
  const maintain = (fn: (tx: Tx) => Promise<unknown>) => maintainTx(db, fn);
  return { db, admin, ids, period, post, maintain };
}

describe('verifyGlChain', () => {
  it('empty → status empty, head_matches true', async () => {
    const { db } = await fresh();
    expect(await verifyGlChain(db)).toEqual({
      status: 'empty',
      total_rows: 0,
      first_break: null,
      head_row_count: 0,
      head_latest_hash: GENESIS,
      computed_latest_hash: GENESIS,
      head_matches: true,
    });
    expect(await glChainIntact(db)).toBe(true);
  });

  it('three entries → intact, total_rows 3', async () => {
    const { db, post } = await fresh();
    const [, , third] = await post(3);
    expect(await verifyGlChain(db)).toEqual({
      status: 'intact',
      total_rows: 3,
      first_break: null,
      head_row_count: 3,
      head_latest_hash: third!.entry.entryHash,
      computed_latest_hash: third!.entry.entryHash,
      head_matches: true,
    });
    expect(await glChainIntact(db)).toBe(true);
  });

  it('a line amount edited under app.ledger_maintenance → broken, first_break.id is its entry', async () => {
    const { db, post, maintain } = await fresh();
    const [, second, third] = await post(3);
    const line = second!.lines[0]!;
    await expect(db.update(glJournalLines).set({ baseDebit: '4.45' }).where(eq(glJournalLines.id, line.id))).rejects.toThrow();
    await maintain((tx) => tx.update(glJournalLines).set({ baseDebit: '4.45' }).where(eq(glJournalLines.id, line.id)));
    const report = await verifyGlChain(db);
    expect(report).toMatchObject({
      status: 'broken',
      total_rows: 3,
      first_break: { id: second!.entry.id, expected_prev_hash: second!.entry.prevHash, actual_prev_hash: second!.entry.prevHash, actual_entry_hash: second!.entry.entryHash },
      computed_latest_hash: third!.entry.entryHash,
      head_matches: true,
    });
    expect(report.first_break!.expected_entry_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(report.first_break!.expected_entry_hash).not.toBe(second!.entry.entryHash);
    expect(await glChainIntact(db)).toBe(false);
  });

  it('every hashed column is covered: each edit breaks the chain, restoring it mends it; period_id and line ids are not hashed (as in Python)', async () => {
    const { db, ids, post, maintain } = await fresh();
    const [first, second] = await post(2);
    const other = await openPeriodRow(db, 2026, 12);
    const entry = second!.entry;
    const line = second!.lines[0]!;
    const lineEdits: Partial<typeof glJournalLines.$inferInsert>[] = [
      { accountId: ids.CASH },
      { moneyDebit: '1.12' },
      { moneyCredit: '2.23' },
      { currency: 'LBP' },
      { fxRate: '3.333334' },
      { baseDebit: '4.45' },
      { baseCredit: '5.56' },
      { metalDebitGrams: '6.667' },
      { metalCreditGrams: '7.778' },
      { karat: 'K18' },
      { memo: 'two' },
      { lineNo: 5 }, // the line order is hashed, not line_no itself
    ];
    const entryEdits: Partial<typeof glJournalEntries.$inferInsert>[] = [
      { entryNo: 'JE-20261115-099' },
      { entryDate: '2026-11-16' },
      { memo: 'edited' },
      { sourceType: 'ORDER' },
      { sourceId: 'x' },
      { reversesEntryId: first!.entry.id },
      { actorUserId: (await addUser(db, { email: 'other@example.test', password: 'Other-Pass-2026' })).id },
      { occurredAt: '2026-11-15 10:00:00+00' },
    ];
    const restoreLine = { accountId: line.accountId, moneyDebit: line.moneyDebit, moneyCredit: line.moneyCredit, currency: line.currency, fxRate: line.fxRate, baseDebit: line.baseDebit, baseCredit: line.baseCredit, metalDebitGrams: line.metalDebitGrams, metalCreditGrams: line.metalCreditGrams, karat: line.karat, memo: line.memo, lineNo: line.lineNo };
    const restoreEntry = { entryNo: entry.entryNo, entryDate: entry.entryDate, memo: entry.memo, sourceType: entry.sourceType, sourceId: entry.sourceId, reversesEntryId: entry.reversesEntryId, actorUserId: entry.actorUserId, occurredAt: entry.occurredAt };
    const check = async (label: string, edit: (tx: Tx) => Promise<unknown>, restore: (tx: Tx) => Promise<unknown>) => {
      await maintain(edit);
      expect((await verifyGlChain(db)).first_break?.id, label).toBe(entry.id);
      await maintain(restore);
      expect((await verifyGlChain(db)).status, `${label} restored`).toBe('intact');
    };
    for (const e of lineEdits) {
      await check(
        Object.keys(e)[0]!,
        (tx) => tx.update(glJournalLines).set(e).where(eq(glJournalLines.id, line.id)),
        (tx) => tx.update(glJournalLines).set(restoreLine).where(eq(glJournalLines.id, line.id)),
      );
    }
    for (const e of entryEdits) {
      await check(
        Object.keys(e)[0]!,
        (tx) => tx.update(glJournalEntries).set(e).where(eq(glJournalEntries.id, entry.id)),
        (tx) => tx.update(glJournalEntries).set(restoreEntry).where(eq(glJournalEntries.id, entry.id)),
      );
    }
    await maintain(async (tx) => {
      await tx.update(glJournalEntries).set({ periodId: other }).where(eq(glJournalEntries.id, entry.id));
      await tx.update(glJournalLines).set({ id: 'renamed-line' }).where(eq(glJournalLines.id, line.id));
    });
    expect((await verifyGlChain(db)).status).toBe('intact');
  });

  it('a missing head row is a setup error naming the seed, not an empty chain', async () => {
    const { db, maintain } = await fresh();
    await maintain((tx) => tx.delete(glJournalChainHead));
    await expect(verifyGlChain(db)).rejects.toThrow('gl_journal_chain_head row missing; run the seed');
  });

  it('a deleted middle entry → broken link', async () => {
    const { db, post, maintain } = await fresh();
    const [first, second, third] = await post(3);
    await maintain((tx) => tx.delete(glJournalEntries).where(eq(glJournalEntries.id, second!.entry.id)));
    expect(await verifyGlChain(db)).toEqual({
      status: 'broken',
      total_rows: 2,
      first_break: {
        id: third!.entry.id,
        expected_prev_hash: first!.entry.entryHash,
        actual_prev_hash: second!.entry.entryHash,
        expected_entry_hash: third!.entry.entryHash,
        actual_entry_hash: third!.entry.entryHash,
      },
      head_row_count: 3,
      head_latest_hash: third!.entry.entryHash,
      computed_latest_hash: first!.entry.entryHash,
      head_matches: false,
    });
    expect(await glChainIntact(db)).toBe(false);
  });

  it('a deleted newest entry: the rows still link (status intact) but the head does not match, so glChainIntact is false (R34)', async () => {
    const { db, post, maintain } = await fresh();
    const [, second, third] = await post(3);
    await maintain((tx) => tx.delete(glJournalEntries).where(eq(glJournalEntries.id, third!.entry.id)));
    expect(await verifyGlChain(db)).toMatchObject({ status: 'intact', total_rows: 2, computed_latest_hash: second!.entry.entryHash, head_latest_hash: third!.entry.entryHash, head_matches: false });
    expect(await glChainIntact(db)).toBe(false);
  });

  it('reads rows, lines and head in one repeatable-read, read-only transaction', async () => {
    const { db, post } = await fresh();
    await post(1);
    const { texts } = await countQueries(() => verifyGlChain(db));
    expect(texts[0]).toBe('begin isolation level repeatable read read only');
    expect(texts.at(-1)).toBe('commit');
  });

  it('G6: verify makes the same number of queries for 5 and for 60 entries', async () => {
    const { db, post } = await fresh();
    await post(5);
    const five = await countQueries(() => verifyGlChain(db));
    await post(55);
    const sixty = await countQueries(() => verifyGlChain(db));
    expect([five.result.total_rows, sixty.result.total_rows]).toEqual([5, 60]);
    expect(sixty.result.status).toBe('intact');
    expect(sixty.queries).toBe(five.queries);
    expect(five.queries).toBe(5); // begin, entries, lines, head, commit
  }, 60_000);
});
