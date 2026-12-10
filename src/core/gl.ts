import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { DbOrTx, Tx } from '../db/client.js';
import {
  glAccounts,
  glEntrySequence,
  glJournalChainHead,
  glJournalEntries,
  glJournalLines,
  glPeriods,
  inventoryLedgerChainHead,
} from '../db/schema.js';
import { appendChainRow } from './chain-append.js';
import { glChainFields } from './gl-chain.js';
import { negativeField, normaliseLine, swapLine, total, validateBalanced, type Denomination, type GlLine, type GlLineIn } from './gl-lines.js';
import { DATE_SHAPE } from './daterange.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';

/** Every source type an entry is posted under (Python's constants across gl, gl_postings, period_close, ar, expenses, bank). */
export const SOURCE = {
  MANUAL: 'MANUAL',
  OPENING: 'OPENING',
  REVERSAL: 'REVERSAL',
  YEAR_CLOSE: 'YEAR_CLOSE',
  ORDER: 'ORDER',
  ORDER_REFUND: 'ORDER_REFUND',
  SUPPLIER_PURCHASE: 'SUPPLIER_PURCHASE',
  SUPPLIER_PAYMENT: 'SUPPLIER_PAYMENT',
  BUYBACK: 'BUYBACK',
  MELT: 'MELT',
  ADJUSTMENT: 'ADJUSTMENT',
  AR_INVOICE: 'AR_INVOICE',
  AR_RECEIPT: 'AR_RECEIPT',
  VENDOR_BILL: 'VENDOR_BILL',
  VENDOR_PAYMENT: 'VENDOR_PAYMENT',
  TRANSFER: 'TRANSFER',
} as const;

/** Source types only the system posts under; a manual entry may not claim one. */
export const RESERVED_SOURCE_TYPES: ReadonlySet<string> = new Set(Object.values(SOURCE).filter((s) => s !== SOURCE.MANUAL));

/** At most one live (non-reversal) entry per (source type, source id): uq_gl_entries_live_source. */
const UNIQUE_LIVE_SOURCES: ReadonlySet<string> = new Set([
  SOURCE.ORDER,
  SOURCE.ORDER_REFUND,
  SOURCE.SUPPLIER_PURCHASE,
  SOURCE.SUPPLIER_PAYMENT,
  SOURCE.BUYBACK,
  SOURCE.MELT,
  SOURCE.ADJUSTMENT,
]);

/**
 * The one GL lock: the inventory-ledger head, then the GL head (design §6). Every GL write takes it before any check (G4).
 * Locking again in the same transaction is a no-op, so appendChainRow and appendInventoryEvent still work after it.
 */
export async function lockGlChain(tx: Tx): Promise<void> {
  await tx.select({ id: inventoryLedgerChainHead.id }).from(inventoryLedgerChainHead).where(eq(inventoryLedgerChainHead.id, 1)).for('update');
  await tx.select({ id: glJournalChainHead.id }).from(glJournalChainHead).where(eq(glJournalChainHead.id, 1)).for('update');
}

/** 1 January of `year`. */
export const yearStart = (year: number): string => `${String(year).padStart(4, '0')}-01-01`;

/** 31 December of `year`, the date a YEAR_CLOSE entry carries. */
export const yearEnd = (year: number): string => `${String(year).padStart(4, '0')}-12-31`;

/** Python's f"{year}-{period_no:02d}" (the year is not padded). */
export const periodLabel = (p: { year: number; periodNo: number }): string => `${p.year}-${String(p.periodNo).padStart(2, '0')}`;

/** A year is closed once its YEAR_CLOSE entry exists (Node never reverses one). */
export async function fiscalYearClosed(q: DbOrTx, year: number): Promise<boolean> {
  const rows = await q
    .select({ id: glJournalEntries.id })
    .from(glJournalEntries)
    .where(and(eq(glJournalEntries.sourceType, SOURCE.YEAR_CLOSE), eq(glJournalEntries.entryDate, yearEnd(year))))
    .limit(1);
  return rows.length > 0;
}

/** [SCALE] The day's next entry number in one statement. Runs under lockGlChain, after every check, so no number is burned. */
async function nextSequence(tx: Tx, dayKey: string): Promise<number> {
  const [row] = await tx
    .insert(glEntrySequence)
    .values({ dayKey, lastSeq: 1 })
    .onConflictDoUpdate({ target: glEntrySequence.dayKey, set: { lastSeq: sql`${glEntrySequence.lastSeq} + 1` } })
    .returning({ lastSeq: glEntrySequence.lastSeq });
  return row!.lastSeq;
}

/** `${prefix}-${YYYYMMDD}-${seq}` on the same upsert as the JE number (day key `${prefix}${YYYYMMDD}`); seq is 3 digits, more past 999. */
export async function nextDocNo(tx: Tx, prefix: string, day: string): Promise<string> {
  if (!DATE_SHAPE.test(day)) throw new RangeError(`nextDocNo: bad day ${day}`);
  const ymd = day.replaceAll('-', '');
  return `${prefix}-${ymd}-${String(await nextSequence(tx, `${prefix}${ymd}`)).padStart(3, '0')}`;
}

