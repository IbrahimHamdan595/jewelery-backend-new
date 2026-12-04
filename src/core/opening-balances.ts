import { and, asc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.js';
import { coinTypes, glJournalEntries, goldLots, ounceTypes, products, supplierBalances } from '../db/schema.js';
import { lockGlChain, postEntry, SOURCE, systemAccountIds, type PostedEntry } from './gl.js';
import { normaliseLine, total, type GlLine, type GlLineIn } from './gl-lines.js';
import { HttpError } from './http-errors.js';
import { KARAT_PURITY, type Karat } from './karat.js';
import { Dec, fixedHalfEven } from './money.js';

const OPENING_KEYS = ['METAL_INVENTORY', 'METAL_AP', 'AP', 'OPENING_BALANCE_EQUITY'] as const;
type OpeningKey = (typeof OPENING_KEYS)[number];
export type OpeningIds = Record<OpeningKey, string>;

type Lot = Pick<typeof goldLots.$inferSelect, 'id' | 'karat' | 'weightGrams' | 'weightRemainingGrams' | 'costBasisUsd'>;
type Item = { code: string; karat: Karat; weightGrams: string; onHandQty: number };
type Product = Item & { costBasisUsd: string | null };
type Unit = Item & { kind: 'coin' | 'ounce' };
type Balance = Pick<typeof supplierBalances.$inferSelect, 'unit' | 'karat' | 'balance'>;

/** What is on hand and owed when the books open: plain rows, in the order their lines are written. */
export type OpeningState = { lots: Lot[]; products: Product[]; units: Unit[]; balances: Balance[] };

/** G3: the cost of the grams left in a lot, half-even to the cent; '0.00' for a lot of weight 0. */
export function lotCost(l: Lot): string {
  const weight = new Dec(l.weightGrams);
  return weight.isZero() ? '0.00' : fixedHalfEven(new Dec(l.costBasisUsd).times(l.weightRemainingGrams).div(weight), 2);
}

/** G3: a tracked cost × qty, else the gold-rate proxy rate × weight × purity × qty, each half-even to the cent. */
function itemCost(i: Item, tracked: string | null, rate: string | null): string {
  if (tracked !== null) return fixedHalfEven(new Dec(tracked).times(i.onHandQty), 2);
  if (rate === null) throw new RangeError(`gold_rate_24k is required to value ${i.code}`);
  return fixedHalfEven(new Dec(rate).times(i.weightGrams).times(KARAT_PURITY[i.karat]).times(i.onHandQty), 2);
}

/** METAL_INVENTORY debits (DUAL: base and grams, no money), in Python's order: lots, products, coins, ounces. */
function stockLines(s: OpeningState, inventory: string, rate: string | null): GlLineIn[] {
  const line = (karat: string, grams: Dec, cost: string, memo: string): GlLineIn => ({ accountId: inventory, baseDebit: cost, metalDebitGrams: grams, karat, memo });
  const grams = (i: Item) => new Dec(i.weightGrams).times(i.onHandQty);
  return [
    ...s.lots.map((l) => line(l.karat, new Dec(l.weightRemainingGrams), lotCost(l), `opening lot ${l.id}`)),
    ...s.products.map((p) => line(p.karat, grams(p), itemCost(p, p.costBasisUsd, rate), `opening product ${p.code}`)),
    ...s.units.map((u) => line(u.karat, grams(u), itemCost(u, null, rate), `opening ${u.kind} ${u.code}`)),
  ];
}

/** A supplier balance: owed (> 0) is a credit; a supplier credit (< 0) is a debit of |balance| (R2), never a negative credit. */
function debtLine(b: Balance, ids: OpeningIds): GlLineIn {
  const owed = new Dec(b.balance);
  const amount = owed.abs();
  if (b.unit === 'CASH') {
    return owed.lt(0)
      ? { accountId: ids.AP, baseDebit: amount, moneyDebit: amount, memo: 'opening AP' }
      : { accountId: ids.AP, baseCredit: amount, moneyCredit: amount, memo: 'opening AP' };
  }
  const karat = b.karat || 'K21'; // Python books a GOLD balance with no karat as K21
  return owed.lt(0)
    ? { accountId: ids.METAL_AP, metalDebitGrams: amount, karat, memo: 'opening metal AP' }
    : { accountId: ids.METAL_AP, metalCreditGrams: amount, karat, memo: 'opening metal AP' };
}

/** Debit minus credit grams per karat, in first-seen order. */
function metalNet(lines: GlLine[]): Map<string, Dec> {
  const net = new Map<string, Dec>();
  for (const l of lines) {
    if (l.karat !== null) net.set(l.karat, (net.get(l.karat) ?? new Dec(0)).plus(l.metalDebitGrams).minus(l.metalCreditGrams));
  }
  return net;
}

/** OPENING_BALANCE_EQUITY takes what the rounded lines leave over: money (base and money), then grams per karat. */
function equityLines(equity: string, lines: GlLine[]): GlLineIn[] {
  const money = total(lines.map((l) => l.baseDebit)).minus(total(lines.map((l) => l.baseCredit)));
  const plugs: GlLineIn[] = [];
  if (money.gt(0)) plugs.push({ accountId: equity, baseCredit: money, moneyCredit: money, memo: 'opening balance equity' });
  if (money.lt(0)) plugs.push({ accountId: equity, baseDebit: money.neg(), moneyDebit: money.neg(), memo: 'opening balance equity' });
  for (const [karat, net] of metalNet(lines)) {
    if (net.gt(0)) plugs.push({ accountId: equity, metalCreditGrams: net, karat, memo: 'opening metal equity' });
    if (net.lt(0)) plugs.push({ accountId: equity, metalDebitGrams: net.neg(), karat, memo: 'opening metal equity (net owed)' });
  }
  return plugs;
}

/**
 * Python's post_opening_balances lines, in its order and with its memos (pure). Every amount is rounded to its column
 * before the equity plug is summed from the lines, so the entry balances in both dimensions by construction.
 */
export function openingLines(s: OpeningState, ids: OpeningIds, cash: { accountId: string; amount: string }[], rate24k: string | null): GlLine[] {
  const lines = [
    ...stockLines(s, ids.METAL_INVENTORY, rate24k),
    ...s.balances.map((b) => debtLine(b, ids)),
    ...cash.map((c): GlLineIn => ({ accountId: c.accountId, baseDebit: c.amount, moneyDebit: c.amount, memo: 'opening cash' })),
  ].map(normaliseLine);
  return [...lines, ...equityLines(ids.OPENING_BALANCE_EQUITY, lines).map(normaliseLine)];
}

/** [SCALE] Five reads, one per table. */
async function readState(tx: Tx): Promise<OpeningState> {
  // one consistent view: we hold the inventory-ledger head and every catalog writer takes it before committing (a repeatable-read snapshot would turn G4's 409 into a 40001)
  const item = (t: typeof products | typeof coinTypes | typeof ounceTypes) => ({ code: t.code, karat: t.karat, weightGrams: t.weightGrams, onHandQty: t.onHandQty });
  const lots = await tx
    .select({ id: goldLots.id, karat: goldLots.karat, weightGrams: goldLots.weightGrams, weightRemainingGrams: goldLots.weightRemainingGrams, costBasisUsd: goldLots.costBasisUsd })
    .from(goldLots)
    .where(eq(goldLots.isDepleted, false))
    .orderBy(asc(goldLots.acquiredAt), asc(goldLots.id));
  const prods = await tx
    .select({ ...item(products), costBasisUsd: products.costBasisUsd })
    .from(products)
    .where(and(inArray(products.status, ['AVAILABLE', 'RESERVED']), gt(products.onHandQty, 0)))
    .orderBy(asc(products.code));
  const coins = await tx.select(item(coinTypes)).from(coinTypes).where(gt(coinTypes.onHandQty, 0)).orderBy(asc(coinTypes.code));
  const ounces = await tx.select(item(ounceTypes)).from(ounceTypes).where(gt(ounceTypes.onHandQty, 0)).orderBy(asc(ounceTypes.code));
  const balances = await tx
    .select({ unit: supplierBalances.unit, karat: supplierBalances.karat, balance: supplierBalances.balance })
    .from(supplierBalances)
    .where(ne(supplierBalances.balance, '0'))
    .orderBy(asc(supplierBalances.supplierId), asc(supplierBalances.unit), asc(supplierBalances.karat));
  return {
    lots,
    products: prods,
    units: [...coins.map((c) => ({ ...c, kind: 'coin' as const })), ...ounces.map((o) => ({ ...o, kind: 'ounce' as const }))],
    balances,
  };
}

/** The live (unreversed) OPENING entry, if any. */
async function liveOpening(tx: Tx): Promise<string | undefined> {
  const [row] = await tx
    .select({ entryNo: glJournalEntries.entryNo })
    .from(glJournalEntries)
    .where(and(eq(glJournalEntries.sourceType, SOURCE.OPENING), sql`NOT EXISTS (SELECT 1 FROM gl_journal_entries r WHERE r.reverses_entry_id = ${glJournalEntries.id})`))
    .orderBy(asc(glJournalEntries.occurredAt), asc(glJournalEntries.id))
    .limit(1);
  return row?.entryNo;
}

/** Python's post_opening_balances, valued from what is on hand (G3) and posted once while it stands (G4: lock, then check). */
export async function postOpeningBalances(
  tx: Tx,
  p: { asOf: string; actorId: string; cashLines: { systemKey: string; amount: string }[]; goldRate24k: string | null },
): Promise<PostedEntry> {
  await lockGlChain(tx);
  const live = await liveOpening(tx);
  if (live !== undefined) throw new HttpError(409, `Opening balances have already been posted (${live}).`);
  const state = await readState(tx);
  const untracked = [...state.products.filter((x) => x.costBasisUsd === null), ...state.units].map((x) => x.code);
  if (untracked.length > 0 && p.goldRate24k === null) {
    const codes = untracked.slice(0, 5).join(', ') + (untracked.length > 5 ? ', …' : '');
    throw new HttpError(422, `Opening balances need gold_rate_24k to value stock without a tracked cost: ${codes}.`);
  }
  // the fixed keys stay typed; the cash keys are body strings, so an unknown one reaches its 422 (R38)
  const ids = await systemAccountIds<OpeningKey | (string & {})>(tx, [...OPENING_KEYS, ...p.cashLines.map((c) => c.systemKey)]);
  const cash = p.cashLines.map((c) => ({ accountId: ids[c.systemKey]!, amount: c.amount }));
  return postEntry(tx, {
    entryDate: p.asOf,
    memo: 'Opening balances',
    sourceType: SOURCE.OPENING,
    sourceId: null,
    lines: openingLines(state, ids, cash, p.goldRate24k),
    actorId: p.actorId,
  });
}
