import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { beirutMonth } from '../../../src/core/auto-post.js';
import { beirutDate } from '../../../src/core/daterange.js';
import { epochMicros, isoformat } from '../../../src/core/datetime-out.js';
import { reverseEntry } from '../../../src/core/gl.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { postBuyback, postMelt } from '../../../src/core/gl-postings.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { newId } from '../../../src/core/ids.js';
import {
  coinTypes, glAccounts, glJournalEntries, glJournalLines, glPeriods, goldLots, goldRateHistory, goldRateOverrides, inventoryLedger,
  inventoryLedgerChainHead, products, settings, walkinBuybacks,
} from '../../../src/db/schema.js';
import { adminCookie, ledgerRows, queued, seedRate, type Harness } from '../../helpers/app.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { addBuyback } from '../../helpers/stock.js';
import { accountingHarness, adminId, glState, systemAccountId, tbOracle } from '../../helpers/gl.js';

// pass-through spies: the real code runs, and the test sees the document (or the instant) it was given
vi.mock('../../../src/core/gl-postings.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../../src/core/gl-postings.js')>();
  return { ...m, postBuyback: vi.fn(m.postBuyback), postMelt: vi.fn(m.postMelt) };
});
vi.mock('../../../src/core/gl.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../../src/core/gl.js')>();
  return { ...m, reverseEntry: vi.fn(m.reverseEntry) };
});
vi.mock('../../../src/core/daterange.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../../src/core/daterange.js')>();
  return { ...m, beirutDate: vi.fn(m.beirutDate) };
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
  vi.clearAllMocks();
  await flag(true);
  await h.db.delete(goldRateOverrides);
  await h.db.delete(goldRateHistory);
  await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
  h.app.goldRates.invalidate();
});

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
const SELLER = { seller_name: 'Walk-in Seller', seller_phone: '+96170000000' };
const buy = (body: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/api/buybacks', headers: { cookie }, payload: { ...SELLER, ...body } });
const buybackRow = async (id: string) => (await h.db.select().from(walkinBuybacks).where(eq(walkinBuybacks.id, id)))[0]!;
const entriesOf = (sourceId: string) =>
  h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'BUYBACK'), eq(glJournalEntries.sourceId, sourceId)));
const meltEntries = (sourceId: string) =>
  h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'MELT'), eq(glJournalEntries.sourceId, sourceId)));
const reversalsOf = (entryId: string) => h.db.select().from(glJournalEntries).where(eq(glJournalEntries.reversesEntryId, entryId));
const melt = (body: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/api/melts', headers: { cookie }, payload: body });
/** Five K21 4.800 g chains costing 120.00 each, unless overridden. */
const chains = (over: Partial<typeof products.$inferInsert> = {}) =>
  addProduct(h.db, { karat: 'K21', weightGrams: '4.800', costBasisUsd: '120.00', onHandQty: 5, ...over });
/**
 * Ruling 5: the inventory head's last stamp set 2 s ahead, so the next ledger row is stamped after it (chain-append's
 * greatest(clock, last + 1 ms)). Its instant then cannot share a millisecond with the app's clock, and a `new Date()` fails.
 */
const stampAhead = () => h.db.update(inventoryLedgerChainHead).set({ updatedAt: sql`clock_timestamp() + interval '2 seconds'` }).where(eq(inventoryLedgerChainHead.id, 1));
const ledgerRowOf = async (eventType: string, refId: string) =>
  (await h.db.select().from(inventoryLedger).where(and(eq(inventoryLedger.eventType, eventType), eq(inventoryLedger.refId, refId))))[0]!;

type Row = [string | null, string, string, string, string, string, string, string, string, string | null, string];
/** An entry's stored lines in line order, every column, each account by system_key (the shape tools/ref/gl_oracle.py dumps). */
async function storedLines(entryId: string): Promise<Row[]> {
  const rs = await h.db
    .select({ l: glJournalLines, key: glAccounts.systemKey })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .where(eq(glJournalLines.entryId, entryId))
    .orderBy(glJournalLines.lineNo);
  return rs.map(({ l, key }) => [key, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.metalDebitGrams, l.metalCreditGrams, l.karat, l.memo]);
}

/**
 * Python's post_buyback lines for (karat, grams, price): tools/ref/gl_oracle.py run once in the jewelry_backend venv
 * (in-memory SQLite, app.config blocked) on K21 10.000 855.00, K22 16.000 1435.20 and K22 4.500 320.00.
 * [system_key, money D, money C, currency, fx, base D, base C, metal D, metal C, karat, memo]
 */
const PY: Record<string, Row[]> = {
  'K21 10.000 855.00': [
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '855.00', '0.00', '10.000', '0.000', 'K21', 'buyback in'],
    ['CASH', '0.00', '855.00', 'USD', '1.000000', '0.00', '855.00', '0.000', '0.000', null, 'buyback cash out'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '10.000', 'K21', 'metal acquired (clearing)'],
  ],
  'K22 16.000 1435.20': [
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '1435.20', '0.00', '16.000', '0.000', 'K22', 'buyback in'],
    ['CASH', '0.00', '1435.20', 'USD', '1.000000', '0.00', '1435.20', '0.000', '0.000', null, 'buyback cash out'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '16.000', 'K22', 'metal acquired (clearing)'],
  ],
  'K22 4.500 320.00': [
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '320.00', '0.00', '4.500', '0.000', 'K22', 'buyback in'],
    ['CASH', '0.00', '320.00', 'USD', '1.000000', '0.00', '320.00', '0.000', '0.000', null, 'buyback cash out'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '4.500', 'K22', 'metal acquired (clearing)'],
  ],
};

