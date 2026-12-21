import { asc, count, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import { newId } from '../../../src/core/ids.js';
import { pgError } from '../../../src/core/pg-error.js';
import { matchLine } from '../../../src/core/reconciliation.js';
import { bankAccounts, bankStatementLines, glJournalLines, reconciliations } from '../../../src/db/schema.js';
import { adminCookie, heldNoKeyUpdate, holdRowLock, queued, race, roleCookie, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, issues, openPeriodRow, postManual, snapshotSelects, systemAccountId } from '../../helpers/gl.js';

const BASE = '/api/accounting/bank';
type Method = 'GET' | 'POST';
type Figures = {
  reconciliation_id: string; statement_balance: string; gl_balance: string; cleared_amount: string; difference: string; matched_count: number; unmatched_count: number;
};
type Account = { id: string; gl: string };

const GL_TAKEN = { detail: 'GL line is already matched to another statement line.' };
const REC_DONE = { detail: 'Reconciliation is completed and cannot change.' };

let h: Harness;
let admin: string;
let actor: string;
let equity: string;
let fees: string;
let source: Account;
let accounts = 0;

const call = (method: Method, url: string, payload?: object, cookie: string | null = admin) =>
  h.app.inject({ method, url: BASE + url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload }) });
const start = (bank_account_id: string, statement_date: string, statement_balance: string) =>
  call('POST', '/reconciliations', { bank_account_id, statement_date, statement_balance });
const read = (rec: string) => call('GET', `/reconciliations/${rec}`);
const suggest = (rec: string) => call('GET', `/reconciliations/${rec}/suggestions`);
const match = (rec: string, statement_line_id: string, gl_line_id: string) => call('POST', `/reconciliations/${rec}/match`, { statement_line_id, gl_line_id });
const unmatch = (rec: string, statement_line_id: string) => call('POST', `/reconciliations/${rec}/unmatch`, { statement_line_id });
const autoMatch = (rec: string) => call('POST', `/reconciliations/${rec}/auto-match`);
const complete = (rec: string) => call('POST', `/reconciliations/${rec}/complete`);
const figures = (res: { json(): unknown }) => res.json() as Figures;
const reply = (res: { statusCode: number; json(): unknown }) => [res.statusCode, res.json()];

/** A fresh USD BANK account, so no test starts from lines or entries another test made. */
async function newAccount(): Promise<Account> {
  const res = await call('POST', '/accounts', { name: `Rec bank ${++accounts}`, account_type: 'BANK' });
  expect(res.statusCode).toBe(200);
  const a = res.json<{ id: string; gl_account_id: string }>();
  return { id: a.id, gl: a.gl_account_id };
}

/** One entry moving `amount` into (positive) or out of (negative) the account on `date`; answers the account's GL line. */
async function book(a: Account, amount: string, date: string, other = equity): Promise<string> {
  const abs = amount.replace('-', '');
  const dr = { baseDebit: abs, moneyDebit: abs };
  const cr = { baseCredit: abs, moneyCredit: abs };
  const inflow = !amount.startsWith('-');
  const { lines } = await postManual(h.db, actor, date, [{ accountId: a.gl, ...(inflow ? dr : cr) }, { accountId: other, ...(inflow ? cr : dr) }]);
  return lines.find((l) => l.accountId === a.gl)!.id;
}

/** A TRANSFER of `amount` from `from` into `to` through the route; answers [the DR line on `to`, the CR line on `from`]. */
async function transfer(from: Account, to: Account, amount: string, date: string): Promise<[string, string]> {
  const res = await call('POST', '/transfers', { from_account_id: from.id, to_account_id: to.id, amount, memo: 'seed', entry_date: date });
  expect(res.statusCode).toBe(200);
  const lines = await h.db.select().from(glJournalLines).where(eq(glJournalLines.entryId, res.json<{ id: string }>().id));
  return [lines.find((l) => l.accountId === to.gl)!.id, lines.find((l) => l.accountId === from.gl)!.id];
}

/** Statement lines inserted directly, UNMATCHED and in no reconciliation (as an import leaves them); answers their ids in order. */
async function stmt(a: Account, rows: Array<[string, string]>): Promise<string[]> {
  const ids = rows.map(() => newId());
  await h.db.insert(bankStatementLines).values(
    rows.map(([stmtDate, amount], i) => ({ id: ids[i]!, bankAccountId: a.id, stmtDate, amount, description: `line ${i + 1}`, reference: null, status: 'UNMATCHED' as const })),
  );
  return ids;
}

const lineRow = async (id: string) => (await h.db.select().from(bankStatementLines).where(eq(bankStatementLines.id, id)))[0]!;
const recRow = async (id: string) => (await h.db.select().from(reconciliations).where(eq(reconciliations.id, id)))[0]!;
const accountRow = async (id: string) => (await h.db.select().from(bankAccounts).where(eq(bankAccounts.id, id)))[0]!;
const linesOf = (a: Account) =>
  h.db.select().from(bankStatementLines).where(eq(bankStatementLines.bankAccountId, a.id)).orderBy(asc(bankStatementLines.stmtDate), asc(bankStatementLines.id));
