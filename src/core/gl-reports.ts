import { and, eq, gte, lt, lte, sql, sum } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { glAccounts, glJournalEntries, glJournalLines } from '../db/schema.js';
import { compareCodePoints } from './canonical.js';
import { Dec, fixedHalfEven } from './money.js';

type MoneyPair = { debit: string; credit: string };
type GramsPair = { debit_grams: string; credit_grams: string };

export type TrialBalanceAccount = {
  account_id: string;
  code: string;
  name: string;
  type: string;
  system_key: string | null;
  base_debit: string;
  base_credit: string;
  money_by_currency: Record<string, MoneyPair>;
  metal_by_karat: Record<string, GramsPair & { net_grams: string }>;
  net_base: string;
};

export type TrialBalance = {
  as_of: string;
  accounts: TrialBalanceAccount[];
  total_base_debit: string;
  total_base_credit: string;
  balanced: boolean;
  metal_by_karat: Record<string, GramsPair>;
  metal_balanced: boolean;
};

/** One (account, currency, karat) group as the database sums it. */
type Group = {
  id: string;
  code: string;
  name: string;
  type: string;
  systemKey: string | null;
  currency: string;
  karat: string | null;
  baseDebit: string | null;
  baseCredit: string | null;
  moneyDebit: string | null;
  moneyCredit: string | null;
  metalDebit: string | null;
  metalCredit: string | null;
  metalLines: number;
};

type Pair = { debit: Dec; credit: Dec };
type Acc = { head: Omit<TrialBalanceAccount, 'base_debit' | 'base_credit' | 'money_by_currency' | 'metal_by_karat' | 'net_base'>; base: Pair; money: Map<string, Pair>; metal: Map<string, Pair> };
type Running = { accounts: Map<string, Acc>; totals: Pair; metal: Map<string, Pair> };

const zero = (): Pair => ({ debit: new Dec(0), credit: new Dec(0) });
const slot = (m: Map<string, Pair>, key: string): Pair => {
  const p = m.get(key) ?? zero();
  m.set(key, p);
  return p;
};
const add = (p: Pair, debit: string | null, credit: string | null): void => {
  p.debit = p.debit.plus(debit ?? 0);
  p.credit = p.credit.plus(credit ?? 0);
};
const byKey = <T>(m: Map<string, T>): [string, T][] => [...m].sort(([a], [b]) => compareCodePoints(a, b));

/** One group into its account and the totals. A karat bucket exists only where a line moved metal ("?" when it has no karat). */
function addGroup(run: Running, g: Group): void {
  let acc = run.accounts.get(g.id);
  if (!acc) {
    acc = { head: { account_id: g.id, code: g.code, name: g.name, type: g.type, system_key: g.systemKey }, base: zero(), money: new Map(), metal: new Map() };
    run.accounts.set(g.id, acc);
  }
  add(acc.base, g.baseDebit, g.baseCredit);
  add(run.totals, g.baseDebit, g.baseCredit);
  add(slot(acc.money, g.currency), g.moneyDebit, g.moneyCredit);
  if (g.metalLines > 0) {
    const k = g.karat || '?';
    add(slot(acc.metal, k), g.metalDebit, g.metalCredit);
    add(slot(run.metal, k), g.metalDebit, g.metalCredit);
  }
}

const grams = (p: Pair): GramsPair => ({ debit_grams: fixedHalfEven(p.debit, 3), credit_grams: fixedHalfEven(p.credit, 3) });

/** An account at print scale: money at 2, grams at 3, currencies and karats by code point. */
function finishAccount(a: Acc): TrialBalanceAccount {
  return {
    ...a.head,
    base_debit: fixedHalfEven(a.base.debit, 2),
    base_credit: fixedHalfEven(a.base.credit, 2),
    money_by_currency: Object.fromEntries(byKey(a.money).map(([c, p]) => [c, { debit: fixedHalfEven(p.debit, 2), credit: fixedHalfEven(p.credit, 2) }])),
    metal_by_karat: Object.fromEntries(byKey(a.metal).map(([k, p]) => [k, { ...grams(p), net_grams: fixedHalfEven(p.debit.minus(p.credit), 3) }])),
    net_base: fixedHalfEven(a.base.debit.minus(a.base.credit), 2),
  };
}

function totals(asOf: string, run: Running): TrialBalance {
  const debit = fixedHalfEven(run.totals.debit, 2);
  const credit = fixedHalfEven(run.totals.credit, 2);
  const metal = Object.fromEntries(byKey(run.metal).map(([k, p]) => [k, grams(p)]));
  return {
    as_of: asOf,
    accounts: [...run.accounts.values()].sort((a, b) => compareCodePoints(a.head.code, b.head.code)).map(finishAccount),
    total_base_debit: debit,
    total_base_credit: credit,
    balanced: debit === credit,
    metal_by_karat: metal,
    metal_balanced: Object.values(metal).every((m) => m.debit_grams === m.credit_grams),
  };
}

