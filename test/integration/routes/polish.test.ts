import { and, asc, count, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { epochMicros } from '../../../src/core/datetime-out.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { ITEM_CODE_SEQUENCE } from '../../../src/core/item-code.js';
import type { Karat } from '../../../src/core/karat.js';
import { polishBuyback } from '../../../src/core/polish.js';
import { goldLots, goldRateOverrides, inventoryLedger, products, walkinBuybacks } from '../../../src/db/schema.js';
import { productOut } from '../../../src/routes/products/schemas.js';
import { adminCookie, cashierCookie, harness, heldNoKeyUpdate, holdRowLock, queued, race, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addCategory, addLot, addProduct, firstUserId } from '../../helpers/catalog.js';
import { addBuyback } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let adminUser: string;

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  adminUser = await firstUserId(h.db);
});
afterAll(() => h.close());

type Res = Awaited<ReturnType<Harness['app']['inject']>>;
const post = (body: Record<string, unknown>, cookie: string | null = admin): Promise<Res> =>
  h.app.inject({ method: 'POST', url: '/api/polish', headers: cookie ? { cookie } : {}, payload: body });
const melt = (buybackId: string): Promise<Res> =>
  h.app.inject({ method: 'POST', url: '/api/melts', headers: { cookie: admin }, payload: { walkin_buyback_id: buybackId } });
const refused = (res: Res, status: number) => {
  expect(res.statusCode).toBe(status);
  return res.json().detail as unknown;
};
const issue0 = (res: Res) => (refused(res, 422) as Array<{ type: string; loc: unknown[]; msg: string }>)[0]!;

/** A pending K18 6.000 g used piece bought at 300.00 from 'Walk-in Seller', unless overridden. */
const used = (over: Partial<typeof walkinBuybacks.$inferInsert> = {}) =>
  addBuyback(h.db, { sellerName: 'Walk-in Seller', karat: 'K18', weightGrams: '6.000', buyPriceUsd: '300.00', ...over });
/** The admin's polish form: Python's required fields, plus `over`. */
const form = (buybackId: string, over: Record<string, unknown> = {}) => ({
  walkin_buyback_id: buybackId, name_en: 'Polished ring', name_ar: 'خاتم', category: 'Rings', margin_percent: '12.50', making_charge: '15.00', ...over,
});

const productRow = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!;
const buybackRow = async (id: string) => (await h.db.select().from(walkinBuybacks).where(eq(walkinBuybacks.id, id)))[0]!;
const productsFrom = (buybackId: string) =>
  h.db.select().from(products).where(and(eq(products.sourceRefType, 'walkin_buyback'), eq(products.sourceRefId, buybackId)));
const lotsFrom = (buybackId: string) =>
  h.db.select().from(goldLots).where(and(eq(goldLots.sourceRefType, 'walkin_buyback'), eq(goldLots.sourceRefId, buybackId)));
const ledgerOf = (refId: string) => h.db.select().from(inventoryLedger).where(eq(inventoryLedger.refId, refId)).orderBy(asc(inventoryLedger.occurredAt));
const ledgerCount = async () => (await h.db.select({ n: count() }).from(inventoryLedger))[0]!.n;
/** The code the karat's product sequence handed out last. */
async function lastCode(karat: Karat): Promise<string> {
  const { rows } = await h.db.execute<{ n: string }>(sql`SELECT last_value AS n FROM ${sql.identifier(ITEM_CODE_SEQUENCE.PRODUCT[karat])}`);
  return `FN-${karat.slice(1)}K-${String(rows[0]!.n).padStart(4, '0')}`;
}

/** Every row a polish could touch: lot and ledger counts, and every product and buyback as stored. */
async function state() {
  return {
    lots: (await h.db.select({ n: count() }).from(goldLots))[0]!.n,
    ledger: await ledgerCount(),
    products: await h.db.select().from(products).orderBy(products.id),
    buybacks: await h.db.select().from(walkinBuybacks).orderBy(walkinBuybacks.id),
  };
}
async function writesNothing(fn: () => Promise<unknown>): Promise<void> {
  const before = await state();
  await fn();
  expect(await state()).toEqual(before);
}

