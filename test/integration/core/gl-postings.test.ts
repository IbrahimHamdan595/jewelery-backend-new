import { and, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { postEntry, reverseEntry, SOURCE, type PostedEntry } from '../../../src/core/gl.js';
import { total } from '../../../src/core/gl-lines.js';
import {
  postAdjustment,
  postBuyback,
  postItemRefund,
  postMelt,
  postSale,
  postSaleVoid,
  postSupplierPayment,
  type ItemRefundDoc,
  type SaleDoc,
  type SaleItem,
} from '../../../src/core/gl-postings.js';
import { trialBalance } from '../../../src/core/gl-reports.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import type { Tx } from '../../../src/db/client.js';
import { glAccounts, glJournalEntries, glJournalLines, glPeriods, settings } from '../../../src/db/schema.js';
import { ledgerRows, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, glState, hold, openPeriodRow, release, systemAccountId, tbOracle, untilWaiting } from '../../helpers/gl.js';

const INV_HEAD = 'inventory_ledger_chain_head'; // lockGlChain's first lock: a second posting queues here

let h: Harness;
let admin: string;
let probe: pg.Client;

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminId(h.db);
  await flag(true);
  probe = new pg.Client({ connectionString: h.url });
  await probe.connect();
}, 30_000);
afterAll(async () => {
  await probe.end();
  await h.close();
});

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
const run = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => h.db.transaction(fn);


type Row = [string | null, string, string, string, string, string, string, string, string, string | null, string];
/** An entry's stored lines with every column, in Python's dump order (system_key first), by line_no. */
async function stored(entryId: string): Promise<Row[]> {
  const rs = await h.db
    .select({ l: glJournalLines, key: glAccounts.systemKey })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .where(eq(glJournalLines.entryId, entryId))
    .orderBy(glJournalLines.lineNo);
  return rs.map(({ l, key }) => [key, l.moneyDebit, l.moneyCredit, l.currency, l.fxRate, l.baseDebit, l.baseCredit, l.metalDebitGrams, l.metalCreditGrams, l.karat, l.memo]);
}
const M = (key: string, debit: string, credit: string, memo: string): Row => [key, debit, credit, 'USD', '1.000000', debit, credit, '0.000', '0.000', null, memo];
const DUAL = (key: string, base: [string, string], grams: [string, string], karat: string, memo: string): Row => [key, '0.00', '0.00', 'USD', '1.000000', ...base, ...grams, karat, memo];
const periodOf = async (year: number, periodNo: number) => (await h.db.select().from(glPeriods).where(and(eq(glPeriods.year, year), eq(glPeriods.periodNo, periodNo))))[0];

