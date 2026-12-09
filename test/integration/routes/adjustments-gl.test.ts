import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { postAdjustment } from '../../../src/core/gl-postings.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { glAccounts, glEntrySequence, glJournalEntries, glJournalLines, glPeriods, goldLots, manualAdjustments, settings } from '../../../src/db/schema.js';
import { adminCookie, ledgerRows, race, type Harness } from '../../helpers/app.js';
import { addLot, addProduct, addUnitType } from '../../helpers/catalog.js';
import { accountingHarness, adminId, openPeriodRow, tbOracle } from '../../helpers/gl.js';

// a pass-through spy: the real posting runs, and the test sees the document it was given
vi.mock('../../../src/core/gl-postings.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../../src/core/gl-postings.js')>();
  return { ...m, postAdjustment: vi.fn(m.postAdjustment) };
});

let h: Harness;
let cookie: string;
let admin: string;

beforeAll(async () => {
  h = await accountingHarness();
  cookie = await adminCookie(h.app);
  admin = await adminId(h.db);
}, 30_000);
afterAll(() => h.close());
beforeEach(async () => {
  vi.mocked(postAdjustment).mockClear();
  await flag(true);
});

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
const adjust = (target_type: string, target_id: string, delta: string) =>
  h.app.inject({ method: 'POST', url: '/api/adjustments', headers: { cookie }, payload: { target_type, target_id, delta, reason: 'LOSS', notes: 'n' } });
const lotLoss = (id: string, delta: string) => adjust('LOT', id, delta);
const lotOf = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
const entriesOf = (sourceId: string) =>
  h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'ADJUSTMENT'), eq(glJournalEntries.sourceId, sourceId)));
const adjustmentEntries = async () => (await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.sourceType, 'ADJUSTMENT'))).length;

/** Everything a refused or skipped posting must leave alone. */
async function books() {
  return {
    adjustments: (await h.db.select().from(manualAdjustments)).length,
    ledger: (await ledgerRows(h.db)).length,
    entries: (await h.db.select().from(glJournalEntries)).length,
    lines: (await h.db.select().from(glJournalLines)).length,
    // a burned entry number would raise this
    seq: (await h.db.select({ s: sql<string>`coalesce(sum(${glEntrySequence.lastSeq}), 0)::text` }).from(glEntrySequence))[0]!.s,
  };
}

/** A lot's stored lines in Python's dump order, every column (Python's `post_adjustment`, run once in the venv). */
async function storedLines(entryId: string) {
  const rs = await h.db
    .select({ l: glJournalLines, key: glAccounts.systemKey })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .where(eq(glJournalLines.entryId, entryId))
    .orderBy(glJournalLines.lineNo);
  return rs.map(({ l, key }) => [key, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.metalDebitGrams, l.metalCreditGrams, l.karat, l.memo]);
}

/** The expense line's cost for a loss of `lost` g from a lot of `weight` g costing `cost`. */
async function costOf(weight: string, cost: string, lost: string): Promise<string | undefined> {
  const l = await addLot(h.db, { karat: 'K21', weightGrams: weight, weightRemainingGrams: weight, costBasisUsd: cost });
  const res = await lotLoss(l.id, `-${lost}`);
  expect(res.statusCode).toBe(201);
  const [e] = await entriesOf(res.json().id);
  return (await storedLines(e!.id))[0]![5] as string;
}

