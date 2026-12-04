import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { lockGlChain, reverseEntry, systemAccountIds, type PostedEntry } from '../../../src/core/gl.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { trialBalance } from '../../../src/core/gl-reports.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { postOpeningBalances } from '../../../src/core/opening-balances.js';
import type { Db, Tx } from '../../../src/db/client.js';
import { glEntrySequence, glJournalEntries, ounceTypes, supplierBalances, suppliers } from '../../../src/db/schema.js';
import { ledgerRows, type Harness } from '../../helpers/app.js';
import { addLot, addProduct, addUnitType } from '../../helpers/catalog.js';
import { accountingHarness, adminId, glState, hold, openPeriodRow, release, tbOracle, untilWaiting } from '../../helpers/gl.js';

const INV_HEAD = 'inventory_ledger_chain_head'; // lockGlChain's first lock: a second opening queues here

type Ctx = { h: Harness; db: Db; admin: string; probe: pg.Client; ids: Record<string, string> };
const opened: Ctx[] = [];
afterEach(async () => {
  for (const c of opened.splice(0)) {
    await c.probe.end();
    await c.h.close();
  }
});

/** A database of its own with 2026-06 OPEN: an opening posts once per database (G4). */
async function fresh(): Promise<Ctx> {
  const h = await accountingHarness();
  const probe = new pg.Client({ connectionString: h.url });
  await probe.connect();
  await openPeriodRow(h.db, 2026, 6);
  const ids = await systemAccountIds(h.db, ['METAL_INVENTORY', 'METAL_AP', 'AP', 'OPENING_BALANCE_EQUITY', 'CASH']);
  const c = { h, db: h.db, admin: await adminId(h.db), probe, ids };
  opened.push(c);
  return c;
}

async function addBalance(db: Db, unit: 'CASH' | 'GOLD', karat: string, balance: string, supplierId = newId()): Promise<string> {
  await db.insert(suppliers).values({ id: supplierId, name: `Supplier ${supplierId}` }).onConflictDoNothing();
  await db.insert(supplierBalances).values({ supplierId, unit, karat, balance });
  return supplierId;
}

const params = (c: Ctx, over: Partial<Parameters<typeof postOpeningBalances>[1]> = {}) => ({
  asOf: '2026-06-01',
  actorId: c.admin,
  cashLines: [{ systemKey: 'CASH', amount: '1500.00' }],
  goldRate24k: null,
  ...over,
});
const open = (c: Ctx, over: Partial<Parameters<typeof postOpeningBalances>[1]> = {}) => c.db.transaction((tx) => postOpeningBalances(tx, params(c, over)));
const reverse = (c: Ctx, originalId: string) => c.db.transaction((tx) => reverseEntry(tx, { originalId, actorId: c.admin, entryDate: '2026-06-02' }));

const openings = (db: Db) => db.select().from(glJournalEntries).where(eq(glJournalEntries.sourceType, 'OPENING')).orderBy(asc(glJournalEntries.occurredAt));

/** Python's test_opening_balances_balances_with_equity: a 100 g K21 lot costing 5000, AP 2000, metal AP 30 g K21, cash 1500. */
async function pythonFixture(c: Ctx): Promise<string> {
  const lot = await addLot(c.db, { karat: 'K21', weightGrams: '100.000', weightRemainingGrams: '100.000', costBasisUsd: '5000.00' });
  const supplier = await addBalance(c.db, 'CASH', '', '2000.000');
  await addBalance(c.db, 'GOLD', 'K21', '30.000', supplier);
  return lot.id;
}

