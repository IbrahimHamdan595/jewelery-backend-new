import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buybackReceipt, buybackReceiptRow } from '../../../src/core/receipt.js';
import { getSettings } from '../../../src/core/settings.js';
import { settings } from '../../../src/db/schema.js';
import { addUser, adminCookie, cashierCookie, harness, type Harness } from '../../helpers/app.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { countQueries } from '../../helpers/gl.js';
import { addBuyback } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
});
afterAll(() => h.close());

const get = (url: string, cookie: string | null = cashier) =>
  h.app.inject({ method: 'GET', url: `/api/buybacks${url}`, headers: cookie ? { cookie } : {} });
type List = { items: { id: string }[]; total: number; page: number; page_size: number };
const ids = async (qs: string) => ((await get(qs)).json() as List).items.map((i) => i.id);
const detail = (res: { json(): unknown }) => (res.json() as { detail: unknown }).detail;

describe('access', () => {
  it('no session → 401 on all three; a cashier → 200; a trailing slash → 404', async () => {
    const b = await addBuyback(h.db);
    for (const u of ['', `/${b.id}`, `/${b.id}/receipt`]) {
      expect((await get(u, null)).statusCode).toBe(401);
      expect((await get(u)).statusCode).toBe(200);
      expect((await get(u, admin)).statusCode).toBe(200);
    }
    expect((await get('/')).statusCode).toBe(404);
  });
});

describe('list', () => {
  it('newest occurred_at first; two rows at one instant order by id DESC; total counts all matches', async () => {
    const a = await addBuyback(h.db, { id: 'ord-a', occurredAt: '2031-01-01T00:00:00Z', sellerName: 'ord' });
    const b = await addBuyback(h.db, { id: 'ord-b', occurredAt: '2031-01-01T00:00:00Z', sellerName: 'ord' });
    const c = await addBuyback(h.db, { id: 'ord-c', occurredAt: '2031-02-01T00:00:00Z', sellerName: 'ord' });
    const res = await get('?granularity=year&date=2031-06-01');
    const body = res.json() as List;
    expect([body.items.map((i) => i.id), body.total, body.page, body.page_size]).toEqual([[c.id, b.id, a.id], 3, 1, 20]);
    expect(Object.keys((body.items[0] ?? {}))).toEqual([
      'id', 'occurred_at', 'seller_name', 'seller_phone', 'cashier_id', 'kind', 'karat', 'weight_grams', 'quantity', 'coin_type_id', 'ounce_type_id',
      'result_lot_id', 'product_id', 'buy_price_usd', 'gold_rate_at_buy', 'buyback_margin_mode', 'buyback_margin_value', 'price_mode', 'notes',
    ]);
  });

  it("kind=COIN filters; kind=GOLD → 422 \"Invalid kind 'GOLD'\"; cashier_id filters exactly", async () => {
    const coin = await addUnitType(h.db, 'COIN');
    const bc = await addBuyback(h.db, { kind: 'COIN', coinTypeId: coin.id, quantity: 1, occurredAt: '2032-01-01T00:00:00Z' });
    const other = await addUser(h.db, { email: 'other-bb@example.test', password: 'Role-Pass-2026' });
    const bo = await addBuyback(h.db, { cashierId: other.id, occurredAt: '2032-01-02T00:00:00Z' });
    expect(await ids('?kind=COIN&granularity=year&date=2032-01-01')).toEqual([bc.id]);
    expect(await ids(`?cashier_id=${other.id}`)).toEqual([bo.id]);
    expect(await ids(`?cashier_id=${other.id.slice(1)}`)).toEqual([]);
    const bad = await get('?kind=GOLD');
    expect([bad.statusCode, detail(bad)]).toEqual([422, "Invalid kind 'GOLD'"]);
    expect((await get('?kind=coin')).statusCode).toBe(422);
  });

  it('granularity=day&date=2026-02-03 is the Beirut day: a row at 2026-02-02T22:30Z is in, one at 2026-02-03T22:30Z is out', async () => {
    const inn = await addBuyback(h.db, { occurredAt: '2026-02-02T22:30:00Z' });
    await addBuyback(h.db, { occurredAt: '2026-02-03T22:30:00Z' });
    expect(await ids('?granularity=day&date=2026-02-03')).toEqual([inn.id]);
  });

  it('summer (UTC+3): date=2026-07-15 includes 2026-07-14T21:00Z (00:00 Beirut) and excludes 2026-07-15T21:00Z', async () => {
    const inn = await addBuyback(h.db, { occurredAt: '2026-07-14T21:00:00Z' });
    await addBuyback(h.db, { occurredAt: '2026-07-15T21:00:00Z' });
    expect(await ids('?granularity=day&date=2026-07-15')).toEqual([inn.id]);
  });

  it("date=2026-02-30 → 422 \"Invalid date '2026-02-30'; expected YYYY-MM-DD\"; granularity alone → no filter", async () => {
    const bad = await get('?granularity=day&date=2026-02-30');
    expect([bad.statusCode, detail(bad)]).toEqual([422, "Invalid date '2026-02-30'; expected YYYY-MM-DD"]);
    const all = (await get('?granularity=day')).json() as List;
    const plain = (await get('')).json() as List;
    expect(all.total).toBe(plain.total);
    expect(all.total).toBeGreaterThan(1);
    // a date without a granularity filters nothing either
    expect(((await get('?date=2026-02-03')).json() as List).total).toBe(plain.total);
  });

  it('page_size 101 → 422 less_than_equal; page 0 → greater_than_equal; page 2 of size 2', async () => {
    const big = await get('?page_size=101');
    expect([big.statusCode, (detail(big) as { type: string }[])[0]?.type]).toEqual([422, 'less_than_equal']);
    expect(((detail(await get('?page=0')) as { type: string }[])[0])?.type).toBe('greater_than_equal');
    const rows = [];
    for (const d of ['01', '02', '03', '04', '05']) rows.push(await addBuyback(h.db, { occurredAt: `2033-03-${d}T12:00:00Z` }));
    const p2 = (await get('?granularity=year&date=2033-01-01&page=2&page_size=2')).json() as List;
    expect([p2.items.map((i) => i.id), p2.total, p2.page, p2.page_size]).toEqual([[rows[2]?.id, rows[1]?.id], 5, 2, 2]);
  });

  it('a NUL in any text query → 422', async () => {
    for (const k of ['kind', 'cashier_id', 'granularity', 'date']) expect((await get(`?${k}=a%00b`)).statusCode).toBe(422);
  });
});