describe('access', () => {
  it("no session → 401 'Not authenticated'; a cashier → 403 'Admin access required' (valid body); nothing written", async () => {
    const b = await used();
    await writesNothing(async () => {
      expect([refused(await post(form(b.id), null), 401)]).toEqual(['Not authenticated']);
      expect([refused(await post(form(b.id), cashier), 403)]).toEqual(['Admin access required']);
    });
    expect((await post(form(b.id))).statusCode).toBe(201);
  });

  it('POST /api/polish/ → 404; nothing written', async () => {
    const b = await used();
    await writesNothing(async () => {
      const res = await h.app.inject({ method: 'POST', url: '/api/polish/', headers: { cookie: admin }, payload: form(b.id) });
      expect(res.statusCode).toBe(404);
    });
  });

  it('a NUL in any text field → 422 value_error at that key; nothing written', async () => {
    const b = await used();
    await writesNothing(async () => {
      for (const field of ['walkin_buyback_id', 'name_en', 'name_ar', 'category', 'category_id', 'override_karat', 'notes']) {
        expect(issue0(await post(form(b.id, { [field]: 'a\u0000b' }))), field).toMatchObject({ type: 'value_error', loc: ['body', field] });
      }
    });
  });

  it("no path parameter, so no 414: a 3000-character walkin_buyback_id → 404 'Buyback … not found'; nothing written", async () => {
    const long = 'x'.repeat(3000);
    await writesNothing(async () => expect(refused(await post(form(long)), 404)).toBe(`Buyback ${long} not found`));
  });
});