/** Everything a refused buyback, melt, polish or undo must leave alone, the GL included. */
async function books() {
  const count = async (t: typeof walkinBuybacks | typeof goldLots | typeof products) => (await h.db.select({ n: sql<number>`count(*)::int` }).from(t))[0]!.n;
  return { ...(await glState(h.db)), buybacks: await count(walkinBuybacks), lots: await count(goldLots), products: await count(products) };
}

/** Runs `fn` with this minute's Beirut month and the next minute's CLOSED (a month change mid-request still lands in a closed one), then reopens them. `fn` gets the 422 texts either month gives. */
async function whileMonthClosed(fn: (labels: string[]) => Promise<void>): Promise<void> {
  const months = [beirutMonth(new Date()), beirutMonth(new Date(Date.now() + 60_000))];
  const setStatus = (status: 'OPEN' | 'CLOSED') =>
    Promise.all(
      months.map(({ year, month }) =>
        h.db.insert(glPeriods).values({ id: newId(), year, periodNo: month, status }).onConflictDoUpdate({ target: [glPeriods.year, glPeriods.periodNo], set: { status } }),
      ),
    );
  await setStatus('CLOSED');
  try {
    await fn(months.map(({ year, month }) => `Accounting period ${year}-${String(month).padStart(2, '0')} is CLOSED.`));
  } finally {
    await setStatus('OPEN');
  }
}