const K21_PIECE: SaleItem = { karat: 'K21', weightGrams: '10.000', quantity: 1, makingCharge: '0.00', costBasisUsd: '525.00', stoneCostAtSale: null };
/** The oracle's sale-cash document (making, discount, stone, two karats), as Phase 10 will pass it. */
const saleDoc = (createdAt: string, over: Partial<SaleDoc> = {}): SaleDoc => {
  const id = newId();
  return {
    id,
    orderNumber: `ORD-${id.slice(0, 8)}`,
    createdAt,
    paymentMethod: 'CASH',
    subtotal: '1000.00',
    discountAmount: '50.00',
    vatAmount: '104.50',
    totalUsd: '1054.50',
    items: [
      { karat: 'K21', weightGrams: '10.000', quantity: 1, makingCharge: '5.00', costBasisUsd: '525.00', stoneCostAtSale: null },
      { karat: 'K18', weightGrams: '4.000', quantity: 2, makingCharge: '10.00', costBasisUsd: '360.00', stoneCostAtSale: '25.00' },
    ],
    ...over,
  };
};
// Python's post_sale lines for that document, printed on the jewelry_backend venv
const PY_SALE: Row[] = [
  M('CASH', '1054.50', '0.00', 'sale cash'),
  M('SALES_REVENUE', '0.00', '975.00', 'sale revenue'),
  M('MAKING_CHARGE_REVENUE', '0.00', '25.00', 'making charge'),
  M('VAT_PAYABLE', '0.00', '104.50', 'output VAT'),
  M('SALES_DISCOUNTS', '50.00', '0.00', 'discount allowed'),
  DUAL('METAL_COGS', ['525.00', '0.00'], ['10.000', '0.000'], 'K21', 'metal COGS'),
  DUAL('METAL_INVENTORY', ['0.00', '525.00'], ['0.000', '10.000'], 'K21', 'metal out'),
  DUAL('METAL_COGS', ['360.00', '0.00'], ['8.000', '0.000'], 'K18', 'metal COGS'),
  DUAL('METAL_INVENTORY', ['0.00', '360.00'], ['0.000', '8.000'], 'K18', 'metal out'),
  M('STONE_COGS', '50.00', '0.00', 'stone COGS'),
  M('STONE_INVENTORY', '0.00', '50.00', 'stone out'),
];
/** 1 of the 2 K18 units back, with the handler's drops (the oracle's item-refund, P3). */
const refundDoc = (s: SaleDoc, at: string, over: Partial<ItemRefundDoc> = {}): ItemRefundDoc => ({
  order: { id: s.id, orderNumber: s.orderNumber, paymentMethod: s.paymentMethod },
  item: { ...s.items[1]!, id: `${s.id}-I2` },
  qty: 1,
  seq: 1,
  value: '300.00',
  discount: '15.00',
  vat: '31.35',
  cash: '316.35',
  at,
  ...over,
});
const voidDoc = (s: SaleDoc, at: string) => ({ order: { id: s.id, orderNumber: s.orderNumber }, at });
const sell = (s: SaleDoc) => run((tx) => postSale(tx, s, admin));
const refundOf = (d: ItemRefundDoc) => run((tx) => postItemRefund(tx, d, admin));
const voidOf = (s: SaleDoc, at: string) => run((tx) => postSaleVoid(tx, voidDoc(s, at), admin));
const handReverse = (entryId: string, entryDate: string) => run((tx) => reverseEntry(tx, { originalId: entryId, actorId: admin, entryDate, memo: 'reversed by hand', openPeriod: true }));
const entriesFor = (sourceType: string, sourceId: string) => h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, sourceType), eq(glJournalEntries.sourceId, sourceId)));

describe('postSale', () => {
  it("the oracle's sale-cash document: JE-20260601-001 'Sale ORD-…' ORDER/order id, the 11 lines stored as Python posts them, one GL_ENTRY_POSTED", async () => {
    const s = saleDoc('2026-06-01T09:00:00Z');
    const posted = (await sell(s))!;
    expect(posted.entry).toMatchObject({ entryNo: 'JE-20260601-001', entryDate: '2026-06-01', memo: `Sale ${s.orderNumber}`, sourceType: 'ORDER', sourceId: s.id, reversesEntryId: null, actorUserId: admin });
    expect(await stored(posted.entry.id)).toEqual(PY_SALE);
    const events = (await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).filter((e) => e.refId === posted.entry.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorUserId: admin,
      refType: 'gl_journal_entry',
      payload: { entry_no: 'JE-20260601-001', source_type: 'ORDER', source_id: s.id, line_count: 11, base_debit_total: '2039.50' },
    });
  });

  it('is idempotent: a second call → null, one entry, nothing written', async () => {
    const s = saleDoc('2026-06-02T09:00:00Z');
    await sell(s);
    const before = await glState(h.db);
    expect(await sell(s)).toBeNull();
    expect(await glState(h.db)).toEqual(before);
    expect(await entriesFor('ORDER', s.id)).toHaveLength(1);
  });

  it('flag off → null and nothing written, for each of the seven', async () => {
    const s = saleDoc('2026-06-03T09:00:00Z');
    await sell(s);
    const before = await glState(h.db);
    await flag(false);
    try {
      const results = await run(async (tx) => [
        await postSale(tx, saleDoc('2026-06-03T10:00:00Z'), admin),
        await postItemRefund(tx, refundDoc(s, '2026-06-03T11:00:00Z'), admin),
        await postSaleVoid(tx, voidDoc(s, '2026-06-03T11:00:00Z'), admin),
        await postBuyback(tx, { id: newId(), occurredAt: '2026-06-03T12:00:00Z', karat: 'K21', weightGrams: '10.000', buyPriceUsd: '500.00' }, admin),
        await postMelt(tx, { id: newId(), occurredAt: '2026-06-03T12:00:00Z', fromKarat: 'K21', fromGrams: '20.000', toKarat: 'K24', toGrams: '17.000', costUsd: '1200.00' }, admin),
        await postAdjustment(tx, { id: newId(), occurredAt: '2026-06-03T12:00:00Z', karat: 'K24', grams: '1.000', costUsd: '60.00' }, admin),
        await postSupplierPayment(tx, { id: newId(), paidAt: '2026-06-03T12:00:00Z', unit: 'CASH', karat: null, amount: '2000.000' }, admin),
      ]);
      expect(results).toEqual([null, null, null, null, null, null, null]);
    } finally {
      await flag(true);
    }
    expect(await glState(h.db)).toEqual(before);
  });
});

