import { and, asc, count, eq, inArray, isNull, lt, or, sql, type AnyColumn } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/client.js';
import { bankStatementLines, glAccounts, glJournalEntries, glJournalLines, glPeriods, vendorBills } from '../db/schema.js';
import { fiscalYearClosed, lockGlChain, periodLabel, postEntry, SOURCE, systemAccountIds, yearEnd, yearStart, type PostedEntry } from './gl.js';
import { glChainIntact } from './gl-chain.js';
import { trialBalance } from './gl-reports.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { Dec, fixedHalfEven } from './money.js';

export type Readiness = {
  year: number;
  period_no: number;
  can_close: boolean;
  hard: { key: 'prior_periods_closed' | 'chain_intact'; ok: boolean; detail: string }[];
  soft: { key: 'unreconciled_bank_lines' | 'open_vendor_bills' | 'unclosed_earlier_years'; count: number; detail: string }[];
};

export type YearPreviewLine = { account_id: string; code: string; name: string; system_key: string | null; debit: string; credit: string };
export type YearPreview = { year: number; lines: YearPreviewLine[]; net_income: string; retained_earnings_delta: string; already_closed: boolean };

type Period = typeof glPeriods.$inferSelect;

// the month as a range, so a future index on the date column serves it
const inMonth = (col: AnyColumn, year: number, periodNo: number) =>
  sql`${col} >= make_date(${year}, ${periodNo}, 1) and ${col} < make_date(${year}, ${periodNo}, 1) + interval '1 month'`;

/** Python's close_readiness. Call it under lockGlChain or in one snapshot: it reads periods, the chain and two counts. */
export async function closeReadiness(q: DbOrTx, year: number, periodNo: number): Promise<Readiness> {
  const openEarlier = await q
    .select()
    .from(glPeriods)
    .where(and(eq(glPeriods.status, 'OPEN'), or(lt(glPeriods.year, year), and(eq(glPeriods.year, year), lt(glPeriods.periodNo, periodNo)))))
    .orderBy(asc(glPeriods.year), asc(glPeriods.periodNo));
  const chainOk = await glChainIntact(q);
  // [SCALE] counts, not row loads
  const [bank] = await q
    .select({ n: count() })
    .from(bankStatementLines)
    .where(and(isNull(bankStatementLines.matchedGlLineId), inMonth(bankStatementLines.stmtDate, year, periodNo)));
  const [bills] = await q
    .select({ n: count() })
    .from(vendorBills)
    .where(and(inArray(vendorBills.status, ['OPEN', 'PARTIAL']), inMonth(vendorBills.billDate, year, periodNo)));
  // a closed year nets every P&L account to zero inside the year (its YEAR_CLOSE is dated in it), so this finds only unclosed ones
  // shortcut: scans every P&L line before this year on each readiness call; keep a per-year closed/net marker if the ledger passes millions of lines
  const y = sql<number>`extract(year from ${glJournalEntries.entryDate})::int`;
  const pl = await q
    .select({ y })
    .from(glJournalLines)
    .innerJoin(glJournalEntries, eq(glJournalLines.entryId, glJournalEntries.id))
    .innerJoin(glAccounts, eq(glJournalLines.accountId, glAccounts.id))
    .where(and(inArray(glAccounts.type, ['INCOME', 'EXPENSE']), lt(glJournalEntries.entryDate, yearStart(year))))
    .groupBy(y, glJournalLines.accountId)
    .having(sql`sum(${glJournalLines.baseDebit}) <> sum(${glJournalLines.baseCredit})`);
  const years = [...new Set(pl.map((r) => r.y))].sort((a, b) => a - b);
  const unrec = bank?.n ?? 0;
  const open = bills?.n ?? 0;
  const priorOk = openEarlier.length === 0;
  const hard: Readiness['hard'] = [
    { key: 'prior_periods_closed', ok: priorOk, detail: priorOk ? 'all earlier periods closed' : `earlier period(s) still open: ${openEarlier.map(periodLabel).join(', ')}` },
    { key: 'chain_intact', ok: chainOk, detail: chainOk ? 'ledger hash chain intact' : 'ledger hash chain BROKEN' },
  ];
  return {
    year,
    period_no: periodNo,
    can_close: hard.every((h) => h.ok),
    hard,
    soft: [
      { key: 'unreconciled_bank_lines', count: unrec, detail: `${unrec} unreconciled bank statement line(s) this month` },
      { key: 'open_vendor_bills', count: open, detail: `${open} open vendor bill(s) dated this month` },
      ...(years.length > 0
        ? [{ key: 'unclosed_earlier_years' as const, count: years.length, detail: `${years.length} earlier fiscal year(s) with P&L not closed: ${years.join(', ')}` }]
        : []),
    ],
  };
}

const ZERO = '0'; // Python's Decimal("0") prints as "0", not "0.00"

/**
 * The line that takes an account to zero: a credit balance is debited, a debit balance credited. On INCOME and EXPENSE
 * alike, so a contra balance (a discount on INCOME, a refund on EXPENSE) is cleared from the other side (R1); Python
 * posted it as a negative amount, which the engine refuses.
 */
