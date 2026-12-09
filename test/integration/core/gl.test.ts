import { and, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GENESIS } from '../../../src/core/canonical.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { fiscalYearClosed, postEntry, reverseEntry, systemAccountIds, lockGlChain, type EntryIn } from '../../../src/core/gl.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, appendInventoryEvent, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { glAccounts, glJournalChainHead, glJournalEntries, glJournalLines, glPeriods } from '../../../src/db/schema.js';
import { addUser, adminCookie, holdRowLock, ledgerRows, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, glState, openPeriodRow, postManual, systemAccountId } from '../../helpers/gl.js';

let h: Harness;
let admin: string;
let cash: string;
let rev: string;
let inv: string;
let cogs: string;
let nov: string;

const sale = (amount = '100'): GlLineIn[] => [
  { accountId: cash, baseDebit: amount, moneyDebit: amount },
  { accountId: rev, baseCredit: amount, moneyCredit: amount },
];
const dualSale = (): GlLineIn[] => [
  ...sale(),
  { accountId: cogs, baseDebit: '60', metalDebitGrams: '10.000', karat: 'K21' },
  { accountId: inv, baseCredit: '60', metalCreditGrams: '10.000', karat: 'K21' },
];
const post = (e: Partial<EntryIn> & { entryDate: string }) =>
  h.db.transaction((tx) => postEntry(tx, { memo: 'x', sourceType: 'MANUAL', sourceId: null, lines: sale(), actorId: admin, ...e }));
const reverse = (originalId: string, entryDate = '2026-11-28', memo?: string) =>
  h.db.transaction((tx) => reverseEntry(tx, { originalId, actorId: admin, entryDate, memo }));
const linesOf = (entryId: string) => h.db.select().from(glJournalLines).where(eq(glJournalLines.entryId, entryId)).orderBy(glJournalLines.lineNo);


async function addAccount(a: { code: string; denomination: 'MONEY' | 'METAL' | 'DUAL'; isActive?: boolean }): Promise<string> {
  const id = newId();
  await h.db.insert(glAccounts).values({ id, code: a.code, name: a.code, type: 'ASSET', denomination: a.denomination, normalBalance: 'DEBIT', isActive: a.isActive ?? true });
  return id;
}

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminId(h.db);
  ({ CASH: cash, SALES_REVENUE: rev, METAL_INVENTORY: inv, METAL_COGS: cogs } = await systemAccountIds(h.db, ['CASH', 'SALES_REVENUE', 'METAL_INVENTORY', 'METAL_COGS']));
  nov = await openPeriodRow(h.db, 2026, 11);
  await openPeriodRow(h.db, 2026, 12);
}, 30_000);
afterAll(async () => {
  await h.close();
});

