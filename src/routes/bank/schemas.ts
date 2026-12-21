import { z } from 'zod';
import type { BankAccountRow } from '../../core/bank.js';
import { pydanticJsonOrNull } from '../../core/datetime-out.js';
import { dateField, decimalString, orNull, textField } from '../../core/fields.js';
import type { bankStatementLines } from '../../db/schema.js';

// account_type and currency are text here and checked by parseChoice in the route, as Phase 9 does
export const bankAccountBody = z.object({
  name: textField,
  account_type: textField,
  currency: textField.default('USD'),
  bank_name: orNull(textField),
  account_number: orNull(textField),
});

export const bankAccountOut = (a: BankAccountRow) => ({
  id: a.id, name: a.name, gl_account_id: a.glAccountId, account_type: a.accountType, currency: a.currency, bank_name: a.bankName,
  account_number: a.accountNumber, last_reconciled_at: pydanticJsonOrNull(a.lastReconciledAt), is_active: a.isActive,
});

const transferAmount = decimalString({ precision: 18, scale: 2, gt: 0 });

/** S10: the amount received must be above 0 too (Python took any number). */
export const transferBody = z.object({
  from_account_id: textField,
  to_account_id: textField,
  amount: transferAmount,
  dest_amount: orNull(transferAmount),
  memo: textField.default(''),
  entry_date: dateField,
});

export const accountParams = z.object({ account_id: textField });

/** Python's statement-lines item. */
export const statementLineOut = (l: typeof bankStatementLines.$inferSelect) => ({
  id: l.id, date: l.stmtDate, description: l.description, amount: l.amount, reference: l.reference, status: l.status, matched_gl_line_id: l.matchedGlLineId,
});

export const recParams = z.object({ rec_id: textField });

/** statement_balance may be below 0 (an overdraft). */
export const reconciliationBody = z.object({
  bank_account_id: textField,
  statement_date: dateField,
  statement_balance: decimalString({ precision: 18, scale: 2 }),
});

export const matchBody = z.object({ statement_line_id: textField, gl_line_id: textField });
export const unmatchBody = z.object({ statement_line_id: textField });