describe('postOpeningBalances', () => {
  it('balances in both dimensions with the equity plug; header, lines, ledger row and actor pinned', async () => {
    const c = await fresh();
    const lotId = await pythonFixture(c);
    const posted = await open(c);

    expect(posted.entry).toMatchObject({ entryNo: 'JE-20260601-001', entryDate: '2026-06-01', memo: 'Opening balances', sourceType: 'OPENING', sourceId: null, reversesEntryId: null, actorUserId: c.admin });
    const cols = (l: PostedEntry['lines'][number]) => [l.lineNo, l.accountId, l.baseDebit, l.baseCredit, l.moneyDebit, l.moneyCredit, l.metalDebitGrams, l.metalCreditGrams, l.karat, l.memo];
    const { METAL_INVENTORY: inv, METAL_AP: mAp, AP: ap, OPENING_BALANCE_EQUITY: obe, CASH: cash } = c.ids;
    expect([...posted.lines].sort((a, b) => a.lineNo - b.lineNo).map(cols)).toEqual([
      [0, inv, '5000.00', '0.00', '0.00', '0.00', '100.000', '0.000', 'K21', `opening lot ${lotId}`],
      [1, ap, '0.00', '2000.00', '0.00', '2000.00', '0.000', '0.000', null, 'opening AP'],
      [2, mAp, '0.00', '0.00', '0.00', '0.00', '0.000', '30.000', 'K21', 'opening metal AP'],
      [3, cash, '1500.00', '0.00', '1500.00', '0.00', '0.000', '0.000', null, 'opening cash'],
      [4, obe, '0.00', '4500.00', '0.00', '4500.00', '0.000', '0.000', null, 'opening balance equity'],
      [5, obe, '0.00', '0.00', '0.00', '0.00', '0.000', '70.000', 'K21', 'opening metal equity'],
    ]);

    const tb = await trialBalance(c.db, '2026-06-01');
    expect(tb).toMatchObject({ balanced: true, metal_balanced: true, total_base_debit: '6500.00', total_base_credit: '6500.00' });
    expect(tb).toEqual(await tbOracle(c.db, '2026-06-01'));
    expect(tb.accounts.find((a) => a.account_id === obe)).toMatchObject({ net_base: '-4500.00', metal_by_karat: { K21: { debit_grams: '0.000', credit_grams: '70.000', net_grams: '-70.000' } } });

    const [event] = await ledgerRows(c.db, INVENTORY_EVENT.GL_ENTRY_POSTED);
    expect(event).toMatchObject({
      actorUserId: c.admin,
      refType: 'gl_journal_entry',
      refId: posted.entry.id,
      payload: { entry_no: 'JE-20260601-001', source_type: 'OPENING', source_id: null, line_count: 6, base_debit_total: '6500.00' },
    });
  });

  it('R2: supplier credits (−200.00 CASH, −5.000 g K21) post as debits; the trial balance balances in both dimensions', async () => {
    const c = await fresh();
    const supplier = await addBalance(c.db, 'CASH', '', '-200.000');
    await addBalance(c.db, 'GOLD', 'K21', '-5.000', supplier);
    const posted = await open(c, { cashLines: [] });
    const { METAL_AP: mAp, AP: ap, OPENING_BALANCE_EQUITY: obe } = c.ids;
    expect([...posted.lines].sort((a, b) => a.lineNo - b.lineNo).map((l) => [l.accountId, l.baseDebit, l.baseCredit, l.moneyDebit, l.moneyCredit, l.metalDebitGrams, l.metalCreditGrams, l.karat, l.memo])).toEqual([
      [ap, '200.00', '0.00', '200.00', '0.00', '0.000', '0.000', null, 'opening AP'],
      [mAp, '0.00', '0.00', '0.00', '0.00', '5.000', '0.000', 'K21', 'opening metal AP'],
      [obe, '0.00', '200.00', '0.00', '200.00', '0.000', '0.000', null, 'opening balance equity'],
      [obe, '0.00', '0.00', '0.00', '0.00', '0.000', '5.000', 'K21', 'opening metal equity'],
    ]);
    expect(await trialBalance(c.db, '2026-06-01')).toMatchObject({ balanced: true, metal_balanced: true, total_base_debit: '200.00', total_base_credit: '200.00' });
  });

  it('the chain verifies after an OPENING with DUAL lines', async () => {
    const c = await fresh();
    await pythonFixture(c);
    const before = await verifyGlChain(c.db);
    expect(before.status).toBe('empty');
    await open(c);
    expect(await verifyGlChain(c.db)).toMatchObject({ status: 'intact', total_rows: 1, head_matches: true });
  });

  it('reads only what is on hand, in a fixed order: lots by acquired_at then id, products/coins/ounces by code, balances by supplier, unit, karat', async () => {
    const c = await fresh();
    // left out: a depleted lot, a SOLD or INACTIVE product, products/coins/ounces with nothing on hand, a zero balance
    await addLot(c.db, { karat: 'K21', isDepleted: true, costBasisUsd: '999.00' });
    await addProduct(c.db, { code: 'X-SOLD', status: 'SOLD' });
    await addProduct(c.db, { code: 'X-GONE', status: 'INACTIVE' });
    await addProduct(c.db, { code: 'X-NONE', onHandQty: 0 });
    await addUnitType(c.db, 'COIN', { code: 'X-COIN', onHandQty: 0 });
    await addUnitType(c.db, 'OUNCE', { code: 'X-OUNCE', onHandQty: 0 });
    await addBalance(c.db, 'CASH', '', '0.000');
    // read, inserted out of order
    const late = await addLot(c.db, { id: 'lot-a', karat: 'K18', acquiredAt: '2026-05-02T00:00:00Z', costBasisUsd: '20.00' });
    const early = await addLot(c.db, { id: 'lot-b', karat: 'K18', acquiredAt: '2026-05-01T00:00:00Z', costBasisUsd: '10.00' });
    await addProduct(c.db, { code: 'P-B', status: 'RESERVED', costBasisUsd: '7.00' });
    await addProduct(c.db, { code: 'P-A', costBasisUsd: '5.00' });
    await addUnitType(c.db, 'OUNCE', { code: 'O-B', onHandQty: 1 });
    await addUnitType(c.db, 'OUNCE', { code: 'O-A', onHandQty: 1 });
    await addUnitType(c.db, 'COIN', { code: 'C-B', onHandQty: 2 });
    await addUnitType(c.db, 'COIN', { code: 'C-A', onHandQty: 1 });
    await addBalance(c.db, 'GOLD', 'K22', '2.000', 'sup-b');
    await addBalance(c.db, 'GOLD', 'K18', '1.000', 'sup-b');
    await addBalance(c.db, 'CASH', '', '3.000', 'sup-b');
    await addBalance(c.db, 'CASH', '', '4.000', 'sup-a');

    const posted = await open(c, { cashLines: [], goldRate24k: '1.00' });
    const memos = [...posted.lines].sort((a, b) => a.lineNo - b.lineNo).map((l) => l.memo);
    expect(memos).toEqual([
      `opening lot ${early.id}`,
      `opening lot ${late.id}`,
      'opening product P-A',
      'opening product P-B',
      'opening coin C-A',
      'opening coin C-B',
      'opening ounce O-A',
      'opening ounce O-B',
      'opening AP', // sup-a CASH 4
      'opening AP', // sup-b CASH 3
      'opening metal AP', // sup-b GOLD K18
      'opening metal AP', // sup-b GOLD K22
      'opening balance equity',
      'opening metal equity', // K18 first (seen on a lot): 20 + 2 − 1 g
      'opening metal equity', // K22: coins and ounces 40 − 2 g
    ]);
    const sorted = [...posted.lines].sort((a, b) => a.lineNo - b.lineNo);
    expect(sorted.slice(8, 12).map((l) => [l.baseCredit, l.metalCreditGrams, l.karat])).toEqual([
      ['4.00', '0.000', null],
      ['3.00', '0.000', null],
      ['0.00', '1.000', 'K18'],
      ['0.00', '2.000', 'K22'],
    ]);
  });

  it("coins on hand and no rate → 422 listing their codes (products, coins, then ounces; five, then '…'); nothing posted", async () => {
    const c = await fresh();
    await addProduct(c.db, { code: 'P-TRACKED', costBasisUsd: '10.00' });
    await addProduct(c.db, { code: 'P-A' });
    for (const code of ['C-1', 'C-2', 'C-3']) await addUnitType(c.db, 'COIN', { code, onHandQty: 1 });
    await addUnitType(c.db, 'OUNCE', { code: 'O-1', onHandQty: 1 });
    const last = await addUnitType(c.db, 'OUNCE', { code: 'O-2', onHandQty: 1 });
    const before = await glState(c.db);
    await expect(open(c)).rejects.toMatchObject({ status: 422, detail: 'Opening balances need gold_rate_24k to value stock without a tracked cost: P-A, C-1, C-2, C-3, O-1, ….' });
    expect(await glState(c.db)).toEqual(before);
    await c.db.update(ounceTypes).set({ onHandQty: 0 }).where(eq(ounceTypes.id, last.id));
    await expect(open(c)).rejects.toMatchObject({ status: 422, detail: 'Opening balances need gold_rate_24k to value stock without a tracked cost: P-A, C-1, C-2, C-3, O-1.' });
    expect(await glState(c.db)).toEqual(before);
  });
});

