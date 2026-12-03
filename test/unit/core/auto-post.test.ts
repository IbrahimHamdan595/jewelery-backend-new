import { describe, expect, it } from 'vitest';
import { SYSTEM_ACCOUNT_KEYS, beirutMonth, describeUnusableAccounts } from '../../../src/core/auto-post.js';

describe('SYSTEM_ACCOUNT_KEYS', () => {
  it('67 keys, unique, chart order', () => {
    expect(SYSTEM_ACCOUNT_KEYS).toHaveLength(67);
    expect(new Set(SYSTEM_ACCOUNT_KEYS).size).toBe(67);
    expect(SYSTEM_ACCOUNT_KEYS.slice(0, 5)).toEqual(['CASH', 'CASH_LBP', 'BANK', 'AR', 'METAL_INVENTORY']);
    expect(SYSTEM_ACCOUNT_KEYS.at(-1)).toBe('FA_DISPOSAL_NBV');
  });

  it('is exactly the chart the seed names, spelled out', () => {
    expect([...SYSTEM_ACCOUNT_KEYS]).toEqual([
      'CASH', 'CASH_LBP', 'BANK', 'AR', 'METAL_INVENTORY', 'PRODUCT_INVENTORY', 'VAT_RECEIVABLE', 'AP', 'METAL_AP', 'VAT_PAYABLE',
      'CUSTOMER_DEPOSITS', 'OPENING_BALANCE_EQUITY', 'RETAINED_EARNINGS', 'SALES_REVENUE', 'MAKING_CHARGE_REVENUE', 'FX_GAIN',
      'METAL_COGS', 'MAKING_COGS', 'STONE_COGS', 'STONE_INVENTORY', 'FX_LOSS', 'METAL_CLEARING', 'ADJUSTMENT_EXPENSE',
      'VENDOR_AP', 'RENT_EXPENSE', 'UTILITIES_EXPENSE', 'SALARIES_EXPENSE', 'MARKETING_EXPENSE', 'BANK_CHARGES_EXPENSE',
      'OFFICE_EXPENSE', 'MISC_EXPENSE', 'TELECOM_EXPENSE', 'INSURANCE_EXPENSE', 'PROFESSIONAL_FEES_EXPENSE', 'WATER_EXPENSE',
      'FREIGHT_OUT_EXPENSE', 'MUNICIPALITY_TAX_EXPENSE', 'REGISTRATION_FEES_EXPENSE', 'TAX_PENALTIES_EXPENSE',
      'VAT_NONRECOVERABLE_EXPENSE', 'MEDICAL_EXPENSE', 'DONATIONS_EXPENSE', 'INTEREST_EXPENSE', 'CASH_PETTY', 'SALES_DISCOUNTS',
      'CREDIT_CARD_CLEARING', 'CAPITAL', 'LEGAL_RESERVE', 'DEPOSITS_PAID', 'PROFIT_BROUGHT_FORWARD', 'LOSS_BROUGHT_FORWARD',
      'FA_OFFICE_EQUIPMENT', 'FA_COMPUTER', 'FA_FURNITURE', 'FA_INSTALLATIONS', 'FA_VEHICLES', 'FA_ACCUM_DEP_OFFICE',
      'FA_ACCUM_DEP_COMPUTER', 'FA_ACCUM_DEP_FURNITURE', 'FA_ACCUM_DEP_INSTALLATIONS', 'FA_ACCUM_DEP_VEHICLES',
      'DEP_EXPENSE_OFFICE', 'DEP_EXPENSE_FURNITURE', 'DEP_EXPENSE_INSTALLATIONS', 'DEP_EXPENSE_VEHICLES', 'FA_DISPOSAL_GAIN',
      'FA_DISPOSAL_NBV',
    ]);
  });
});

describe('describeUnusableAccounts', () => {
  it('empty is the empty string', () => expect(describeUnusableAccounts({})).toBe(''));
  it('all missing shows five then an ellipsis', () => {
    const all = Object.fromEntries(SYSTEM_ACCOUNT_KEYS.map((k) => [k, 'MISSING']));
    expect(describeUnusableAccounts(all)).toBe('67 missing (CASH, CASH_LBP, BANK, AR, METAL_INVENTORY, …)');
  });
  it('missing first, then inactive', () => {
    expect(describeUnusableAccounts({ CASH: 'INACTIVE', SALES_REVENUE: 'MISSING' })).toBe(
      '1 missing (SALES_REVENUE), 1 inactive (CASH)',
    );
  });
  it('exactly five has no ellipsis', () => {
    const five = Object.fromEntries(['A', 'B', 'C', 'D', 'E'].map((k) => [k, 'MISSING']));
    expect(describeUnusableAccounts(five)).toBe('5 missing (A, B, C, D, E)');
  });
});

describe('beirutMonth', () => {
  it('reads the Beirut calendar whatever zone the process runs in', () => {
    const was = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      expect(beirutMonth(new Date('2026-11-30T22:30:00Z'))).toEqual({ year: 2026, month: 12 });
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  });

  it.each([
    ['2026-11-30T22:30:00Z', { year: 2026, month: 12 }],
    ['2026-07-31T20:59:59Z', { year: 2026, month: 7 }],
    ['2026-07-31T21:00:00Z', { year: 2026, month: 8 }],
  ])('%s', (iso, want) => expect(beirutMonth(new Date(iso))).toEqual(want));
});
