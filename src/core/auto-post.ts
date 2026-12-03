import { and, eq, inArray } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { glAccounts, glPeriods } from '../db/schema.js';
import { HttpError } from './http-errors.js';

// Phase 6 extends these to the full chart rows for the seed
export const SYSTEM_ACCOUNT_KEYS: readonly string[] = [
  'CASH',
  'CASH_LBP',
  'BANK',
  'AR',
  'METAL_INVENTORY',
  'PRODUCT_INVENTORY',
  'VAT_RECEIVABLE',
  'AP',
  'METAL_AP',
  'VAT_PAYABLE',
  'CUSTOMER_DEPOSITS',
  'OPENING_BALANCE_EQUITY',
  'RETAINED_EARNINGS',
  'SALES_REVENUE',
  'MAKING_CHARGE_REVENUE',
  'FX_GAIN',
  'METAL_COGS',
  'MAKING_COGS',
  'STONE_COGS',
  'STONE_INVENTORY',
  'FX_LOSS',
  'METAL_CLEARING',
  'ADJUSTMENT_EXPENSE',
  'VENDOR_AP',
  'RENT_EXPENSE',
  'UTILITIES_EXPENSE',
  'SALARIES_EXPENSE',
  'MARKETING_EXPENSE',
  'BANK_CHARGES_EXPENSE',
  'OFFICE_EXPENSE',
  'MISC_EXPENSE',
  'TELECOM_EXPENSE',
  'INSURANCE_EXPENSE',
  'PROFESSIONAL_FEES_EXPENSE',
  'WATER_EXPENSE',
  'FREIGHT_OUT_EXPENSE',
  'MUNICIPALITY_TAX_EXPENSE',
  'REGISTRATION_FEES_EXPENSE',
  'TAX_PENALTIES_EXPENSE',
  'VAT_NONRECOVERABLE_EXPENSE',
  'MEDICAL_EXPENSE',
  'DONATIONS_EXPENSE',
  'INTEREST_EXPENSE',
  'CASH_PETTY',
  'SALES_DISCOUNTS',
  'CREDIT_CARD_CLEARING',
  'CAPITAL',
  'LEGAL_RESERVE',
  'DEPOSITS_PAID',
  'PROFIT_BROUGHT_FORWARD',
  'LOSS_BROUGHT_FORWARD',
  'FA_OFFICE_EQUIPMENT',
  'FA_COMPUTER',
  'FA_FURNITURE',
  'FA_INSTALLATIONS',
  'FA_VEHICLES',
  'FA_ACCUM_DEP_OFFICE',
  'FA_ACCUM_DEP_COMPUTER',
  'FA_ACCUM_DEP_FURNITURE',
  'FA_ACCUM_DEP_INSTALLATIONS',
  'FA_ACCUM_DEP_VEHICLES',
  'DEP_EXPENSE_OFFICE',
  'DEP_EXPENSE_FURNITURE',
  'DEP_EXPENSE_INSTALLATIONS',
  'DEP_EXPENSE_VEHICLES',
  'FA_DISPOSAL_GAIN',
  'FA_DISPOSAL_NBV',
];

/** {system_key: status} for the system accounts a posting would trip over, in chart order. Empty means ready. One indexed query. */
export async function unusableSystemAccounts(db: DbOrTx): Promise<Record<string, 'MISSING' | 'INACTIVE'>> {
  const rows = await db
    .select({ key: glAccounts.systemKey, active: glAccounts.isActive })
    .from(glAccounts)
    .where(inArray(glAccounts.systemKey, [...SYSTEM_ACCOUNT_KEYS]));
  const active = new Map(rows.map((r) => [r.key, r.active]));
  const problems: Record<string, 'MISSING' | 'INACTIVE'> = {};
  for (const key of SYSTEM_ACCOUNT_KEYS) {
    const a = active.get(key);
    if (a === undefined) problems[key] = 'MISSING';
    else if (!a) problems[key] = 'INACTIVE';
  }
  return problems;
}

/** '2 missing (CASH, AR), 1 inactive (BANK)': names the first `show` of each status. */
export function describeUnusableAccounts(problems: Record<string, string>, show = 5): string {
  const parts: string[] = [];
  for (const status of ['MISSING', 'INACTIVE']) {
    const keys = Object.keys(problems).filter((k) => problems[k] === status);
    if (keys.length === 0) continue;
    const names = keys.slice(0, show).join(', ') + (keys.length > show ? ', …' : '');
    parts.push(`${keys.length} ${status.toLowerCase()} (${names})`);
  }
  return parts.join(', ');
}

/** Year and month of `now` on the Beirut calendar (G9: journal dates are Beirut dates). */
export function beirutMonth(now: Date): { year: number; month: number } {
  const [year, month] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Beirut' })
    .format(now)
    .split('-')
    .map(Number);
  return { year: year!, month: month! };
}

/** 409 unless the very next sale could post: every system account usable and the current Beirut period not CLOSED. */
export async function assertReadyForAutoPost(db: DbOrTx, now = new Date()): Promise<void> {
  const problems = await unusableSystemAccounts(db);
  if (Object.keys(problems).length > 0) {
    throw new HttpError(
      409,
      `The chart of accounts is not ready: ${describeUnusableAccounts(problems)}. Seed or reactivate them under Accounting › Chart of accounts before turning auto-posting on.`,
    );
  }
  const { year, month } = beirutMonth(now);
  const [period] = await db
    .select({ status: glPeriods.status })
    .from(glPeriods)
    .where(and(eq(glPeriods.year, year), eq(glPeriods.periodNo, month)));
  if (period && period.status !== 'OPEN') {
    throw new HttpError(
      409,
      `The accounting period ${year}-${String(month).padStart(2, '0')} is CLOSED, so the next sale could not be posted. Reopen it under Accounting › Periods before turning auto-posting on.`,
    );
  }
}