export type EntryIn = {
  entryDate: string;
  memo: string;
  sourceType: string;
  sourceId: string | null;
  reversesEntryId?: string | null;
  lines: GlLineIn[];
  actorId: string;
  /** Create the entry's month OPEN when it is missing (auto-posts), unless its fiscal year is closed (G10). */
  openPeriod?: boolean;
  /** Post into a CLOSED period (year close posts into the closed December). */
  allowClosedPeriod?: boolean;
};

export type PostedEntry = { entry: typeof glJournalEntries.$inferSelect; lines: (typeof glJournalLines.$inferSelect)[] };

type Entry = typeof glJournalEntries.$inferSelect;

/** The forward (non-reversal) entry for a source, if any. */
export async function findLiveEntry(q: DbOrTx, sourceType: string, sourceId: string): Promise<Entry | undefined> {
  const [row] = await q
    .select()
    .from(glJournalEntries)
    .where(and(eq(glJournalEntries.sourceType, sourceType), eq(glJournalEntries.sourceId, sourceId), isNull(glJournalEntries.reversesEntryId)))
    .limit(1);
  return row;
}

/** The entry that reverses `entryId`, if any. */
export async function findReversal(q: DbOrTx, entryId: string): Promise<Entry | undefined> {
  const [row] = await q.select().from(glJournalEntries).where(eq(glJournalEntries.reversesEntryId, entryId)).limit(1);
  return row;
}

/** [SCALE] The ids of `keys` in one query. Inactive accounts are refused later, by postEntry (as in Python). */
export async function systemAccountIds<K extends string>(q: DbOrTx, keys: readonly K[]): Promise<Record<K, string>> {
  const rows = await q.select({ id: glAccounts.id, key: glAccounts.systemKey }).from(glAccounts).where(inArray(glAccounts.systemKey, [...keys]));
  const byKey = new Map(rows.map((r) => [r.key, r.id]));
  const missing = keys.find((k) => !byKey.has(k));
  if (missing !== undefined) throw new HttpError(422, `GL system account ${missing} not seeded`);
  return Object.fromEntries(keys.map((k) => [k, byKey.get(k)!])) as Record<K, string>;
}

// Pure and before any lock: bodies refuse negatives earlier, so this only stops an internal caller's bug.
function normalised(lines: GlLineIn[]): GlLine[] {
  lines.forEach((l, n) => {
    const neg = negativeField(l);
    if (neg) throw new HttpError(422, `Amounts cannot be negative (line ${n}: ${neg.field} ${neg.value}).`);
  });
  return lines.map(normaliseLine);
}

async function resolvePeriod(tx: Tx, e: EntryIn): Promise<typeof glPeriods.$inferSelect> {
  const year = Number(e.entryDate.slice(0, 4));
  const periodNo = Number(e.entryDate.slice(5, 7));
  const label = periodLabel({ year, periodNo });
  const find = async () => (await tx.select().from(glPeriods).where(and(eq(glPeriods.year, year), eq(glPeriods.periodNo, periodNo))))[0];
  let period = await find();
  if (!period && e.openPeriod) {
    if (await fiscalYearClosed(tx, year)) throw new HttpError(409, `Fiscal year ${year} is closed.`);
    await tx.insert(glPeriods).values({ id: newId(), year, periodNo, status: 'OPEN' }).onConflictDoNothing({ target: [glPeriods.year, glPeriods.periodNo] });
    period = await find();
  }
  if (!period) throw new HttpError(422, `No accounting period for ${label}. Open it first.`);
  if (period.status !== 'OPEN' && !e.allowClosedPeriod) throw new HttpError(422, `Accounting period ${label} is CLOSED.`);
  return period;
}

// The denomination comes from the account row, never from the caller.
async function resolveAccounts(tx: Tx, lines: GlLine[]): Promise<(GlLine & { denomination: Denomination })[]> {
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const rows = await tx
    .select({ id: glAccounts.id, code: glAccounts.code, denomination: glAccounts.denomination, isActive: glAccounts.isActive })
    .from(glAccounts)
    .where(inArray(glAccounts.id, ids));
  const byId = new Map(rows.map((a) => [a.id, a]));
  return lines.map((l) => {
    const a = byId.get(l.accountId);
    if (!a) throw new HttpError(422, `Unknown GL account ${l.accountId}`);
    if (!a.isActive) throw new HttpError(422, `GL account ${a.code} is inactive`);
    return { ...l, denomination: a.denomination };
  });
}

