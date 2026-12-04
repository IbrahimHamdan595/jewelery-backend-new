import { and, eq, inArray } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { glAccounts, glPeriods } from '../db/schema.js';
import { SYSTEM_ACCOUNTS } from './coa.js';
import { beirutDate } from './daterange.js';
import { HttpError } from './http-errors.js';

export const SYSTEM_ACCOUNT_KEYS: readonly string[] = SYSTEM_ACCOUNTS.map((a) => a.systemKey);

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
  const [year, month] = beirutDate(now).split('-').map(Number);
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