describe('a lot loss posts', () => {
  it("−2.000 on a 100.000 g K21 lot costing 5000.00 → one ADJUSTMENT entry, memo 'Inventory adjustment', lines equal Python's, all columns", async () => {
    const l = await addLot(h.db, { karat: 'K21', weightGrams: '100.000', weightRemainingGrams: '100.000', costBasisUsd: '5000.00' });
    const res = await lotLoss(l.id, '-2');
    expect(res.statusCode).toBe(201);
    const adjId = res.json().id as string;
    const entries = await entriesOf(adjId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceType: 'ADJUSTMENT', sourceId: adjId, memo: 'Inventory adjustment', actorUserId: admin });
    // [system_key, money D, money C, currency, fx, base D, base C, metal D, metal C, karat, memo]
    expect(await storedLines(entries[0]!.id)).toEqual([
      ['ADJUSTMENT_EXPENSE', '100.00', '0.00', 'USD', '1.000000', '100.00', '0.00', '0.000', '0.000', null, 'inventory loss'],
      ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '0.00', '100.00', '0.000', '2.000', 'K21', 'metal written off'],
      ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '2.000', '0.000', 'K21', 'metal loss (clearing)'],
    ]);
    expect((await lotOf(l.id)).weightRemainingGrams).toBe('98.000');
  });

  it('postAdjustment gets the stored row’s occurred_at, the lot’s karat, the lost grams and the cost; the entry is dated beirutDate of it', async () => {
    const l = await addLot(h.db, { karat: 'K21', weightGrams: '100.000', weightRemainingGrams: '100.000', costBasisUsd: '5000.00' });
    const res = await lotLoss(l.id, '-2');
    const adjId = res.json().id as string;
    const [adj] = await h.db.select().from(manualAdjustments).where(eq(manualAdjustments.id, adjId));
    expect(vi.mocked(postAdjustment)).toHaveBeenCalledTimes(1);
    const [, doc, actor] = vi.mocked(postAdjustment).mock.calls[0]!;
    expect(doc).toEqual({ id: adjId, occurredAt: adj!.occurredAt, karat: 'K21', grams: '2.000', costUsd: '100.00' });
    expect(actor).toBe(admin);
    // the 22:00-24:00 UTC boundary itself is Phase 6's fixed-instant autoPost test (gl-postings.test.ts, G9)
    const [e] = await entriesOf(adjId);
    expect(e!.entryDate).toBe(beirutDate(adj!.occurredAt!));
  });

  it('ledger rows MANUAL_ADJUSTMENT then GL_ENTRY_POSTED; both chains verify', async () => {
    const l = await addLot(h.db, { karat: 'K21', weightGrams: '10.000', weightRemainingGrams: '10.000', costBasisUsd: '100.00' });
    const res = await lotLoss(l.id, '-1');
    const [e] = await entriesOf(res.json().id);
    const manual = (await ledgerRows(h.db, INVENTORY_EVENT.MANUAL_ADJUSTMENT)).find((r) => r.refId === l.id)!;
    const posted = (await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).find((r) => r.refId === e!.id)!;
    expect(posted).toMatchObject({ refType: 'gl_journal_entry', actorUserId: admin });
    expect(posted.occurredAt! > manual.occurredAt!).toBe(true);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    const tb = await tbOracle(h.db, '2999-12-31');
    expect(tb.balanced && tb.metal_balanced).toBe(true);
  });

  it('cost is half-even: 3 g at 10.00, −1 → 3.33; 2 g at 0.05 → 0.02 (0.025, tie to even); 2 g at 0.07 → 0.04 (0.035, tie to even digit 4)', async () => {
    expect(await costOf('3.000', '10.00', '1')).toBe('3.33');
    expect(await costOf('2.000', '0.05', '1')).toBe('0.02');
    expect(await costOf('2.000', '0.07', '1')).toBe('0.04');
  });

  it('a lot gained past its original weight posts a later loss at cost_basis × lost / weight_grams (Python’s rule, more than the basis)', async () => {
    const l = await addLot(h.db, { karat: 'K21', weightGrams: '10.000', weightRemainingGrams: '10.000', costBasisUsd: '100.00' });
    expect((await adjust('LOT', l.id, '5')).statusCode).toBe(201);
    expect((await lotOf(l.id)).weightRemainingGrams).toBe('15.000');
    const res = await lotLoss(l.id, '-15');
    const [e] = await entriesOf(res.json().id);
    expect((await storedLines(e!.id))[0]![5]).toBe('150.00');
    expect((await lotOf(l.id)).isDepleted).toBe(true);
  });
});

describe('no entry (owner decision 6a)', () => {
  it('a lot gain, and coin, bar and product adjustments, post nothing; the stock still moves', async () => {
    const lot = await addLot(h.db, { karat: 'K21', costBasisUsd: '100.00' });
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 5 });
    const bar = await addUnitType(h.db, 'OUNCE', { onHandQty: 5 });
    const product = await addProduct(h.db, { onHandQty: 5, status: 'AVAILABLE' });
    const before = await books();
    for (const [t, id, d] of [['LOT', lot.id, '1'], ['COIN_STOCK', coin.id, '-1'], ['OUNCE_STOCK', bar.id, '-1'], ['PRODUCT', product.id, '-1']] as const) {
      expect((await adjust(t, id, d)).statusCode).toBe(201);
    }
    const after = await books();
    expect(after.adjustments).toBe(before.adjustments + 4);
    expect(after.entries).toBe(before.entries);
    expect(after.lines).toBe(before.lines);
    expect(vi.mocked(postAdjustment)).not.toHaveBeenCalled();
    expect((await lotOf(lot.id)).weightRemainingGrams).toBe('11.000');
  });

  it('flag off: a lot loss succeeds and posts nothing', async () => {
    await flag(false);
    const l = await addLot(h.db, { karat: 'K21', costBasisUsd: '100.00' });
    const before = await books();
    expect((await lotLoss(l.id, '-1')).statusCode).toBe(201);
    const after = await books();
    expect(after).toEqual({ ...before, adjustments: before.adjustments + 1, ledger: before.ledger + 1 });
    expect((await lotOf(l.id)).weightRemainingGrams).toBe('9.000');
  });

  it('a lot with a zero original weight posts a loss at cost 0.00', async () => {
    const l = await addLot(h.db, { karat: 'K21', weightGrams: '0.000', weightRemainingGrams: '5.000', costBasisUsd: '100.00' });
    const res = await lotLoss(l.id, '-1');
    expect(res.statusCode).toBe(201);
    const [e] = await entriesOf(res.json().id);
    expect((await storedLines(e!.id))[0]![5]).toBe('0.00');
  });
});

