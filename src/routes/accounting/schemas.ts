import { z } from 'zod';
import { pydanticJson, pydanticJsonOrNull } from '../../core/datetime-out.js';
import { clear, dateField, decimalString, intField, keep, shortTextField, textField } from '../../core/fields.js';
import type { PostedEntry } from '../../core/gl.js';
import { pydanticParams } from '../../core/http-errors.js';
import { glAccountTypeEnum, glDenominationEnum, glNormalBalanceEnum, karatEnum, type glAccounts, type glPeriods } from '../../db/schema.js';
import { queryInt, requiredQueryInt } from '../query.js';

// the code is a unique btree (shortTextField); a null parent or currency stays null, as in Python
export const accountCreateBody = z.object({
  code: shortTextField,
  name: textField,
  type: z.enum(glAccountTypeEnum.enumValues),
  denomination: z.enum(glDenominationEnum.enumValues).default('MONEY'),
  normal_balance: z.enum(glNormalBalanceEnum.enumValues),
  parent_id: clear(textField),
  currency: textField.nullable().default('USD'),
});

// null means "unchanged" (Python), so a parent cannot be cleared; is_active takes only a JSON boolean
export const accountUpdateBody = z.object({
  name: keep(textField),
  parent_id: keep(textField),
  is_active: keep(z.boolean()),
});
export type AccountUpdate = z.output<typeof accountUpdateBody>;

export const accountParams = z.object({ id: textField });

/** Python's AccountOut. */
export const accountOut = (a: typeof glAccounts.$inferSelect) => ({
  id: a.id,
  code: a.code,
  name: a.name,
  type: a.type,
  denomination: a.denomination,
  normal_balance: a.normalBalance,
  parent_id: a.parentId,
  currency: a.currency,
  system_key: a.systemKey,
  is_active: a.isActive,
});

// ── Journal entries ──────────────────────────────────────────────────────────

const MONEY_RULE = { precision: 18, scale: 2, ge: 0, minusZero: 'refuse' } as const;
const GRAMS_RULE = { precision: 14, scale: 3, ge: 0, minusZero: 'refuse' } as const;
// shortcut: Python takes any fx_rate (0 included); a rate of 0 or less cannot convert anything, so it is refused (R25)
const FX_RULE = { precision: 18, scale: 6, gt: 0 } as const;

const CURRENCY = /^[A-Z]{3}$/;
const currencyField = textField.pipe(
  z.string().refine((s) => CURRENCY.test(s), {
    message: "String should match pattern '^[A-Z]{3}$'",
    params: pydanticParams('string_pattern_mismatch', { pattern: '^[A-Z]{3}$' }),
  }),
);

/** Python's JournalLineIn, keys in its order. */
const journalLineBody = z.object({
  account_id: textField,
  money_debit: decimalString(MONEY_RULE).default('0.00'),
  money_credit: decimalString(MONEY_RULE).default('0.00'),
  currency: currencyField.default('USD'),
  fx_rate: decimalString(FX_RULE).default('1.000000'),
  base_debit: decimalString(MONEY_RULE).default('0.00'),
  base_credit: decimalString(MONEY_RULE).default('0.00'),
  metal_debit_grams: decimalString(GRAMS_RULE).default('0.000'),
  metal_credit_grams: decimalString(GRAMS_RULE).default('0.000'),
  karat: z.enum(karatEnum.enumValues).nullable().default(null),
  memo: textField.default(''),
});

// source_type and source_id sit in a btree (ix_gl_entries_source), so they take shortTextField (R3)
export const journalEntryBody = z.object({
  entry_date: dateField,
  memo: textField.default(''),
  source_type: shortTextField.default('MANUAL'),
  source_id: shortTextField.nullable().default(null),
  lines: z.array(journalLineBody).refine((l) => l.length >= 1, {
    message: 'List should have at least 1 item after validation, not 0',
    params: pydanticParams('too_short', { field_type: 'List', min_length: 1, actual_length: 0 }),
  }),
});
export type JournalEntryBody = z.output<typeof journalEntryBody>;

export const journalParams = z.object({ id: textField });
export const journalListQuery = z.object({ page: queryInt(1, 1), page_size: queryInt(50, 1, 200) });

/** Python's JournalEntryOut: the RETURNING or SELECT rows in the contract's shape, lines in line_no order. */
export const entryOut = (p: PostedEntry) => ({
  id: p.entry.id,
  entry_no: p.entry.entryNo,
  entry_date: p.entry.entryDate,
  period_id: p.entry.periodId,
  memo: p.entry.memo,
  source_type: p.entry.sourceType,
  source_id: p.entry.sourceId,
  reverses_entry_id: p.entry.reversesEntryId,
  actor_user_id: p.entry.actorUserId,
  occurred_at: pydanticJson(p.entry.occurredAt),
  prev_hash: p.entry.prevHash,
  entry_hash: p.entry.entryHash,
  lines: [...p.lines]
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) => ({
      id: l.id,
      line_no: l.lineNo,
      account_id: l.accountId,
      money_debit: l.moneyDebit,
      money_credit: l.moneyCredit,
      currency: l.currency,
      fx_rate: l.fxRate,
      base_debit: l.baseDebit,
      base_credit: l.baseCredit,
      metal_debit_grams: l.metalDebitGrams,
      metal_credit_grams: l.metalCreditGrams,
      karat: l.karat,
      memo: l.memo,
    })),
});

// ── Periods ──────────────────────────────────────────────────────────────────

const yearField = intField({ ge: 1, le: 9999 });
export const periodOpenBody = z.object({ year: yearField, period_no: intField({ ge: 1, le: 12 }) });
export const closeYearBody = z.object({ year: yearField });
export const periodParams = z.object({ id: textField });
export const readinessQuery = z.object({ year: requiredQueryInt(1, 9999), period_no: requiredQueryInt(1, 12) });
export const yearQuery = z.object({ year: requiredQueryInt(1, 9999) });

/** Python's PeriodOut. */
export const periodOut = (p: typeof glPeriods.$inferSelect) => ({
  id: p.id,
  year: p.year,
  period_no: p.periodNo,
  status: p.status,
  closed_at: pydanticJsonOrNull(p.closedAt),
});

// ── Opening balances ─────────────────────────────────────────────────────────

// cash amounts refuse a minus sign (owner decision): an overdrawn bank is posted as a manual entry after the OPENING (R40)
export const openingBody = z.object({
  as_of: dateField,
  cash_lines: z.array(z.object({ system_key: shortTextField, amount: decimalString(MONEY_RULE) })).default([]),
  gold_rate_24k: keep(decimalString({ precision: 10, scale: 2, gt: 0 })), // null: not given
});
