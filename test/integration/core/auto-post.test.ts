import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { SYSTEM_ACCOUNT_KEYS, assertReadyForAutoPost, unusableSystemAccounts } from '../../../src/core/auto-post.js';
import { newId } from '../../../src/core/ids.js';
import type { Db } from '../../../src/db/client.js';
import { glAccounts, glPeriods } from '../../../src/db/schema.js';
import { seedSystemAccounts } from '../../helpers/app.js';
import { createTestDatabase } from '../../helpers/db.js';

const NOW = new Date('2026-11-30T22:30:00Z'); // 2026-12 in Beirut, 2026-11 in UTC
let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;

beforeEach(async () => {
  await t?.close();
  t = await createTestDatabase();
  db = t.db;
});
afterAll(() => t?.close());

const period = (year: number, periodNo: number, status: 'OPEN' | 'CLOSED') =>
  db.insert(glPeriods).values({ id: newId(), year, periodNo, status });

describe('unusableSystemAccounts', () => {
  it('empty chart: all 67 MISSING', async () => {
    const p = await unusableSystemAccounts(db);
    expect(Object.keys(p)).toEqual([...SYSTEM_ACCOUNT_KEYS]);
    expect(new Set(Object.values(p))).toEqual(new Set(['MISSING']));
  });
  it('seeded chart: none', async () => {
    await seedSystemAccounts(db);
    expect(await unusableSystemAccounts(db)).toEqual({});
  });
  it('one inactive and one missing, in chart order', async () => {
    await seedSystemAccounts(db, { skip: ['SALES_REVENUE'], inactive: ['CASH'] });
    const p = await unusableSystemAccounts(db);
    expect(Object.entries(p)).toEqual([
      ['CASH', 'INACTIVE'],
      ['SALES_REVENUE', 'MISSING'],
    ]);
  });
  it('ignores accounts without a system key', async () => {
    await db.insert(glAccounts).values({ id: newId(), code: '1', name: 'x', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', isActive: true });
    expect(Object.keys(await unusableSystemAccounts(db))).toHaveLength(67);
  });
});

describe('assertReadyForAutoPost', () => {
  it('empty chart → 409 with the exact chart text', async () => {
    await expect(assertReadyForAutoPost(db, NOW)).rejects.toMatchObject({
      status: 409,
      detail:
        'The chart of accounts is not ready: 67 missing (CASH, CASH_LBP, BANK, AR, METAL_INVENTORY, …). Seed or reactivate them under Accounting › Chart of accounts before turning auto-posting on.',
    });
  });
  it("a CLOSED period for the Beirut month → 409 'The accounting period 2026-12 is CLOSED, …'", async () => {
    await seedSystemAccounts(db);
    await period(2026, 12, 'CLOSED');
    await expect(assertReadyForAutoPost(db, NOW)).rejects.toMatchObject({
      status: 409,
      detail:
        'The accounting period 2026-12 is CLOSED, so the next sale could not be posted. Reopen it under Accounting › Periods before turning auto-posting on.',
    });
  });
  it('the CLOSED message pads a one-digit month: 2026-07', async () => {
    await seedSystemAccounts(db);
    await period(2026, 7, 'CLOSED');
    await expect(assertReadyForAutoPost(db, new Date('2026-07-15T09:00:00Z'))).rejects.toMatchObject({
      status: 409,
      detail: expect.stringContaining('The accounting period 2026-07 is CLOSED,'),
    });
  });
  it('a CLOSED UTC month that is not the Beirut month passes (G9)', async () => {
    await seedSystemAccounts(db);
    await period(2026, 11, 'CLOSED');
    await expect(assertReadyForAutoPost(db, NOW)).resolves.toBeUndefined();
  });
  it('an OPEN or missing period passes', async () => {
    await seedSystemAccounts(db);
    await expect(assertReadyForAutoPost(db, NOW)).resolves.toBeUndefined();
    await period(2026, 12, 'OPEN');
    await expect(assertReadyForAutoPost(db, NOW)).resolves.toBeUndefined();
  });
});