describe('get', () => {
  it("returns the row; unknown → 404 'Buyback not found'; a 101-character id → 414; a NUL in the id → 422", async () => {
    const b = await addBuyback(h.db, { notes: 'hello' });
    const ok = await get(`/${b.id}`);
    expect([ok.statusCode, (ok.json() as { id: string; notes: string }).notes]).toEqual([200, 'hello']);
    const miss = await get('/nope');
    expect([miss.statusCode, detail(miss)]).toEqual([404, 'Buyback not found']);
    for (const suffix of ['', '/receipt']) {
      expect((await get(`/${'x'.repeat(101)}${suffix}`)).statusCode).toBe(414);
      expect((await get(`/a%00b${suffix}`)).statusCode).toBe(422);
    }
  });
});

describe('receipt', () => {
  it("a PURE_GOLD buyback → type BUYBACK, party seller, cashier_name the cashier's name, total '1200.00'", async () => {
    const [shop] = await h.db.select().from(settings).where(eq(settings.id, 'singleton'));
    const user = await addUser(h.db, { email: 'named-bb@example.test', password: 'Role-Pass-2026', name: 'Nora Cashier' });
    const b = await addBuyback(h.db, {
      kind: 'PURE_GOLD', karat: 'K21', weightGrams: '10.000', buyPriceUsd: '1200.00', cashierId: user.id, sellerName: 'Sam', sellerPhone: '555',
      occurredAt: '2026-02-03T10:00:00Z', notes: 'note',
    });
    const res = await get(`/${b.id}/receipt`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      type: 'BUYBACK', reference: b.id, issued_at: '2026-02-03T10:00:00Z',
      store: {
        name: shop?.storeName, name_ar: shop?.storeNameAr, logo_url: shop?.logoUrl, address: shop?.address || '', phone: shop?.phone || '',
        vat_number: shop?.vatNumber, footer: shop?.receiptFooter,
      },
      cashier_name: 'Nora Cashier', party: { role: 'seller', name: 'Sam', phone: '555' },
      lines: [{
        description: 'Pure Gold', description_ar: null, code: null, karat: '21K', weight_grams: '10.000', quantity: '1', unit_price: '1200.00',
        stone_value: null, line_total: '1200.00',
      }],
      totals: {
        subtotal: '1200.00', discount_percent: null, discount_amount: null, vat_percent: null, vat_amount: null, total_usd: '1200.00',
        total_lbp: null, lbp_exchange_rate: null,
      },
      payment_method: null, notes: 'note',
    });
    expect(Object.keys(res.json() as object)).toEqual([
      'type', 'reference', 'issued_at', 'store', 'cashier_name', 'party', 'lines', 'totals', 'payment_method', 'notes',
    ]);
  });

  it("a coin buyback → description the coin's name_en; a bar → the ounce's; a polished used piece → the product's name", async () => {
    const coin = await addUnitType(h.db, 'COIN', { nameEn: 'Lira Coin' });
    const bar = await addUnitType(h.db, 'OUNCE', { nameEn: 'Gold Bar' });
    const product = await addProduct(h.db, { nameEn: 'Polished Ring' });
    const line = async (over: Parameters<typeof addBuyback>[1]) => {
      const b = await addBuyback(h.db, over);
      const l = ((await get(`/${b.id}/receipt`)).json() as { lines: { description: string; quantity: string; unit_price: string }[] }).lines[0];
      return [l?.description, l?.quantity, l?.unit_price];
    };
    expect(await line({ kind: 'COIN', coinTypeId: coin.id, quantity: 3, buyPriceUsd: '100.00' })).toEqual(['Lira Coin', '3', '33.33']);
    expect(await line({ kind: 'OUNCE', ounceTypeId: bar.id, quantity: 2, buyPriceUsd: '90.00' })).toEqual(['Gold Bar', '2', '45.00']);
    expect(await line({ kind: 'USED_PRODUCT', productId: product.id })).toEqual(['Polished Ring', '1', '10.00']);
    expect(await line({ kind: 'USED_PRODUCT' })).toEqual(['Used Product', '1', '10.00']);
  });

  it("receipt of unknown → 404 'Buyback not found'", async () => {
    const res = await get('/nope/receipt');
    expect([res.statusCode, detail(res)]).toEqual([404, 'Buyback not found']);
  });

  it('the receipt is two queries (the row with its names, then the settings)', async () => {
    const b = await addBuyback(h.db, { kind: 'COIN', coinTypeId: (await addUnitType(h.db, 'COIN')).id, quantity: 1 });
    const { queries, result } = await countQueries(async () => {
      const row = await buybackReceiptRow(h.db, b.id);
      const cfg = await getSettings(h.db);
      return row && cfg ? buybackReceipt(row, cfg) : undefined;
    });
    expect([queries, result?.reference]).toEqual([2, b.id]);
  });
});