function clearing(creditBalance: Dec): { debit: string; credit: string } {
  const amount = fixedHalfEven(creditBalance.abs(), 2);
  return creditBalance.gt(0) ? { debit: amount, credit: ZERO } : { debit: ZERO, credit: amount };
}

/** Python's year_close_preview, over the year's own entries: each P&L balance moved to RETAINED_EARNINGS, in trial-balance order. */
export async function yearClosePreview(q: DbOrTx, year: number): Promise<YearPreview> {
  // only the year's own entries (owner, 2026-12-03): a cumulative balance re-sweeps an earlier unclosed year when years close out of order
  const tb = await trialBalance(q, yearEnd(year), yearStart(year));
  const lines: YearPreviewLine[] = [];
  let net = new Dec(0); // income less expenses: the P&L accounts' credit balances summed
  for (const a of tb.accounts) {
    if (a.type !== 'INCOME' && a.type !== 'EXPENSE') continue;
    const creditBalance = new Dec(a.base_credit).minus(a.base_debit);
    if (creditBalance.isZero()) continue;
    net = net.plus(creditBalance);
    lines.push({ account_id: a.account_id, code: a.code, name: a.name, system_key: a.system_key, ...clearing(creditBalance) });
  }
  const netIncome = fixedHalfEven(net, 2);
  // Python reads the account every time (a 500 when missing); here it is a 422
  const { RETAINED_EARNINGS: reId } = await systemAccountIds(q, ['RETAINED_EARNINGS']);
  const [re] = await q.select({ code: glAccounts.code, name: glAccounts.name }).from(glAccounts).where(eq(glAccounts.id, reId));
  if (!net.isZero()) {
    const sides = net.gt(0) ? { debit: ZERO, credit: netIncome } : { debit: fixedHalfEven(net.neg(), 2), credit: ZERO };
    lines.push({ account_id: reId, code: re!.code, name: re!.name, system_key: 'RETAINED_EARNINGS', ...sides });
  }
  return { year, lines, net_income: netIncome, retained_earnings_delta: netIncome, already_closed: await fiscalYearClosed(q, year) };
}

/** Every period of `year`, in month order. */
const periodsOf = (tx: Tx, year: number): Promise<Period[]> =>
  tx.select().from(glPeriods).where(eq(glPeriods.year, year)).orderBy(asc(glPeriods.periodNo));

// Python's refusals, in its order, decided under the lock (G4)
async function refuseClose(tx: Tx, year: number): Promise<{ preview: YearPreview; periods: Period[] }> {
  const periods = await periodsOf(tx, year);
  const open = periods.filter((p) => p.status === 'OPEN');
  if (open.length > 0) throw new HttpError(422, `Cannot close year — open period(s): ${open.map(periodLabel).join(', ')}`);
  if (periods.length === 0) throw new HttpError(422, `No periods exist for ${year}.`);
  if (await fiscalYearClosed(tx, year)) throw new HttpError(409, `Fiscal year ${year} is already closed.`);
  const preview = await yearClosePreview(tx, year);
  if (preview.lines.length === 0) throw new HttpError(422, `Nothing to close for ${year} (no P&L balances).`);
  return { preview, periods };
}

/**
 * Posts `year`'s closing entry into its (closed) December and opens the next year's twelve months. Lock first, then
 * every check (G4), so a double click closes the year once. A closed next year gets no new months (G10).
 */
export async function closeYear(tx: Tx, year: number, actorId: string): Promise<{ entry: PostedEntry; openedPeriods: string[] }> {
  await lockGlChain(tx);
  const { preview, periods } = await refuseClose(tx, year);
  // the entry is dated 31 December; a missing December is created CLOSED, with no closer (as Python)
  if (!periods.some((p) => p.periodNo === 12)) await tx.insert(glPeriods).values({ id: newId(), year, periodNo: 12, status: 'CLOSED' });
  const entry = await postEntry(tx, {
    entryDate: yearEnd(year),
    memo: `Year close ${year}`,
    sourceType: SOURCE.YEAR_CLOSE,
    sourceId: null,
    lines: preview.lines.map((l) => ({ accountId: l.account_id, baseDebit: l.debit, baseCredit: l.credit, moneyDebit: l.debit, moneyCredit: l.credit, currency: 'USD', memo: 'year close' })),
    actorId,
    allowClosedPeriod: true,
  });
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.GL_YEAR_CLOSED,
    actorUserId: actorId,
    refType: 'fiscal_year',
    refId: String(year),
    payload: { year, net_income: preview.net_income, entry_id: entry.entry.id },
  });
  const next = year + 1;
  if (!(await fiscalYearClosed(tx, next))) {
    // [SCALE] one insert; months that exist are kept
    const months = Array.from({ length: 12 }, (_, i) => ({ id: newId(), year: next, periodNo: i + 1, status: 'OPEN' as const }));
    await tx.insert(glPeriods).values(months).onConflictDoNothing({ target: [glPeriods.year, glPeriods.periodNo] });
  }
  return { entry, openedPeriods: (await periodsOf(tx, next)).map(periodLabel) };
}