describe("buybacks post through Phase 6's postBuyback (Python's post_buyback)", () => {
  it("pure gold K21 10.000 g by formula → one BUYBACK entry 'Walk-in buyback' for the buyback, lines equal Python's (every column); postBuyback got the stored row", async () => {
    const res = await buy({ kind: 'PURE_GOLD', karat: 'K21', weight_grams: '10' });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const row = await buybackRow(id);
    const entries = await entriesOf(id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceType: 'BUYBACK', sourceId: id, memo: 'Walk-in buyback', actorUserId: admin });
    expect(await storedLines(entries[0]!.id)).toEqual(PY['K21 10.000 855.00']);
    expect(vi.mocked(postBuyback)).toHaveBeenCalledTimes(1);
    const [, doc, actor] = vi.mocked(postBuyback).mock.calls[0]!;
    expect(doc).toEqual({ id, occurredAt: row.occurredAt, karat: 'K21', weightGrams: '10.000', buyPriceUsd: '855.00' });
    expect(actor).toBe(admin);
    // the 22:00-24:00 UTC boundary itself is Phase 6's fixed-instant autoPost test (gl-postings.test.ts, G9)
    expect(entries[0]!.entryDate).toBe(beirutDate(row.occurredAt!));
  });

  it.each(['COIN', 'OUNCE'] as const)("2 × %s (K22 8.000 g) → the row's totals 1435.20 and 16.000 K22, not × quantity again; lines equal Python's", async (kind) => {
    const t = await addUnitType(h.db, kind);
    const res = await buy({ kind, [kind === 'COIN' ? 'coin_type_id' : 'ounce_type_id']: t.id, quantity: 2 });
    expect(res.json()).toMatchObject({ buy_price_usd: '1435.20', weight_grams: '16.000' });
    const [e] = await entriesOf(res.json().id);
    expect(await storedLines(e!.id)).toEqual(PY['K22 16.000 1435.20']);
  });

  it('a used piece posts too (K22 4.500 g at 320.00), as Python', async () => {
    const res = await buy({ kind: 'USED_PRODUCT', karat: 'K22', weight_grams: '4.5', manual_price: '320' });
    const [e] = await entriesOf(res.json().id);
    expect(await storedLines(e!.id)).toEqual(PY['K22 4.500 320.00']);
  });

  it('ledger rows: the buyback, the stale-rate ack, then GL_ENTRY_POSTED, each chained to the one before; both chains verify; the books balance', async () => {
    await h.db.delete(goldRateOverrides);
    const rateId = await seedRate(h.db, { rate24k: '100.00', ageMinutes: 180 });
    h.app.goldRates.invalidate();
    const at = (await h.db.select({ at: goldRateHistory.fetchedAt }).from(goldRateHistory).where(eq(goldRateHistory.id, rateId)))[0]!.at;
    const res = await buy({ kind: 'PURE_GOLD', karat: 'K21', weight_grams: '10', manual_price: '500', stale_rate_ack: { rate_fetched_at: isoformat(at) } });
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const [e] = await entriesOf(id);
    const own = (await ledgerRows(h.db)).filter((r) => r.refId === id || r.refId === e!.id);
    expect(own.map((r) => r.eventType)).toEqual([INVENTORY_EVENT.BUYBACK_PURE_GOLD, INVENTORY_EVENT.SALE_ON_STALE_RATE_ACK, INVENTORY_EVENT.GL_ENTRY_POSTED]);
    expect(own[1]!.prevHash).toBe(own[0]!.entryHash);
    expect(own[2]!.prevHash).toBe(own[1]!.entryHash);
    expect(own[2]).toMatchObject({ refType: 'gl_journal_entry', actorUserId: admin });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    const tb = await tbOracle(h.db, '2999-12-31');
    expect(tb.balanced && tb.metal_balanced).toBe(true);
  });

  it('auto-posting off → no entry; the buyback and the stock still land', async () => {
    await flag(false);
    const t = await addUnitType(h.db, 'COIN', { onHandQty: 1 });
    const res = await buy({ kind: 'COIN', coin_type_id: t.id, quantity: 2 });
    expect(res.statusCode).toBe(201);
    expect(await entriesOf(res.json().id)).toEqual([]);
    expect(vi.mocked(postBuyback)).toHaveBeenCalledTimes(1);
    await expect(vi.mocked(postBuyback).mock.results[0]!.value).resolves.toBeNull();
    expect((await h.db.select().from(coinTypes).where(eq(coinTypes.id, t.id)))[0]!.onHandQty).toBe(3);
  });

  it("the Beirut month's period CLOSED → 422 'Accounting period … is CLOSED.'; no buyback, coin unchanged, no ledger row, no entry number burned", async () => {
    const t = await addUnitType(h.db, 'COIN', { onHandQty: 4 });
    await whileMonthClosed(async (labels) => {
      const before = await books();
      const res = await buy({ kind: 'COIN', coin_type_id: t.id, quantity: 2 });
      expect(res.statusCode).toBe(422);
      expect(labels).toContain(res.json().detail);
      expect(await books()).toEqual(before);
      expect((await h.db.select().from(coinTypes).where(eq(coinTypes.id, t.id)))[0]!.onHandQty).toBe(4);
    });
  });

  it("an inactive CASH account → 422 'GL account … is inactive'; a pure-gold buyback leaves no buyback, lot, ledger row or entry number behind", async () => {
    const cash = await systemAccountId(h.db, 'CASH');
    const { code } = (await h.db.select({ code: glAccounts.code }).from(glAccounts).where(eq(glAccounts.id, cash)))[0]!;
    await h.db.update(glAccounts).set({ isActive: false }).where(eq(glAccounts.id, cash));
    try {
      const before = await books();
      const res = await buy({ kind: 'PURE_GOLD', karat: 'K21', weight_grams: '10' });
      expect([res.statusCode, res.json()]).toEqual([422, { detail: `GL account ${code} is inactive` }]);
      expect(await books()).toEqual(before);
    } finally {
      await h.db.update(glAccounts).set({ isActive: true }).where(eq(glAccounts.id, cash));
    }
  });
});

/**
 * Python's post_melt lines for the same documents: tools/ref/gl_oracle.py run once in the jewelry_backend venv (in-memory
 * SQLite, app.config blocked) on (from → to, cost) K21 9.600 → K21 9.400 240.00, K21 10.000 → K22 9.500 800.00 and
 * K21 4.800 → K21 4.500 120.00 (what Python's own route posts for one piece). K21 9.600 → K21 9.600 posted nothing.
 */
const PY_MELT: Record<string, Row[]> = {
  'K21 9.600 → K21 9.400 240.00': [
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '0.00', '240.00', '0.000', '9.600', 'K21', 'melt consume'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '9.600', '0.000', 'K21', 'melt clearing A'],
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '240.00', '0.00', '9.400', '0.000', 'K21', 'melt result'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '9.400', 'K21', 'melt clearing B'],
  ],
  'K21 10.000 → K22 9.500 800.00': [
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '0.00', '800.00', '0.000', '10.000', 'K21', 'melt consume'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '10.000', '0.000', 'K21', 'melt clearing A'],
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '800.00', '0.00', '9.500', '0.000', 'K22', 'melt result'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '9.500', 'K22', 'melt clearing B'],
  ],
  'K21 4.800 → K21 4.500 120.00': [
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '0.00', '120.00', '0.000', '4.800', 'K21', 'melt consume'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '4.800', '0.000', 'K21', 'melt clearing A'],
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '120.00', '0.00', '4.500', '0.000', 'K21', 'melt result'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '4.500', 'K21', 'melt clearing B'],
  ],
};

