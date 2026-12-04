import { count, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { SYSTEM_ACCOUNT_KEYS } from '../../../src/core/auto-post.js';
import { seedAccounting, seedChartOfAccounts, seedTaxCodes } from '../../../src/core/coa.js';
import { newId } from '../../../src/core/ids.js';
import { glAccounts, taxCodes } from '../../../src/db/schema.js';
import { harness, type Harness } from '../../helpers/app.js';

let h: Harness;
const accounts = async () => (await h.db.select({ n: count() }).from(glAccounts))[0]!.n;
const systemRows = () => h.db.select().from(glAccounts).where(inArray(glAccounts.systemKey, [...SYSTEM_ACCOUNT_KEYS]));

beforeEach(async () => {
  await h?.close();
  h = await harness();
});
afterAll(() => h.close());

describe('seedChartOfAccounts', () => {
  it('seed creates 67 then 0', async () => {
    expect(await h.db.transaction((tx) => seedChartOfAccounts(tx))).toBe(67);
    expect(await h.db.transaction((tx) => seedChartOfAccounts(tx))).toBe(0);
    expect(await accounts()).toBe(67);
  });

  it('stores each row as defined: active, own id, key, currency', async () => {
    await h.db.transaction((tx) => seedChartOfAccounts(tx));
    const [lbp] = await h.db.select().from(glAccounts).where(eq(glAccounts.systemKey, 'CASH_LBP'));
    expect(lbp).toMatchObject({ code: '530011', name: 'Cash (LBP)', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'LBP', parentId: null, isActive: true });
    expect(new Set((await systemRows()).map((r) => r.id)).size).toBe(67);
  });

  it('race: two seeds at once → created sums to 67, exactly 67 system accounts', async () => {
    const [a, b] = await Promise.all([h.db.transaction((tx) => seedChartOfAccounts(tx)), h.db.transaction((tx) => seedChartOfAccounts(tx))]);
    expect(a + b).toBe(67);
    expect(await accounts()).toBe(67);
    expect(await systemRows()).toHaveLength(67);
  });

  it('a custom account holding code 530001 → 409 naming CASH and 530001, and nothing is inserted', async () => {
    await h.db.insert(glAccounts).values({ id: newId(), code: '530001', name: 'Mine', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', isActive: true });
    const before = await accounts();
    await expect(h.db.transaction((tx) => seedChartOfAccounts(tx))).rejects.toMatchObject({
      status: 409,
      message: 'The chart seed cannot add CASH: account code 530001 is already used by another account.',
    });
    expect(await accounts()).toBe(before);
  });

  it('names the first missing key in chart order when several codes are taken', async () => {
    await h.db.insert(glAccounts).values(
      ['681200', '530011'].map((code) => ({ id: newId(), code, name: code, type: 'ASSET' as const, denomination: 'MONEY' as const, normalBalance: 'DEBIT' as const, isActive: true })),
    );
    await expect(h.db.transaction((tx) => seedChartOfAccounts(tx))).rejects.toMatchObject({ status: 409, message: expect.stringContaining('add CASH_LBP:') });
  });
});

describe('seedTaxCodes and seedAccounting', () => {
  it('seedTaxCodes creates 3 then 0', async () => {
    expect(await h.db.transaction((tx) => seedTaxCodes(tx))).toBe(3);
    expect(await h.db.transaction((tx) => seedTaxCodes(tx))).toBe(0);
    const rows = await h.db.select().from(taxCodes).orderBy(taxCodes.code);
    expect(rows.map((r) => [r.code, r.name, r.rate, r.isActive])).toEqual([
      ['EXEMPT', 'Exempt', '0.00', true],
      ['STANDARD', 'Standard 11%', '11.00', true],
      ['ZERO', 'Zero-rated (exports)', '0.00', true],
    ]);
  });

  it('seedAccounting returns both counts, then zeros', async () => {
    expect(await seedAccounting(h.db)).toEqual({ accounts: 67, taxCodes: 3 });
    expect(await seedAccounting(h.db)).toEqual({ accounts: 0, taxCodes: 0 });
  });

  it('seedAccounting is all or nothing: a taken code rolls the tax codes back too', async () => {
    await h.db.insert(glAccounts).values({ id: newId(), code: '530001', name: 'Mine', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', isActive: true });
    await expect(seedAccounting(h.db)).rejects.toMatchObject({ status: 409 });
    expect((await h.db.select({ n: count() }).from(taxCodes))[0]!.n).toBe(0);
  });
});