// Backstop under the lock: reverseEntry and the auto-posts check first, under the same lock, with their own texts.
async function refuseDuplicate(tx: Tx, e: EntryIn): Promise<void> {
  if (e.reversesEntryId != null) {
    const existing = await findReversal(tx, e.reversesEntryId);
    if (existing) throw new HttpError(409, `This entry has already been reversed by ${existing.entryNo}.`);
  } else if (e.sourceId !== null && UNIQUE_LIVE_SOURCES.has(e.sourceType)) {
    const existing = await findLiveEntry(tx, e.sourceType, e.sourceId);
    if (existing) throw new HttpError(409, `A journal entry (${existing.entryNo}) has already been posted for this source.`);
  }
}

async function insertChained(tx: Tx, e: EntryIn, periodId: string, entryNo: string, lines: GlLine[]): Promise<PostedEntry> {
  const header = {
    entryNo,
    entryDate: e.entryDate,
    memo: e.memo,
    sourceType: e.sourceType,
    sourceId: e.sourceId,
    reversesEntryId: e.reversesEntryId ?? null,
    actorUserId: e.actorId,
  };
  let posted: PostedEntry | undefined;
  await appendChainRow(
    tx,
    glJournalChainHead,
    (at) => glChainFields({ ...header, occurredAt: at }, lines),
    async (s) => {
      const [entry] = await tx
        .insert(glJournalEntries)
        .values({ ...header, id: s.id, periodId, occurredAt: s.occurredAt, prevHash: s.prevHash, entryHash: s.entryHash })
        .returning();
      const values = lines.map((l, lineNo) => ({ ...l, id: newId(), entryId: s.id, lineNo }));
      const rows: (typeof glJournalLines.$inferSelect)[] = [];
      // Postgres takes at most 65,535 parameters per statement (14 per line); an opening can hold thousands of lines
      for (let i = 0; i < values.length; i += 1000) rows.push(...(await tx.insert(glJournalLines).values(values.slice(i, i + 1000)).returning()));
      posted = { entry: entry!, lines: rows };
    },
  );
  return posted!;
}

/**
 * Posts a balanced entry inside the caller's transaction. Python's checks in Python's precedence, but every one after
 * lockGlChain (G4): a refusal is decided on committed state no concurrent posting can change, and burns no entry number.
 */
export async function postEntry(tx: Tx, e: EntryIn): Promise<PostedEntry> {
  const lines = normalised(e.lines);
  await lockGlChain(tx);
  const period = await resolvePeriod(tx, e);
  const errors = validateBalanced(await resolveAccounts(tx, lines));
  if (errors.length > 0) throw new HttpError(422, errors.join('; '));
  await refuseDuplicate(tx, e);
  const dayKey = e.entryDate.replaceAll('-', '');
  const entryNo = `JE-${dayKey}-${String(await nextSequence(tx, dayKey)).padStart(3, '0')}`;
  const posted = await insertChained(tx, e, period.id, entryNo, lines);
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.GL_ENTRY_POSTED,
    actorUserId: e.actorId,
    refType: 'gl_journal_entry',
    refId: posted.entry.id,
    payload: {
      entry_no: entryNo,
      source_type: e.sourceType,
      source_id: e.sourceId,
      line_count: lines.length,
      base_debit_total: total(lines.map((l) => l.baseDebit)).toFixed(2),
    },
  });
  return posted;
}

// Python's three refusals, in its order, run under the lock.
async function refuseReversal(tx: Tx, original: Entry): Promise<void> {
  if (original.reversesEntryId !== null) {
    throw new HttpError(409, `Entry ${original.entryNo} is a reversal and cannot itself be reversed. Post a correcting manual entry instead.`);
  }
  if (original.sourceType === SOURCE.YEAR_CLOSE) {
    throw new HttpError(
      409,
      `Entry ${original.entryNo} is the closing entry of fiscal year ${Number(original.entryDate.slice(0, 4))}. A closed year cannot be reopened by reversing its closing entry; adjust with a correcting manual entry in the current period instead.`,
    );
  }
  const existing = await findReversal(tx, original.id);
  if (existing) throw new HttpError(409, `Entry ${original.entryNo} has already been reversed by ${existing.entryNo}.`);
}

/** Posts the entry that swaps every line of `originalId`, in both dimensions. Not tied to the original's period. */
export async function reverseEntry(
  tx: Tx,
  r: { originalId: string; actorId: string; entryDate: string; memo?: string; openPeriod?: boolean },
): Promise<PostedEntry> {
  await lockGlChain(tx);
  const [original] = await tx.select().from(glJournalEntries).where(eq(glJournalEntries.id, r.originalId));
  if (!original) throw new HttpError(404, 'Entry to reverse not found');
  await refuseReversal(tx, original);
  const lines = await tx.select().from(glJournalLines).where(eq(glJournalLines.entryId, original.id)).orderBy(glJournalLines.lineNo);
  return postEntry(tx, {
    entryDate: r.entryDate,
    memo: r.memo || `Reversal of ${original.entryNo}`,
    sourceType: SOURCE.REVERSAL,
    sourceId: original.id,
    reversesEntryId: original.id,
    lines: lines.map((l) => swapLine(l)),
    actorId: r.actorId,
    openPeriod: r.openPeriod,
  });
}