describe("melts post through Phase 6's postMelt (Python's post_melt), with I3's batch grams", () => {
  const meltRow = (refId: string) => ledgerRowOf(INVENTORY_EVENT.MELT, refId);

  it("melt 2 of a K21 4.800 g product costing 120.00, no override → no entry; postMelt got the batch (9.600 → 9.600, 240.00) dated by the MELT row", async () => {
    const p = await chains();
    await stampAhead();
    const res = await melt({ product_id: p.id, quantity: 2 });
    expect(res.statusCode).toBe(201);
    const lotId = res.json().id as string;
    expect(await meltEntries(lotId)).toEqual([]);
    expect(vi.mocked(postMelt)).toHaveBeenCalledTimes(1);
    const [, doc, actor] = vi.mocked(postMelt).mock.calls[0]!;
    const { occurredAt, ...rest } = doc;
    expect(rest).toEqual({ id: lotId, fromKarat: 'K21', fromGrams: '9.600', toKarat: 'K21', toGrams: '9.600', costUsd: '240.00' });
    expect(actor).toBe(admin);
    // the MELT row's instant, not LOT_CREATED's (a millisecond earlier) nor the lot's acquired_at (ruling 5)
    expect(epochMicros(occurredAt)).toBe(epochMicros((await meltRow(p.id)).occurredAt!));
  });

  it("with the batch weighed at 9.400 → one MELT entry 'Melt / refining' for the lot, lines equal Python's for 9.600 → 9.400 at 240.00; dated beirutDate(MELT row)", async () => {
    const p = await chains();
    const lotId = (await melt({ product_id: p.id, quantity: 2, override_weight_grams: '9.400' })).json().id as string;
    const entries = await meltEntries(lotId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceType: 'MELT', sourceId: lotId, memo: 'Melt / refining', actorUserId: admin });
    expect(await storedLines(entries[0]!.id)).toEqual(PY_MELT['K21 9.600 → K21 9.400 240.00']);
    expect(entries[0]!.entryDate).toBe(beirutDate((await meltRow(p.id)).occurredAt!));
  });

  it("one piece weighed at 4.500 → the lines Python's own route posts (4.800 → 4.500 at 120.00)", async () => {
    const p = await chains({ onHandQty: 1 });
    const lotId = (await melt({ product_id: p.id, override_weight_grams: '4.5' })).json().id as string;
    const [e] = await meltEntries(lotId);
    expect(await storedLines(e!.id)).toEqual(PY_MELT['K21 4.800 → K21 4.500 120.00']);
  });

  it("a used buyback K21 10.000 g bought at 800.00 → K22 9.500 → four lines equal Python's; postMelt got the buyback's karat and grams", async () => {
    const b = await addBuyback(h.db, { karat: 'K21', weightGrams: '10.000', buyPriceUsd: '800.00' });
    const lotId = (await melt({ walkin_buyback_id: b.id, override_karat: 'K22', override_weight_grams: '9.5' })).json().id as string;
    const [e] = await meltEntries(lotId);
    expect(await storedLines(e!.id)).toEqual(PY_MELT['K21 10.000 → K22 9.500 800.00']);
    expect(vi.mocked(postMelt).mock.calls[0]![1]).toMatchObject({ id: lotId, fromKarat: 'K21', fromGrams: '10.000', toKarat: 'K22', toGrams: '9.500', costUsd: '800.00' });
  });

  it('ledger rows: LOT_CREATED, MELT, then GL_ENTRY_POSTED, each chained to the one before; both chains verify; the books balance', async () => {
    const p = await chains();
    const lotId = (await melt({ product_id: p.id, quantity: 2, override_karat: 'K22' })).json().id as string;
    const [e] = await meltEntries(lotId);
    const own = (await ledgerRows(h.db)).filter((r) => [lotId, p.id, e!.id].includes(r.refId));
    expect(own.map((r) => r.eventType)).toEqual([INVENTORY_EVENT.LOT_CREATED, INVENTORY_EVENT.MELT, INVENTORY_EVENT.GL_ENTRY_POSTED]);
    expect(own[1]!.prevHash).toBe(own[0]!.entryHash);
    expect(own[2]!.prevHash).toBe(own[1]!.entryHash);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    const tb = await tbOracle(h.db, '2999-12-31');
    expect(tb.balanced && tb.metal_balanced).toBe(true);
  });

  it('auto-posting off → no entry; the lot and the product still change', async () => {
    await flag(false);
    const p = await chains();
    const lotId = (await melt({ product_id: p.id, override_weight_grams: '4.5' })).json().id as string;
    expect(await meltEntries(lotId)).toEqual([]);
    await expect(vi.mocked(postMelt).mock.results[0]!.value).resolves.toBeNull();
    expect((await h.db.select().from(products).where(eq(products.id, p.id)))[0]!.onHandQty).toBe(4);
  });

  it("the Beirut month's period CLOSED → 422 'Accounting period … is CLOSED.'; no lot, product and buyback unchanged, no ledger row, no entry number burned", async () => {
    const [p, b] = [await chains(), await addBuyback(h.db, { karat: 'K21', weightGrams: '10.000', buyPriceUsd: '800.00' })];
    const rows = async () => ({
      books: await books(),
      product: (await h.db.select().from(products).where(eq(products.id, p.id)))[0],
      buyback: (await h.db.select().from(walkinBuybacks).where(eq(walkinBuybacks.id, b.id)))[0],
    });
    await whileMonthClosed(async (labels) => {
      const before = await rows();
      for (const body of [{ product_id: p.id, quantity: 2, override_weight_grams: '9.4' }, { walkin_buyback_id: b.id, override_karat: 'K22' }]) {
        const res = await melt(body);
        expect(res.statusCode).toBe(422);
        expect(labels).toContain(res.json().detail);
      }
      expect(await rows()).toEqual(before);
    });
  });
});