const recsOf = (a: Account) => h.db.select().from(reconciliations).where(eq(reconciliations.bankAccountId, a.id));
const linesIn = async (rec: string) => (await h.db.select({ n: count() }).from(bankStatementLines).where(eq(bankStatementLines.reconciliationId, rec)))[0]!.n;

async function started(a: Account, date: string, balance: string): Promise<string> {
  const res = await start(a.id, date, balance);
  expect(res.statusCode, res.body).toBe(200);
  return figures(res).reconciliation_id;
}

/** Two 500.00 lines on one statement and one 500.00 deposit in the books (Review Focus 2). */
async function twoLines() {
  const a = await newAccount();
  const g = await book(a, '500.00', '2026-06-10');
  const [l1, l2] = await stmt(a, [['2026-06-10', '500.00'], ['2026-06-10', '500.00']]);
  const rec = await started(a, '2026-06-30', '500.00');
  return { a, g, l1: l1!, l2: l2!, rec };
}

/** 250.00 in on 06-04 and a 245.00 statement on 06-30: the bank took a 5.00 fee the books do not hold yet. */
async function feeCase() {
  const a = await newAccount();
  const g = await book(a, '250.00', '2026-06-04');
  const [l] = await stmt(a, [['2026-06-05', '250.00']]);
  const rec = await started(a, '2026-06-30', '245.00');
  return { a, g, l: l!, rec };
}

/** A completed reconciliation: 250.00 in, its deposit line matched, a 999.00 line left unmatched. */
async function completedCase() {
  const a = await newAccount();
  const g = await book(a, '250.00', '2026-06-04');
  const [l, noise] = await stmt(a, [['2026-06-05', '250.00'], ['2026-06-06', '999.00']]);
  const rec = await started(a, '2026-06-30', '250.00');
  expect((await match(rec, l!, g)).statusCode).toBe(200);
  expect(reply(await complete(rec))).toEqual([200, { id: rec, status: 'COMPLETED' }]);
  return { a, g, l: l!, noise: noise!, rec };
}

/**
 * `queued` for two requests that queue on different rows: `first` waits on the held reconciliation (it already holds the
 * bank account); `second` then waits behind `first` on the bank account.
 */
async function queuedBehind<T>(rec: string, first: () => Promise<T>, second: () => Promise<T>): Promise<[T, T]> {
  const hold = await holdRowLock(h.url, 'reconciliations', rec);
  let a: Promise<T>;
  let b: Promise<T>;
  try {
    a = first();
    await waitForLockWaiters(h.url, 1, 'reconciliations');
    b = second();
    await waitForLockWaiters(h.url, 1, 'bank_accounts');
  } finally {
    await hold.release();
  }
  return [await a, await b];
}

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  actor = await adminId(h.db);
  equity = await systemAccountId(h.db, 'OPENING_BALANCE_EQUITY');
  fees = await systemAccountId(h.db, 'BANK_CHARGES_EXPENSE');
  await openPeriodRow(h.db, 2026, 6);
  await openPeriodRow(h.db, 2026, 7);
  source = await newAccount();
}, 30_000);
afterAll(() => h.close());