/** [SCALE] Trial balance over every line of an entry dated <= asOf (and >= from, when given): one GROUP BY, summed again per account in Decimal. */
export async function trialBalance(q: DbOrTx, asOf: string, from?: string): Promise<TrialBalance> {
  const l = glJournalLines;
  const a = glAccounts;
  const groups: Group[] = await q
    .select({
      id: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      systemKey: a.systemKey,
      currency: l.currency,
      karat: l.karat,
      baseDebit: sum(l.baseDebit),
      baseCredit: sum(l.baseCredit),
      moneyDebit: sum(l.moneyDebit),
      moneyCredit: sum(l.moneyCredit),
      metalDebit: sum(l.metalDebitGrams),
      metalCredit: sum(l.metalCreditGrams),
      metalLines: sql<number>`(count(*) filter (where ${l.metalDebitGrams} <> 0 or ${l.metalCreditGrams} <> 0))::int`,
    })
    .from(l)
    .innerJoin(glJournalEntries, eq(l.entryId, glJournalEntries.id))
    .innerJoin(a, eq(l.accountId, a.id))
    .where(and(lte(glJournalEntries.entryDate, asOf), from === undefined ? undefined : gte(glJournalEntries.entryDate, from)))
    .groupBy(a.id, a.code, a.name, a.type, a.systemKey, l.currency, l.karat);
  const run: Running = { accounts: new Map(), totals: zero(), metal: new Map() };
  for (const g of groups) addGroup(run, g);
  return totals(asOf, run);
}

export type LedgerRow = {
  entry_id: string;
  entry_no: string;
  date: string;
  memo: string;
  debit: string;
  credit: string;
  running_balance: string;
  metal_debit_grams: string;
  metal_credit_grams: string;
  running_grams: string;
};

export type AccountLedger = {
  account_id: string;
  code: string;
  name: string;
  type: string;
  system_key: string | null;
  start: string;
  end: string;
  opening_balance: string;
  closing_balance: string;
  opening_grams: string;
  closing_grams: string;
  rows: LedgerRow[];
};

/** One account's ledger: opening (a sum, not a row load), then each line in the window with running balances. Null when the account is unknown. */
export async function accountLedger(q: DbOrTx, p: { accountId: string; start: string; end: string }): Promise<AccountLedger | null> {
  const l = glJournalLines;
  const e = glJournalEntries;
  const [account] = await q.select().from(glAccounts).where(eq(glAccounts.id, p.accountId));
  if (!account) return null;

  // shortcut: opening sums the account's whole history; fine to ~1M lines per account, add period balances beyond that
  const [open] = await q
    .select({ d: sum(l.baseDebit), c: sum(l.baseCredit), gd: sum(l.metalDebitGrams), gc: sum(l.metalCreditGrams) })
    .from(l)
    .innerJoin(e, eq(l.entryId, e.id))
    .where(and(eq(l.accountId, p.accountId), lt(e.entryDate, p.start)));
  const window = await q
    .select({ line: l, entry: e })
    .from(l)
    .innerJoin(e, eq(l.entryId, e.id))
    .where(and(eq(l.accountId, p.accountId), gte(e.entryDate, p.start), lte(e.entryDate, p.end)));
  // entry_no by code point in TS, not by the database collation
  window.sort((x, y) => compareCodePoints(x.entry.entryDate, y.entry.entryDate) || compareCodePoints(x.entry.entryNo, y.entry.entryNo) || x.line.lineNo - y.line.lineNo);

  const openingBalance = new Dec(open?.d ?? 0).minus(open?.c ?? 0);
  const openingGrams = new Dec(open?.gd ?? 0).minus(open?.gc ?? 0);
  let balance = openingBalance;
  let runGrams = openingGrams;
  const rows = window.map(({ line, entry }): LedgerRow => {
    balance = balance.plus(line.baseDebit).minus(line.baseCredit);
    runGrams = runGrams.plus(line.metalDebitGrams).minus(line.metalCreditGrams);
    return {
      entry_id: entry.id,
      entry_no: entry.entryNo,
      date: entry.entryDate,
      memo: entry.memo,
      debit: fixedHalfEven(line.baseDebit, 2),
      credit: fixedHalfEven(line.baseCredit, 2),
      running_balance: fixedHalfEven(balance, 2),
      metal_debit_grams: fixedHalfEven(line.metalDebitGrams, 3),
      metal_credit_grams: fixedHalfEven(line.metalCreditGrams, 3),
      running_grams: fixedHalfEven(runGrams, 3),
    };
  });
  return {
    account_id: account.id,
    code: account.code,
    name: account.name,
    type: account.type,
    system_key: account.systemKey,
    start: p.start,
    end: p.end,
    opening_balance: fixedHalfEven(openingBalance, 2),
    closing_balance: fixedHalfEven(balance, 2),
    opening_grams: fixedHalfEven(openingGrams, 3),
    closing_grams: fixedHalfEven(runGrams, 3),
    rows,
  };
}
