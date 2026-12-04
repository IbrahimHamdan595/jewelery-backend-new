import { compareCodePoints } from './canonical.js';
import { Dec, fixedHalfEven, type DecInput } from './money.js';

/** One proposed journal line, as a caller writes it. */
export type GlLineIn = {
  accountId: string;
  moneyDebit?: DecInput;
  moneyCredit?: DecInput;
  currency?: string;
  fxRate?: DecInput;
  baseDebit?: DecInput;
  baseCredit?: DecInput;
  metalDebitGrams?: DecInput;
  metalCreditGrams?: DecInput;
  karat?: string | null;
  memo?: string;
};

/** A line at column scale (money 2, fx 6, grams 3): what is hashed, stored and read back. */
export type GlLine = {
  accountId: string;
  moneyDebit: string;
  moneyCredit: string;
  currency: string;
  fxRate: string;
  baseDebit: string;
  baseCredit: string;
  metalDebitGrams: string;
  metalCreditGrams: string;
  karat: string | null;
  memo: string;
};

export type Denomination = 'MONEY' | 'METAL' | 'DUAL';
type DenominatedLine = GlLine & { denomination: Denomination };

const amount = (x: DecInput | undefined, scale: number): string => fixedHalfEven(x ?? '0', scale);

/** Python's _normalize_line_decimals: quantize half-even to the persisted scale, before validation and hashing. */
export function normaliseLine(l: GlLineIn): GlLine {
  return {
    accountId: l.accountId,
    moneyDebit: amount(l.moneyDebit, 2),
    moneyCredit: amount(l.moneyCredit, 2),
    currency: l.currency ?? 'USD',
    fxRate: fixedHalfEven(l.fxRate ?? '1', 6),
    baseDebit: amount(l.baseDebit, 2),
    baseCredit: amount(l.baseCredit, 2),
    metalDebitGrams: amount(l.metalDebitGrams, 3),
    metalCreditGrams: amount(l.metalCreditGrams, 3),
    karat: l.karat ?? null,
    memo: l.memo ?? '',
  };
}

const SIGNED_FIELDS = [
  ['moneyDebit', 'money_debit'],
  ['moneyCredit', 'money_credit'],
  ['fxRate', 'fx_rate'],
  ['baseDebit', 'base_debit'],
  ['baseCredit', 'base_credit'],
  ['metalDebitGrams', 'metal_debit_grams'],
  ['metalCreditGrams', 'metal_credit_grams'],
] as const;

/** The first field below zero, read before rounding, so -0.004 is refused rather than stored as 0.00. Minus zero is zero. */
export function negativeField(l: GlLineIn): { field: string; value: string } | null {
  for (const [key, field] of SIGNED_FIELDS) {
    const v = l[key];
    if (v !== undefined && new Dec(v).lt(0)) return { field, value: v.toString() };
  }
  return null;
}

const nonZero = (...xs: string[]): boolean => xs.some((x) => !new Dec(x).isZero());
const hasMoney = (l: GlLine): boolean => nonZero(l.baseDebit, l.baseCredit, l.moneyDebit, l.moneyCredit);
const hasMetal = (l: GlLine): boolean => nonZero(l.metalDebitGrams, l.metalCreditGrams);
/** The exact sum of amounts. */
export const total = (xs: DecInput[]): Dec => xs.reduce<Dec>((s, x) => s.plus(x), new Dec(0));

function moneyError(lines: GlLine[]): string | null {
  const d = total(lines.map((l) => l.baseDebit));
  const c = total(lines.map((l) => l.baseCredit));
  return d.eq(c) ? null : `money dimension unbalanced: base debits ${d.toFixed(2)} != base credits ${c.toFixed(2)}`;
}

// Python buckets str(karat): a metal line with no karat makes a "None" bucket no line matches, so it always nets to 0.
function metalErrors(lines: GlLine[]): string[] {
  const karats = [...new Set(lines.filter(hasMetal).flatMap((l) => (l.karat === null ? [] : [l.karat])))].sort(compareCodePoints);
  return karats.flatMap((k) => {
    const inK = lines.filter((l) => l.karat === k);
    const d = total(inK.map((l) => l.metalDebitGrams));
    const c = total(inK.map((l) => l.metalCreditGrams));
    return d.eq(c) ? [] : [`metal dimension unbalanced for ${k}: debit grams ${d.toFixed(3)} != credit grams ${c.toFixed(3)}`];
  });
}

function lineErrors(l: DenominatedLine): string[] {
  const errors: string[] = [];
  if (l.denomination === 'MONEY' && hasMetal(l)) errors.push(`MONEY account ${l.accountId} cannot carry a metal component`);
  if (l.denomination === 'METAL' && hasMoney(l)) errors.push(`METAL account ${l.accountId} cannot carry a money component`);
  if (hasMetal(l) && !l.karat) errors.push(`metal line on ${l.accountId} requires a karat`);
  return errors;
}

/** Python's validate_balanced, checks and order unchanged: lines, money, metal per karat, then each line. Empty means valid. */
export function validateBalanced(lines: DenominatedLine[]): string[] {
  if (lines.length === 0) return ['at least one line is required'];
  const money = moneyError(lines);
  return [...(money ? [money] : []), ...metalErrors(lines), ...lines.flatMap(lineErrors)];
}

/** The reversing line: debits and credits swapped in money, base and grams. */
export function swapLine(l: GlLine): GlLineIn {
  return {
    accountId: l.accountId,
    moneyDebit: l.moneyCredit,
    moneyCredit: l.moneyDebit,
    currency: l.currency,
    fxRate: l.fxRate,
    baseDebit: l.baseCredit,
    baseCredit: l.baseDebit,
    metalDebitGrams: l.metalCreditGrams,
    metalCreditGrams: l.metalDebitGrams,
    karat: l.karat,
    memo: l.memo ? `reversal of ${l.memo}` : 'reversal',
  };
}