describe('ports', () => {
  /** Python's _acct_with_movement: 250.00 moved from a second account into `a` on 2026-06-04 (DR a / CR b). */
  async function movement() {
    const a = await newAccount();
    const b = await newAccount();
    const [dr, cr] = await transfer(b, a, '250', '2026-06-04');
    return { a, dr, cr };
  }

  it("auto-match port: a 250.00 transfer in on 2026-06-04; lines 250.00 and 999.00 on 06-05 → one suggestion; matching it sets MATCHED; matching again changes nothing; the same line to another GL line → 422 'Statement line already matched to a different GL line'", async () => {
    const { a, dr, cr } = await movement();
    const [deposit, noise] = await stmt(a, [['2026-06-05', '250.00'], ['2026-06-05', '999.00']]);
    const rec = await started(a, '2026-06-30', '250.00');
    const sug = await suggest(rec);
    expect(sug.statusCode).toBe(200);
    expect(sug.json()).toEqual({ suggestions: [{ statement_line_id: deposit, gl_line_id: dr, gl_date: '2026-06-04', amount: '250.00' }] });
    expect(await lineRow(deposit!)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
    const first = await match(rec, deposit!, dr);
    expect(first.statusCode).toBe(200);
    expect(await lineRow(deposit!)).toMatchObject({ status: 'MATCHED', matchedGlLineId: dr });
    const before = { lines: [await lineRow(deposit!), await lineRow(noise!)], rec: await recRow(rec) };
    const again = await match(rec, deposit!, dr);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect({ lines: [await lineRow(deposit!), await lineRow(noise!)], rec: await recRow(rec) }).toEqual(before);
    expect(reply(await match(rec, deposit!, cr))).toEqual([422, { detail: 'Statement line already matched to a different GL line' }]);
    expect(await lineRow(deposit!)).toEqual(before.lines[0]);
  });

  it('compute and complete port: statement 250.00 on 06-30 → gl 250.00, difference 0.00; after the match cleared 250.00; complete → COMPLETED and last_reconciled_at set', async () => {
    const { a } = await movement();
    await stmt(a, [['2026-06-05', '250.00']]);
    const res = await start(a.id, '2026-06-30', '250');
    expect(res.statusCode).toBe(200);
    const rec = figures(res).reconciliation_id;
    expect(Object.keys(res.json() as object)).toEqual(['reconciliation_id', 'statement_balance', 'gl_balance', 'cleared_amount', 'difference', 'matched_count', 'unmatched_count']);
    const open = { reconciliation_id: rec, statement_balance: '250.00', gl_balance: '250.00', difference: '0.00' };
    expect(res.json()).toEqual({ ...open, cleared_amount: '0.00', matched_count: 0, unmatched_count: 1 });
    expect(await recRow(rec)).toMatchObject({ status: 'OPEN', glBalance: '250.00', clearedAmount: '0.00', difference: '0.00', startedByUserId: actor, completedAt: null });
    const [s] = (await suggest(rec)).json<{ suggestions: Array<{ statement_line_id: string; gl_line_id: string }> }>().suggestions;
    const after = await match(rec, s!.statement_line_id, s!.gl_line_id);
    expect(after.json()).toEqual({ ...open, cleared_amount: '250.00', matched_count: 1, unmatched_count: 0 });
    expect((await accountRow(a.id)).lastReconciledAt).toBeNull();
    const done = await complete(rec);
    expect(done.statusCode).toBe(200);
    expect(Object.keys(done.json() as object)).toEqual(['id', 'status']);
    expect(done.json()).toEqual({ id: rec, status: 'COMPLETED' });
    expect(await recRow(rec)).toMatchObject({ status: 'COMPLETED', glBalance: '250.00', clearedAmount: '250.00', difference: '0.00', completedAt: expect.any(String) });
    expect((await accountRow(a.id)).lastReconciledAt).toEqual(expect.any(String));
  });
});

describe('S4: one statement line per GL line', () => {
  it("two 500.00 lines and one 500.00 deposit: match line 1 → 200; line 2 to the same GL line → 409 'GL line is already matched to another statement line.'", async () => {
    const { g, l1, l2, rec } = await twoLines();
    const first = await match(rec, l1, g);
    expect(first.statusCode).toBe(200);
    expect(figures(first)).toMatchObject({ cleared_amount: '500.00', matched_count: 1, unmatched_count: 1 });
    const second = await countQueries(() => match(rec, l2, g));
    expect(reply(second.result)).toEqual([409, GL_TAKEN]);
    // the check refuses it before any write; the index is only the backstop
    expect(second.texts.filter((t) => t.startsWith('update'))).toEqual([]);
    expect(await lineRow(l2)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
    expect(await recRow(rec)).toMatchObject({ clearedAmount: '500.00' });
  });

  it("a GL line of another account → 422 'GL line is not on this bank account.'", async () => {
    const { l1, rec } = await twoLines();
    const other = await newAccount();
    const g2 = await book(other, '500.00', '2026-06-10');
    expect(reply(await match(rec, l1, g2))).toEqual([422, { detail: 'GL line is not on this bank account.' }]);
    expect(await lineRow(l1)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
  });

  it("a 250.00 deposit line against a 250.00 credit → 422 'GL line does not match: the statement line needs a debit of 250.00.'", async () => {
    const a = await newAccount();
    const g = await book(a, '-250.00', '2026-06-10');
    const [l] = await stmt(a, [['2026-06-10', '250.00']]);
    const rec = await started(a, '2026-06-30', '-250.00');
    expect(reply(await match(rec, l!, g))).toEqual([422, { detail: 'GL line does not match: the statement line needs a debit of 250.00.' }]);
    expect(await lineRow(l!)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
  });

  it('240.00 against 250.00 → 422', async () => {
    const a = await newAccount();
    const g = await book(a, '250.00', '2026-06-10');
    const [short, out] = await stmt(a, [['2026-06-10', '240.00'], ['2026-06-10', '-250.00']]);
    const rec = await started(a, '2026-06-30', '250.00');
    expect(reply(await match(rec, short!, g))).toEqual([422, { detail: 'GL line does not match: the statement line needs a debit of 240.00.' }]);
    // a withdrawal of the same size is the wrong side
    expect(reply(await match(rec, out!, g))).toEqual([422, { detail: 'GL line does not match: the statement line needs a credit of 250.00.' }]);
    expect((await linesOf(a)).map((l) => l.status)).toEqual(['UNMATCHED', 'UNMATCHED']);
  });

  it('a 0.00 line (inserted directly) → 422', async () => {
    const a = await newAccount();
    const g = await book(a, '250.00', '2026-06-10');
    const [zero] = await stmt(a, [['2026-06-10', '0.00']]);
    const rec = await started(a, '2026-06-30', '250.00');
    expect(reply(await match(rec, zero!, g))).toEqual([422, { detail: 'A 0.00 statement line cannot be matched.' }]);
    expect(await lineRow(zero!)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
  });

  it('unmatch then match line 2 → 200, cleared stays 500.00', async () => {
    const { g, l1, l2, rec } = await twoLines();
    expect((await match(rec, l1, g)).statusCode).toBe(200);
    const off = await unmatch(rec, l1);
    expect(off.statusCode).toBe(200);
    expect(figures(off)).toMatchObject({ cleared_amount: '0.00', matched_count: 0, unmatched_count: 2 });
    expect(await lineRow(l1)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
    expect(await recRow(rec)).toMatchObject({ clearedAmount: '0.00' });
    const on = await match(rec, l2, g);
    expect(on.statusCode).toBe(200);
    expect(figures(on)).toMatchObject({ cleared_amount: '500.00', matched_count: 1, unmatched_count: 1 });
    expect(await lineRow(l2)).toMatchObject({ status: 'MATCHED', matchedGlLineId: g });
    expect(await recRow(rec)).toMatchObject({ clearedAmount: '500.00' });
  });

  it('unmatching an unmatched line changes nothing', async () => {
    const { g, l1, l2, rec } = await twoLines();
    expect((await match(rec, l1, g)).statusCode).toBe(200);
    const before = { lines: [await lineRow(l1), await lineRow(l2)], rec: await recRow(rec) };
    const res = await unmatch(rec, l2);
    expect(res.statusCode).toBe(200);
    expect(figures(res)).toMatchObject({ cleared_amount: '500.00', matched_count: 1, unmatched_count: 1 });
    expect({ lines: [await lineRow(l1), await lineRow(l2)], rec: await recRow(rec) }).toEqual(before);
  });

  it('the index: setting one matched_gl_line_id on two lines → 23505 uq_bank_stmt_lines_matched_gl_line; NULLs are not counted', async () => {
    const { a, g, l1, l2 } = await twoLines();
    const set = (id: string) => h.db.update(bankStatementLines).set({ matchedGlLineId: g, status: 'MATCHED' }).where(eq(bankStatementLines.id, id));
    await set(l1);
    const err = await set(l2).then(() => null, (e: unknown) => e);
    expect(pgError(err)).toEqual({ code: '23505', constraint: 'uq_bank_stmt_lines_matched_gl_line' });
    // many lines share a NULL id
    await stmt(a, [['2026-06-11', '1.00'], ['2026-06-11', '2.00'], ['2026-06-11', '3.00']]);
    expect((await linesOf(a)).filter((l) => l.matchedGlLineId === null)).toHaveLength(4);
  });
});

describe('S6: a signed-off reconciliation stays signed off', () => {
  it("completing with −5.00 left → 422 'Cannot complete: the difference is -5.00. It must be 0.00.', still OPEN, last_reconciled_at null", async () => {
    const { a, rec } = await feeCase();
    expect(figures(await read(rec)).difference).toBe('-5.00');
    expect(reply(await complete(rec))).toEqual([422, { detail: 'Cannot complete: the difference is -5.00. It must be 0.00.' }]);
    expect(await recRow(rec)).toMatchObject({ status: 'OPEN', completedAt: null, glBalance: '250.00', difference: '-5.00' });
    expect((await accountRow(a.id)).lastReconciledAt).toBeNull();
  });

  it('after booking the 5.00 fee → COMPLETED', async () => {
    const { a, g, l, rec } = await feeCase();
    expect((await complete(rec)).statusCode).toBe(422);
    await book(a, '-5.00', '2026-06-28', fees);
    expect((await match(rec, l, g)).statusCode).toBe(200);
    expect(reply(await complete(rec))).toEqual([200, { id: rec, status: 'COMPLETED' }]);
    expect(await recRow(rec)).toMatchObject({ status: 'COMPLETED', glBalance: '245.00', clearedAmount: '250.00', difference: '0.00', completedAt: expect.any(String) });
    expect((await accountRow(a.id)).lastReconciledAt).toEqual(expect.any(String));
  });

  it("a second complete → 409 'Reconciliation is already completed.'", async () => {
    const { a, rec } = await completedCase();
    const before = { rec: await recRow(rec), account: await accountRow(a.id) };
    expect(reply(await complete(rec))).toEqual([409, { detail: 'Reconciliation is already completed.' }]);
    expect({ rec: await recRow(rec), account: await accountRow(a.id) }).toEqual(before);
  });

  it("a new reconciliation for the same date takes none of the completed one's lines (matched_count 0)", async () => {
    const { a, rec } = await completedCase();
    const [late] = await stmt(a, [['2026-06-20', '7.00']]);
    const res = await start(a.id, '2026-06-30', '250.00');
    expect(res.statusCode).toBe(200);
    const rec2 = figures(res).reconciliation_id;
    // only the line no reconciliation held moves
    expect(res.json()).toEqual({ reconciliation_id: rec2, statement_balance: '250.00', gl_balance: '250.00', cleared_amount: '0.00', difference: '0.00', matched_count: 0, unmatched_count: 1 });
    expect((await linesOf(a)).map((l) => [l.amount, l.reconciliationId])).toEqual([['250.00', rec], ['999.00', rec], ['7.00', rec2]]);
    expect(await lineRow(late!)).toMatchObject({ reconciliationId: rec2 });
  });

  it('GET of the completed one returns its stored figures after a later transfer changes the books', async () => {
    const { a, rec } = await completedCase();
    await transfer(source, a, '100.00', '2026-06-15');
    const res = await read(rec);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ reconciliation_id: rec, statement_balance: '250.00', gl_balance: '250.00', cleared_amount: '250.00', difference: '0.00', matched_count: 1, unmatched_count: 1 });
    // the books did change: a new reconciliation on the same date sees them
    expect(figures(await start(a.id, '2026-06-30', '250.00'))).toMatchObject({ gl_balance: '350.00', difference: '-100.00' });
  });

  it('GET writes nothing', async () => {
    const { a, rec } = await feeCase();
    const stored = await recRow(rec);
    expect(stored).toMatchObject({ glBalance: '250.00', difference: '-5.00' });
    await book(a, '-5.00', '2026-06-28', fees);
    const res = await read(rec);
    expect(res.statusCode).toBe(200);
    expect(figures(res)).toMatchObject({ gl_balance: '245.00', difference: '0.00' });
    expect(await recRow(rec)).toEqual(stored);
  });

  it('match, unmatch and auto-match on a completed reconciliation → 409, nothing written', async () => {
    const { a, l, noise, rec } = await completedCase();
    // a candidate for the unmatched line, so auto-match would have work to do
    const g2 = await book(a, '999.00', '2026-06-06');
    const before = { lines: await linesOf(a), rec: await recRow(rec) };
    for (const res of [await match(rec, noise, g2), await unmatch(rec, l), await autoMatch(rec)]) expect(reply(res)).toEqual([409, REC_DONE]);
    expect({ lines: await linesOf(a), rec: await recRow(rec) }).toEqual(before);
  });

  it("a line of a completed reconciliation, matched through an open one → 409 'Statement line belongs to a completed reconciliation.'", async () => {
    const { a, l, noise, rec } = await completedCase();
    const g2 = await book(a, '999.00', '2026-06-06');
    const rec2 = await started(a, '2026-07-31', '1249.00');
    const belongs = [409, { detail: 'Statement line belongs to a completed reconciliation.' }];
    expect(reply(await match(rec2, noise, g2))).toEqual(belongs);
    expect(reply(await unmatch(rec2, l))).toEqual(belongs);
    expect(await lineRow(noise)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null, reconciliationId: rec });
    expect(await lineRow(l)).toMatchObject({ status: 'MATCHED', reconciliationId: rec });
  });

  it('suggestions leave out unmatched lines of a completed reconciliation', async () => {
    const { a, noise } = await completedCase();
    // the completed one's 999.00 line now has a candidate one day away
    await book(a, '999.00', '2026-06-06');
    const g3 = await book(a, '40.00', '2026-07-02');
    const [fresh] = await stmt(a, [['2026-07-03', '40.00']]);
    const rec2 = await started(a, '2026-07-31', '1289.00');
    expect((await suggest(rec2)).json()).toEqual({ suggestions: [{ statement_line_id: fresh, gl_line_id: g3, gl_date: '2026-07-02', amount: '40.00' }] });
    expect(await lineRow(noise)).toMatchObject({ status: 'UNMATCHED' });
  });

  describe('complete and match at once', () => {
    it('complete first → the match answers 409', async () => {
      const { a, g, l, rec } = await feeCase();
      await book(a, '-5.00', '2026-06-28', fees);
      const [done, m] = await queuedBehind(rec, () => complete(rec), () => match(rec, l, g));
      expect(reply(done)).toEqual([200, { id: rec, status: 'COMPLETED' }]);
      expect(reply(m)).toEqual([409, REC_DONE]);
      expect(await lineRow(l)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
      expect(await recRow(rec)).toMatchObject({ status: 'COMPLETED', clearedAmount: '0.00' });
      expect(figures(await read(rec))).toMatchObject({ cleared_amount: '0.00', matched_count: 0, unmatched_count: 1 });
    });

    it('match first → complete sees its figures', async () => {
      const { a, g, l, rec } = await feeCase();
      await book(a, '-5.00', '2026-06-28', fees);
      const [m, done] = await queuedBehind(rec, () => match(rec, l, g), () => complete(rec));
      expect(m.statusCode).toBe(200);
      expect(figures(m)).toMatchObject({ cleared_amount: '250.00', matched_count: 1 });
      expect(reply(done)).toEqual([200, { id: rec, status: 'COMPLETED' }]);
      expect(await recRow(rec)).toMatchObject({ status: 'COMPLETED', glBalance: '245.00', clearedAmount: '250.00', difference: '0.00' });
      expect(figures(await read(rec))).toMatchObject({ cleared_amount: '250.00', matched_count: 1, unmatched_count: 0 });
    });
  });

  describe('start a new reconciliation while the old one completes', () => {
    /** An open reconciliation with a matched 250.00 line and an unmatched 999.00 line, difference 0.00. */
    async function openWithLines() {
      const a = await newAccount();
      const g = await book(a, '250.00', '2026-06-04');
      const [l] = await stmt(a, [['2026-06-05', '250.00'], ['2026-06-06', '999.00']]);
      const rec = await started(a, '2026-06-30', '250.00');
      expect((await match(rec, l!, g)).statusCode).toBe(200);
      return { a, rec };
    }

    it('complete first → the new one takes none of its lines', async () => {
      const { a, rec } = await openWithLines();
      const [done, s] = await queued(h, 'bank_accounts', a.id, () => complete(rec), () => start(a.id, '2026-06-30', '250.00'));
      expect(reply(done)).toEqual([200, { id: rec, status: 'COMPLETED' }]);
      expect(s.statusCode).toBe(200);
      expect(figures(s)).toMatchObject({ cleared_amount: '0.00', matched_count: 0, unmatched_count: 0 });
      expect((await linesOf(a)).map((l) => l.reconciliationId)).toEqual([rec, rec]);
      expect(figures(await read(rec))).toMatchObject({ cleared_amount: '250.00', matched_count: 1, unmatched_count: 1 });
    });

    it('start first → the new one takes the open one\'s lines before it completes; the completed one keeps what it signed off', async () => {
      const { a, rec } = await openWithLines();
      const [s, done] = await queued(h, 'bank_accounts', a.id, () => start(a.id, '2026-06-30', '250.00'), () => complete(rec));
      expect(s.statusCode).toBe(200);
      const rec2 = figures(s).reconciliation_id;
      expect(figures(s)).toMatchObject({ cleared_amount: '250.00', matched_count: 1, unmatched_count: 1 });
      expect(reply(done)).toEqual([200, { id: rec, status: 'COMPLETED' }]);
      expect((await linesOf(a)).map((l) => l.reconciliationId)).toEqual([rec2, rec2]);
      // it completed after the lines left, so its stored figures count none of them
      expect(await recRow(rec)).toMatchObject({ status: 'COMPLETED', clearedAmount: '0.00' });
      expect(figures(await read(rec))).toMatchObject({ cleared_amount: '0.00', matched_count: 0, unmatched_count: 0 });
      expect(await linesIn(rec)).toBe(0);
    });
  });
});

describe('races and locks', () => {
  it('two matches of one GL line to two lines at once → one 200, one 409', async () => {
    const { a, g, l1, l2, rec } = await twoLines();
    const replies = await race(h, 'bank_accounts', a.id, () => [match(rec, l1, g), match(rec, l2, g)]);
    expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(replies.find((r) => r.statusCode === 409)!.json()).toEqual(GL_TAKEN);
    expect(figures(replies.find((r) => r.statusCode === 200)!)).toMatchObject({ cleared_amount: '500.00', matched_count: 1, unmatched_count: 1 });
    expect((await linesOf(a)).filter((l) => l.matchedGlLineId === g)).toHaveLength(1);
    expect(await recRow(rec)).toMatchObject({ clearedAmount: '500.00' });
  });

  it('the index answers when a writer skips the account lock: an uncommitted match of the GL line elsewhere → 409, not 500', async () => {
    const { g, l1, l2, rec } = await twoLines();
    const c = new pg.Client({ connectionString: h.url });
    await c.connect();
    let pending: ReturnType<typeof match> | undefined;
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE bank_statement_lines SET matched_gl_line_id = $1, status = 'MATCHED' WHERE id = $2`, [g, l1]);
      // the route's check cannot see the uncommitted match; its UPDATE waits on the index entry
      pending = match(rec, l2, g);
      await waitForLockWaiters(h.url, 1, 'bank_statement_lines');
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    expect(reply(await pending!)).toEqual([409, GL_TAKEN]);
    expect(await lineRow(l2)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
    expect(await lineRow(l1)).toMatchObject({ status: 'MATCHED', matchedGlLineId: g });
  });

  it('any other database error in the match write stays itself (a lock timeout is not the 409 for a taken GL line)', async () => {
    const { g, l1, rec } = await twoLines();
    const hold = await holdRowLock(h.url, 'bank_statement_lines', l1);
    let err: unknown;
    try {
      err = await h.db
        .transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
          return matchLine(tx, rec, { statement_line_id: l1, gl_line_id: g });
        })
        .then(() => null, (e: unknown) => e);
    } finally {
      await hold.release();
    }
    expect(err).not.toBeInstanceOf(HttpError);
    expect(pgError(err)?.code).toBe('55P03');
    expect(await lineRow(l1)).toMatchObject({ status: 'UNMATCHED', matchedGlLineId: null });
  });

  it('lock modes: with the statement line held, a match waits after its locks; its bank account and its reconciliation are held FOR NO KEY UPDATE', async () => {
    const { a, g, l1, rec } = await twoLines();
    const hold = await holdRowLock(h.url, 'bank_statement_lines', l1);
    let pending: ReturnType<typeof match> | undefined;
    try {
      pending = match(rec, l1, g);
      await waitForLockWaiters(h.url, 1, 'bank_statement_lines');
      await heldNoKeyUpdate(h.url, 'bank_accounts', a.id);
      await heldNoKeyUpdate(h.url, 'reconciliations', rec);
    } finally {
      await hold.release();
    }
    expect((await pending!).statusCode).toBe(200);
  });
});

describe('the rest', () => {
  it('suggestions: within ±5 days only; one GL line is never suggested twice; ordered by statement date', async () => {
    const a = await newAccount();
    const g1 = await book(a, '100.00', '2026-06-10');
    const g2 = await book(a, '100.00', '2026-06-12');
    const g3 = await book(a, '-30.00', '2026-06-14');
    const [l17, l05, l11, l25, out19, out11] = await stmt(a, [
      ['2026-06-17', '100.00'], // g1 7 days, g2 5 days
      ['2026-06-05', '100.00'], // g1 5 days, g2 7 days
      ['2026-06-11', '100.00'], // both 1 day
      ['2026-06-25', '100.00'], // none within 5 days
      ['2026-06-19', '-30.00'], // g3 5 days
      ['2026-06-11', '-100.00'], // no 100.00 credit
    ]);
    const rec = await started(a, '2026-06-30', '170.00');
    const s = (statement_line_id: string, gl_line_id: string, gl_date: string, amount: string) => ({ statement_line_id, gl_line_id, gl_date, amount });
    // 06-05 takes g1; 06-11 finds g1 taken and takes g2; 06-17 finds g2 taken
    expect((await suggest(rec)).json()).toEqual({
      suggestions: [s(l05!, g1, '2026-06-10', '100.00'), s(l11!, g2, '2026-06-12', '100.00'), s(out19!, g3, '2026-06-14', '-30.00')],
    });
    // a matched pair leaves both out
    expect((await match(rec, l11!, g2)).statusCode).toBe(200);
    expect((await suggest(rec)).json()).toEqual({ suggestions: [s(l05!, g1, '2026-06-10', '100.00'), s(out19!, g3, '2026-06-14', '-30.00')] });
    const auto = await autoMatch(rec);
    expect(auto.statusCode).toBe(200);
    expect(Object.keys(auto.json() as object).at(-1)).toBe('matched');
    expect(auto.json()).toEqual({
      reconciliation_id: rec, statement_balance: '170.00', gl_balance: '170.00', cleared_amount: '170.00', difference: '0.00', matched_count: 3, unmatched_count: 3, matched: 2,
    });
    expect(Object.fromEntries((await linesOf(a)).map((l) => [l.id, l.matchedGlLineId]))).toEqual(
      Object.fromEntries([[l05, g1], [l11, g2], [out11, null], [l17, null], [out19, g3], [l25, null]]),
    );
  });

  it('a statement line with two free GL lines in range → one suggestion, the first by date', async () => {
    const a = await newAccount();
    const g1 = await book(a, '70.00', '2026-06-10');
    await book(a, '70.00', '2026-06-12');
    const [l] = await stmt(a, [['2026-06-11', '70.00']]);
    const rec = await started(a, '2026-06-30', '70.00');
    expect((await suggest(rec)).json()).toEqual({ suggestions: [{ statement_line_id: l!, gl_line_id: g1, gl_date: '2026-06-10', amount: '70.00' }] });
  });

  it('unknown reconciliation, statement line or GL line → 404', async () => {
    const recNotFound = [404, { detail: 'Reconciliation not found' }];
    for (const res of [await read('nope'), await suggest('nope'), await match('nope', 'x', 'y'), await unmatch('nope', 'x'), await autoMatch('nope'), await complete('nope')]) {
      expect(reply(res)).toEqual(recNotFound);
    }
    const { g, l1, rec } = await twoLines();
    expect(reply(await match(rec, 'nope', g))).toEqual([404, { detail: 'Statement line not found' }]);
    expect(reply(await unmatch(rec, 'nope'))).toEqual([404, { detail: 'Statement line not found' }]);
    expect(reply(await match(rec, l1, 'nope'))).toEqual([404, { detail: 'GL line not found' }]);
    const other = await newAccount();
    const [theirs] = await stmt(other, [['2026-06-10', '500.00']]);
    for (const res of [await match(rec, theirs!, g), await unmatch(rec, theirs!)]) expect(reply(res)).toEqual([422, { detail: 'Statement line is on another bank account.' }]);
    expect(await lineRow(theirs!)).toMatchObject({ status: 'UNMATCHED', reconciliationId: null });
  });

  it("start on an unknown account → 404 'Account not found'", async () => {
    const before = (await h.db.select({ n: count() }).from(reconciliations))[0]!.n;
    expect(reply(await start('no-such-account', '2026-06-30', '1.00'))).toEqual([404, { detail: 'Account not found' }]);
    expect((await h.db.select({ n: count() }).from(reconciliations))[0]!.n).toBe(before);
  });

  it('statement_balance 1.005 → 422', async () => {
    const a = await newAccount();
    const res = await start(a.id, '2026-06-30', '1.005');
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'decimal_max_places', loc: ['body', 'statement_balance'] })]);
    expect(await recsOf(a)).toEqual([]);
  });

  it('statement_balance -9999999999999999.99 → 422, not 500', async () => {
    const a = await newAccount();
    await book(a, '250.00', '2026-06-04');
    expect(reply(await start(a.id, '2026-06-30', '-9999999999999999.99'))).toEqual([
      422,
      { detail: 'Statement balance is too large: difference -10000000000000249.99 is above 9999999999999999.99 in absolute value.' },
    ]);
    expect(await recsOf(a)).toEqual([]);
    // the same balance on an account with no movement fits
    const empty = await newAccount();
    expect(figures(await start(empty.id, '2026-06-30', '-9999999999999999.99'))).toMatchObject({ difference: '-9999999999999999.99' });
  });

  it('figures are a fixed number of queries whatever the number of lines', async () => {
    const counts = async (n: number) => {
      const a = await newAccount();
      await book(a, '10.00', '2026-06-04');
      await stmt(a, Array.from({ length: n }, (_, i): [string, string] => ['2026-06-05', `${i + 1}.00`]));
      const started_ = await countQueries(() => start(a.id, '2026-06-30', '10.00'));
      expect(figures(started_.result).unmatched_count).toBe(n);
      const got = await countQueries(() => read(figures(started_.result).reconciliation_id));
      expect(figures(got.result).unmatched_count).toBe(n);
      return [started_.queries, snapshotSelects(got.texts)];
    };
    const [few, many] = [await counts(2), await counts(40)];
    expect(few[1]).toBe(2);
    expect(many).toEqual(few);
  });
});

describe('access', () => {
  const routes = (rec: string): Array<[Method, string, object?]> => [
    ['POST', '/reconciliations', { bank_account_id: 'x', statement_date: '2026-06-30', statement_balance: '0' }],
    ['GET', `/reconciliations/${rec}`],
    ['GET', `/reconciliations/${rec}/suggestions`],
    ['POST', `/reconciliations/${rec}/match`, { statement_line_id: 'x', gl_line_id: 'y' }],
    ['POST', `/reconciliations/${rec}/unmatch`, { statement_line_id: 'x' }],
    ['POST', `/reconciliations/${rec}/auto-match`],
    ['POST', `/reconciliations/${rec}/complete`],
  ];

  it('no session → 401 "Not authenticated" on all seven routes, nothing written', async () => {
    const { a, rec } = await twoLines();
    const before = { lines: await linesOf(a), recs: await recsOf(a) };
    for (const [m, url, body] of routes(rec)) expect(reply(await call(m, url, body, null)), `${m} ${url}`).toEqual([401, { detail: 'Not authenticated' }]);
    expect({ lines: await linesOf(a), recs: await recsOf(a) }).toEqual(before);
  });

  it('a cashier → 403 "Accounting access required" on all seven routes; an accountant → 200', async () => {
    const { a, g, l1, rec } = await twoLines();
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    for (const [m, url, body] of routes(rec)) expect(reply(await call(m, url, body, cashier)), `${m} ${url}`).toEqual([403, { detail: 'Accounting access required' }]);
    expect(await recsOf(a)).toHaveLength(1);
    const accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
    const bodies: Record<string, object> = {
      '/reconciliations': { bank_account_id: a.id, statement_date: '2026-06-30', statement_balance: '500.00' },
      match: { statement_line_id: l1, gl_line_id: g },
      unmatch: { statement_line_id: l1 },
    };
    for (const [m, url] of routes(rec)) {
      const res = await call(m, url, bodies[url] ?? bodies[url.split('/').at(-1)!], accountant);
      expect(res.statusCode, `${m} ${url} ${res.body}`).toBe(200);
    }
    expect(await recRow(rec)).toMatchObject({ status: 'COMPLETED' });
  });

  it('a NUL in :rec_id → 422 at path.rec_id on the six routes that take it, nothing written', async () => {
    const { a } = await twoLines();
    const before = { lines: await linesOf(a), recs: await recsOf(a) };
    for (const [m, url, body] of routes('a%00b').slice(1)) {
      const res = await call(m, url, body);
      expect(res.statusCode, `${m} ${url}`).toBe(422);
      expect(issues(res)[0]).toMatchObject({ type: 'value_error', loc: ['path', 'rec_id'] });
    }
    expect({ lines: await linesOf(a), recs: await recsOf(a) }).toEqual(before);
  });

  it('a :rec_id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH on the six routes that take it', async () => {
    for (const [m, url, body] of routes('x'.repeat(101)).slice(1)) {
      const res = await call(m, url, body);
      expect(res.statusCode, `${m} ${url}`).toBe(414);
      expect(res.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
    }
  });
});