describe('a used buyback becomes a product', () => {
  it("K18 6.000 g bought at 300.00, override 5.800 → 201 {walkin_buyback_id, product: ProductOut}; the product FN-18K-<next in the K18 sequence>, 5.800 g, K18, used, cost '300.00', AVAILABLE, 1 on hand, active, walkin_buyback/id", async () => {
    const b = await used();
    const photos = [{ url: 'https://x.test/a.jpg', isHero: true, order: 0 }];
    const res = await post(form(b.id, { override_weight_grams: '5.800', photos }));
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['walkin_buyback_id', 'product']);
    const row = await productRow(body.product.id);
    expect(body).toEqual({ walkin_buyback_id: b.id, product: productOut(row) });
    expect(row).toEqual({
      id: body.product.id, code: await lastCode('K18'), nameEn: 'Polished ring', nameAr: 'خاتم', category: 'Rings', categoryId: null,
      karat: 'K18', weightGrams: '5.800', marginPercent: '12.50', makingCharge: '15.00', photos, isActive: true, isUsed: true,
      costBasisUsd: '300.00', status: 'AVAILABLE', onHandQty: 1, minStockQty: null, sourceRefType: 'walkin_buyback', sourceRefId: b.id,
      stoneValueUsd: null, stoneCostUsd: null, stoneCarats: null, stoneCount: null, stoneCert: null, stoneNote: null,
      createdAt: expect.any(String), updatedAt: expect.any(String),
    });
    expect(row.code).toMatch(/^FN-18K-\d{4}$/);
  });

  it("the buyback gains only product_id; one POLISH row (walkin_buyback/id, by the admin) {product_id, product_code, karat 'K18', weight_grams '5.800', cost_basis_usd '300.00', seller_name, weight_override true, karat_override false, notes}; nothing else in the ledger; chain intact", async () => {
    const b = await used();
    const before = await ledgerCount();
    // sent as '5.8': the payload prints the column's '5.800' (Python printed the input as sent)
    const product = (await post(form(b.id, { override_weight_grams: '5.8', notes: 'polished, 0.2 g lost' }))).json().product;
    expect(await buybackRow(b.id)).toEqual({ ...b, productId: product.id });
    expect(await ledgerCount()).toBe(before + 1);
    const [polish] = await ledgerOf(b.id);
    expect(polish).toMatchObject({ eventType: INVENTORY_EVENT.POLISH, refType: 'walkin_buyback', refId: b.id, actorUserId: adminUser });
    expect(polish!.payload).toEqual({
      product_id: product.id, product_code: product.code, karat: 'K18', weight_grams: '5.800', cost_basis_usd: '300.00', seller_name: 'Walk-in Seller',
      weight_override: true, karat_override: false, notes: 'polished, 0.2 g lost',
    });
    expect(await ledgerOf(product.id)).toEqual([]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("a body without name_ar stores ''", async () => {
    const b = await used();
    const body: Record<string, unknown> = form(b.id);
    delete body.name_ar;
    const res = await post(body);
    expect(res.statusCode).toBe(201);
    expect((await productsFrom(b.id))[0]?.nameAr).toBe('');
  });

  it("no override → the buyback's 6.000 g and K18, both flags false, notes null", async () => {
    const b = await used();
    const product = (await post(form(b.id))).json().product;
    expect(product).toMatchObject({ karat: 'K18', weight_grams: '6.000', cost_basis_usd: '300.00' });
    expect((await ledgerOf(b.id))[0]!.payload).toMatchObject({ karat: 'K18', weight_grams: '6.000', weight_override: false, karat_override: false, notes: null });
  });

  it("override_karat K22 → a K22 product coded from the K22 sequence (FN-22K-…), karat_override true; '' keeps K18 yet flags karat_override (ruling 17)", async () => {
    const [b, c] = [await used(), await used()];
    const k22 = (await post(form(b.id, { override_karat: 'K22' }))).json().product;
    expect(k22).toMatchObject({ karat: 'K22', code: await lastCode('K22'), weight_grams: '6.000' });
    expect((await ledgerOf(b.id))[0]!.payload).toMatchObject({ karat: 'K22', karat_override: true, weight_override: false });
    const kept = (await post(form(c.id, { override_karat: '' }))).json().product;
    expect(kept).toMatchObject({ karat: 'K18', code: await lastCode('K18') });
    expect((await ledgerOf(c.id))[0]!.payload).toMatchObject({ karat: 'K18', karat_override: true });
  });

  it("override_karat 'k22' → 422 \"Invalid karat 'k22'\"; nothing written", async () => {
    const b = await used();
    await writesNothing(async () => expect(refused(await post(form(b.id, { override_karat: 'k22' })), 422)).toBe("Invalid karat 'k22'"));
  });

  it("the product is found by the till lookup and can be sold: GET /api/products/lookup/{code} → 200, on_hand_qty 1", async () => {
    await h.db.delete(goldRateOverrides);
    await h.db.insert(goldRateOverrides).values({ id: newId(), rate24K: '100.00', setBy: 'admin', isActive: true });
    h.app.goldRates.invalidate(); // R15: the 1 s cache may hold the previous test's rate
    const b = await used();
    const product = (await post(form(b.id))).json().product;
    const look = await h.app.inject({ method: 'GET', url: `/api/products/lookup/${product.code}`, headers: { cookie: cashier } });
    expect([look.statusCode, look.json().id, look.json().on_hand_qty]).toEqual([200, product.id, 1]);
  });

  it("category_id '' → null (ruling 12); a real category's id is stored", async () => {
    const [b, c, cat] = [await used(), await used(), await addCategory(h.db)];
    expect((await post(form(b.id, { category_id: '' }))).json().product.category_id).toBeNull();
    expect((await post(form(c.id, { category_id: cat.id }))).json().product.category_id).toBe(cat.id);
  });

  it("category_id 'no-such' → 422 'Category not found'; no product, buyback unchanged, no ledger row", async () => {
    const b = await used();
    await writesNothing(async () => expect(refused(await post(form(b.id, { category_id: 'no-such' })), 422)).toBe('Category not found'));
  });

  it('polishBuyback returns the buyback as locked (product_id still null), `from` = the bought karat and grams, and the POLISH row’s occurredAt (ruling 4)', async () => {
    const b = await used();
    const r = await h.db.transaction((tx) =>
      polishBuyback(tx, { ...form(b.id), category_id: null, photos: [], override_weight_grams: '5.800', override_karat: 'K22', notes: null, actorId: adminUser }),
    );
    expect(r.buyback).toEqual(b);
    expect(r.from).toEqual({ karat: 'K18', grams: '6.000' });
    expect(r.product).toMatchObject({ karat: 'K22', weightGrams: '5.800' });
    expect(epochMicros(r.occurredAt)).toBe(epochMicros((await ledgerOf(b.id))[0]!.occurredAt!));
  });
});

describe("refusals, in Python's order, with nothing written", () => {
  it("again → 409 'This buyback has already been polished'", async () => {
    const b = await used();
    expect((await post(form(b.id))).statusCode).toBe(201);
    await writesNothing(async () => expect(refused(await post(form(b.id)), 409)).toBe('This buyback has already been polished'));
  });

  it("a melted one (through POST /api/melts) → 409 'This buyback was already melted — cannot polish'", async () => {
    const b = await used();
    expect((await melt(b.id)).statusCode).toBe(201);
    await writesNothing(async () => expect(refused(await post(form(b.id)), 409)).toBe('This buyback was already melted — cannot polish'));
  });

  it("PURE_GOLD → 409 'Only USED_PRODUCT buybacks can be polished; this buyback is kind=PURE_GOLD.'", async () => {
    const b = await used({ kind: 'PURE_GOLD', priceMode: 'FORMULA' });
    await writesNothing(async () =>
      expect(refused(await post(form(b.id)), 409)).toBe('Only USED_PRODUCT buybacks can be polished; this buyback is kind=PURE_GOLD.'),
    );
  });

  it.each([['karat', { karat: null }], ['weight', { weightGrams: null }]])("null %s → 422 'USED_PRODUCT buyback missing weight or karat — cannot polish'", async (_, over) => {
    const b = await used(over);
    await writesNothing(async () => expect(refused(await post(form(b.id)), 422)).toBe('USED_PRODUCT buyback missing weight or karat — cannot polish'));
  });

  it("unknown → 404 'Buyback no-such-buyback not found'", async () => {
    await writesNothing(async () => expect(refused(await post(form('no-such-buyback')), 404)).toBe('Buyback no-such-buyback not found'));
  });

  it('the order: kind before product_id, product_id before result_lot_id, result_lot_id before the null karat', async () => {
    const [p, lot] = [await addProduct(h.db), await addLot(h.db)];
    const coin = await used({ kind: 'COIN', karat: null, productId: p.id });
    const both = await used({ productId: p.id, resultLotId: lot.id });
    const meltedNoKarat = await used({ resultLotId: lot.id, karat: null });
    await writesNothing(async () => {
      expect(refused(await post(form(coin.id)), 409)).toBe('Only USED_PRODUCT buybacks can be polished; this buyback is kind=COIN.');
      expect(refused(await post(form(both.id)), 409)).toBe('This buyback has already been polished');
      expect(refused(await post(form(meltedNoKarat.id)), 409)).toBe('This buyback was already melted — cannot polish');
    });
  });
});

describe('fields', () => {
  it('missing required fields → 422 missing in the schema order', async () => {
    const res = await post({});
    expect(res.statusCode).toBe(422);
    expect(res.json().detail.map((d: { loc: unknown[]; type: string }) => [d.loc[1], d.type])).toEqual([
      ['walkin_buyback_id', 'missing'], ['name_en', 'missing'], ['category', 'missing'], ['margin_percent', 'missing'], ['making_charge', 'missing'],
    ]);
  });

  const long = 'x'.repeat(256);
  it.each<[string, Record<string, unknown>, string, unknown[]]>([
    ["name_en ''", { name_en: '' }, 'string_too_short', ['body', 'name_en']],
    ["category ''", { category: '' }, 'string_too_short', ['body', 'category']],
    ['margin_percent -1', { margin_percent: '-1' }, 'greater_than_equal', ['body', 'margin_percent']],
    ['making_charge -1', { making_charge: '-1' }, 'greater_than_equal', ['body', 'making_charge']],
    ['margin_percent 1000.00 (numeric(5,2))', { margin_percent: '1000.00' }, 'decimal_whole_digits', ['body', 'margin_percent']],
    ['a 256-character category', { category: long }, 'string_too_long', ['body', 'category']],
    ['a 256-character name_en', { name_en: long }, 'string_too_long', ['body', 'name_en']],
    ['a 256-character name_ar', { name_ar: long }, 'string_too_long', ['body', 'name_ar']],
    ['a 256-character category_id', { category_id: long }, 'string_too_long', ['body', 'category_id']],
    ["photos [{url: 'javascript:…'}]", { photos: [{ url: 'javascript:alert(1)' }] }, 'url_scheme', ['body', 'photos', 0, 'url']],
    ["override_weight_grams '0'", { override_weight_grams: '0' }, 'greater_than', ['body', 'override_weight_grams']],
    ["override_weight_grams '1.0005'", { override_weight_grams: '1.0005' }, 'decimal_max_places', ['body', 'override_weight_grams']],
  ])('%s → 422 %s; nothing written', async (_, over, type, loc) => {
    const b = await used();
    await writesNothing(async () => expect(issue0(await post(form(b.id, over)))).toMatchObject({ type, loc }));
  });
});

describe('races (Review Focus 2, owner decision 4a): a melt and a polish of one piece queue on the buyback row', () => {
  it("a melt queued first, then a polish → the melt 201; the polish 409 'This buyback was already melted — cannot polish'; result_lot_id set, product_id null; one lot, no product; chain intact", async () => {
    const b = await used();
    const [m, pol] = await queued(h, 'walkin_buybacks', b.id, () => melt(b.id), () => post(form(b.id)));
    expect(m.statusCode).toBe(201);
    expect([pol.statusCode, pol.json()]).toEqual([409, { detail: 'This buyback was already melted — cannot polish' }]);
    expect(await buybackRow(b.id)).toEqual({ ...b, resultLotId: m.json().id });
    expect(await lotsFrom(b.id)).toHaveLength(1);
    expect(await productsFrom(b.id)).toEqual([]);
    expect((await ledgerOf(b.id)).map((r) => r.eventType)).toEqual([INVENTORY_EVENT.MELT]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("a polish queued first, then a melt → the polish 201; the melt 409 'This buyback was already polished into a product — cannot melt.'; product_id set, result_lot_id null; one product, no lot; chain intact", async () => {
    const b = await used();
    const [pol, m] = await queued(h, 'walkin_buybacks', b.id, () => post(form(b.id)), () => melt(b.id));
    expect(pol.statusCode).toBe(201);
    expect([m.statusCode, m.json()]).toEqual([409, { detail: 'This buyback was already polished into a product — cannot melt.' }]);
    expect(await buybackRow(b.id)).toEqual({ ...b, productId: pol.json().product.id });
    expect(await productsFrom(b.id)).toHaveLength(1);
    expect(await lotsFrom(b.id)).toEqual([]);
    expect((await ledgerOf(b.id)).map((r) => r.eventType)).toEqual([INVENTORY_EVENT.POLISH]);
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it("two polishes of one piece → one 201, one 409 'This buyback has already been polished'; one product", async () => {
    const b = await used();
    const res = await race(h, 'walkin_buybacks', b.id, () => [post(form(b.id)), post(form(b.id))]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: 'This buyback has already been polished' });
    const made = await productsFrom(b.id);
    expect(made).toHaveLength(1);
    expect((await buybackRow(b.id)).productId).toBe(made[0]!.id);
  });
});

describe('locks', () => {
  it('the order is the business row, then the chain head: a polish waiting on the head already holds the buyback, in NO KEY UPDATE (a KEY SHARE probe gets through)', async () => {
    const b = await used();
    // appendChainRow locks the head WHERE id = 1 (chain-append.ts; seed.ts inserts id 1)
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: Promise<Res> | undefined;
    try {
      res = post(form(b.id));
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'walkin_buybacks', b.id);
    } finally {
      await hold.release();
    }
    expect((await res!).statusCode).toBe(201);
  });
});
