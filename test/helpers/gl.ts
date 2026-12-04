import { asc, count, eq, lte, sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, vi } from 'vitest';
import { seedAccounting } from '../../src/core/coa.js';
import { postEntry, type PostedEntry } from '../../src/core/gl.js';
import type { GlLineIn } from '../../src/core/gl-lines.js';
import type { TrialBalance, TrialBalanceAccount } from '../../src/core/gl-reports.js';
import { newId } from '../../src/core/ids.js';
import { Dec, fixedHalfEven } from '../../src/core/money.js';
import type { Db, Tx } from '../../src/db/client.js';
import { glAccounts, glEntrySequence, glJournalChainHead, glJournalEntries, glJournalLines, glPeriods, users } from '../../src/db/schema.js';
import { ADMIN, harness, ledgerRows, type Harness } from './app.js';

/** A harness whose database also holds the 67-account chart and the three tax codes. */
export async function accountingHarness(env: NodeJS.ProcessEnv = {}): Promise<Harness> {
  const h = await harness(env);
  try {
    await seedAccounting(h.db);
    return h;
  } catch (e) {
    await h.close();
    throw e;
  }
}

/** The id of the seeded system account `key`. */
export async function systemAccountId(db: Db, key: string): Promise<string> {
  const [row] = await db.select({ id: glAccounts.id }).from(glAccounts).where(eq(glAccounts.systemKey, key));
  if (!row) throw new Error(`system account ${key} is not seeded`);
  return row.id;
}

/** A gl_periods row for (year, month); returns its id. */
export async function openPeriodRow(db: Db, year: number, month: number, status: 'OPEN' | 'CLOSED' = 'OPEN'): Promise<string> {
  const id = newId();
  await db.insert(glPeriods).values({ id, year, periodNo: month, status });
  return id;
}

/** A MANUAL entry posted in its own transaction. */
export const postManual = (db: Db, actorId: string, entryDate: string, lines: GlLineIn[]): Promise<PostedEntry> =>
  db.transaction((tx) => postEntry(tx, { entryDate, memo: 'manual', sourceType: 'MANUAL', sourceId: null, lines, actorId }));

/** Everything a refused GL write must leave untouched (a burned entry number would show in `sequences`). Compare before and after with toEqual. */
export async function glState(db: Db) {
  const [head] = await db.select().from(glJournalChainHead);
  const [entries] = await db.select({ n: count() }).from(glJournalEntries);
  const [lines] = await db.select({ n: count() }).from(glJournalLines);
  const sequences = await db.select().from(glEntrySequence).orderBy(asc(glEntrySequence.dayKey));
  const periods = await db.select().from(glPeriods).orderBy(asc(glPeriods.year), asc(glPeriods.periodNo));
  return { rows: head!.rowCount, hash: head!.latestEntryHash, entries: entries!.n, lines: lines!.n, sequences, periods, ledger: (await ledgerRows(db)).length };
}

/** Runs `fn` in a transaction that may edit the append-only ledger tables (app.ledger_maintenance). */
export const maintain = (db: Db, fn: (tx: Tx) => Promise<unknown>): Promise<void> =>
  db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
    await fn(tx);
  });

/** The year's gl_periods rows in month order. */
export const periodsOf = (db: Db, year: number) => db.select().from(glPeriods).where(eq(glPeriods.year, year)).orderBy(asc(glPeriods.periodNo));

/** The statements between the snapshot's BEGIN (repeatable read, read only) and its COMMIT, all selects; the auth lookup before it is not counted. */
export function snapshotSelects(texts: string[]): number {
  const begin = texts.findIndex((t) => /^begin/.test(t) && /repeatable read/.test(t) && /read only/.test(t));
  expect(begin, texts.join(' | ')).toBeGreaterThanOrEqual(0);
  const end = texts.findIndex((t, i) => i > begin && t === 'commit');
  expect(end).toBeGreaterThan(begin);
  expect(texts.slice(begin + 1, end).every((t) => t.startsWith('select'))).toBe(true);
  return end - begin - 1;
}

/** The seeded admin's user id. */
export async function adminId(db: Db): Promise<string> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, ADMIN.email));
  if (!row) throw new Error('admin is not seeded');
  return row.id;
}

/** The statements `fn` sends, lower-cased, and how many. Client.query only: Pool.query delegates to it, so counting both would double. */
export async function countQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number; texts: string[] }> {
  const texts: string[] = [];
  const query = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: unknown, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text;
    texts.push((text ?? '').toLowerCase());
    return (query as (...a: unknown[]) => unknown).apply(this, args);
  } as never);
  try {
    const result = await fn();
    return { result, queries: texts.length, texts };
  } finally {
    spy.mockRestore();
  }
}

/** A raw connection outside the pool holding a chain head FOR UPDATE, so the code under test waits on a real row lock. */
export async function hold(url: string, table: 'inventory_ledger_chain_head' | 'gl_journal_chain_head'): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('BEGIN');
  await c.query(`SELECT 1 FROM ${table} WHERE id = 1 FOR UPDATE`);
  return c;
}

/** Commits and closes a `hold`. */
export async function release(c: pg.Client): Promise<void> {
  await c.query('COMMIT');
  await c.end();
}