describe('Beirut dates (G9) and periods (G10)', () => {
  beforeAll(async () => {
    await openPeriodRow(h.db, 2026, 11, 'CLOSED');
  });

  it('a sale at 2026-11-30T22:30:00Z is dated 2026-12-01, numbered JE-20261201-001, and opens 2026-12, though 2026-11 is CLOSED (Review Focus 1)', async () => {
    expect(await periodOf(2026, 12)).toBeUndefined();
    const posted = (await sell(saleDoc('2026-11-30T22:30:00Z')))!;
    const dec = await periodOf(2026, 12);
    expect(dec).toMatchObject({ status: 'OPEN' });
    expect(posted.entry).toMatchObject({ entryDate: '2026-12-01', entryNo: 'JE-20261201-001', periodId: dec!.id });
  });

  it("an existing CLOSED period for the Beirut day (2026-11-30T21:30:00Z is 23:30 in Beirut) → 422 'Accounting period 2026-11 is CLOSED.', nothing written", async () => {
    const before = await glState(h.db);
    await expect(sell(saleDoc('2026-11-30T21:30:00Z'))).rejects.toMatchObject({ status: 422, detail: 'Accounting period 2026-11 is CLOSED.' });
    expect(await glState(h.db)).toEqual(before);
  });

  it('a sale at 2026-12-31T22:30:00Z opens 2027-01', async () => {
    expect(await periodOf(2027, 1)).toBeUndefined();
    const posted = (await sell(saleDoc('2026-12-31T22:30:00Z')))!;
    expect(posted.entry).toMatchObject({ entryDate: '2027-01-01', entryNo: 'JE-20270101-001', periodId: (await periodOf(2027, 1))!.id });
  });

  it("the DST nights, from Postgres timestamptz text: '2026-03-28 22:00:00+00' → 2026-03-29; the repeated hour '2026-10-24 21:30:00+00' → 2026-10-24, '…22:00:00+00' → 2026-10-25", async () => {
    const dated = async (at: string) => (await sell(saleDoc(at)))!.entry.entryDate;
    expect(await dated('2026-03-28 22:00:00+00')).toBe('2026-03-29');
    expect(await dated('2026-10-24 21:30:00+00')).toBe('2026-10-24');
    expect(await dated('2026-10-24 22:00:00+00')).toBe('2026-10-25');
  });

  it("G10: a back-dated posting into a missing month of a closed year → 409 'Fiscal year 2025 is closed.', nothing written", async () => {
    await openPeriodRow(h.db, 2025, 12, 'CLOSED');
    const cash = await systemAccountId(h.db, 'CASH');
    const rev = await systemAccountId(h.db, 'SALES_REVENUE');
    await run((tx) =>
      postEntry(tx, {
        entryDate: '2025-12-31',
        memo: 'Year close 2025',
        sourceType: SOURCE.YEAR_CLOSE,
        sourceId: null,
        lines: [{ accountId: cash, baseDebit: '1', moneyDebit: '1' }, { accountId: rev, baseCredit: '1', moneyCredit: '1' }],
        actorId: admin,
        allowClosedPeriod: true,
      }),
    );
    const before = await glState(h.db);
    await expect(sell(saleDoc('2025-06-10T10:00:00Z'))).rejects.toMatchObject({ status: 409, detail: 'Fiscal year 2025 is closed.' });
    expect(await glState(h.db)).toEqual(before);
    expect(await periodOf(2025, 6)).toBeUndefined();
  });
});

