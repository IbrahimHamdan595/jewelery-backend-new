import { and, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cashPosition } from '../../../src/core/bank.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { fiscalYearClosed } from '../../../src/core/gl.js';
import { newId } from '../../../src/core/ids.js';
import { verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { closeYear } from '../../../src/core/period-close.js';
import { bankAccounts, glAccounts, glJournalEntries, glJournalLines, glPeriods, inventoryLedger, settings } from '../../../src/db/schema.js';
import { adminCookie, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, glState, issues, openPeriodRow, postManual, systemAccountId } from '../../helpers/gl.js';

const BASE = '/api/accounting/bank';
let h: Harness;
let admin: string;
let actor: string;
const ids = { cash: '', cashLbp: '', bank: '', clearing: '', vault: '' };

const post = (url: string, payload: object, cookie: string | null = admin) =>
  h.app.inject({ method: 'POST', url: BASE + url, headers: cookie ? { cookie } : {}, payload });
const transfer = (over: object = {}, cookie: string | null = admin) =>
  post('/transfers', { from_account_id: ids.cash, to_account_id: ids.vault, amount: '500.00', memo: 'move', entry_date: '2026-12-05', ...over }, cookie);

/** The bank account wrapping the seeded GL account `key`. */
async function bankFor(key: string): Promise<string> {
  const [row] = await h.db
    .select({ id: bankAccounts.id })
    .from(bankAccounts)
    .innerJoin(glAccounts, eq(glAccounts.id, bankAccounts.glAccountId))
    .where(eq(glAccounts.systemKey, key));
  return row!.id;
}

const nTransfers = async () => (await h.db.select({ n: count() }).from(glJournalEntries).where(eq(glJournalEntries.sourceType, 'TRANSFER')))[0]!.n;
const entryOf = async (id: string) => (await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.id, id)))[0]!;

/** An entry's lines as [system key or account name, money D/C, currency, fx, base D/C, memo]. */
async function stored(entryId: string) {
  const rs = await h.db
    .select({ l: glJournalLines, key: glAccounts.systemKey, name: glAccounts.name })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .where(eq(glJournalLines.entryId, entryId))
    .orderBy(glJournalLines.lineNo);
  return rs.map(({ l, key, name }) => [key ?? name, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.memo]);
}

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  actor = await adminId(h.db);
  expect((await h.app.inject({ method: 'POST', url: `${BASE}/adopt-seeded`, headers: { cookie: admin } })).json()).toEqual({ created: 5 });
  const vault = await post('/accounts', { name: 'Vault', account_type: 'CASH', currency: 'USD' });
  ids.vault = vault.json().id;
  ids.cash = await bankFor('CASH');
  ids.cashLbp = await bankFor('CASH_LBP');
  ids.bank = await bankFor('BANK');
  ids.clearing = await bankFor('CREDIT_CARD_CLEARING');
  await openPeriodRow(h.db, 2026, 12);
  await flag(true);
}, 30_000);
afterAll(() => h.close());