/**
 * Backends of this database waiting on a lock while running a statement on `table`. `probe` must be an autocommit
 * connection: inside a transaction pg_stat_activity is a snapshot taken at its first read, so a new waiter never shows.
 */
export async function waiters(probe: pg.Client, table: string): Promise<number> {
  const { rows } = await probe.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database() AND a.query ILIKE $1`,
    [`%${table}%`],
  );
  return rows[0]!.n;
}

/** Polls (up to ~5 s) until at least `n` backends wait on `table`, then asserts it. */
export async function untilWaiting(probe: pg.Client, table: string, n: number): Promise<void> {
  for (let i = 0; i < 250 && (await waiters(probe, table)) < n; i++) await new Promise((r) => setTimeout(r, 20));
  expect(await waiters(probe, table)).toBeGreaterThanOrEqual(n);
}

type OraclePair = { debit: Dec; credit: Dec };
type OracleAccount = Omit<TrialBalanceAccount, 'base_debit' | 'base_credit' | 'money_by_currency' | 'metal_by_karat' | 'net_base'> & {
  base: OraclePair;
  money: Record<string, OraclePair>;
  metal: Record<string, OraclePair>;
};

/**
 * tests/gl_replay_oracle.py, ported line by line: every line of an entry dated <= asOf is loaded and summed here, with no
 * GROUP BY and no SUM. Do not tidy it: its value is that it does not move with the code under test.
 */
export async function tbOracle(db: Db, asOf: string): Promise<TrialBalance> {
  const rows = await db
    .select({ line: glJournalLines, acct: glAccounts })
    .from(glJournalLines)
    .innerJoin(glJournalEntries, eq(glJournalLines.entryId, glJournalEntries.id))
    .innerJoin(glAccounts, eq(glJournalLines.accountId, glAccounts.id))
    .where(lte(glJournalEntries.entryDate, asOf));

  const accounts: Record<string, OracleAccount> = {};
  let totalD = new Dec(0);
  let totalC = new Dec(0);
  const metalTotals: Record<string, OraclePair> = {};
  const pair = (): OraclePair => ({ debit: new Dec(0), credit: new Dec(0) });

  for (const { line, acct } of rows) {
    const a = (accounts[acct.id] ??= {
      account_id: acct.id, code: acct.code, name: acct.name, type: acct.type, system_key: acct.systemKey,
      base: pair(), money: {}, metal: {},
    });
    a.base.debit = a.base.debit.plus(line.baseDebit);
    a.base.credit = a.base.credit.plus(line.baseCredit);
    totalD = totalD.plus(line.baseDebit);
    totalC = totalC.plus(line.baseCredit);

    const cur = (a.money[line.currency] ??= pair());
    cur.debit = cur.debit.plus(line.moneyDebit);
    cur.credit = cur.credit.plus(line.moneyCredit);

    if (!new Dec(line.metalDebitGrams).isZero() || !new Dec(line.metalCreditGrams).isZero()) {
      const k = line.karat || '?';
      const mk = (a.metal[k] ??= pair());
      mk.debit = mk.debit.plus(line.metalDebitGrams);
      mk.credit = mk.credit.plus(line.metalCreditGrams);
      const mt = (metalTotals[k] ??= pair());
      mt.debit = mt.debit.plus(line.metalDebitGrams);
      mt.credit = mt.credit.plus(line.metalCreditGrams);
    }
  }

  const q2 = (x: Dec) => fixedHalfEven(x, 2);
  const q3 = (x: Dec) => fixedHalfEven(x, 3);
  const codePoints = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0); // ASCII codes and currencies only
  const outAccounts = Object.values(accounts)
    .sort((x, y) => codePoints(x.code, y.code))
    .map((a): TrialBalanceAccount => ({
      account_id: a.account_id, code: a.code, name: a.name, type: a.type, system_key: a.system_key,
      base_debit: q2(a.base.debit),
      base_credit: q2(a.base.credit),
      money_by_currency: Object.fromEntries(Object.entries(a.money).map(([c, v]) => [c, { debit: q2(v.debit), credit: q2(v.credit) }])),
      metal_by_karat: Object.fromEntries(
        Object.entries(a.metal).map(([k, v]) => [k, { debit_grams: q3(v.debit), credit_grams: q3(v.credit), net_grams: q3(v.debit.minus(v.credit)) }]),
      ),
      net_base: q2(new Dec(q2(a.base.debit)).minus(q2(a.base.credit))),
    }));
  const metalByKarat = Object.fromEntries(
    Object.entries(metalTotals).sort(([x], [y]) => codePoints(x, y)).map(([k, v]) => [k, { debit_grams: q3(v.debit), credit_grams: q3(v.credit) }]),
  );
  return {
    as_of: asOf,
    accounts: outAccounts,
    total_base_debit: q2(totalD),
    total_base_credit: q2(totalC),
    balanced: q2(totalD) === q2(totalC),
    metal_by_karat: metalByKarat,
    metal_balanced: Object.values(metalByKarat).every((v) => v.debit_grams === v.credit_grams),
  };
}

/** One Pydantic validation issue as the API sends it. */
export type Issue = { type: string; loc: (string | number)[]; msg: string; input?: unknown; ctx?: Record<string, unknown> };
export const issues = (res: { json(): unknown }): Issue[] => (res.json() as { detail: Issue[] }).detail;