describe('postSaleVoid', () => {
  it("reverses the sale on the void's Beirut day, 'Void ORD-…', every pair swapped; a second void → null, nothing written", async () => {
    const s = saleDoc('2026-07-01T09:00:00Z');
    const sale = (await sell(s))!;
    const posted = (await voidOf(s, '2026-07-01T21:30:00Z'))!; // 00:30 on 2 July in Beirut (UTC+3)
    expect(posted.entry).toMatchObject({ entryDate: '2026-07-02', memo: `Void ${s.orderNumber}`, sourceType: 'REVERSAL', sourceId: sale.entry.id, reversesEntryId: sale.entry.id, actorUserId: admin });
    const swap = ([k, md, mc, cur, fx, bd, bc, gd, gc, karat, memo]: Row): Row => [k, mc, md, cur, fx, bc, bd, gc, gd, karat, `reversal of ${memo}`];
    expect(await stored(posted.entry.id)).toEqual(PY_SALE.map(swap));

    const before = await glState(h.db);
    expect(await voidOf(s, '2026-07-02T09:00:00Z')).toBeNull();
    expect(await glState(h.db)).toEqual(before);
  });

  it("a void on a day whose month has no period yet opens it (openPeriod), the sale's month stays as it was", async () => {
    const s = saleDoc('2026-08-10T09:00:00Z');
    await sell(s);
    expect(await periodOf(2026, 9)).toBeUndefined();
    const posted = (await voidOf(s, '2026-09-10T09:00:00Z'))!;
    expect(posted.entry).toMatchObject({ entryDate: '2026-09-10', sourceType: 'REVERSAL' });
    expect(await periodOf(2026, 9)).toMatchObject({ status: 'OPEN' });
  });

  it('a void after the sale was reversed by hand → null, and the books stay at zero (test_gl_reversal_guard)', async () => {
    const s = saleDoc('2026-07-03T09:00:00Z', { items: [{ ...K21_PIECE, karat: 'K22' }], subtotal: '100.00', discountAmount: '0.00', vatAmount: '11.00', totalUsd: '111.00' });
    const sale = (await sell(s))!;
    await handReverse(sale.entry.id, '2026-07-04');
    const before = await glState(h.db);
    expect(await voidOf(s, '2026-07-05T09:00:00Z')).toBeNull();
    expect(await glState(h.db)).toEqual(before);
    const tb = await trialBalance(h.db, '2026-07-05', '2026-07-03'); // this test's three days only
    expect(tb.accounts.find((a) => a.system_key === 'CASH')).toMatchObject({ net_base: '0.00' });
    expect(tb.accounts.find((a) => a.system_key === 'METAL_INVENTORY')!.metal_by_karat.K22).toMatchObject({ net_grams: '0.000' });
  });

  it('R15: an ORDER entry with the all-distinct DUAL line → the void swaps every pair, keeps currency, fx and karat; the TB equals the oracle with money ≠ base', async () => {
    const [cogs, inv] = [await systemAccountId(h.db, 'METAL_COGS'), await systemAccountId(h.db, 'METAL_INVENTORY')];
    const orderId = newId();
    await run((tx) =>
      postEntry(tx, {
        entryDate: '2026-07-07',
        memo: 'Sale ORD-R15',
        sourceType: SOURCE.ORDER,
        sourceId: orderId,
        lines: [
          { accountId: cogs, moneyDebit: '1.11', moneyCredit: '2.22', fxRate: '3.333333', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777', karat: 'K21', memo: 'one' },
          { accountId: inv, moneyDebit: '8.88', moneyCredit: '9.99', currency: 'LBP', fxRate: '89500', baseDebit: '5.55', baseCredit: '4.44', metalDebitGrams: '7.777', metalCreditGrams: '6.666', karat: 'K21' },
        ],
        actorId: admin,
        openPeriod: true,
      }),
    );
    const posted = (await run((tx) => postSaleVoid(tx, { order: { id: orderId, orderNumber: 'ORD-R15' }, at: '2026-07-07T10:00:00Z' }, admin)))!;
    expect(await stored(posted.entry.id)).toEqual([
      ['METAL_COGS', '2.22', '1.11', 'USD', '3.333333', '5.55', '4.44', '7.777', '6.666', 'K21', 'reversal of one'],
      ['METAL_INVENTORY', '9.99', '8.88', 'LBP', '89500.000000', '4.44', '5.55', '6.666', '7.777', 'K21', 'reversal'],
    ]);
    const tb = await trialBalance(h.db, '2026-07-07');
    expect(tb).toEqual(await tbOracle(h.db, '2026-07-07'));
    expect(tb.accounts.find((a) => a.system_key === 'METAL_INVENTORY')!.money_by_currency.LBP).toEqual({ debit: '18.87', credit: '18.87' });
  });

  it('no ORDER entry (the flag was off at sale time) → null', async () => {
    const before = await glState(h.db);
    expect(await voidOf(saleDoc('2026-07-06T09:00:00Z'), '2026-07-06T10:00:00Z')).toBeNull();
    expect(await glState(h.db)).toEqual(before);
  });
});

describe('postItemRefund', () => {
  it("the oracle's item refund (P3): ORDER_REFUND '{item}:1', 'Refund ORD-… line', the Beirut day, Node's 9 lines stored", async () => {
    const s = saleDoc('2026-07-10T09:00:00Z');
    await sell(s);
    const d = refundDoc(s, '2026-07-10T21:00:00Z'); // 00:00 on 11 July in Beirut
    const posted = (await refundOf(d))!;
    expect(posted.entry).toMatchObject({ entryDate: '2026-07-11', memo: `Refund ${s.orderNumber} line`, sourceType: 'ORDER_REFUND', sourceId: `${d.item.id}:1`, reversesEntryId: null, actorUserId: admin });
    expect(await stored(posted.entry.id)).toEqual([
      M('SALES_REVENUE', '290.00', '0.00', 'refund revenue'),
      M('VAT_PAYABLE', '31.35', '0.00', 'refund VAT'),
      M('MAKING_CHARGE_REVENUE', '10.00', '0.00', 'refund making'),
      M('CASH', '0.00', '316.35', 'refund cash out'),
      DUAL('METAL_INVENTORY', ['180.00', '0.00'], ['4.000', '0.000'], 'K18', 'metal back'),
      DUAL('METAL_COGS', ['0.00', '180.00'], ['0.000', '4.000'], 'K18', 'reverse COGS'),
      M('SALES_DISCOUNTS', '0.00', '15.00', 'reverse discount'),
      M('STONE_INVENTORY', '25.00', '0.00', 'stone back'),
      M('STONE_COGS', '0.00', '25.00', 'reverse stone COGS'),
    ]);
  });

  it('the same seq twice → one entry, nothing written; the next seq posts its own entry and the line returns exactly its sale cost', async () => {
    const s = saleDoc('2026-07-12T09:00:00Z', {
      items: [{ karat: 'K22', weightGrams: '1.000', quantity: 3, makingCharge: '0.00', costBasisUsd: '100.00', stoneCostAtSale: null }],
    });
    await sell(s);
    const third = (seq: number): ItemRefundDoc => ({ ...refundDoc(s, '2026-07-13T09:00:00Z'), item: { ...s.items[0]!, id: `${s.id}-I1` }, seq, value: '10.00', discount: '0', vat: '1.10', cash: '11.10' });
    const first = (await refundOf(third(1)))!;
    const before = await glState(h.db);
    expect(await refundOf(third(1))).toBeNull();
    expect(await glState(h.db)).toEqual(before);
    const second = (await refundOf(third(2)))!;
    const last = (await refundOf(third(3)))!;
    expect([first, second, last].map((p) => p.entry.sourceId)).toEqual([1, 2, 3].map((n) => `${s.id}-I1:${n}`));
    const costs = await Promise.all([first, second, last].map(async (p) => (await stored(p.entry.id))[4]![6]));
    expect(costs).toEqual(['33.33', '33.34', '33.33']);
    expect(total(costs).toFixed(2)).toBe('100.00');
  });

  it('after a hand reversal of the sale → null; with no ORDER entry → null; nothing written', async () => {
    const s = saleDoc('2026-07-14T09:00:00Z');
    const sale = (await sell(s))!;
    await handReverse(sale.entry.id, '2026-07-15');
    const before = await glState(h.db);
    expect(await refundOf(refundDoc(s, '2026-07-16T09:00:00Z'))).toBeNull();
    expect(await refundOf(refundDoc(saleDoc('2026-07-14T09:00:00Z'), '2026-07-16T09:00:00Z'))).toBeNull();
    expect(await glState(h.db)).toEqual(before);
  });

  it("R37: an item refund and then a void both post: the engine cannot see refunds by order id, so Phase 10's void handler refuses a refunded order", async () => {
    const s = saleDoc('2026-07-17T09:00:00Z');
    await sell(s);
    expect(await refundOf(refundDoc(s, '2026-07-18T09:00:00Z'))).not.toBeNull();
    expect(await voidOf(s, '2026-07-19T09:00:00Z')).not.toBeNull();
  });
});

describe('the skip rules of buyback, melt, adjustment and supplier payment', () => {
  it("no karat, zero grams, an unchanged melt ('5.000' → '5' K21) → null, nothing written, and no period opened for the unused month", async () => {
    const at = '2026-05-20T10:00:00Z'; // May 2026 is used by no other test
    expect(await periodOf(2026, 5)).toBeUndefined();
    const before = await glState(h.db);
    const results = await run(async (tx) => [
      await postBuyback(tx, { id: newId(), occurredAt: at, karat: null, weightGrams: '10.000', buyPriceUsd: '500.00' }, admin),
      await postBuyback(tx, { id: newId(), occurredAt: at, karat: 'K21', weightGrams: '0.000', buyPriceUsd: '500.00' }, admin),
      await postBuyback(tx, { id: newId(), occurredAt: at, karat: 'K21', weightGrams: null, buyPriceUsd: '500.00' }, admin),
      await postMelt(tx, { id: newId(), occurredAt: at, fromKarat: 'K21', fromGrams: '5.000', toKarat: 'K21', toGrams: '5', costUsd: '1.00' }, admin),
      await postAdjustment(tx, { id: newId(), occurredAt: at, karat: null, grams: '1.000', costUsd: '60.00' }, admin),
      await postAdjustment(tx, { id: newId(), occurredAt: at, karat: 'K24', grams: '0', costUsd: '60.00' }, admin),
      await postAdjustment(tx, { id: newId(), occurredAt: at, karat: 'K24', grams: null, costUsd: '60.00' }, admin),
    ]);
    expect(results).toEqual([null, null, null, null, null, null, null]);
    expect(await glState(h.db)).toEqual(before);
    expect(await periodOf(2026, 5)).toBeUndefined();
    // a melt that keeps its karat but changes its grams posts (Phase 8's polish, I8)
    const polish = await run((tx) => postMelt(tx, { id: newId(), occurredAt: '2026-06-20T10:00:00Z', fromKarat: 'K21', fromGrams: '10.000', toKarat: 'K21', toGrams: '9.500', costUsd: '800.00' }, admin));
    expect(polish!.entry).toMatchObject({ memo: 'Melt / refining', sourceType: 'MELT' });
  });

  it('a melt that changes its karat but keeps its grams posts', async () => {
    const melt = await run((tx) => postMelt(tx, { id: newId(), occurredAt: '2026-06-21T10:00:00Z', fromKarat: 'K21', fromGrams: '10.000', toKarat: 'K18', toGrams: '10', costUsd: '800.00' }, admin));
    expect(melt!.entry).toMatchObject({ memo: 'Melt / refining', sourceType: 'MELT' });
  });

  it('a GOLD supplier payment without a karat → 422 naming both metal lines (Python: an AttributeError 500), nothing written', async () => {
    const [ap, inv] = [await systemAccountId(h.db, 'METAL_AP'), await systemAccountId(h.db, 'METAL_INVENTORY')];
    const before = await glState(h.db);
    await expect(run((tx) => postSupplierPayment(tx, { id: newId(), paidAt: '2026-06-21T10:00:00Z', unit: 'GOLD', karat: null, amount: '30.000' }, admin))).rejects.toMatchObject({
      status: 422,
      detail: `metal line on ${ap} requires a karat; metal line on ${inv} requires a karat`,
    });
    expect(await glState(h.db)).toEqual(before);
  });
});

describe('system accounts', () => {
  it("a missing system account → 422 'GL system account STONE_COGS not seeded', nothing written; a sale or refund with no stone does not need it", async () => {
    const stone = await systemAccountId(h.db, 'STONE_COGS');
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.id, stone));
    try {
      const before = await glState(h.db);
      await expect(sell(saleDoc('2026-06-22T09:00:00Z'))).rejects.toMatchObject({ status: 422, detail: 'GL system account STONE_COGS not seeded' });
      expect(await glState(h.db)).toEqual(before);
      const plain = saleDoc('2026-06-22T09:00:00Z', { items: [K21_PIECE], subtotal: '100.00', discountAmount: '0.00', vatAmount: '11.00', totalUsd: '111.00' });
      expect(await sell(plain)).not.toBeNull();
      const plainRefund = { ...refundDoc(plain, '2026-06-22T10:00:00Z'), item: { ...K21_PIECE, id: `${plain.id}-I1` }, value: '100.00', discount: '0', vat: '11.00', cash: '111.00' };
      expect(await refundOf(plainRefund)).not.toBeNull(); // nor a refund of a line with no stone
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'STONE_COGS' }).where(eq(glAccounts.id, stone));
    }
  });

  it("an inactive CASH account → 422 'GL account 530001 is inactive', nothing written", async () => {
    const cash = await systemAccountId(h.db, 'CASH');
    await h.db.update(glAccounts).set({ isActive: false }).where(eq(glAccounts.id, cash));
    try {
      const before = await glState(h.db);
      await expect(sell(saleDoc('2026-06-23T09:00:00Z'))).rejects.toMatchObject({ status: 422, detail: 'GL account 530001 is inactive' });
      expect(await glState(h.db)).toEqual(before);
    } finally {
      await h.db.update(glAccounts).set({ isActive: true }).where(eq(glAccounts.id, cash));
    }
  });
});

