import { eq, inArray, sql } from 'drizzle-orm';
import { isoformat } from './datetime-out.js';
import { SOURCE, lockGlChain, postEntry, systemAccountIds, type PostedEntry } from './gl.js';
import type { GlLineIn } from './gl-lines.js';
import { assertFits } from './gl-postings.js';
import { HttpError } from './http-errors.js';
import { newId } from './ids.js';
import { INVENTORY_EVENT, appendInventoryEvent } from './inventory-ledger.js';
import { Dec, fixedHalfEven } from './money.js';
import { getSettings } from './settings.js';
import type { DbOrTx, Tx } from '../db/client.js';
import { bankAccounts, glAccounts } from '../db/schema.js';

export const BANK_ACCOUNT_TYPES = ['CASH', 'BANK', 'PETTY_CASH'] as const;
export type BankAccountType = (typeof BANK_ACCOUNT_TYPES)[number];
export const BANK_CURRENCIES = ['USD', 'LBP'] as const;

export type BankAccountRow = typeof bankAccounts.$inferSelect;
export type BankAccountIn = { name: string; account_type: BankAccountType; currency: string; bank_name: string | null; account_number: string | null };

/** Taken before gl_accounts, bank_accounts and the inventory head; distinct from GOLD_OVERRIDE_LOCK_KEY (4_604_001). Core cannot import the routes' constant. */
export const BANK_ACCOUNT_CODE_LOCK_KEY = 4_612_001;

// Python's _CODE_BANDS
const CODE_BANDS: Record<BankAccountType, readonly [number, number]> = { BANK: [512200, 512999], CASH: [530000, 530999], PETTY_CASH: [530000, 530999] };

/** The first free code in the type's band, above its lower bound. Callers hold the advisory lock. */
export async function nextBankAccountCode(tx: Tx, type: BankAccountType): Promise<string> {
  const [lo, hi] = CODE_BANDS[type];
  const { rows } = await tx.execute<{ code: string | null }>(
    sql`SELECT min(n)::text AS code FROM generate_series(${lo + 1}::int, ${hi}::int) n WHERE NOT EXISTS (SELECT 1 FROM gl_accounts WHERE code = n::text)`,
  );
  const code = rows[0]?.code;
  if (!code) throw new HttpError(422, `No free ${type} code in ${lo}-${hi}`);
  return code;
}

