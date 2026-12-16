import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { SOURCE, postEntry } from '../../../src/core/gl.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { postSale } from '../../../src/core/gl-postings.js';
import { verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import {
  glAccounts, glJournalEntries, glJournalLines, goldLots, inventoryLedger, products, settings, supplierBalances, supplierPurchases,
} from '../../../src/db/schema.js';
import { adminCookie, type Harness } from '../../helpers/app.js';
import { addUnitType } from '../../helpers/catalog.js';
import { accountingHarness, adminId, glState, openPeriodRow, systemAccountId } from '../../helpers/gl.js';
import { addSupplier } from '../../helpers/stock.js';

let h: Harness;
let cookie: string;
let admin: string;

beforeAll(async () => {
  h = await accountingHarness();
  cookie = await adminCookie(h.app);
  admin = await adminId(h.db);
}, 30_000);
afterAll(() => h.close());
beforeEach(() => flag(true));

const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));
const buy = (supplierId: string, payload: unknown) =>
  h.app.inject({ method: 'POST', url: `/api/suppliers/${supplierId}/purchases`, headers: { cookie }, payload: payload as object });
const ring = (over: Record<string, unknown> = {}) => ({ name_en: 'Ring', category: 'Rings', karat: 'K18', weight_grams: '10.000', margin_percent: '0', making_charge: '0', ...over });
const ringItem = (cost: string, spec: Record<string, unknown> = {}) => ({ item_kind: 'PRODUCT', unit_cost_usd: cost, product: ring(spec) });
const entriesOf = (id: string) => h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'SUPPLIER_PURCHASE'), eq(glJournalEntries.sourceId, id)));

/** "DR KEY base [grams g karat]" per line, in stored order. */
async function linesOf(entryId: string): Promise<string[]> {
  const rs = await h.db
    .select({ l: glJournalLines, key: glAccounts.systemKey })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .where(eq(glJournalLines.entryId, entryId))
    .orderBy(glJournalLines.lineNo);
  return rs.map(({ l, key }) => {
    const dr = l.baseDebit !== '0.00' || l.metalDebitGrams !== '0.000';
    const grams = dr ? l.metalDebitGrams : l.metalCreditGrams;
    return `${dr ? 'DR' : 'CR'} ${key} ${dr ? l.baseDebit : l.baseCredit}${grams === '0.000' ? '' : ` ${grams} g ${l.karat}`}`;
  });
}

/** One account's net (debit − credit) over the lines of the entries of `docs` (the tests share a database): base, and grams of `karat`. */
async function net(docs: string[], key: string, karat: string | null = null) {
  const rs = await h.db
    .select({ l: glJournalLines })
    .from(glJournalLines)
    .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
    .innerJoin(glJournalEntries, eq(glJournalEntries.id, glJournalLines.entryId))
    .where(and(eq(glAccounts.systemKey, key), inArray(glJournalEntries.sourceId, docs)));
  const mine = rs.map((r) => r.l).filter((l) => karat === null || l.karat === karat);
  const sum = (f: (l: (typeof mine)[number]) => string) => mine.reduce((a, l) => a + Math.round(Number(f(l)) * 1000), 0);
  return {
    base: (sum((l) => l.baseDebit) - sum((l) => l.baseCredit)) / 1000,
    grams: ((sum((l) => l.metalDebitGrams) - sum((l) => l.metalCreditGrams)) / 1000).toFixed(3),
    lines: mine.length,
  };
}
const baseOf = async (docs: string[], key: string, karat: string | null = null) => (await net(docs, key, karat)).base.toFixed(2);
const gramsOf = async (docs: string[], key: string, karat: string) => (await net(docs, key, karat)).grams;

