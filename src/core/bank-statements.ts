import { and, between, count, eq } from 'drizzle-orm';
import { lockBankAccount } from './bank.js';
import { CsvError, parseCsv } from './csv.js';
import { isCalendarDate } from './daterange.js';
import { COLUMN_MAX } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { Dec } from './money.js';
import type { Tx } from '../db/client.js';
import { bankStatementLines } from '../db/schema.js';

export type StatementRow = { stmtDate: string; description: string; amount: string; reference: string | null };
export type StatementRead = { rows: StatementRow[]; zero: number };

const MAX_LINES = 5000;
const AMOUNT = /^[+-]?(\d+(\.\d{1,2})?|\.\d{1,2})$/;
// Python's str.strip() set: \s without U+FEFF, plus \x1c-\x1f and \x85
// eslint-disable-next-line no-control-regex -- the control characters are the point (Python strip)
const PY_SPACE = /[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;

/** Python's str.strip(), in linear time (an anchored `\s+$` regex is quadratic on a long run of spaces). */
function strip(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && PY_SPACE.test(s.charAt(a))) a++;
  while (b > a && PY_SPACE.test(s.charAt(b - 1))) b--;
  return s.slice(a, b);
}

const shown = (v: string): string => Array.from(v).slice(0, 40).join('');
const bad = (row: number, reason: string) => new HttpError(422, `Bad CSV row ${row}: ${reason}`);

function decode(bytes: Buffer): string {
  try {
    // ignoreBOM false: one leading BOM is dropped, as Python's utf-8-sig
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(422, 'The statement file must be UTF-8 text.');
  }
}

function parse(text: string): string[][] {
  try {
    // the header and one row past the limit are enough to refuse
    return parseCsv(text, MAX_LINES + 2);
  } catch (e) {
    if (e instanceof CsvError) throw bad(e.row, e.message);
    throw e;
  }
}

type Columns = { date: number; amount: number; description?: number; reference?: number };

/** Each name's last column (Python's dict keeps the last header that lower-cases and strips to it). */
function columnsOf(header: string[]): Columns {
  const at = new Map<string, number>();
  header.forEach((h, i) => at.set(strip(h.toLowerCase()), i));
  const date = at.get('date');
  const amount = at.get('amount');
  if (date === undefined || amount === undefined) throw new HttpError(422, "CSV must have 'date' and 'amount' columns");
  return { date, amount, description: at.get('description'), reference: at.get('reference') };
}

/** A plain decimal of at most 2 places that fits numeric(18,2), as 2-place text (R2: one form for the duplicate key). */
function amountOf(v: string, row: number): string {
  if (!AMOUNT.test(v) || new Dec(v).abs().gt(COLUMN_MAX)) throw bad(row, `invalid amount '${shown(v)}'`);
  return new Dec(v).toFixed(2);
}

function readRow(cells: string[], cols: Columns, width: number, row: number): StatementRow {
  if (cells.length < width) throw bad(row, `${cells.length} cells where the header has ${width}`);
  const stmtDate = strip(cells[cols.date]!);
  if (!isCalendarDate(stmtDate)) throw bad(row, `invalid date '${shown(stmtDate)}'`);
  const amount = amountOf(strip(cells[cols.amount]!), row);
  if (cells.some((c) => c.includes('\0'))) throw bad(row, 'text must not contain NUL characters');
  const description = cols.description === undefined ? '' : strip(cells[cols.description]!);
  const reference = cols.reference === undefined ? null : strip(cells[cols.reference]!);
  return { stmtDate, description, amount, reference };
}

/**
 * Decodes, parses and checks a bank statement CSV in Python's order (S7). The header is the first non-blank row; data rows
 * are numbered from 2, blank lines not counted. 0.00 rows are dropped and counted in `zero`.
 */
export function readStatementCsv(bytes: Buffer): StatementRead {
  const table = parse(decode(bytes));
  // R16: before the per-row checks, so a 6,000-row file answers the limit
  if (table.length - 1 > MAX_LINES) throw new HttpError(422, `A statement file can hold at most ${MAX_LINES} lines.`);
  const [header = [], ...data] = table;
  const cols = columnsOf(header);
  const rows = data.map((cells, i) => readRow(cells, cols, header.length, i + 2));
  const kept = rows.filter((r) => !new Dec(r.amount).isZero());
  return { rows: kept, zero: rows.length - kept.length };
}

const keyOf = (r: { stmtDate: string; amount: string; description: string; reference: string | null }): string =>
  JSON.stringify([r.stmtDate, r.amount, r.description, r.reference ?? '']);

/**
 * Stores the lines not already on the account (owner decision 1 (a)): per (date, amount, description, reference), the file's
 * lines beyond the count already stored, so two identical lines in one file stay two. One grouped read, one insert [SCALE].
 */
export async function importStatement(tx: Tx, accountId: string, read: StatementRead): Promise<{ imported: number; skipped: number }> {
  if (!(await lockBankAccount(tx, accountId))) throw new HttpError(404, 'Account not found');
  if (read.rows.length === 0) return { imported: 0, skipped: read.zero };
  const dates = read.rows.map((r) => r.stmtDate).sort();
  const l = bankStatementLines;
  // shortcut: the account part uses ix_bank_stmt_lines_acct_status; add (bank_account_id, stmt_date) past ~100k lines
  const stored = await tx
    .select({ stmtDate: l.stmtDate, amount: l.amount, description: l.description, reference: l.reference, n: count() })
    .from(l)
    .where(and(eq(l.bankAccountId, accountId), between(l.stmtDate, dates[0]!, dates.at(-1)!)))
    .groupBy(l.stmtDate, l.amount, l.description, l.reference);
  // a null and a '' reference share a key, so their groups add up
  const left = new Map<string, number>();
  for (const s of stored) left.set(keyOf(s), (left.get(keyOf(s)) ?? 0) + s.n);
  const fresh = read.rows.filter((r) => {
    const k = keyOf(r);
    const n = left.get(k) ?? 0;
    left.set(k, n - 1);
    return n <= 0;
  });
  if (fresh.length > 0) {
    await tx.insert(l).values(fresh.map((r) => ({ id: newId(), bankAccountId: accountId, ...r, status: 'UNMATCHED' as const })));
  }
  return { imported: fresh.length, skipped: read.rows.length - fresh.length + read.zero };
}
