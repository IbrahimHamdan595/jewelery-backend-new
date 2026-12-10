import { HttpError } from './http-errors.js';
import { Dec, roundHalfEven } from './money.js';

export const TENDER_KEYS = ['CASH', 'CASH_LBP', 'BANK', 'CASH_PETTY', 'CREDIT_CARD_CLEARING'] as const;
export type TenderKey = (typeof TENDER_KEYS)[number];

export type SettleAllocation = { currency: string; fxRate: string; amount: string };
export type Leg = { key: string; debit: boolean; money: string; base: string; currency: string; fxRate: string; memo: string };

const q2 = (x: Dec): Dec => roundHalfEven(x, 2);
const rate6 = (x: Dec): string => x.toFixed(6);

/** A non-USD document can only be settled in its own currency. */
export function assertTender(recorded: string, tender: string): void {
  if (tender !== recorded && recorded !== 'USD') {
    throw new HttpError(422, `cannot settle a ${recorded} document with ${tender} cash; use a ${recorded} cash account`);
  }
}

function tenderMoney(total: Dec, recorded: string, tender: string, tRate: Dec): Dec {
  assertTender(recorded, tender);
  return tender === recorded ? total : q2(total.times(tRate));
}

/** Pure port of Python's gl_fx.settlement_legs: control legs at each document's rate, the tender leg, and the realized-FX plug (USD). */
export function settlementLegs(p: {
  kind: 'receipt' | 'payment';
  recordedCurrency: string;
  allocations: readonly SettleAllocation[];
  controlKey: string;
  cashKey: string;
  tenderCurrency: string;
  tenderFxRate: string;
}): Leg[] {
  if (p.allocations.length === 0) throw new Error('settlement requires at least one allocation');
  for (const al of p.allocations) {
    if (al.currency !== p.recordedCurrency) {
      throw new HttpError(422, `settlement recorded in ${p.recordedCurrency} cannot be applied to a ${al.currency} document — record it in ${al.currency}`);
    }
  }
  const receipt = p.kind === 'receipt';
  const legs: Leg[] = [];
  const push = (key: string, debit: boolean, m: Dec, b: Dec, currency: string, rate: Dec, memo: string) =>
    legs.push({ key, debit, money: m.toFixed(2), base: b.toFixed(2), currency, fxRate: rate6(rate), memo });

  let total = new Dec(0);
  for (const al of p.allocations) {
    const m = q2(new Dec(al.amount));
    const rate = new Dec(al.fxRate);
    total = total.plus(m);
    push(p.controlKey, !receipt, m, q2(m.div(rate)), p.recordedCurrency, rate, receipt ? 'relieve AR' : 'relieve AP');
  }

  const tRate = new Dec(p.tenderFxRate);
  const cash = tenderMoney(total, p.recordedCurrency, p.tenderCurrency, tRate);
  push(p.cashKey, receipt, cash, tRate.equals(1) ? cash : q2(cash.div(tRate)), p.tenderCurrency, tRate, receipt ? 'receipt' : 'cash out');

  const side = (d: boolean) => legs.filter((l) => l.debit === d).reduce((s, l) => s.plus(new Dec(l.base)), new Dec(0));
  const plug = q2(side(false).minus(side(true)));
  if (plug.gt(0)) push('FX_LOSS', true, plug, plug, 'USD', new Dec(1), 'realized FX loss');
  else if (plug.lt(0)) push('FX_GAIN', false, plug.neg(), plug.neg(), 'USD', new Dec(1), 'realized FX gain');

  return legs;
}