/**
 * Python's post_melt lines for a polish's from → to (Python's polish posted nothing; owner 3a books it as a melt):
 * tools/ref/gl_oracle.py run once in the jewelry_backend venv (-I, in-memory SQLite, app.config blocked) on K21 10.000 →
 * K21 9.500 800.00 and K18 5.000 → K21 5.000 300.00. K21 10.000 → K21 10 posted nothing.
 */
const PY_POLISH: Record<string, Row[]> = {
  'K21 10.000 → K21 9.500 800.00': [
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '0.00', '800.00', '0.000', '10.000', 'K21', 'melt consume'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '10.000', '0.000', 'K21', 'melt clearing A'],
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '800.00', '0.00', '9.500', '0.000', 'K21', 'melt result'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '9.500', 'K21', 'melt clearing B'],
  ],
  'K18 5.000 → K21 5.000 300.00': [
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '0.00', '300.00', '0.000', '5.000', 'K18', 'melt consume'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '5.000', '0.000', 'K18', 'melt clearing A'],
    ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '300.00', '0.00', '5.000', '0.000', 'K21', 'melt result'],
    ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '5.000', 'K21', 'melt clearing B'],
  ],
};

describe('a polish that changes weight or karat posts like a melt (I8, owner 3a)', () => {
  const piece = (over: Partial<typeof walkinBuybacks.$inferInsert> = {}) =>
    addBuyback(h.db, { karat: 'K21', weightGrams: '10.000', buyPriceUsd: '800.00', ...over });
  const polish = (buybackId: string, over: Record<string, unknown> = {}) =>
    h.app.inject({
      method: 'POST', url: '/api/polish', headers: { cookie },
      payload: { walkin_buyback_id: buybackId, name_en: 'Polished ring', name_ar: '', category: 'Rings', margin_percent: '12.50', making_charge: '15.00', ...over },
    });
  const polished = async (buybackId: string, over: Record<string, unknown> = {}) => {
    const res = await polish(buybackId, over);
    expect(res.statusCode).toBe(201);
    return res.json().product.id as string;
  };

  it("K21 10.000 g bought at 800.00, polished to 9.500 → one MELT entry 'Melt / refining' for the product, lines equal Python's post_melt; postMelt got the POLISH row's instant", async () => {
    const b = await piece();
    await stampAhead();
    const productId = await polished(b.id, { override_weight_grams: '9.5' });
    const entries = await meltEntries(productId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceType: 'MELT', sourceId: productId, memo: 'Melt / refining', reversesEntryId: null, actorUserId: admin });
    expect(await storedLines(entries[0]!.id)).toEqual(PY_POLISH['K21 10.000 → K21 9.500 800.00']);
    expect(vi.mocked(postMelt)).toHaveBeenCalledTimes(1);
    const [, doc, actor] = vi.mocked(postMelt).mock.calls[0]!;
    const { occurredAt, ...rest } = doc;
    expect(rest).toEqual({ id: productId, fromKarat: 'K21', fromGrams: '10.000', toKarat: 'K21', toGrams: '9.500', costUsd: '800.00' });
    expect(actor).toBe(admin);
    // ruling 5: the exact instant of the POLISH row; the date itself is Phase 6's fixed-instant test
    const row = await ledgerRowOf(INVENTORY_EVENT.POLISH, b.id);
    expect(epochMicros(occurredAt)).toBe(epochMicros(row.occurredAt!));
    expect(entries[0]!.entryDate).toBe(beirutDate(row.occurredAt!));
  });

  it("K18 5.000 g polished as K21 at the same weight → an entry: 5.000 K18 out, 5.000 K21 in at 300.00 (Python's lines)", async () => {
    const b = await piece({ karat: 'K18', weightGrams: '5.000', buyPriceUsd: '300.00' });
    const productId = await polished(b.id, { override_karat: 'K21' });
    const [e] = await meltEntries(productId);
    expect(await storedLines(e!.id)).toEqual(PY_POLISH['K18 5.000 → K21 5.000 300.00']);
  });

  it.each([
    ['no override', {}],
    ["overrides equal to the piece's own (10 g, K21; compared as numbers)", { override_weight_grams: '10', override_karat: 'K21' }],
  ])('%s → no entry; postMelt got from = to', async (_, over) => {
    const b = await piece();
    const before = (await books()).entries;
    const productId = await polished(b.id, over);
    expect(await meltEntries(productId)).toEqual([]);
    expect((await books()).entries).toBe(before);
    expect(vi.mocked(postMelt).mock.calls[0]![1]).toMatchObject({ id: productId, fromKarat: 'K21', fromGrams: '10.000', toKarat: 'K21', toGrams: '10.000' });
    await expect(vi.mocked(postMelt).mock.results[0]!.value).resolves.toBeNull();
  });

  it('ledger rows: POLISH, then GL_ENTRY_POSTED, chained; both chains verify; smoke: the books balance per karat', async () => {
    const b = await piece();
    const productId = await polished(b.id, { override_weight_grams: '9.5', override_karat: 'K18' });
    const [e] = await meltEntries(productId);
    const own = (await ledgerRows(h.db)).filter((r) => [b.id, productId, e!.id].includes(r.refId));
    expect(own.map((r) => r.eventType)).toEqual([INVENTORY_EVENT.POLISH, INVENTORY_EVENT.GL_ENTRY_POSTED]);
    expect(own[1]).toMatchObject({ refType: 'gl_journal_entry', actorUserId: admin, prevHash: own[0]!.entryHash });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    // meltLines balances each karat by construction (ruling 16); the exact lines above are the pin
    const tb = await tbOracle(h.db, '2999-12-31');
    expect(tb.balanced && tb.metal_balanced).toBe(true);
  });

  it('auto-posting off → no entry; the product and the buyback link still land', async () => {
    await flag(false);
    const b = await piece();
    const productId = await polished(b.id, { override_weight_grams: '9.5' });
    expect(await meltEntries(productId)).toEqual([]);
    await expect(vi.mocked(postMelt).mock.results[0]!.value).resolves.toBeNull();
    expect((await buybackRow(b.id)).productId).toBe(productId);
  });

  it("the Beirut month's period CLOSED → 422 'Accounting period … is CLOSED.'; no product, the buyback unchanged, no ledger row, no entry number burned", async () => {
    const b = await piece();
    await whileMonthClosed(async (labels) => {
      const before = { books: await books(), buyback: await buybackRow(b.id) };
      const res = await polish(b.id, { override_weight_grams: '9.5' });
      expect(res.statusCode).toBe(422);
      expect(labels).toContain(res.json().detail);
      expect({ books: await books(), buyback: await buybackRow(b.id) }).toEqual(before);
    });
  });
});