export async function createBankAccount(tx: Tx, b: BankAccountIn, actorId: string): Promise<BankAccountRow> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${BANK_ACCOUNT_CODE_LOCK_KEY})`);
  const code = await nextBankAccountCode(tx, b.account_type);
  // the unique code decides when a manual account takes the code at the same instant (the manual route takes no advisory lock)
  const [gl] = await tx
    .insert(glAccounts)
    .values({ id: newId(), code, name: b.name, type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: b.currency, systemKey: null, isActive: true })
    .onConflictDoNothing({ target: glAccounts.code })
    .returning({ id: glAccounts.id });
  if (!gl) throw new HttpError(409, `Account code ${code} already exists`);
  const [row] = await tx
    .insert(bankAccounts)
    .values({ id: newId(), name: b.name, glAccountId: gl.id, accountType: b.account_type, currency: b.currency, bankName: b.bank_name, accountNumber: b.account_number, isActive: true })
    .returning();
  if (!row) throw new HttpError(500, 'Bank account insert returned no row');
  await appendInventoryEvent(tx, {
    eventType: INVENTORY_EVENT.GL_ACCOUNT_CREATED, actorUserId: actorId, refType: 'bank_account', refId: row.id, payload: { name: b.name, gl_code: code, type: b.account_type },
  });
  return row;
}

/**
 * Wraps the five seeded cash and bank GL accounts; answers how many were new. One statement, in Python's map order so two
 * concurrent adopts insert in one order (ON CONFLICT waits on the other's row, then skips it).
 */
export async function adoptSeededAccounts(tx: Tx): Promise<number> {
  const { rows } = await tx.execute(sql`
    INSERT INTO bank_accounts (id, name, gl_account_id, account_type, currency, is_active)
    SELECT replace(gen_random_uuid()::text, '-', ''), g.name, g.id,
      CASE g.system_key WHEN 'CASH_PETTY' THEN 'PETTY_CASH' WHEN 'CASH' THEN 'CASH' WHEN 'CASH_LBP' THEN 'CASH' ELSE 'BANK' END::bank_account_type_enum,
      COALESCE(g.currency, 'USD'), true
    FROM gl_accounts g
    WHERE g.system_key IN ('CASH', 'CASH_LBP', 'BANK', 'CASH_PETTY', 'CREDIT_CARD_CLEARING')
    ORDER BY array_position(ARRAY['CASH', 'CASH_LBP', 'BANK', 'CASH_PETTY', 'CREDIT_CARD_CLEARING'], g.system_key::text)
    ON CONFLICT (gl_account_id) DO NOTHING
    RETURNING id`);
  return rows.length;
}

/** Locks one bank account FOR NO KEY UPDATE (the plan's mode for every row lock): statement lines and reconciliations point at it. */
export async function lockBankAccount(tx: Tx, id: string): Promise<BankAccountRow | undefined> {
  const [row] = await tx.select().from(bankAccounts).where(eq(bankAccounts.id, id)).for('no key update');
  return row;
}

export type CashPositionRow = {
  id: string; name: string; account_type: BankAccountType; currency: string; balance_money: string; balance_base: string; last_reconciled_at: string | null;
};

/** Active accounts by name with their GL balances, one statement. */
export async function cashPosition(q: DbOrTx): Promise<CashPositionRow[]> {
  const { rows } = await q.execute<Omit<CashPositionRow, 'last_reconciled_at'> & { last_reconciled_at: string | null }>(sql`
    SELECT b.id, b.name, b.account_type, b.currency,
      round(COALESCE(sum(l.money_debit - l.money_credit), 0), 2)::text AS balance_money,
      round(COALESCE(sum(l.base_debit - l.base_credit), 0), 2)::text AS balance_base,
      b.last_reconciled_at::text AS last_reconciled_at
    FROM bank_accounts b LEFT JOIN gl_journal_lines l ON l.account_id = b.gl_account_id
    WHERE b.is_active GROUP BY b.id ORDER BY b.name, b.id`);
  return rows.map((r) => ({ ...r, last_reconciled_at: r.last_reconciled_at === null ? null : isoformat(r.last_reconciled_at) }));
}

/** The USD base at 2 places: an LBP amount divided by the rate, half-even (Python's quantize); USD as it is. */
export function usdBase(amount: string, currency: string, lbpRate: string): string {
  if (currency === 'LBP') return fixedHalfEven(new Dec(amount).div(lbpRate), 2);
  // S10: Python valued any other currency 1:1 with USD; postTransfer refuses one first, so this only stops a caller's bug
  if (currency !== 'USD') throw new RangeError(`usdBase: ${currency} is neither USD nor LBP`);
  return fixedHalfEven(amount, 2);
}

type TransferSide = Pick<BankAccountRow, 'glAccountId' | 'currency'>;
type TransferPlan = { from: TransferSide; to: TransferSide; amount: string; destAmount: string; memo: string; lbpRate: string };
type FxKey = 'FX_GAIN' | 'FX_LOSS';

/** The source base minus the destination base: above 0 is a loss, below 0 a gain. */
const residualOf = (p: TransferPlan): Dec => new Dec(usdBase(p.amount, p.from.currency, p.lbpRate)).minus(usdBase(p.destAmount, p.to.currency, p.lbpRate));

/** The FX account a transfer needs, or null when the two bases are equal. */
function transferFxKey(p: TransferPlan): FxKey | null {
  const r = residualOf(p);
  return r.isZero() ? null : r.gt(0) ? 'FX_LOSS' : 'FX_GAIN';
}

/** Python's lines: DR the destination, CR the source, each in its own currency (an LBP leg at the rate its base used), then the FX residual in USD. */
export function transferLines(p: TransferPlan, fxIds: Partial<Record<FxKey, string>>): GlLineIn[] {
  const fxRate = (currency: string) => (currency === 'LBP' ? p.lbpRate : '1');
  const lines: GlLineIn[] = [
    { accountId: p.to.glAccountId, baseDebit: usdBase(p.destAmount, p.to.currency, p.lbpRate), moneyDebit: p.destAmount, currency: p.to.currency, fxRate: fxRate(p.to.currency), memo: `transfer in: ${p.memo}` },
    { accountId: p.from.glAccountId, baseCredit: usdBase(p.amount, p.from.currency, p.lbpRate), moneyCredit: p.amount, currency: p.from.currency, fxRate: fxRate(p.from.currency), memo: `transfer out: ${p.memo}` },
  ];
  const key = transferFxKey(p);
  if (key === null) return lines;
  const accountId = fxIds[key];
  if (accountId === undefined) throw new Error(`transferLines: no ${key} account id`);
  const fx = residualOf(p).abs().toFixed(2);
  const side = key === 'FX_LOSS' ? { baseDebit: fx, moneyDebit: fx } : { baseCredit: fx, moneyCredit: fx };
  return [...lines, { accountId, ...side, currency: 'USD', fxRate: '1', memo: 'transfer FX' }];
}

export type TransferIn = { from_account_id: string; to_account_id: string; amount: string; dest_amount: string | null; memo: string; entry_date: string };

function refuseLegacyCurrency(a: BankAccountRow): void {
  if (!(BANK_CURRENCIES as readonly string[]).includes(a.currency)) {
    throw new HttpError(422, `Account ${a.name} is in ${a.currency}; only USD and LBP accounts can transfer.`);
  }
}

/** Python's refusals in its order, then S10's (C5, R1); answers the amount the destination receives. */
function receivedAmount(from: BankAccountRow, to: BankAccountRow, b: TransferIn): string {
  if (from.id === to.id) throw new HttpError(422, 'Cannot transfer to the same account');
  refuseLegacyCurrency(from);
  refuseLegacyCurrency(to);
  if (from.currency !== to.currency) {
    if (b.dest_amount === null) throw new HttpError(422, "dest_amount is required when the accounts' currencies differ.");
    return b.dest_amount;
  }
  // R1: within one currency a difference is a fee or a typo, not an exchange difference
  if (b.dest_amount !== null && !new Dec(b.dest_amount).eq(b.amount)) {
    throw new HttpError(422, `dest_amount must equal amount when both accounts are in ${from.currency}.`);
  }
  return b.amount;
}

/**
 * Posts a transfer on its own date whatever the auto-posting switch (Python). The accounts are read without a lock:
 * nothing changes their currency or GL account. Then the GL lock, the FX account (only when there is a residual), the entry.
 */
export async function postTransfer(tx: Tx, b: TransferIn, actorId: string): Promise<PostedEntry> {
  const rows = await tx.select().from(bankAccounts).where(inArray(bankAccounts.id, [b.from_account_id, b.to_account_id]));
  const from = rows.find((r) => r.id === b.from_account_id);
  const to = rows.find((r) => r.id === b.to_account_id);
  if (!from || !to) throw new HttpError(404, 'Account not found');
  const destAmount = receivedAmount(from, to, b);
  const lbpRate = (await getSettings(tx))?.lbpExchangeRate ?? '89500';
  const plan: TransferPlan = { from, to, amount: b.amount, destAmount, memo: b.memo, lbpRate };
  // an LBP rate below 1 can push a USD base past the GL column
  assertFits('Transfer', 'amount base', usdBase(plan.amount, from.currency, lbpRate));
  assertFits('Transfer', 'dest_amount base', usdBase(destAmount, to.currency, lbpRate));
  await lockGlChain(tx);
  const key = transferFxKey(plan);
  const lines = transferLines(plan, key === null ? {} : await systemAccountIds(tx, [key]));
  return postEntry(tx, { entryDate: b.entry_date, memo: `Transfer: ${b.memo}`, sourceType: SOURCE.TRANSFER, sourceId: newId(), lines, actorId });
}