const saleId = (productId: string) => `SALE-${productId}`;
const sellAtCost = async (productId: string, doc: { karat: 'K18'; weightGrams: string; costBasisUsd: string; stoneCostAtSale: string | null }) => {
  const [p] = await h.db.select().from(products).where(eq(products.id, productId));
  expect(p!.costBasisUsd).toBe(doc.costBasisUsd);
  await h.db.transaction((tx) =>
    postSale(tx, {
      id: saleId(productId), orderNumber: 'ORD-G2', createdAt: '2026-06-16T10:00:00Z', paymentMethod: 'CASH', subtotal: '1.00', discountAmount: '0.00', vatAmount: '0.00', totalUsd: '1.00',
      items: [{ ...doc, quantity: 1, makingCharge: '0.00' }],
    }, admin),
  );
};

/** The purchase's piece product id. */
const pieceOf = async (purchaseId: string) => {
  const [row] = await h.db.execute<{ product_id: string }>(sql`SELECT product_id FROM supplier_purchase_items WHERE purchase_id = ${purchaseId}`).then((r) => r.rows);
  return row!.product_id;
};

describe('the entry', () => {
  it("auto-posting off → no entry; on → one SUPPLIER_PURCHASE entry for the purchase id, memo 'Supplier purchase', dated today in Beirut", async () => {
    const s = await addSupplier(h.db);
    await flag(false);
    const off = await buy(s.id, { payment_mode: 'CASH', total_cash_due: '800.00', cash_paid_at_creation: '300.00', items: [ringItem('800.00')] });
    expect(off.statusCode).toBe(201);
    expect(await entriesOf(off.json().id)).toHaveLength(0);
    await flag(true);
    const now = async () => ((await h.db.execute<{ now: string }>(sql`SELECT now()::text AS now`)).rows as [{ now: string }])[0].now;
    const before = await now();
    const on = await buy(s.id, { payment_mode: 'CASH', total_cash_due: '800.00', cash_paid_at_creation: '300.00', occurred_at: null, items: [ringItem('800.00')] });
    const after = await now();
    const entries = await entriesOf(on.json().id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ memo: 'Supplier purchase', actorUserId: admin });
    // R24: occurred_at null means now; the entry's own date is today in Beirut (either side of a Beirut midnight)
    expect([beirutDate(before), beirutDate(after)]).toContain(entries[0]!.entryDate);
    expect(entries[0]!.entryDate).toBe(beirutDate(on.json().occurred_at));
    expect(await linesOf(entries[0]!.id)).toEqual(['DR METAL_INVENTORY 800.00 10.000 g K18', 'CR AP 500.00', 'CR CASH 300.00', 'CR METAL_CLEARING 0.00 10.000 g K18']);
  });

  it('a purchase with nothing to post (CASH 0.00, no items) → 201 and no entry', async () => {
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'CASH', total_cash_due: '0.00', items: [] });
    expect(res.statusCode).toBe(201);
    expect(await entriesOf(res.json().id)).toHaveLength(0);
  });

  it('occurred_at 2026-03-31T22:30:00Z is dated 2026-04-01', async () => {
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'CASH', total_cash_due: '10.00', occurred_at: '2026-03-31T22:30:00Z', items: [ringItem('10.00')] });
    expect(res.statusCode).toBe(201);
    expect((await entriesOf(res.json().id))[0]!.entryDate).toBe('2026-04-01');
  });

  it('a cash purchase with a stone: STONE_INVENTORY against cash, METAL_INVENTORY net of it (R1)', async () => {
    const res = await buy((await addSupplier(h.db)).id, {
      payment_mode: 'CASH', total_cash_due: '1000.00', cash_paid_at_creation: '400.00', items: [ringItem('1000.00', { karat: 'K21', stone_cost_usd: '200.00' })],
    });
    expect(res.statusCode).toBe(201);
    const [e] = await entriesOf(res.json().id);
    expect(await linesOf(e!.id)).toEqual([
      'DR METAL_INVENTORY 800.00 10.000 g K21', 'DR STONE_INVENTORY 200.00', 'CR AP 600.00', 'CR CASH 400.00', 'CR METAL_CLEARING 0.00 10.000 g K21',
    ]);
  });
});