describe('posted once while it stands (G4)', () => {
  it('G4: a second opening → 409 naming the first entry_no; nothing written', async () => {
    const c = await fresh();
    await open(c);
    const before = await glState(c.db);
    await expect(open(c)).rejects.toMatchObject({ status: 409, detail: 'Opening balances have already been posted (JE-20260601-001).' });
    expect(await glState(c.db)).toEqual(before);
  });

  it('after reversing the opening, a new one posts (open point 5); a third names the live second one', async () => {
    const c = await fresh();
    const first = await open(c);
    await reverse(c, first.entry.id);
    const second = await open(c, { asOf: '2026-06-03', cashLines: [{ systemKey: 'CASH', amount: '1200.00' }] });
    expect(second.entry).toMatchObject({ entryNo: 'JE-20260603-001', sourceType: 'OPENING' });
    await expect(open(c)).rejects.toMatchObject({ status: 409, detail: 'Opening balances have already been posted (JE-20260603-001).' });
    expect((await openings(c.db)).map((e) => e.entryNo)).toEqual(['JE-20260601-001', 'JE-20260603-001']);
    expect(await verifyGlChain(c.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('race: two at once → one OPENING, one 409, chain intact', async () => {
    const c = await fresh();
    await pythonFixture(c);
    const holder = await hold(c.h.url, INV_HEAD);
    const both = Promise.allSettled([open(c), open(c)]);
    await untilWaiting(c.probe, INV_HEAD, 2); // both are queued on the lock before either checks
    await release(holder);
    const res = await both;
    expect(res.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = res.find((r) => r.status === 'rejected')!;
    expect(lost.reason).toMatchObject({ status: 409, detail: 'Opening balances have already been posted (JE-20260601-001).' });
    expect(await openings(c.db)).toHaveLength(1);
    expect(await ledgerRows(c.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).toHaveLength(1);
    expect(await c.db.select().from(glEntrySequence)).toEqual([{ dayKey: '20260601', lastSeq: 1 }]);
    expect(await verifyGlChain(c.db)).toMatchObject({ status: 'intact', total_rows: 1, head_matches: true });
  });

  it('lock, then check (R21): an OPENING posted while the request waits on the lock → 409 naming it', async () => {
    const c = await fresh();
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const holder = c.db.transaction(async (tx: Tx) => {
      await lockGlChain(tx);
      locked();
      await gate;
      return postOpeningBalances(tx, params(c, { asOf: '2026-06-05' }));
    });
    await held;
    const waiting = open(c).then(
      () => 'posted',
      (e: unknown) => e,
    );
    await untilWaiting(c.probe, INV_HEAD, 1);
    go();
    expect((await holder).entry.entryNo).toBe('JE-20260605-001');
    // a check before the lock would have seen no OPENING and posted a second one
    expect(await waiting).toMatchObject({ status: 409, detail: 'Opening balances have already been posted (JE-20260605-001).' });
    expect(await openings(c.db)).toHaveLength(1);
  });
});