describe('postEntry', () => {
  it("post: entry and lines stored at column scale, JE-20261115-001, head advanced, one GL_ENTRY_POSTED {entry_no, source_type: 'MANUAL', source_id: null, line_count: 2, base_debit_total: '100.00'}", async () => {
    const posted = await postManual(h.db, admin, '2026-11-15', sale('100'));
    const [entry] = await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.id, posted.entry.id));
    expect(entry).toEqual(posted.entry);
    expect(entry).toMatchObject({
      entryNo: 'JE-20261115-001',
      entryDate: '2026-11-15',
      periodId: nov,
      memo: 'manual',
      sourceType: 'MANUAL',
      sourceId: null,
      reversesEntryId: null,
      actorUserId: admin,
      prevHash: GENESIS,
    });
    expect(entry!.entryHash).toMatch(/^[0-9a-f]{64}$/);
    const lines = await linesOf(entry!.id);
    expect(lines).toEqual(posted.lines);
    const base = { entryId: entry!.id, currency: 'USD', fxRate: '1.000000', metalDebitGrams: '0.000', metalCreditGrams: '0.000', karat: null, memo: '' };
    expect(lines).toEqual([
      { ...base, id: lines[0]!.id, lineNo: 0, accountId: cash, moneyDebit: '100.00', moneyCredit: '0.00', baseDebit: '100.00', baseCredit: '0.00' },
      { ...base, id: lines[1]!.id, lineNo: 1, accountId: rev, moneyDebit: '0.00', moneyCredit: '100.00', baseDebit: '0.00', baseCredit: '100.00' },
    ]);
    const [head] = await h.db.select().from(glJournalChainHead);
    expect(head).toMatchObject({ rowCount: 1, latestEntryHash: entry!.entryHash });
    const events = await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      refType: 'gl_journal_entry',
      refId: entry!.id,
      actorUserId: admin,
      payload: { entry_no: 'JE-20261115-001', source_type: 'MANUAL', source_id: null, line_count: 2, base_debit_total: '100.00' },
    });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', total_rows: 1, head_matches: true });
  });

  it('an entry of 4,700 lines posts in chunks (Postgres caps a statement at 65,535 parameters), line_no 0-4699 in order, chain intact', async () => {
    const lines: GlLineIn[] = [
      ...Array.from({ length: 2350 }, () => ({ accountId: cash, baseDebit: '0.01', moneyDebit: '0.01' })),
      ...Array.from({ length: 2350 }, () => ({ accountId: rev, baseCredit: '0.01', moneyCredit: '0.01' })),
    ];
    const posted = await postManual(h.db, admin, '2026-12-20', lines);
    const stored = await linesOf(posted.entry.id);
    expect(stored.map((l) => l.lineNo)).toEqual(Array.from({ length: 4700 }, (_, i) => i));
    expect(posted.lines.map((l) => l.lineNo)).toEqual(Array.from({ length: 4700 }, (_, i) => i));
    expect(stored.slice(0, 2350).every((l) => l.accountId === cash)).toBe(true);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  }, 60_000);

  it('an entry of exactly 1,000 lines (a whole chunk) posts without an empty second insert', async () => {
    const lines: GlLineIn[] = [
      ...Array.from({ length: 500 }, () => ({ accountId: cash, baseDebit: '0.01', moneyDebit: '0.01' })),
      ...Array.from({ length: 500 }, () => ({ accountId: rev, baseCredit: '0.01', moneyCredit: '0.01' })),
    ];
    const posted = await postManual(h.db, admin, '2026-12-21', lines);
    expect(posted.lines).toHaveLength(1000);
    expect((await linesOf(posted.entry.id)).map((l) => l.lineNo)).toEqual(Array.from({ length: 1000 }, (_, i) => i));
  }, 60_000);

  it('one all-distinct DUAL line: every column stored apart, chain intact, the reversal swaps each pair (R15)', async () => {
    const lines: GlLineIn[] = [
      { accountId: cogs, moneyDebit: '1.11', moneyCredit: '2.22', fxRate: '3.333333', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777', karat: 'K21', memo: 'one' },
      { accountId: inv, moneyDebit: '8.88', moneyCredit: '9.99', currency: 'LBP', fxRate: '89500', baseDebit: '5.55', baseCredit: '4.44', metalDebitGrams: '7.777', metalCreditGrams: '6.666', karat: 'K21' },
    ];
    const posted = await postManual(h.db, admin, '2026-11-14', lines);
    const stored = await linesOf(posted.entry.id);
    expect(stored).toMatchObject([
      { lineNo: 0, accountId: cogs, moneyDebit: '1.11', moneyCredit: '2.22', currency: 'USD', fxRate: '3.333333', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777', karat: 'K21', memo: 'one' },
      { lineNo: 1, accountId: inv, moneyDebit: '8.88', moneyCredit: '9.99', currency: 'LBP', fxRate: '89500.000000', baseDebit: '5.55', baseCredit: '4.44', metalDebitGrams: '7.777', metalCreditGrams: '6.666', karat: 'K21', memo: '' },
    ]);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).at(-1)!.payload).toMatchObject({ line_count: 2, base_debit_total: '9.99' });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });

    const reversal = await reverse(posted.entry.id, '2026-11-14');
    expect(await linesOf(reversal.entry.id)).toMatchObject([
      { lineNo: 0, accountId: cogs, moneyDebit: '2.22', moneyCredit: '1.11', currency: 'USD', fxRate: '3.333333', baseDebit: '5.55', baseCredit: '4.44', metalDebitGrams: '7.777', metalCreditGrams: '6.666', karat: 'K21', memo: 'reversal of one' },
      { lineNo: 1, accountId: inv, moneyDebit: '9.99', moneyCredit: '8.88', currency: 'LBP', fxRate: '89500.000000', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777', karat: 'K21', memo: 'reversal' },
    ]);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('entry numbers per day: 001, 002, then 001 on the next day', async () => {
    const a = await postManual(h.db, admin, '2026-11-16', sale());
    const b = await postManual(h.db, admin, '2026-11-16', sale());
    const c = await postManual(h.db, admin, '2026-11-17', sale());
    expect([a, b, c].map((p) => p.entry.entryNo)).toEqual(['JE-20261116-001', 'JE-20261116-002', 'JE-20261117-001']);
  });

  it('missing period → 422 text; CLOSED → 422 text; allowClosedPeriod posts', async () => {
    const before = await glState(h.db);
    await expect(post({ entryDate: '2026-07-01' })).rejects.toMatchObject({ status: 422, detail: 'No accounting period for 2026-07. Open it first.' });
    const aug = await openPeriodRow(h.db, 2026, 8, 'CLOSED');
    await expect(post({ entryDate: '2026-08-31' })).rejects.toMatchObject({ status: 422, detail: 'Accounting period 2026-08 is CLOSED.' });
    const after = await glState(h.db);
    expect(after).toEqual({ ...before, periods: after.periods });
    expect(after.periods.map((p) => p.id).sort()).toEqual([...before.periods.map((p) => p.id), aug].sort()); // only the month the refusal path opened
    const posted = await post({ entryDate: '2026-08-31', allowClosedPeriod: true });
    expect(posted.entry).toMatchObject({ periodId: aug, entryNo: 'JE-20260831-001' });
  });

  it("openPeriod creates the month OPEN; in a closed fiscal year it answers 409 'Fiscal year 2025 is closed.' and creates nothing", async () => {
    const posted = await post({ entryDate: '2026-03-10', openPeriod: true });
    const [march] = await h.db.select().from(glPeriods).where(and(eq(glPeriods.year, 2026), eq(glPeriods.periodNo, 3)));
    expect(march).toMatchObject({ status: 'OPEN', closedAt: null, closedByUserId: null });
    expect(posted.entry.periodId).toBe(march!.id);
    expect((await post({ entryDate: '2026-03-11', openPeriod: true })).entry.periodId).toBe(march!.id);

    // an existing CLOSED month stays closed: openPeriod only creates
    await openPeriodRow(h.db, 2026, 4, 'CLOSED');
    await expect(post({ entryDate: '2026-04-01', openPeriod: true })).rejects.toMatchObject({ status: 422, detail: 'Accounting period 2026-04 is CLOSED.' });

    await openPeriodRow(h.db, 2025, 12, 'CLOSED');
    await post({ entryDate: '2025-12-31', sourceType: 'YEAR_CLOSE', allowClosedPeriod: true });
    const before = await glState(h.db);
    await expect(post({ entryDate: '2025-06-10', openPeriod: true })).rejects.toMatchObject({ status: 409, detail: 'Fiscal year 2025 is closed.' });
    expect(await glState(h.db)).toEqual(before);
    expect(await h.db.select().from(glPeriods).where(and(eq(glPeriods.year, 2025), eq(glPeriods.periodNo, 6)))).toEqual([]);
    // the next year is not closed by that entry
    expect((await post({ entryDate: '2027-01-02', openPeriod: true })).entry.entryNo).toBe('JE-20270102-001');
  });

  it('unknown account → 422; inactive → 422 with its code', async () => {
    const ghost = newId();
    const off = await addAccount({ code: 'X-OFF', denomination: 'MONEY', isActive: false });
    const before = await glState(h.db);
    await expect(post({ entryDate: '2026-11-18', lines: [...sale(), { accountId: ghost, baseDebit: '1' }] })).rejects.toMatchObject({ status: 422, detail: `Unknown GL account ${ghost}` });
    await expect(post({ entryDate: '2026-11-18', lines: [{ accountId: off, baseDebit: '1' }, { accountId: ghost, baseCredit: '1' }] })).rejects.toMatchObject({
      status: 422,
      detail: 'GL account X-OFF is inactive',
    });
    // Python's precedence: the period before the accounts, the accounts before the balance
    await expect(post({ entryDate: '2026-06-01', lines: [{ accountId: ghost, baseDebit: '1' }] })).rejects.toMatchObject({ detail: 'No accounting period for 2026-06. Open it first.' });
    await expect(post({ entryDate: '2026-11-18', lines: [{ accountId: ghost, baseDebit: '1' }] })).rejects.toMatchObject({ detail: `Unknown GL account ${ghost}` });
    await expect(post({ entryDate: '2026-11-18', lines: [] })).rejects.toMatchObject({ status: 422, detail: 'at least one line is required' });
    expect(await glState(h.db)).toEqual(before);
  });

  it('denomination comes from the database, not the caller', async () => {
    const vault = await addAccount({ code: 'X-VAULT', denomination: 'METAL' });
    await expect(
      post({ entryDate: '2026-11-18', lines: [{ accountId: cash, baseDebit: '60', metalDebitGrams: '10', karat: 'K21' }, { accountId: inv, baseCredit: '60', metalCreditGrams: '10', karat: 'K21' }] }),
    ).rejects.toMatchObject({ status: 422, detail: `MONEY account ${cash} cannot carry a metal component` });
    await expect(
      post({ entryDate: '2026-11-18', lines: [{ accountId: vault, baseDebit: '5', metalDebitGrams: '1', karat: 'K24' }, { accountId: inv, baseCredit: '5', metalCreditGrams: '2', karat: 'K24' }] }),
    ).rejects.toMatchObject({
      status: 422,
      detail: 'metal dimension unbalanced for K24: debit grams 1.000 != credit grams 2.000; METAL account X-VAULT cannot carry a money component'.replace('X-VAULT', vault),
    });
    // a METAL account with grams only posts
    expect((await post({ entryDate: '2026-11-18', lines: [{ accountId: vault, metalDebitGrams: '1', karat: 'K24' }, { accountId: inv, metalCreditGrams: '1', karat: 'K24' }] })).lines).toHaveLength(2);
  });

  it('negative line from a caller → 422, nothing locked or written', async () => {
    const before = await glState(h.db);
    const holder = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    try {
      // a lock attempt would end in a lock timeout (55P03), not in the 422
      const attempt = (lines: GlLineIn[]) =>
        h.db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
          return postEntry(tx, { entryDate: '2026-11-19', memo: 'x', sourceType: 'MANUAL', sourceId: null, lines, actorId: admin });
        });
      await expect(attempt([{ accountId: cash, baseDebit: '-0.004' }, { accountId: rev }])).rejects.toMatchObject({
        status: 422,
        detail: 'Amounts cannot be negative (line 0: base_debit -0.004).',
      });
      await expect(attempt([...sale(), { accountId: inv, metalCreditGrams: '-5' }])).rejects.toMatchObject({
        status: 422,
        detail: 'Amounts cannot be negative (line 2: metal_credit_grams -5).',
      });
    } finally {
      await holder.release();
    }
    expect(await glState(h.db)).toEqual(before);
  });

  it('lock first, then the period check: a month closed while the posting waits refuses it (G4)', async () => {
    const holder = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1', (c) => c.query(`UPDATE gl_periods SET status = 'CLOSED' WHERE year = 2026 AND period_no = 11`).then(() => undefined));
    let pending: Promise<unknown> | undefined;
    try {
      pending = postManual(h.db, admin, '2026-11-26', sale()).catch((e: unknown) => e);
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
    } finally {
      await holder.release();
    }
    expect(await pending).toMatchObject({ status: 422, detail: 'Accounting period 2026-11 is CLOSED.' });
    await h.db.update(glPeriods).set({ status: 'OPEN' }).where(eq(glPeriods.id, nov));
  });
});

