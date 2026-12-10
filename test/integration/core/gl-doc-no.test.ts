import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nextDocNo } from '../../../src/core/gl.js';
import { glEntrySequence } from '../../../src/db/schema.js';
import { holdRowLock, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, openPeriodRow, postManual, systemAccountId } from '../../helpers/gl.js';

let h: Harness;
const take = (prefix: string, day: string) => h.db.transaction((tx) => nextDocNo(tx, prefix, day));
const lastSeq = async (key: string) => (await h.db.select().from(glEntrySequence).where(eq(glEntrySequence.dayKey, key)))[0]?.lastSeq;

beforeAll(async () => {
  h = await accountingHarness();
}, 30_000);
afterAll(async () => {
  await h.close();
});

describe('nextDocNo', () => {
  it('AR-20260603-001, then -002; RC-20260603-001 has its own count', async () => {
    expect(await take('AR', '2026-06-03')).toBe('AR-20260603-001');
    expect(await take('AR', '2026-06-03')).toBe('AR-20260603-002');
    expect(await take('RC', '2026-06-03')).toBe('RC-20260603-001');
  });

  it('a new day starts at 001; a JE number on the same day is unaffected', async () => {
    expect(await take('AR', '2026-06-04')).toBe('AR-20260604-001');
    await openPeriodRow(h.db, 2026, 6);
    const posted = await postManual(h.db, await adminId(h.db), '2026-06-04', [
      { accountId: await systemAccountId(h.db, 'CASH'), baseDebit: '1', moneyDebit: '1' },
      { accountId: await systemAccountId(h.db, 'SALES_REVENUE'), baseCredit: '1', moneyCredit: '1' },
    ]);
    expect(posted.entry.entryNo).toBe('JE-20260604-001');
    expect(await take('AR', '2026-06-04')).toBe('AR-20260604-002');
  });

  it('the 1000th is AR-20260701-1000', async () => {
    await h.db.insert(glEntrySequence).values({ dayKey: 'AR20260701', lastSeq: 999 });
    expect(await take('AR', '2026-07-01')).toBe('AR-20260701-1000');
  });

  it.each(['2026-6-3', '20260603', '', '2026-06-03 '])('a malformed day %j throws RangeError', async (day) => {
    await expect(take('AR', day)).rejects.toBeInstanceOf(RangeError);
    await expect(take('AR', day)).rejects.toThrow(`nextDocNo: bad day ${day}`);
  });

  it('two numbers taken at once on one day are distinct', async () => {
    await h.db.insert(glEntrySequence).values({ dayKey: 'AR20260805', lastSeq: 0 });
    const hold = await holdRowLock(h.url, 'gl_entry_sequence', 'AR20260805');
    let pending: Promise<string>[];
    try {
      pending = [take('AR', '2026-08-05'), take('AR', '2026-08-05')];
      await waitForLockWaiters(h.url, 2, 'gl_entry_sequence');
    } finally {
      await hold.release();
    }
    expect((await Promise.all(pending)).sort()).toEqual(['AR-20260805-001', 'AR-20260805-002']);
    expect(await lastSeq('AR20260805')).toBe(2);
  });
});

describe('nextDocNo for orders (Phase 10, P2)', () => {
  it('two calls on one day → ORD-20261208-001 then -002', async () => {
    expect(await take('ORD', '2026-12-08')).toBe('ORD-20261208-001');
    expect(await take('ORD', '2026-12-08')).toBe('ORD-20261208-002');
  });

  it('AR and ORD count apart', async () => {
    expect(await take('AR', '2026-12-09')).toBe('AR-20261209-001');
    expect(await take('ORD', '2026-12-09')).toBe('ORD-20261209-001');
    expect(await take('AR', '2026-12-09')).toBe('AR-20261209-002');
    expect(await take('ORD', '2026-12-09')).toBe('ORD-20261209-002');
  });

  it('a JE posted between two orders does not move the ORD count', async () => {
    expect(await take('ORD', '2026-12-10')).toBe('ORD-20261210-001');
    await openPeriodRow(h.db, 2026, 12);
    const posted = await postManual(h.db, await adminId(h.db), '2026-12-10', [
      { accountId: await systemAccountId(h.db, 'CASH'), baseDebit: '1', moneyDebit: '1' },
      { accountId: await systemAccountId(h.db, 'SALES_REVENUE'), baseCredit: '1', moneyCredit: '1' },
    ]);
    expect(posted.entry.entryNo).toBe('JE-20261210-001');
    expect(await take('ORD', '2026-12-10')).toBe('ORD-20261210-002');
  });

  it('the 1000th is ORD-20261211-1000', async () => {
    await h.db.insert(glEntrySequence).values({ dayKey: 'ORD20261211', lastSeq: 999 }).onConflictDoUpdate({ target: glEntrySequence.dayKey, set: { lastSeq: 999 } });
    expect(await take('ORD', '2026-12-11')).toBe('ORD-20261211-1000');
  });

  it('a rolled-back call burns no number', async () => {
    await expect(
      h.db.transaction(async (tx) => {
        expect(await nextDocNo(tx, 'ORD', '2026-12-12')).toBe('ORD-20261212-001');
        throw new Error('undo');
      }),
    ).rejects.toThrow('undo');
    expect(await take('ORD', '2026-12-12')).toBe('ORD-20261212-001');
  });
});