/** Starts each call in turn once the one before it waits on the held inventory head, then releases it: the queue order is the call order. */
async function queued<T>(calls: (() => Promise<T>)[]): Promise<T[]> {
  const holder = await hold(h.url, INV_HEAD);
  const pending: Promise<T>[] = [];
  try {
    for (const call of calls) {
      pending.push(call());
      await untilWaiting(probe, INV_HEAD, pending.length);
    }
  } finally {
    await release(holder);
  }
  return Promise.all(pending);
}

describe('races: every skip rule is judged after the lock (G4, R17)', () => {
  it('two postSale for one order at once → one ORDER entry, the other returns null (not 409)', async () => {
    const s = saleDoc('2026-08-01T09:00:00Z');
    const results = await queued([() => sell(s), () => sell(s)]);
    expect(results.map((r) => r === null)).toEqual([false, true]);
    expect(await entriesFor('ORDER', s.id)).toHaveLength(1);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('two voids at once → one REVERSAL, the other returns null (not 409)', async () => {
    const s = saleDoc('2026-08-02T09:00:00Z');
    const sale = (await sell(s))!;
    const results = await queued([() => voidOf(s, '2026-08-03T09:00:00Z'), () => voidOf(s, '2026-08-03T09:00:00Z')]);
    expect(results.map((r) => r === null)).toEqual([false, true]);
    expect(await entriesFor('REVERSAL', sale.entry.id)).toHaveLength(1);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('a void queued before a refund of the same order → the REVERSAL posts and the refund returns null', async () => {
    const s = saleDoc('2026-08-04T09:00:00Z');
    const sale = (await sell(s))!;
    const d = refundDoc(s, '2026-08-05T09:00:00Z');
    const [voided, refunded] = await queued<PostedEntry | null>([() => voidOf(s, '2026-08-05T09:00:00Z'), () => refundOf(d)]);
    expect(voided).toMatchObject({ entry: { reversesEntryId: sale.entry.id } });
    expect(refunded).toBeNull();
    expect(await entriesFor('ORDER_REFUND', `${d.item.id}:1`)).toEqual([]);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('the same refund twice at once → one ORDER_REFUND entry, the other returns null (not 409)', async () => {
    const s = saleDoc('2026-08-06T09:00:00Z');
    await sell(s);
    const d = refundDoc(s, '2026-08-07T09:00:00Z');
    const results = await queued([() => refundOf(d), () => refundOf(d)]);
    expect(results.map((r) => r === null)).toEqual([false, true]);
    expect(await entriesFor('ORDER_REFUND', `${d.item.id}:1`)).toHaveLength(1);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });
});

describe('the chains', () => {
  it('each posting writes one GL_ENTRY_POSTED; both chains verify; the trial balance equals the line-by-line oracle, balanced in money and grams', async () => {
    const s = saleDoc('2026-09-01T09:00:00Z', { paymentMethod: 'CARD' });
    const at = '2026-09-02T21:30:00Z'; // 00:30 on 3 September in Beirut (UTC+3)
    const posted = await run(async (tx) => [
      await postSale(tx, s, admin),
      await postItemRefund(tx, refundDoc(s, at), admin),
      await postBuyback(tx, { id: newId(), occurredAt: at, karat: 'K21', weightGrams: '20.000', buyPriceUsd: '1000.00' }, admin),
      await postMelt(tx, { id: newId(), occurredAt: at, fromKarat: 'K21', fromGrams: '20.000', toKarat: 'K24', toGrams: '17.000', costUsd: '1000.00' }, admin),
      await postAdjustment(tx, { id: newId(), occurredAt: at, karat: 'K24', grams: '1.000', costUsd: '60.00' }, admin),
      await postSupplierPayment(tx, { id: newId(), paidAt: at, unit: 'CASH', karat: null, amount: '2000.000' }, admin),
      await postSupplierPayment(tx, { id: newId(), paidAt: at, unit: 'GOLD', karat: 'K21', amount: '30.000' }, admin),
    ]);
    const v = saleDoc('2026-09-03T09:00:00Z');
    await sell(v);
    const voided = await voidOf(v, '2026-09-04T09:00:00Z');
    const all = [...posted, voided].map((p) => p!);
    expect(all.map((p) => [p.entry.sourceType, p.entry.memo])).toEqual([
      ['ORDER', `Sale ${s.orderNumber}`],
      ['ORDER_REFUND', `Refund ${s.orderNumber} line`],
      ['BUYBACK', 'Walk-in buyback'],
      ['MELT', 'Melt / refining'],
      ['ADJUSTMENT', 'Inventory adjustment'],
      ['SUPPLIER_PAYMENT', 'Supplier payment'],
      ['SUPPLIER_PAYMENT', 'Supplier payment'],
      ['REVERSAL', expect.stringMatching(/^Void ORD-/)],
    ]);
    expect(all.slice(2, 7).map((p) => p.entry.entryDate)).toEqual(Array(5).fill('2026-09-03')); // buyback, melt, adjustment, both payments (G9)
    const events = await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED);
    for (const p of all) {
      const mine = events.filter((e) => e.refId === p.entry.id);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({
        actorUserId: admin,
        refType: 'gl_journal_entry',
        payload: { entry_no: p.entry.entryNo, source_type: p.entry.sourceType, source_id: p.entry.sourceId, line_count: p.lines.length, base_debit_total: total(p.lines.map((l) => l.baseDebit)).toFixed(2) },
      });
    }
    // the card sale's refund leaves through the card clearing account (R19)
    expect((await stored(all[1]!.entry.id))[3]).toEqual(M('CREDIT_CARD_CLEARING', '0.00', '316.35', 'refund cash out'));

    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
    const tb = await trialBalance(h.db, '2027-12-31');
    expect(tb).toEqual(await tbOracle(h.db, '2027-12-31'));
    expect(tb).toMatchObject({ balanced: true, metal_balanced: true });
  });
});