describe('a refused posting rolls the whole adjustment back', () => {
  async function untouched(l: { id: string }, remaining: string, run: () => Promise<{ statusCode: number; json(): unknown }>) {
    const before = await books();
    const res = await run();
    expect(await books()).toEqual(before);
    expect((await lotOf(l.id)).weightRemainingGrams).toBe(remaining);
    expect((await lotOf(l.id)).isDepleted).toBe(false);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    return res;
  }

  it("the Beirut month's period is CLOSED → 422 'Accounting period … is CLOSED.'; no adjustment, no ledger row, no entry, the lot unchanged", async () => {
    const l = await addLot(h.db, { karat: 'K21', costBasisUsd: '100.00' });
    const [{ now }] = (await h.db.execute<{ now: string }>(sql`SELECT now()::text AS now`)).rows as [{ now: string }];
    const day = beirutDate(now);
    const [year, month] = [Number(day.slice(0, 4)), Number(day.slice(5, 7))];
    const existing = await h.db.select().from(glPeriods).where(and(eq(glPeriods.year, year), eq(glPeriods.periodNo, month)));
    const periodId = existing[0]?.id ?? (await openPeriodRow(h.db, year, month));
    await h.db.update(glPeriods).set({ status: 'CLOSED' }).where(eq(glPeriods.id, periodId));
    try {
      const res = await untouched(l, '10.000', () => lotLoss(l.id, '-1'));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail: `Accounting period ${year}-${String(month).padStart(2, '0')} is CLOSED.` });
    } finally {
      await h.db.update(glPeriods).set({ status: 'OPEN' }).where(eq(glPeriods.id, periodId));
    }
  });

  it("a missing ADJUSTMENT_EXPENSE account → 422 'GL system account ADJUSTMENT_EXPENSE not seeded', nothing written", async () => {
    const l = await addLot(h.db, { karat: 'K21', costBasisUsd: '100.00' });
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.systemKey, 'ADJUSTMENT_EXPENSE'));
    try {
      const res = await untouched(l, '10.000', () => lotLoss(l.id, '-1'));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail: 'GL system account ADJUSTMENT_EXPENSE not seeded' });
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'ADJUSTMENT_EXPENSE' }).where(eq(glAccounts.code, '655300'));
    }
  });
});

describe('races: the second request waits on the lot and sees the first', () => {
  it('two −8.000 on a 10.000 g lot → one 201 and one 422; exactly one entry; both chains verify; the books balance', async () => {
    const l = await addLot(h.db, { karat: 'K21', weightGrams: '10.000', weightRemainingGrams: '10.000', costBasisUsd: '100.00' });
    const res = await race(h, 'gold_lots', l.id, () => [lotLoss(l.id, '-8'), lotLoss(l.id, '-8')]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    const winner = res.find((r) => r.statusCode === 201)!.json() as { id: string };
    expect(await entriesOf(winner.id)).toHaveLength(1);
    expect((await lotOf(l.id)).weightRemainingGrams).toBe('2.000');
    const mine = await h.db.select().from(manualAdjustments).where(eq(manualAdjustments.targetId, l.id));
    expect(mine).toHaveLength(1);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('two losses on two lots queue on the inventory head, then the GL head: two entries, two numbers, both chains verify', async () => {
    const [a, b] = [await addLot(h.db, { karat: 'K21', costBasisUsd: '100.00' }), await addLot(h.db, { karat: 'K18', costBasisUsd: '50.00' })];
    const before = await adjustmentEntries();
    const res = await race(h, 'inventory_ledger_chain_head', '1', () => [lotLoss(a.id, '-1'), lotLoss(b.id, '-1')]);
    expect(res.map((r) => r.statusCode)).toEqual([201, 201]);
    expect(await adjustmentEntries()).toBe(before + 2);
    const nos = (await Promise.all(res.map((r) => entriesOf((r.json() as { id: string }).id)))).flat().map((e) => e.entryNo);
    expect(new Set(nos).size).toBe(2);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });
});