describe('transfers', () => {
  it("500.00 Cash → Vault: one TRANSFER entry, balanced, memo 'Transfer: move'", async () => {
    const before = await nTransfers();
    const res = await transfer();
    expect(res.statusCode).toBe(200);
    const entry = await entryOf(res.json().id);
    expect(res.json()).toEqual({ entry_no: entry.entryNo, id: entry.id });
    expect(entry).toMatchObject({ entryNo: expect.stringMatching(/^JE-20261205-\d{3}$/), entryDate: '2026-12-05', memo: 'Transfer: move', sourceType: 'TRANSFER', actorUserId: actor });
    expect(entry.sourceId).toMatch(/^[0-9a-f]{32}$/);
    expect(await stored(entry.id)).toEqual([
      ['Vault', '500.00', '0.00', 'USD', '1.000000', '500.00', '0.00', 'transfer in: move'],
      ['CASH', '0.00', '500.00', 'USD', '1.000000', '0.00', '500.00', 'transfer out: move'],
    ]);
    expect(await nTransfers()).toBe(before + 1);
    const posted = await h.db.select().from(inventoryLedger).where(and(eq(inventoryLedger.eventType, 'GL_ENTRY_POSTED'), eq(inventoryLedger.refId, entry.id)));
    expect(posted).toHaveLength(1);
  });

  it('100.00 USD → 9,000,000 LBP: the LBP leg stores 100.56 at 89500.000000; CR FX_GAIN 0.56', async () => {
    const res = await transfer({ to_account_id: ids.cashLbp, amount: '100.00', dest_amount: '9000000', memo: 'fx' });
    expect(res.statusCode).toBe(200);
    expect(await stored(res.json().id)).toEqual([
      ['CASH_LBP', '9000000.00', '0.00', 'LBP', '89500.000000', '100.56', '0.00', 'transfer in: fx'],
      ['CASH', '0.00', '100.00', 'USD', '1.000000', '0.00', '100.00', 'transfer out: fx'],
      ['FX_GAIN', '0.00', '0.56', 'USD', '1.000000', '0.00', '0.56', 'transfer FX'],
    ]);
  });

  it('card clearing → bank 100.00: exactly one TRANSFER entry', async () => {
    const before = await nTransfers();
    const res = await transfer({ from_account_id: ids.clearing, to_account_id: ids.bank, amount: '100', memo: 'card settlement', entry_date: '2026-12-15' });
    expect(res.statusCode).toBe(200);
    expect(await nTransfers()).toBe(before + 1);
    expect((await stored(res.json().id)).map((l) => l.slice(0, 3))).toEqual([['BANK', '100.00', '0.00'], ['CREDIT_CARD_CLEARING', '0.00', '100.00']]);
  });

  it('auto-posting off: the transfer still posts', async () => {
    await flag(false);
    try {
      expect((await h.db.select().from(settings))[0]!.accountingAutoPostEnabled).toBe(false);
      const before = await nTransfers();
      const res = await transfer({ amount: '1.00', memo: 'off' });
      expect(res.statusCode).toBe(200);
      expect(await nTransfers()).toBe(before + 1);
      expect((await entryOf(res.json().id)).memo).toBe('Transfer: off');
    } finally {
      await flag(true);
    }
  });

  it("no memo → memo '': the entry reads 'Transfer: ', its lines 'transfer in: ' and 'transfer out: '", async () => {
    const res = await post('/transfers', { from_account_id: ids.cash, to_account_id: ids.vault, amount: '1.00', entry_date: '2026-12-05' });
    expect(res.statusCode).toBe(200);
    expect((await entryOf(res.json().id)).memo).toBe('Transfer: ');
    expect((await stored(res.json().id)).map((l) => l[7])).toEqual(['transfer in: ', 'transfer out: ']);
  });

  it("the same account → 422 'Cannot transfer to the same account'", async () => {
    const before = await glState(h.db);
    const res = await transfer({ to_account_id: ids.cash });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Cannot transfer to the same account' }]);
    expect(await glState(h.db)).toEqual(before);
  });

  it("an unknown account → 404 'Account not found'", async () => {
    const before = await glState(h.db);
    for (const over of [{ from_account_id: 'nope' }, { to_account_id: 'nope' }, { from_account_id: 'nope', to_account_id: 'nope' }]) {
      const res = await transfer(over);
      expect([res.statusCode, res.json()], JSON.stringify(over)).toEqual([404, { detail: 'Account not found' }]);
    }
    expect(await glState(h.db)).toEqual(before);
  });

  it("dest_amount -5 → 422 greater_than at ['body','dest_amount']", async () => {
    const res = await transfer({ to_account_id: ids.cashLbp, dest_amount: '-5' });
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toEqual([expect.objectContaining({ type: 'greater_than', loc: ['body', 'dest_amount'], ctx: { gt: 0 } })]);
  });

  it('dest_amount 0 → 422', async () => {
    for (const dest_amount of ['0', '-0', 0]) {
      const res = await transfer({ to_account_id: ids.cashLbp, dest_amount });
      expect(res.statusCode, String(dest_amount)).toBe(422);
      expect(issues(res)[0]).toMatchObject({ type: 'greater_than', loc: ['body', 'dest_amount'] });
    }
  });

  it('USD → LBP without dest_amount → 422, no entry', async () => {
    const before = await glState(h.db);
    for (const over of [{ to_account_id: ids.cashLbp }, { from_account_id: ids.cashLbp, to_account_id: ids.cash, dest_amount: null }]) {
      const res = await transfer({ amount: '100.00', ...over });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: "dest_amount is required when the accounts' currencies differ." }]);
    }
    expect(await glState(h.db)).toEqual(before);
  });

  it('a legacy EUR account (inserted directly) → 422 naming it', async () => {
    const gl = newId();
    await h.db.insert(glAccounts).values({ id: gl, code: '530900', name: 'Euro Box', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'EUR', isActive: true });
    const eur = newId();
    await h.db.insert(bankAccounts).values({ id: eur, name: 'Euro Box', glAccountId: gl, accountType: 'CASH', currency: 'EUR', isActive: true });
    const before = await glState(h.db);
    for (const over of [{ from_account_id: eur }, { to_account_id: eur }]) {
      const res = await transfer({ ...over, dest_amount: '500.00' });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Account Euro Box is in EUR; only USD and LBP accounts can transfer.' }]);
    }
    expect(await glState(h.db)).toEqual(before);
  });

  it("USD → USD 100.00 with dest_amount 9000000 → 422 'dest_amount must equal amount when both accounts are in USD.', no entry", async () => {
    const before = await glState(h.db);
    const res = await transfer({ amount: '100.00', dest_amount: '9000000' });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'dest_amount must equal amount when both accounts are in USD.' }]);
    expect(await glState(h.db)).toEqual(before);
  });

  it('USD → USD with dest_amount equal to amount → 200, two lines, no FX', async () => {
    const res = await transfer({ amount: '100.00', dest_amount: '100', memo: 'same' });
    expect(res.statusCode).toBe(200);
    expect(await stored(res.json().id)).toEqual([
      ['Vault', '100.00', '0.00', 'USD', '1.000000', '100.00', '0.00', 'transfer in: same'],
      ['CASH', '0.00', '100.00', 'USD', '1.000000', '0.00', '100.00', 'transfer out: same'],
    ]);
  });

  it("no period for the date → 422 'No accounting period for 2027-01. Open it first.'", async () => {
    const before = await glState(h.db);
    const res = await transfer({ entry_date: '2027-01-05' });
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'No accounting period for 2027-01. Open it first.' }]);
    expect(await glState(h.db)).toEqual(before);
  });

  // G10 (controller ruling): transfers open no period, as Python, so a closed year answers postEntry's two 422s
  describe('after the 2025 year close', () => {
    beforeAll(async () => {
      const june = await openPeriodRow(h.db, 2025, 6);
      await postManual(h.db, actor, '2025-06-05', [
        { accountId: await systemAccountId(h.db, 'CASH'), baseDebit: '1000', moneyDebit: '1000' },
        { accountId: await systemAccountId(h.db, 'SALES_REVENUE'), baseCredit: '1000', moneyCredit: '1000' },
      ]);
      await h.db.update(glPeriods).set({ status: 'CLOSED' }).where(eq(glPeriods.id, june));
      await openPeriodRow(h.db, 2025, 12, 'CLOSED');
      await h.db.transaction((tx) => closeYear(tx, 2025, actor));
      expect(await fiscalYearClosed(h.db, 2025)).toBe(true);
    });

    for (const [entry_date, detail] of [
      ['2025-06-15', 'Accounting period 2025-06 is CLOSED.'],
      ['2025-03-15', 'No accounting period for 2025-03. Open it first.'],
    ]) {
      it(`G10: ${entry_date} in the closed year → 422 '${detail}'; no entry, balances unchanged`, async () => {
        const [before, balances] = [await glState(h.db), await cashPosition(h.db)];
        const res = await transfer({ entry_date });
        expect([res.statusCode, res.json()]).toEqual([422, { detail }]);
        expect(await glState(h.db)).toEqual(before);
        expect(await cashPosition(h.db)).toEqual(balances);
      });
    }
  });

  it("a missing FX_GAIN account → 422 'GL system account FX_GAIN not seeded' only when there is a residual", async () => {
    const fxGain = await systemAccountId(h.db, 'FX_GAIN');
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, fxGain));
    try {
      const before = await glState(h.db);
      const res = await transfer({ to_account_id: ids.cashLbp, amount: '100.00', dest_amount: '9000000' });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: 'GL system account FX_GAIN not seeded' }]);
      expect(await glState(h.db)).toEqual(before);
      const even = await transfer({ from_account_id: ids.cashLbp, to_account_id: ids.cash, amount: '8950000', dest_amount: '100.00' });
      expect(even.statusCode).toBe(200);
      expect((await stored(even.json().id)).map((l) => l[0])).toEqual(['CASH', 'CASH_LBP']);
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'FX_GAIN' }).where(eq(glAccounts.id, fxGain));
    }
  });

  it("an LBP rate below 1 that pushes a USD base past the column → 422 'Transfer is too large: …', no entry", async () => {
    const [row] = await h.db.select().from(settings);
    await h.db.update(settings).set({ lbpExchangeRate: '0.01' }).where(eq(settings.id, 'singleton'));
    try {
      const before = await nTransfers();
      const res = await transfer({ from_account_id: ids.cashLbp, to_account_id: ids.cash, amount: '9999999999999999.99', dest_amount: '100.00', memo: 'huge' });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Transfer is too large: amount base 999999999999999999.00 is above 9999999999999999.99.' }]);
      const into = await transfer({ from_account_id: ids.cash, to_account_id: ids.cashLbp, amount: '1.00', dest_amount: '9999999999999999.99', memo: 'huge in' });
      expect([into.statusCode, into.json()]).toEqual([422, { detail: 'Transfer is too large: dest_amount base 999999999999999999.00 is above 9999999999999999.99.' }]);
      expect(await nTransfers()).toBe(before);
    } finally {
      await h.db.update(settings).set({ lbpExchangeRate: row!.lbpExchangeRate }).where(eq(settings.id, 'singleton'));
    }
  });

  it("the rate is the settings' lbp_exchange_rate, and 89500 when there is no settings row (Python)", async () => {
    const [row] = await h.db.select().from(settings);
    await h.db.update(settings).set({ lbpExchangeRate: '100000' }).where(eq(settings.id, 'singleton'));
    try {
      const res = await transfer({ from_account_id: ids.cashLbp, to_account_id: ids.cash, amount: '9000000', dest_amount: '90.00', memo: 'rate' });
      expect(res.statusCode).toBe(200);
      expect((await stored(res.json().id))[1]).toEqual(['CASH_LBP', '0.00', '9000000.00', 'LBP', '100000.000000', '0.00', '90.00', 'transfer out: rate']);
      await h.db.delete(settings);
      const none = await transfer({ from_account_id: ids.cashLbp, to_account_id: ids.cash, amount: '8950000', dest_amount: '100.00', memo: 'no row' });
      expect(none.statusCode).toBe(200);
      expect((await stored(none.json().id))[1]).toEqual(['CASH_LBP', '0.00', '8950000.00', 'LBP', '89500.000000', '0.00', '100.00', 'transfer out: no row']);
    } finally {
      await h.db.delete(settings);
      await h.db.insert(settings).values(row!);
    }
  });

  it('verifyGlChain and verifyInventoryChain stay ok', async () => {
    expect(await nTransfers()).toBeGreaterThanOrEqual(8);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });
});

describe('access', () => {
  it('no session → 401 "Not authenticated"', async () => {
    const res = await transfer({}, null);
    expect([res.statusCode, res.json()]).toEqual([401, { detail: 'Not authenticated' }]);
  });

  it('a cashier → 403 "Accounting access required"; an accountant → 200', async () => {
    const cashier = await transfer({}, await roleCookie(h.app, h.db, 'CASHIER'));
    expect([cashier.statusCode, cashier.json()]).toEqual([403, { detail: 'Accounting access required' }]);
    expect((await transfer({ amount: '2.00' }, await roleCookie(h.app, h.db, 'ACCOUNTANT'))).statusCode).toBe(200);
  });

  it('a NUL in memo → 422; a trailing slash → 404', async () => {
    const before = await glState(h.db);
    expect((await transfer({ memo: 'a\0b' })).statusCode).toBe(422);
    expect((await post('/transfers/', {})).statusCode).toBe(404);
    expect(await glState(h.db)).toEqual(before);
  });
});