describe('reverseEntry', () => {
  it('swaps and nets the original to zero in money and grams', async () => {
    const original = await post({ entryDate: '2026-11-20', lines: dualSale(), memo: 'sale' });
    const reversal = await reverse(original.entry.id, '2026-11-20');
    expect(reversal.entry).toMatchObject({
      sourceType: 'REVERSAL',
      sourceId: original.entry.id,
      reversesEntryId: original.entry.id,
      memo: `Reversal of ${original.entry.entryNo}`,
      entryNo: 'JE-20261120-002',
      actorUserId: admin,
    });
    const net = await h.db
      .select({
        base: sql<string>`sum(${glJournalLines.baseDebit} - ${glJournalLines.baseCredit})::text`,
        money: sql<string>`sum(${glJournalLines.moneyDebit} - ${glJournalLines.moneyCredit})::text`,
        grams: sql<string>`sum(${glJournalLines.metalDebitGrams} - ${glJournalLines.metalCreditGrams})::text`,
      })
      .from(glJournalLines)
      .where(sql`${glJournalLines.entryId} IN (${original.entry.id}, ${reversal.entry.id})`)
      .groupBy(glJournalLines.accountId);
    expect(net).toHaveLength(4);
    for (const n of net) expect(n).toEqual({ base: '0.00', money: '0.00', grams: '0.000' });
    const other = await post({ entryDate: '2026-11-20' });
    expect((await reverse(other.entry.id, '2026-11-20', 'void sale')).entry.memo).toBe('void sale');
  });

  it("second reversal → 409 'Entry JE-… has already been reversed by JE-….'; nothing written", async () => {
    const original = await post({ entryDate: '2026-11-21' });
    const first = await reverse(original.entry.id, '2026-11-21');
    const before = await glState(h.db);
    await expect(reverse(original.entry.id, '2026-11-21')).rejects.toMatchObject({
      status: 409,
      detail: `Entry JE-20261121-001 has already been reversed by ${first.entry.entryNo}.`,
    });
    expect(first.entry.entryNo).toBe('JE-20261121-002');
    expect(await glState(h.db)).toEqual(before);
  });

  it('reversing a reversal → 409', async () => {
    const original = await post({ entryDate: '2026-11-22' });
    const reversal = await reverse(original.entry.id, '2026-11-22');
    await expect(reverse(reversal.entry.id)).rejects.toMatchObject({
      status: 409,
      detail: 'Entry JE-20261122-002 is a reversal and cannot itself be reversed. Post a correcting manual entry instead.',
    });
  });

  it('reversing YEAR_CLOSE → 409 naming its year', async () => {
    await openPeriodRow(h.db, 2024, 12, 'CLOSED');
    const close = await post({ entryDate: '2024-12-31', sourceType: 'YEAR_CLOSE', allowClosedPeriod: true });
    const before = await glState(h.db);
    await expect(reverse(close.entry.id)).rejects.toMatchObject({
      status: 409,
      detail:
        'Entry JE-20241231-001 is the closing entry of fiscal year 2024. A closed year cannot be reopened by reversing its closing entry; adjust with a correcting manual entry in the current period instead.',
    });
    expect(await glState(h.db)).toEqual(before);
  });

  it('passes openPeriod on: a missing month is created OPEN for the reversal', async () => {
    const original = await post({ entryDate: '2026-11-19' });
    const reverseOn = (openPeriod?: boolean) =>
      h.db.transaction((tx) => reverseEntry(tx, { originalId: original.entry.id, actorId: admin, entryDate: '2026-05-04', openPeriod }));
    await expect(reverseOn()).rejects.toMatchObject({ status: 422, detail: 'No accounting period for 2026-05. Open it first.' });
    const reversal = await reverseOn(true);
    const [may] = await h.db.select().from(glPeriods).where(and(eq(glPeriods.year, 2026), eq(glPeriods.periodNo, 5)));
    expect(may).toMatchObject({ status: 'OPEN' });
    expect(reversal.entry).toMatchObject({ periodId: may!.id, entryNo: 'JE-20260504-001', reversesEntryId: original.entry.id });
  });

  it('only a YEAR_CLOSE entry closes its year: a MANUAL entry dated 2022-12-31 reverses into a new 2022 month', async () => {
    await openPeriodRow(h.db, 2022, 12);
    const original = await post({ entryDate: '2022-12-31' });
    expect(await fiscalYearClosed(h.db, 2022)).toBe(false);
    const reversal = await h.db.transaction((tx) => reverseEntry(tx, { originalId: original.entry.id, actorId: admin, entryDate: '2022-11-30', openPeriod: true }));
    expect(reversal.entry).toMatchObject({ entryNo: 'JE-20221130-001', reversesEntryId: original.entry.id });
  });

  it('unknown → 404', async () => {
    await expect(reverse(newId())).rejects.toMatchObject({ status: 404, detail: 'Entry to reverse not found' });
  });

  it('a reversal may land in a later period', async () => {
    const sep = await openPeriodRow(h.db, 2026, 9);
    const oct = await openPeriodRow(h.db, 2026, 10);
    const original = await post({ entryDate: '2026-09-15' });
    await h.db.update(glPeriods).set({ status: 'CLOSED' }).where(eq(glPeriods.id, sep));
    const reversal = await reverse(original.entry.id, '2026-10-01');
    expect(original.entry.periodId).toBe(sep);
    expect(reversal.entry).toMatchObject({ periodId: oct, entryDate: '2026-10-01', entryNo: 'JE-20261001-001' });
  });

  it('lock first, then check: a reversal committed while the second waits gets the sequential 409 text (G4)', async () => {
    const original = await post({ entryDate: '2026-11-23' });
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const first = h.db.transaction(async (tx) => {
      await lockGlChain(tx);
      locked();
      await gate;
      return reverseEntry(tx, { originalId: original.entry.id, actorId: admin, entryDate: '2026-11-23' });
    });
    await held;
    const second = reverse(original.entry.id, '2026-11-23').catch((e: unknown) => e);
    try {
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
    } finally {
      open();
    }
    const won = await first;
    // check-then-lock would have passed its own check and met only postEntry's backstop ("This entry has already…")
    expect(await second).toMatchObject({ status: 409, detail: `Entry JE-20261123-001 has already been reversed by ${won.entry.entryNo}.` });
  });
});

