import { eq, sql } from 'drizzle-orm';
import { lockBankAccount, type BankAccountRow } from './bank.js';
import { COLUMN_MAX } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { Dec, fixedHalfEven } from './money.js';
import { pgError } from './pg-error.js';
import type { DbOrTx, Tx } from '../db/client.js';
import { bankAccounts, bankStatementLines, glJournalLines, reconciliations } from '../db/schema.js';

export type ReconciliationRow = typeof reconciliations.$inferSelect;
/** Python's compute_reconciliation keys, in its order. */
export type ReconciliationOut = {
  reconciliation_id: string;
  statement_balance: string;
  gl_balance: string;
  cleared_amount: string;
  difference: string;
  matched_count: number;
  unmatched_count: number;
};
export type Suggestion = { statement_line_id: string; gl_line_id: string; gl_date: string; amount: string };
type StatementLineRow = typeof bankStatementLines.$inferSelect;

const COMPLETED = 'Reconciliation is completed and cannot change.';
const GL_TAKEN = 'GL line is already matched to another statement line.';

/** R8: a figure past numeric(18,2) would fail the save with a 500. */
function assertFits(field: string, value: string): void {
  if (new Dec(value).abs().gt(COLUMN_MAX)) throw new HttpError(422, `Statement balance is too large: ${field} ${value} is above ${COLUMN_MAX} in absolute value.`);
}

/**
 * [SCALE] 2, one query: the account's money balance up to the statement date, and the sum and counts of the
 * reconciliation's lines. Live; writes nothing.
 */
export async function reconciliationFigures(q: DbOrTx, rec: ReconciliationRow): Promise<ReconciliationOut> {
  const { rows } = await q.execute<{ gl: string; cleared: string; matched: number; unmatched: number }>(sql`SELECT
      (SELECT COALESCE(sum(l.money_debit - l.money_credit), 0)
         FROM gl_journal_lines l JOIN gl_journal_entries e ON e.id = l.entry_id
         WHERE l.account_id = (SELECT gl_account_id FROM bank_accounts WHERE id = ${rec.bankAccountId}) AND e.entry_date <= ${rec.statementDate})::text AS gl,
      COALESCE(sum(s.amount) FILTER (WHERE s.status = 'MATCHED'), 0)::text AS cleared,
      (count(*) FILTER (WHERE s.status = 'MATCHED'))::int AS matched,
      (count(*) FILTER (WHERE s.status = 'UNMATCHED'))::int AS unmatched
    FROM bank_statement_lines s WHERE s.reconciliation_id = ${rec.id}`);
  const r = rows[0]!;
  const gl_balance = fixedHalfEven(r.gl, 2);
  const cleared_amount = fixedHalfEven(r.cleared, 2);
  const difference = fixedHalfEven(new Dec(rec.statementBalance).minus(gl_balance), 2);
  for (const [field, value] of [['gl_balance', gl_balance], ['cleared_amount', cleared_amount], ['difference', difference]] as const) assertFits(field, value);
  return {
    reconciliation_id: rec.id, statement_balance: rec.statementBalance, gl_balance, cleared_amount, difference, matched_count: r.matched, unmatched_count: r.unmatched,
  };
}

async function refresh(tx: Tx, rec: ReconciliationRow): Promise<ReconciliationOut> {
  const f = await reconciliationFigures(tx, rec);
  await tx.update(reconciliations).set({ glBalance: f.gl_balance, clearedAmount: f.cleared_amount, difference: f.difference }).where(eq(reconciliations.id, rec.id));
  return f;
}

export async function findReconciliation(q: DbOrTx, id: string): Promise<ReconciliationRow> {
  const [rec] = await q.select().from(reconciliations).where(eq(reconciliations.id, id));
  if (!rec) throw new HttpError(404, 'Reconciliation not found');
  return rec;
}

export async function startReconciliation(
  tx: Tx,
  b: { bank_account_id: string; statement_date: string; statement_balance: string },
  actorId: string,
): Promise<ReconciliationOut> {
  if (!(await lockBankAccount(tx, b.bank_account_id))) throw new HttpError(404, 'Account not found');
  const [rec] = await tx
    .insert(reconciliations)
    .values({
      id: newId(), bankAccountId: b.bank_account_id, statementDate: b.statement_date, statementBalance: b.statement_balance,
      glBalance: '0.00', clearedAmount: '0.00', difference: '0.00', status: 'OPEN', startedByUserId: actorId,
    })
    .returning();
  // S6: a completed reconciliation keeps its lines; Python took them all
  await tx.execute(sql`
    UPDATE bank_statement_lines SET reconciliation_id = ${rec!.id}
    WHERE bank_account_id = ${b.bank_account_id} AND stmt_date <= ${b.statement_date}
      AND (reconciliation_id IS NULL OR reconciliation_id IN (SELECT id FROM reconciliations WHERE status = 'OPEN'))`);
  return refresh(tx, rec!);
}

