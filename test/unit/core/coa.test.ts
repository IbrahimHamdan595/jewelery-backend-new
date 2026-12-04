import { describe, expect, it } from 'vitest';
import { SYSTEM_ACCOUNT_KEYS } from '../../../src/core/auto-post.js';
import { SYSTEM_ACCOUNTS, TAX_CODE_SEED } from '../../../src/core/coa.js';

const by = (key: string) => SYSTEM_ACCOUNTS.find((a) => a.systemKey === key);

describe('SYSTEM_ACCOUNTS', () => {
  it('67 rows; codes and keys unique', () => {
    expect(SYSTEM_ACCOUNTS).toHaveLength(67);
    expect(new Set(SYSTEM_ACCOUNTS.map((a) => a.code)).size).toBe(67);
    expect(new Set(SYSTEM_ACCOUNTS.map((a) => a.systemKey)).size).toBe(67);
  });

  it('SYSTEM_ACCOUNT_KEYS is the chart order, the Phase 3 list', () => {
    expect(SYSTEM_ACCOUNT_KEYS).toEqual(SYSTEM_ACCOUNTS.map((a) => a.systemKey));
    expect(SYSTEM_ACCOUNT_KEYS.slice(0, 5)).toEqual(['CASH', 'CASH_LBP', 'BANK', 'AR', 'METAL_INVENTORY']);
    expect(SYSTEM_ACCOUNT_KEYS.at(-1)).toBe('FA_DISPOSAL_NBV');
  });

  // from test_coa_lebanese.py
  it.each([
    ['CASH', '530001', 'ASSET', 'MONEY', 'DEBIT', 'USD'],
    ['CASH_LBP', '530011', 'ASSET', 'MONEY', 'DEBIT', 'LBP'],
    ['METAL_INVENTORY', '370011', 'ASSET', 'DUAL', 'DEBIT', 'USD'],
    ['OPENING_BALANCE_EQUITY', '101901', 'EQUITY', 'DUAL', 'CREDIT', 'USD'],
    ['SALES_DISCOUNTS', '709000', 'INCOME', 'MONEY', 'DEBIT', 'USD'],
    ['FA_ACCUM_DEP_OFFICE', '282621', 'ASSET', 'MONEY', 'CREDIT', 'USD'],
    ['FA_DISPOSAL_NBV', '681200', 'EXPENSE', 'MONEY', 'DEBIT', 'USD'],
  ])("Python's codes: %s", (key, code, type, denomination, normalBalance, currency) => {
    expect(by(key)).toMatchObject({ code, type, denomination, normalBalance, currency, systemKey: key });
  });

  it('the name is carried too', () => {
    expect(by('CASH')?.name).toBe('Cash (USD)');
    expect(by('FA_DISPOSAL_NBV')?.name).toBe('Net Book Value of Disposed Assets');
  });

  it('every row has a currency and no METAL account exists (Python never fires its None branch)', () => {
    expect(SYSTEM_ACCOUNTS.every((a) => a.currency === 'USD' || a.currency === 'LBP')).toBe(true);
    expect(SYSTEM_ACCOUNTS.some((a) => (a.denomination as string) === 'METAL')).toBe(false);
  });

  it('no RESULT_PERIOD_PROFIT or RESULT_PERIOD_LOSS', () => {
    const keys: string[] = SYSTEM_ACCOUNTS.map((a) => a.systemKey);
    expect(keys).not.toContain('RESULT_PERIOD_PROFIT');
    expect(keys).not.toContain('RESULT_PERIOD_LOSS');
  });
});

describe('TAX_CODE_SEED', () => {
  it('three codes at column scale', () => {
    expect(TAX_CODE_SEED).toEqual([
      { code: 'STANDARD', name: 'Standard 11%', rate: '11.00' },
      { code: 'ZERO', name: 'Zero-rated (exports)', rate: '0.00' },
      { code: 'EXEMPT', name: 'Exempt', rate: '0.00' },
    ]);
  });
});