describe('a stone equal to the cash due (R1)', () => {
  it('stone 200.00, due 200.00 on a 1000.00 K21 piece → 201; STONE_INVENTORY 200.00, METAL_INVENTORY 0.00 and 10.000 g K21; the piece costs 800.00 with stone 200.00', async () => {
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'CASH', total_cash_due: '200.00', items: [ringItem('1000.00', { karat: 'K21', stone_cost_usd: '200.00' })] });
    expect(res.statusCode).toBe(201);
    const [e] = await entriesOf(res.json().id);
    expect(await linesOf(e!.id)).toEqual(['DR METAL_INVENTORY 0.00 10.000 g K21', 'DR STONE_INVENTORY 200.00', 'CR AP 200.00', 'CR METAL_CLEARING 0.00 10.000 g K21']);
    const [p] = await h.db.select().from(products).where(eq(products.id, await pieceOf(res.json().id)));
    expect([p!.costBasisUsd, p!.stoneCostUsd]).toEqual(['800.00', '200.00']);
  });
});

describe('G2 round trips', () => {
  it('buy the K18 ring, then postSale it at its cost → METAL_INVENTORY back to 0.00 and 0.000 g K18; PRODUCT_INVENTORY has no line', async () => {
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'CASH', total_cash_due: '800.00', cash_paid_at_creation: '300.00', items: [ringItem('800.00')] });
    const id = res.json().id as string;
    const piece = await pieceOf(id);
    const docs = [id, saleId(piece)];
    expect(await baseOf(docs, 'METAL_INVENTORY')).toBe('800.00');
    await sellAtCost(piece, { karat: 'K18', weightGrams: '10.000', costBasisUsd: '800.00', stoneCostAtSale: null });
    expect(await baseOf(docs, 'METAL_INVENTORY')).toBe('0.00');
    expect(await gramsOf(docs, 'METAL_INVENTORY', 'K18')).toBe('0.000');
    expect((await net(docs, 'PRODUCT_INVENTORY')).lines).toBe(0);
  });

  it('a K18 ring at 1000.00 with stone 200.00 and 5 K22 Liras at 100.00, due 1500.00; selling the ring at cost brings K18 back to 0.00 and 0.000 g, the stone too', async () => {
    const lira = await addUnitType(h.db, 'COIN', { nameEn: 'Lira', karat: 'K22', weightGrams: '4.000', onHandQty: 0 });
    const res = await buy((await addSupplier(h.db)).id, {
      payment_mode: 'CASH', total_cash_due: '1500.00', cash_paid_at_creation: '1500.00',
      items: [ringItem('1000.00', { stone_cost_usd: '200.00' }), { item_kind: 'COIN', coin_type_id: lira.id, quantity: 5, unit_cost_usd: '100.00' }],
    });
    expect(res.statusCode).toBe(201);
    const [e] = await entriesOf(res.json().id);
    expect((await linesOf(e!.id)).slice(0, 3)).toEqual(['DR METAL_INVENTORY 800.00 10.000 g K18', 'DR METAL_INVENTORY 500.00 20.000 g K22', 'DR STONE_INVENTORY 200.00']);
    const piece = await pieceOf(res.json().id);
    const docs = [res.json().id as string, saleId(piece)];
    await sellAtCost(piece, { karat: 'K18', weightGrams: '10.000', costBasisUsd: '800.00', stoneCostAtSale: '200.00' });
    expect(await baseOf(docs, 'METAL_INVENTORY', 'K18')).toBe('0.00');
    expect(await gramsOf(docs, 'METAL_INVENTORY', 'K18')).toBe('0.000');
    expect(await baseOf(docs, 'STONE_INVENTORY')).toBe('0.00');
    expect(await baseOf(docs, 'METAL_INVENTORY', 'K22')).toBe('500.00');
  });

  it("the port of test_ap_reports' verify: a MIXED purchase (cash 1000 paid 300, gold 30 K21 owed) → AP and METAL_AP equal the supplier's balances", async () => {
    const s = await addSupplier(h.db);
    const res = await buy(s.id, {
      payment_mode: 'MIXED', total_cash_due: '1000.00', cash_paid_at_creation: '300.00', total_grams_due_by_karat: { K21: '30.000' }, items: [ringItem('1000.00', { karat: 'K21' })],
    });
    expect(res.statusCode).toBe(201);
    const bal = await h.db.select().from(supplierBalances).where(eq(supplierBalances.supplierId, s.id));
    expect(bal.map((b) => [b.unit, b.karat, b.balance]).sort()).toEqual([['CASH', '', '700.000'], ['GOLD', 'K21', '30.000']]);
    // credit-side accounts: net debit is minus what is owed
    const docs = [res.json().id as string];
    expect(await baseOf(docs, 'AP')).toBe('-700.00');
    expect(await gramsOf(docs, 'METAL_AP', 'K21')).toBe('-30.000');
    const [e] = await entriesOf(res.json().id);
    // 10 g of goods in against 30 g owed: clearing is debited the 20 g difference
    expect((await linesOf(e!.id)).at(-1)).toBe('DR METAL_CLEARING 0.00 20.000 g K21');
  });
});