/** S6: writes nothing (Python saved the figures). A completed reconciliation answers the figures it was signed off with. */
export async function readReconciliation(q: DbOrTx, id: string): Promise<ReconciliationOut> {
  const rec = await findReconciliation(q, id);
  const live = await reconciliationFigures(q, rec);
  // its lines are frozen, so the live counts are its own
  return rec.status === 'COMPLETED' ? { ...live, gl_balance: rec.glBalance, cleared_amount: rec.clearedAmount, difference: rec.difference } : live;
}

/**
 * [SCALE] 3: one query of candidate pairs (the account's unmatched non-zero lines outside completed reconciliations × its
 * GL lines of the same side and amount within ±5 days, matched nowhere), then each line takes its first free candidate.
 */
export async function suggestMatches(q: DbOrTx, rec: Pick<ReconciliationRow, 'bankAccountId'>): Promise<Suggestion[]> {
  const { rows } = await q.execute<Suggestion>(sql`SELECT s.id AS statement_line_id, l.id AS gl_line_id, e.entry_date::text AS gl_date, s.amount::text AS amount
    FROM bank_statement_lines s
    JOIN bank_accounts b ON b.id = s.bank_account_id
    JOIN gl_journal_lines l ON l.account_id = b.gl_account_id
      AND CASE WHEN s.amount > 0 THEN l.money_debit = s.amount ELSE l.money_credit = -s.amount END
    JOIN gl_journal_entries e ON e.id = l.entry_id AND abs(e.entry_date - s.stmt_date) <= 5
    WHERE s.bank_account_id = ${rec.bankAccountId} AND s.status = 'UNMATCHED' AND s.amount <> 0
      AND NOT EXISTS (SELECT 1 FROM reconciliations r WHERE r.id = s.reconciliation_id AND r.status = 'COMPLETED')
      AND NOT EXISTS (SELECT 1 FROM bank_statement_lines m WHERE m.matched_gl_line_id = l.id)
    ORDER BY s.stmt_date, s.id, e.entry_date, e.entry_no, l.id`);
  const lines = new Set<string>();
  const taken = new Set<string>();
  return rows.filter((r) => {
    if (lines.has(r.statement_line_id) || taken.has(r.gl_line_id)) return false;
    lines.add(r.statement_line_id);
    taken.add(r.gl_line_id);
    return true;
  });
}

type Locked = { rec: ReconciliationRow; account: BankAccountRow };

/** The write prologue (G4, R11): the bank account, then the reconciliation, then its status is read. */
async function lockReconciliation(tx: Tx, recId: string): Promise<Locked> {
  const { bankAccountId } = await findReconciliation(tx, recId);
  const account = await lockBankAccount(tx, bankAccountId);
  const [rec] = await tx.select().from(reconciliations).where(eq(reconciliations.id, recId)).for('no key update');
  // both rows exist: bank_account_id is immutable and nothing deletes either
  return { rec: rec!, account: account! };
}

/** The prologue of a change: a completed reconciliation never changes (S6). */
async function lockOpen(tx: Tx, recId: string): Promise<Locked> {
  const locked = await lockReconciliation(tx, recId);
  if (locked.rec.status === 'COMPLETED') throw new HttpError(409, COMPLETED);
  return locked;
}

/** A statement line of this account that no completed reconciliation holds. Read under the account lock. */
async function lineToChange(tx: Tx, account: BankAccountRow, lineId: string): Promise<StatementLineRow> {
  const [row] = await tx
    .select({ line: bankStatementLines, recStatus: reconciliations.status })
    .from(bankStatementLines)
    .leftJoin(reconciliations, eq(reconciliations.id, bankStatementLines.reconciliationId))
    .where(eq(bankStatementLines.id, lineId));
  if (!row) throw new HttpError(404, 'Statement line not found');
  if (row.line.bankAccountId !== account.id) throw new HttpError(422, 'Statement line is on another bank account.');
  if (row.recStatus === 'COMPLETED') throw new HttpError(409, 'Statement line belongs to a completed reconciliation.');
  return row.line;
}