describe("an undo takes the melt's entry back out of the books (owner 2a)", () => {
  const undo = (lotId: string) => h.app.inject({ method: 'POST', url: `/api/melts/${lotId}/undo`, headers: { cookie }, payload: { reason: 'melted by mistake' } });
  const undoneRow = (lotId: string) => ledgerRowOf(INVENTORY_EVENT.MELT_UNDONE, lotId);
  /** Melt 2 of 5 chains weighed at 9.400 g (auto-posting as set): the product, the lot and its MELT entry, if one was posted. */
  async function melted() {
    const p = await chains();
    const res = await melt({ product_id: p.id, quantity: 2, override_weight_grams: '9.400' });
    expect(res.statusCode).toBe(201);
    const lotId = res.json().id as string;
    return { p, lotId, entry: (await meltEntries(lotId))[0] };
  }
  const stock = async (productId: string, lotId: string) => ({
    books: await books(),
    product: (await h.db.select().from(products).where(eq(products.id, productId)))[0],
    lot: (await h.db.select().from(goldLots).where(eq(goldLots.id, lotId)))[0],
  });

  it("a melt that posted → 200; one REVERSAL entry of it, every line swapped (all columns); dated beirutDate(MELT_UNDONE row); reverseEntry got that date, from that exact instant", async () => {
    const { lotId, entry } = await melted();
    const original = (await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.id, entry!.id)))[0]!;
    const before = (await books()).entries;
    await stampAhead();
    vi.clearAllMocks();
    expect((await undo(lotId)).statusCode).toBe(200);
    // before the test's own beirutDate calls below
    const instants = vi.mocked(beirutDate).mock.calls.map(([at]) => epochMicros(at as string));
    const row = await undoneRow(lotId);
    const reversals = await reversalsOf(original.id);
    expect(reversals).toHaveLength(1);
    expect((await books()).entries).toBe(before + 1);
    expect(reversals[0]).toMatchObject({
      sourceType: 'REVERSAL', sourceId: original.id, reversesEntryId: original.id, memo: `Reversal of ${original.entryNo}`, actorUserId: admin,
      entryDate: beirutDate(row.occurredAt!),
    });
    expect(await storedLines(reversals[0]!.id)).toEqual([
      ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '240.00', '0.00', '9.600', '0.000', 'K21', 'reversal of melt consume'],
      ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '0.000', '9.600', 'K21', 'reversal of melt clearing A'],
      ['METAL_INVENTORY', '0.00', '0.00', 'USD', '1.000000', '0.00', '240.00', '0.000', '9.400', 'K21', 'reversal of melt result'],
      ['METAL_CLEARING', '0.00', '0.00', 'USD', '1.000000', '0.00', '0.00', '9.400', '0.000', 'K21', 'reversal of melt clearing B'],
    ]);
    // the original stays as posted, now reversed
    expect((await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.id, original.id)))[0]).toEqual(original);
    // ruling 5: the MELT_UNDONE row's own instant went to beirutDate, and its day to reverseEntry
    expect(instants).toEqual([epochMicros(row.occurredAt!)]);
    expect(vi.mocked(reverseEntry).mock.calls.map(([, r]) => r)).toEqual([
      { originalId: original.id, actorId: admin, entryDate: beirutDate(row.occurredAt!), openPeriod: true },
    ]);
  });

  it('a buyback melt that posted (K21 10.000 → K22 9.500) → the undo reverses it too; the piece is pending again', async () => {
    const b = await addBuyback(h.db, { karat: 'K21', weightGrams: '10.000', buyPriceUsd: '800.00' });
    const lotId = (await melt({ walkin_buyback_id: b.id, override_karat: 'K22', override_weight_grams: '9.5' })).json().id as string;
    const [e] = await meltEntries(lotId);
    expect((await undo(lotId)).statusCode).toBe(200);
    expect(await reversalsOf(e!.id)).toHaveLength(1);
    expect((await buybackRow(b.id)).resultLotId).toBeNull();
  });

  it('ledger rows: MELT_UNDONE, then GL_ENTRY_POSTED for the reversal, chained; both chains verify', async () => {
    const { lotId, entry } = await melted();
    expect((await undo(lotId)).statusCode).toBe(200);
    const [rev] = await reversalsOf(entry!.id);
    const own = (await ledgerRows(h.db)).filter((r) => [lotId, rev!.id].includes(r.refId));
    expect(own.map((r) => r.eventType)).toEqual([INVENTORY_EVENT.LOT_CREATED, INVENTORY_EVENT.MELT_UNDONE, INVENTORY_EVENT.GL_ENTRY_POSTED]);
    expect(own[2]).toMatchObject({ refType: 'gl_journal_entry', refId: rev!.id, actorUserId: admin, prevHash: own[1]!.entryHash });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('a melt that posted nothing (auto-posting off) → 200, no entry and no entry number, even with the month CLOSED (nothing to reverse, nothing to date)', async () => {
    await flag(false);
    const { p, lotId, entry } = await melted();
    expect(entry).toBeUndefined();
    await flag(true);
    await whileMonthClosed(async () => {
      const before = await books();
      expect((await undo(lotId)).statusCode).toBe(200);
      expect(await books()).toEqual({ ...before, ledger: before.ledger + 1 });
    });
    expect(vi.mocked(reverseEntry)).not.toHaveBeenCalled();
    expect((await h.db.select().from(products).where(eq(products.id, p.id)))[0]!.onHandQty).toBe(5);
  });

  it('a melt entry already reversed by hand → the undo 200 with no second reversal', async () => {
    const { lotId, entry } = await melted();
    const byHand = await h.app.inject({ method: 'POST', url: `/api/accounting/journal-entries/${entry!.id}/reverse`, headers: { cookie } });
    expect(byHand.statusCode).toBe(200);
    vi.clearAllMocks();
    const before = (await books()).entries;
    expect((await undo(lotId)).statusCode).toBe(200);
    expect((await reversalsOf(entry!.id)).map((r) => r.id)).toEqual([byHand.json().id]);
    expect((await books()).entries).toBe(before);
    expect(vi.mocked(reverseEntry)).not.toHaveBeenCalled();
  });

  it('posted with auto-posting on, undone with it off → still reversed', async () => {
    const { lotId, entry } = await melted();
    await flag(false);
    expect((await undo(lotId)).statusCode).toBe(200);
    expect(await reversalsOf(entry!.id)).toHaveLength(1);
  });

  it("an entry in an earlier month since CLOSED (as postMelt posts a melt of 15 January 2025), on a fresh database → the reversal is dated on the undo's Beirut day, its month opened as every auto-post does", async () => {
    // fresh: here no posting has opened this month's period yet, so dropping openPeriod would 422
    const f = await accountingHarness();
    try {
      const [fCookie, fAdmin] = [await adminCookie(f.app), await adminId(f.db)];
      const p = await addProduct(f.db, { karat: 'K21', weightGrams: '4.800', costBasisUsd: '120.00', onHandQty: 5 });
      const lotId = (await f.app.inject({ method: 'POST', url: '/api/melts', headers: { cookie: fCookie }, payload: { product_id: p.id, quantity: 2, override_weight_grams: '9.4' } })).json().id as string;
      await f.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
      const doc = { id: lotId, occurredAt: '2025-01-15T10:00:00Z', fromKarat: 'K21', fromGrams: '9.600', toKarat: 'K21', toGrams: '9.400', costUsd: '240.00' } as const;
      const original = (await f.db.transaction((tx) => postMelt(tx, doc, fAdmin)))!.entry;
      await f.db.update(glPeriods).set({ status: 'CLOSED' }).where(and(eq(glPeriods.year, 2025), eq(glPeriods.periodNo, 1)));
      expect(await f.db.select({ y: glPeriods.year, m: glPeriods.periodNo, s: glPeriods.status }).from(glPeriods)).toEqual([{ y: 2025, m: 1, s: 'CLOSED' }]);
      const res = await f.app.inject({ method: 'POST', url: `/api/melts/${lotId}/undo`, headers: { cookie: fCookie }, payload: { reason: 'melted by mistake' } });
      expect(res.statusCode).toBe(200);
      const undoneAt = (await f.db.select().from(inventoryLedger).where(eq(inventoryLedger.eventType, INVENTORY_EVENT.MELT_UNDONE)))[0]!.occurredAt!;
      const [rev, ...more] = await f.db.select().from(glJournalEntries).where(eq(glJournalEntries.reversesEntryId, original.id));
      expect(more).toEqual([]);
      expect(rev!.entryDate).toBe(beirutDate(undoneAt));
      const [year, month] = rev!.entryDate.split('-').map(Number);
      expect((await f.db.select().from(glPeriods).where(eq(glPeriods.id, rev!.periodId)))[0]).toMatchObject({ year, periodNo: month, status: 'OPEN' });
      expect(await verifyGlChain(f.db)).toMatchObject({ status: 'intact', head_matches: true });
    } finally {
      await f.close();
    }
  }, 30_000);

  it("ruling 18: the undo's Beirut month CLOSED, with a posted melt → 422 'Accounting period … is CLOSED.'; product, lot, ledger, entries and entry numbers unchanged; reopened, the same undo goes through", async () => {
    const { p, lotId, entry } = await melted();
    await whileMonthClosed(async (labels) => {
      const before = await stock(p.id, lotId);
      const res = await undo(lotId);
      expect(res.statusCode).toBe(422);
      expect(labels).toContain(res.json().detail);
      expect(await stock(p.id, lotId)).toEqual(before);
    });
    expect((await undo(lotId)).statusCode).toBe(200);
    expect(await reversalsOf(entry!.id)).toHaveLength(1);
  });

  it("race: the undo queued before a −2.000 g loss on its lot (only the undo reaches the GL) → the undo 200 with one reversal; the loss 422 and posts nothing; both chains verify", async () => {
    const { p, lotId, entry } = await melted();
    const loss = () =>
      h.app.inject({ method: 'POST', url: '/api/adjustments', headers: { cookie }, payload: { target_type: 'LOT', target_id: lotId, delta: '-2.000', reason: 'LOSS', notes: 'scale check' } });
    const before = (await books()).entries;
    const [und, lost] = await queued(h, 'gold_lots', lotId, () => undo(lotId), loss);
    expect(und.statusCode).toBe(200);
    expect([lost.statusCode, lost.json()]).toEqual([422, { detail: 'Adjustment would push lot remaining below zero: current 0.000, delta -2.000' }]);
    expect(await reversalsOf(entry!.id)).toHaveLength(1);
    expect((await books()).entries).toBe(before + 1);
    expect((await h.db.select().from(products).where(eq(products.id, p.id)))[0]!.onHandQty).toBe(5);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });
});