describe('refusals roll the whole purchase back', () => {
  const rows = async () => ({
    purchases: await h.db.$count(supplierPurchases), products: await h.db.$count(products), lots: await h.db.$count(goldLots), ledger: await h.db.$count(inventoryLedger),
    balances: await h.db.$count(supplierBalances), gl: await glState(h.db),
  });
  const body = (extra: Record<string, unknown>) => ({ payment_mode: 'CASH', total_cash_due: '800.00', cash_paid_at_creation: '300.00', items: [ringItem('800.00')], ...extra });

  it("G10: occurred_at in a closed fiscal year → 409 'Fiscal year 2025 is closed.'; no purchase, piece, lot, stock, balance or ledger row", async () => {
    await openPeriodRow(h.db, 2025, 12);
    await h.db.transaction(async (tx) =>
      postEntry(tx, {
        entryDate: '2025-12-31', memo: 'close', sourceType: SOURCE.YEAR_CLOSE, sourceId: null, actorId: admin,
        lines: [{ accountId: await systemAccountId(h.db, 'CASH'), baseDebit: '1', moneyDebit: '1' }, { accountId: await systemAccountId(h.db, 'AP'), baseCredit: '1', moneyCredit: '1' }],
      }),
    );
    const s = await addSupplier(h.db);
    const before = await rows();
    const res = await buy(s.id, body({ occurred_at: '2025-06-15T10:00:00Z' }));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Fiscal year 2025 is closed.' });
    expect(await rows()).toEqual(before);
  });

  it("a closed month → 422 'Accounting period 2024-05 is CLOSED.'", async () => {
    await openPeriodRow(h.db, 2024, 5, 'CLOSED');
    const before = await rows();
    const res = await buy((await addSupplier(h.db)).id, body({ occurred_at: '2024-05-10T10:00:00Z' }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Accounting period 2024-05 is CLOSED.' });
    expect(await rows()).toEqual(before);
  });

  it("with AP and CASH both missing → 422 'GL system account AP not seeded'; nothing written", async () => {
    const s = await addSupplier(h.db);
    const before = await rows();
    const [ap, cash] = [await systemAccountId(h.db, 'AP'), await systemAccountId(h.db, 'CASH')];
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.systemKey, 'AP'));
    await h.db.update(glAccounts).set({ systemKey: null }).where(eq(glAccounts.systemKey, 'CASH'));
    try {
      const res = await buy(s.id, body({}));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toEqual({ detail: 'GL system account AP not seeded' });
      expect(await rows()).toEqual(before);
    } finally {
      await h.db.update(glAccounts).set({ systemKey: 'AP' }).where(eq(glAccounts.id, ap));
      await h.db.update(glAccounts).set({ systemKey: 'CASH' }).where(eq(glAccounts.id, cash));
    }
  });

  it('verifyGlChain and verifyInventoryChain stay ok', async () => {
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });
});