/** S4: the GL line is on the account's GL account, on the statement line's side for its amount, and matched nowhere. */
async function checkGlLine(tx: Tx, account: BankAccountRow, line: StatementLineRow, glLineId: string): Promise<void> {
  const [gl] = await tx
    .select({
      accountId: glJournalLines.accountId,
      debit: glJournalLines.moneyDebit,
      credit: glJournalLines.moneyCredit,
      taken: sql<boolean>`EXISTS (SELECT 1 FROM bank_statement_lines m WHERE m.matched_gl_line_id = ${glLineId})`,
    })
    .from(glJournalLines)
    .where(eq(glJournalLines.id, glLineId));
  if (!gl) throw new HttpError(404, 'GL line not found');
  if (gl.accountId !== account.glAccountId) throw new HttpError(422, 'GL line is not on this bank account.');
  const amount = new Dec(line.amount);
  if (amount.isZero()) throw new HttpError(422, 'A 0.00 statement line cannot be matched.');
  const [side, got] = amount.gt(0) ? ['debit', gl.debit] : ['credit', gl.credit];
  if (!amount.abs().eq(got)) throw new HttpError(422, `GL line does not match: the statement line needs a ${side} of ${amount.abs().toFixed(2)}.`);
  if (gl.taken) throw new HttpError(409, GL_TAKEN);
}

/** The match write. The unique index backs the checks up: a writer that skipped the account lock gets the same 409. */
async function writeMatch(tx: Tx, lineId: string, glLineId: string): Promise<void> {
  try {
    await tx.update(bankStatementLines).set({ matchedGlLineId: glLineId, status: 'MATCHED' }).where(eq(bankStatementLines.id, lineId));
  } catch (e) {
    const pg = pgError(e);
    if (pg?.code === '23505' && pg.constraint === 'uq_bank_stmt_lines_matched_gl_line') throw new HttpError(409, GL_TAKEN);
    throw e;
  }
}

export async function matchLine(tx: Tx, recId: string, b: { statement_line_id: string; gl_line_id: string }): Promise<ReconciliationOut> {
  const { rec, account } = await lockOpen(tx, recId);
  const line = await lineToChange(tx, account, b.statement_line_id);
  if (line.status === 'MATCHED') {
    // Python's check: the same pair again changes nothing
    if (line.matchedGlLineId !== b.gl_line_id) throw new HttpError(422, 'Statement line already matched to a different GL line');
  } else {
    await checkGlLine(tx, account, line, b.gl_line_id);
    await writeMatch(tx, line.id, b.gl_line_id);
  }
  return refresh(tx, rec);
}

/** Python's unmatch: an unmatched line stays as it is. */
export async function unmatchLine(tx: Tx, recId: string, b: { statement_line_id: string }): Promise<ReconciliationOut> {
  const { rec, account } = await lockOpen(tx, recId);
  const line = await lineToChange(tx, account, b.statement_line_id);
  await tx.update(bankStatementLines).set({ matchedGlLineId: null, status: 'UNMATCHED' }).where(eq(bankStatementLines.id, line.id));
  return refresh(tx, rec);
}

export async function autoMatch(tx: Tx, recId: string): Promise<ReconciliationOut & { matched: number }> {
  const { rec } = await lockOpen(tx, recId);
  const pairs = await suggestMatches(tx, rec);
  // shortcut: one UPDATE per suggestion; batch them (unnest) past ~1,000 suggestions per run
  for (const p of pairs) await writeMatch(tx, p.statement_line_id, p.gl_line_id);
  return { ...(await refresh(tx, rec)), matched: pairs.length };
}

/** Owner decision 2: sign-off only while the difference is 0.00 (fixedHalfEven never prints -0.00). */
export async function completeReconciliation(tx: Tx, recId: string): Promise<{ id: string; status: 'COMPLETED' }> {
  const { rec } = await lockReconciliation(tx, recId);
  if (rec.status === 'COMPLETED') throw new HttpError(409, 'Reconciliation is already completed.');
  const f = await reconciliationFigures(tx, rec);
  if (f.difference !== '0.00') throw new HttpError(422, `Cannot complete: the difference is ${f.difference}. It must be 0.00.`);
  await tx
    .update(reconciliations)
    .set({ glBalance: f.gl_balance, clearedAmount: f.cleared_amount, difference: f.difference, status: 'COMPLETED', completedAt: sql`now()` })
    .where(eq(reconciliations.id, rec.id));
  await tx.update(bankAccounts).set({ lastReconciledAt: sql`now()` }).where(eq(bankAccounts.id, rec.bankAccountId));
  return { id: rec.id, status: 'COMPLETED' };
}