describe('duplicates', () => {
  it('a second live ORDER entry for one source → 409; REVERSAL, OPENING, YEAR_CLOSE and MANUAL may repeat', async () => {
    const order = await post({ entryDate: '2026-11-24', sourceType: 'ORDER', sourceId: 'order-1' });
    const before = await glState(h.db);
    await expect(post({ entryDate: '2026-11-24', sourceType: 'ORDER', sourceId: 'order-1' })).rejects.toMatchObject({
      status: 409,
      detail: `A journal entry (${order.entry.entryNo}) has already been posted for this source.`,
    });
    expect(await glState(h.db)).toEqual(before);
    for (const sourceType of ['ORDER_REFUND', 'SUPPLIER_PURCHASE', 'SUPPLIER_PAYMENT', 'BUYBACK', 'MELT', 'ADJUSTMENT']) {
      await post({ entryDate: '2026-11-24', sourceType, sourceId: 'shared-id' });
      await expect(post({ entryDate: '2026-11-24', sourceType, sourceId: 'shared-id' }), sourceType).rejects.toMatchObject({ status: 409 });
    }

    await openPeriodRow(h.db, 2023, 12, 'CLOSED');
    const twice: Partial<EntryIn>[] = [
      { sourceType: 'MANUAL', sourceId: 'ref-1' },
      { sourceType: 'OPENING', sourceId: null },
      { sourceType: 'OPENING', sourceId: 'o-1' },
      { sourceType: 'REVERSAL', sourceId: order.entry.id },
      { sourceType: 'ORDER', sourceId: null },
      { sourceType: 'YEAR_CLOSE', sourceId: null, entryDate: '2023-12-31', allowClosedPeriod: true },
    ];
    for (const e of twice) {
      const a = await post({ entryDate: '2026-11-24', ...e });
      const b = await post({ entryDate: '2026-11-24', ...e });
      expect(b.entry.id, e.sourceType).not.toBe(a.entry.id);
    }
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it("refuseDuplicate backstop: a reversesEntryId already reversed → 409 'This entry has already been reversed by JE-….' (R20)", async () => {
    const original = await post({ entryDate: '2026-11-25' });
    const reversal = await reverse(original.entry.id, '2026-11-25');
    const before = await glState(h.db);
    await expect(post({ entryDate: '2026-11-25', sourceType: 'REVERSAL', sourceId: original.entry.id, reversesEntryId: original.entry.id })).rejects.toMatchObject({
      status: 409,
      detail: `This entry has already been reversed by ${reversal.entry.entryNo}.`,
    });
    expect(await glState(h.db)).toEqual(before);
    // Python's elif: with a reversesEntryId the live-source check is skipped
    const order = await post({ entryDate: '2026-11-25', sourceType: 'ORDER', sourceId: 'order-backstop' });
    const other = await post({ entryDate: '2026-11-25' });
    const r = await post({ entryDate: '2026-11-25', sourceType: 'ORDER', sourceId: 'order-backstop', reversesEntryId: other.entry.id });
    expect(r.entry).toMatchObject({ sourceId: order.entry.sourceId, reversesEntryId: other.entry.id });
  });
});

describe('systemAccountIds', () => {
  it('maps every key in one query; the first missing key in keys order → 422', async () => {
    expect(await systemAccountIds(h.db, ['CASH', 'AP'])).toEqual({ CASH: cash, AP: await systemAccountId(h.db, 'AP') });
    await expect(systemAccountIds(h.db, ['CASH', 'NOPE', 'ALSO_NOPE'])).rejects.toMatchObject({ status: 422, detail: 'GL system account NOPE not seeded' });
    expect(await systemAccountIds(h.db, [])).toEqual({});
  });

  it('an inactive system account is still returned (postEntry refuses it later)', async () => {
    const [bank] = await h.db.update(glAccounts).set({ isActive: false }).where(eq(glAccounts.systemKey, 'BANK')).returning();
    try {
      expect(await systemAccountIds(h.db, ['BANK'])).toEqual({ BANK: bank!.id });
      await expect(post({ entryDate: '2026-11-25', lines: [{ accountId: bank!.id, baseDebit: '1' }, { accountId: rev, baseCredit: '1' }] })).rejects.toMatchObject({
        status: 422,
        detail: `GL account ${bank!.code} is inactive`,
      });
    } finally {
      await h.db.update(glAccounts).set({ isActive: true }).where(eq(glAccounts.id, bank!.id));
    }
  });
});

describe('races', () => {
  it('20 postings at once on one day → JE-…-001…020 unique and consecutive, chain intact with 20 rows', async () => {
    const before = await verifyGlChain(h.db);
    const holder = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let all: Promise<{ entry: { entryNo: string } }[]> | undefined;
    try {
      all = Promise.all(Array.from({ length: 20 }, () => postManual(h.db, admin, '2026-11-27', sale('7'))));
      await waitForLockWaiters(h.url, 10, 'inventory_ledger_chain_head'); // the pool's 10 connections all wait on the head
    } finally {
      await holder.release();
    }
    const posted = await all!;
    const expected = Array.from({ length: 20 }, (_, i) => `JE-20261127-${String(i + 1).padStart(3, '0')}`);
    expect(posted.map((p) => p.entry.entryNo).sort()).toEqual(expected);
    const inChainOrder = await h.db.select({ no: glJournalEntries.entryNo }).from(glJournalEntries).where(eq(glJournalEntries.entryDate, '2026-11-27')).orderBy(glJournalEntries.occurredAt);
    expect(inChainOrder.map((r) => r.no)).toEqual(expected);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', total_rows: before.total_rows + 20, head_row_count: before.total_rows + 20, head_matches: true });
  });

  it('two reversals of one entry at once → one entry, one 409, one REVERSAL row, chain intact', async () => {
    const original = await post({ entryDate: '2026-11-28' });
    const holder = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let both: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      both = Promise.allSettled([reverse(original.entry.id), reverse(original.entry.id)]);
      await waitForLockWaiters(h.url, 2, 'inventory_ledger_chain_head');
    } finally {
      await holder.release();
    }
    const results = await both!;
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect([won.length, lost.length]).toEqual([1, 1]);
    const [row] = await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.reversesEntryId, original.entry.id));
    expect(lost[0]!.reason).toMatchObject({ status: 409, detail: `Entry JE-20261128-001 has already been reversed by ${row!.entryNo}.` });
    expect(await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.sourceId, original.entry.id))).toHaveLength(1);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('lock order: inventory head before GL head', async () => {
    const holder = await holdRowLock(h.url, 'gl_journal_chain_head', '1');
    const other = new pg.Client({ connectionString: h.url });
    await other.connect();
    let pending: Promise<unknown> | undefined;
    try {
      pending = postManual(h.db, admin, '2026-11-29', sale());
      await waitForLockWaiters(h.url, 1, 'gl_journal_chain_head');
      // the posting waits on the GL head, so it must already hold the inventory head
      await other.query('BEGIN');
      await expect(other.query('SELECT 1 FROM inventory_ledger_chain_head WHERE id = 1 FOR UPDATE NOWAIT')).rejects.toMatchObject({ code: '55P03' });
      await other.query('ROLLBACK');
    } finally {
      await other.end();
      await holder.release();
    }
    await expect(pending).resolves.toMatchObject({ entry: { entryNo: 'JE-20261129-001' } });
  });

  it('a posting, an inventory append and a staff PATCH at once complete without 40P01', async () => {
    const cashier = await addUser(h.db, { email: `gl-race-${newId()}@example.test`, password: 'Cashier-Pass-2026', name: 'Before' });
    const cookie = await adminCookie(h.app);
    const holder = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let posting: Promise<unknown> | undefined;
    let patch: Promise<{ statusCode: number }> | undefined;
    let append: Promise<unknown> | undefined;
    try {
      // the posting queues first, so it takes the head first; the PATCH meanwhile holds the user row NO KEY UPDATE,
      // which the posting's KEY SHARE (its actor FK) must not wait on
      posting = postManual(h.db, cashier.id, '2026-11-30', sale());
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      patch = h.app.inject({ method: 'PATCH', url: `/api/staff/${cashier.id}`, headers: { cookie }, payload: { name: 'After' } });
      await waitForLockWaiters(h.url, 2, 'inventory_ledger_chain_head');
      append = h.db.transaction((tx) => appendInventoryEvent(tx, { eventType: 'TEST_EVENT', actorUserId: cashier.id, refType: 'user', refId: cashier.id, payload: {} }));
      await waitForLockWaiters(h.url, 3, 'inventory_ledger_chain_head');
    } finally {
      await holder.release();
    }
    await expect(posting).resolves.toMatchObject({ entry: { actorUserId: cashier.id } });
    expect((await patch!).statusCode).toBe(200);
    await expect(append).resolves.toMatchObject({ id: expect.any(String) });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });
});
