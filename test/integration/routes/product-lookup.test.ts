import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentRate, readRateRow } from '../../../src/core/gold-rate.js';
import { getSettings } from '../../../src/core/settings.js';
import { priceProduct } from '../../../src/core/pricing.js';
import { products, settings } from '../../../src/db/schema.js';
import { heroPhotoUrl, LOOKUP_SQL } from '../../../src/routes/products/lookup.js';
import { adminCookie, cashierCookie, harness, roleCookie, seedRate, testConfig, type Harness } from '../../helpers/app.js';
import { addProduct } from '../../helpers/catalog.js';

let h: Harness;
let admin: string;
let cashier: string;

// The 1 s rate cache is per app and not exposed: the rate is seeded once before the first read, and every later
// change goes through the override routes, which clear the cache (no sleeps).
beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  await seedRate(h.db, { rate24k: '100.00' });
});
afterAll(() => h.close());

const lookup = (code: string, cookie: string | null = cashier) =>
  h.app.inject({ method: 'GET', url: `/api/products/lookup/${encodeURIComponent(code)}`, headers: cookie ? { cookie } : {} });
const setOverride = (rate: string) =>
  h.app.inject({ method: 'POST', url: '/api/gold-price/override', headers: { cookie: admin }, payload: { rate_24k: rate, reason: 'lookup test', confirm: true } }); // a doubled rate is a deliberate test move
const clearOverride = () => h.app.inject({ method: 'DELETE', url: '/api/gold-price/override', headers: { cookie: admin } });
const setMarkups = (k18: string, k21: string, k24: string) =>
  h.db.update(settings).set({ markupK18: k18, markupK21: k21, markupK24: k24 }).where(eq(settings.id, 'singleton'));

const RING = { code: 'RING-1', karat: 'K24' as const, weightGrams: '5.000', marginPercent: '10.00', makingCharge: '5.55', stoneValueUsd: '300.00', onHandQty: 3 };

// what Phase 10's checkout computes: the product locked, the rate and the settings read in the same transaction
const checkoutPrice = (id: string) =>
  h.db.transaction(async (tx) => {
    const [locked] = (await tx.execute<{ id: string }>(sql`SELECT id FROM products WHERE id = ${id} FOR NO KEY UPDATE`)).rows;
    expect(locked?.id).toBe(id);
    const rate = currentRate(await readRateRow(tx), testConfig().gold).rate24k;
    const cfg = await getSettings(tx);
    if (!cfg) throw new Error('no settings');
    const [p] = await tx.select().from(products).where(eq(products.id, id));
    if (!p) throw new Error('no product');
    return priceProduct(p, rate, cfg);
  });

describe('P1: priced like checkout', () => {
  it('P1: the scan price equals the checkout price for a stone ring', async () => {
    await setMarkups('0', '0', '0');
    const ring = await addProduct(h.db, RING);
    const res = await lookup('RING-1');
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual([
      'id', 'code', 'name_en', 'name_ar', 'karat', 'weight_grams', 'margin_percent', 'making_charge',
      'gold_rate_24k', 'purity_rate', 'final_price', 'on_hand_qty', 'photo_url',
    ]);
    expect(res.json()).toMatchObject({ id: ring.id, karat: 'K24', weight_grams: '5.000', margin_percent: null, making_charge: '5.55', gold_rate_24k: '100.00', purity_rate: '99.90', final_price: '855.00', on_hand_qty: 3, photo_url: null });

    const checkout = await checkoutPrice(ring.id);
    expect(checkout.finalPrice).toBe(res.json().final_price);
    expect(checkout.purityRate).toBe(res.json().purity_rate);
  });

  it('the margin is priced in but shown only to the back office', async () => {
    await setMarkups('0', '0', '0');
    await addProduct(h.db, { ...RING, code: 'RING-M' });
    for (const [role, margin] of [['CASHIER', null], ['SALES', null], ['ADMIN', '10.00'], ['ACCOUNTANT', '10.00']] as const) {
      const res = await lookup('RING-M', await roleCookie(h.app, h.db, role));
      expect(res.json(), role).toMatchObject({ margin_percent: margin, final_price: '855.00' });
    }
  });

  it('lookup and checkout agree for every karat with distinct markups 1/2/3 (each markup column pinned)', async () => {
    await setMarkups('1.00', '2.00', '3.00');
    for (const karat of ['K18', 'K21', 'K22', 'K24'] as const) {
      const p = await addProduct(h.db, { code: `PAR-${karat}`, karat, weightGrams: '3.333', marginPercent: '12.50', makingCharge: '7.77', stoneValueUsd: '10.10' });
      const checkout = await checkoutPrice(p.id);
      expect((await lookup(p.code)).json()).toMatchObject({ final_price: checkout.finalPrice, purity_rate: checkout.purityRate });
    }
  });

  it("a K18 chain with markup_k18 1.50 at 100 → purity_rate '75.00', final '458.30'", async () => {
    await setMarkups('1.50', '0', '0');
    // REF-CHAIN-0001: (75.00 + 1.50) x 4.8 = 367.20; + 18% = 433.296; + 25.00 = 458.296 -> 458.30 half-up
    await addProduct(h.db, { code: 'CHAIN-18', karat: 'K18', weightGrams: '4.800', marginPercent: '18.00', makingCharge: '25.00', stoneValueUsd: null });
    expect(await lookup('CHAIN-18').then((r) => r.json())).toMatchObject({ purity_rate: '75.00', final_price: '458.30' });
  });

  it('K22 takes no markup', async () => {
    await setMarkups('1.00', '2.00', '3.00');
    await addProduct(h.db, { code: 'K22-1', karat: 'K22', weightGrams: '5.000', marginPercent: '0.00', makingCharge: '0.00', stoneValueUsd: null });
    await addProduct(h.db, { code: 'K21-1', karat: 'K21', weightGrams: '5.000', marginPercent: '0.00', makingCharge: '0.00', stoneValueUsd: null });
    expect((await lookup('K22-1')).json().final_price).toBe('458.50'); // 91.70 x 5
    expect((await lookup('K21-1')).json().final_price).toBe('447.50'); // (87.50 + 2.00) x 5
    await addProduct(h.db, { code: 'K24-1', karat: 'K24', weightGrams: '5.000', marginPercent: '0.00', makingCharge: '0.00', stoneValueUsd: null });
    expect((await lookup('K24-1')).json().final_price).toBe('514.50'); // (99.90 + 3.00) x 5
    await addProduct(h.db, { code: 'K18-1', karat: 'K18', weightGrams: '5.000', marginPercent: '0.00', makingCharge: '0.00', stoneValueUsd: null });
    expect((await lookup('K18-1')).json().final_price).toBe('380.00'); // (75.00 + 1.00) x 5
  });

  it('a settings markup change shows on the next scan (only the rate is cached)', async () => {
    await setMarkups('0', '0', '0');
    await addProduct(h.db, { code: 'MK-1', karat: 'K18', weightGrams: '2.000', marginPercent: '0.00', makingCharge: '0.00', stoneValueUsd: null });
    expect((await lookup('MK-1')).json().final_price).toBe('150.00');
    await setMarkups('5.00', '0', '0');
    expect((await lookup('MK-1')).json().final_price).toBe('160.00');
  });

  it('a new override set through /api/gold-price/override shows on the next scan', async () => {
    await setMarkups('0', '0', '0');
    await addProduct(h.db, { code: 'OV-1', karat: 'K24', weightGrams: '1.000', marginPercent: '0.00', makingCharge: '0.00', stoneValueUsd: null });
    expect((await lookup('OV-1')).json()).toMatchObject({ gold_rate_24k: '100.00', final_price: '99.90' });
    expect((await setOverride('200')).statusCode).toBe(200);
    expect((await lookup('OV-1')).json()).toMatchObject({ gold_rate_24k: '200.00', final_price: '199.80' });
    expect((await clearOverride()).statusCode).toBe(200);
    expect((await lookup('OV-1')).json().gold_rate_24k).toBe('100.00');
  });
});

describe('photos', () => {
  const photoUrl = async (code: string, photos: unknown) => {
    await addProduct(h.db, { code, photos });
    return (await lookup(code)).json().photo_url;
  };
  it('photo_url is the hero', async () => {
    expect(await photoUrl('PH-1', [{ url: 'https://cdn/a.jpg', isHero: false, order: 0 }, { url: 'https://cdn/hero.jpg', isHero: true, order: 1 }])).toBe('https://cdn/hero.jpg');
  });
  it('else the first photo', async () => {
    expect(await photoUrl('PH-2', [{ url: 'https://cdn/only.jpg', order: 0 }, { url: 'https://cdn/b.jpg', order: 1 }])).toBe('https://cdn/only.jpg');
  });
  it('else null', async () => {
    expect(await photoUrl('PH-3', [])).toBeNull();
  });
  it('heroPhotoUrl tolerates anything stored', () => {
    expect([heroPhotoUrl(null), heroPhotoUrl({}), heroPhotoUrl([null, { url: 'u' }]), heroPhotoUrl([{ isHero: true }])]).toEqual([null, null, null, null]);
    expect(heroPhotoUrl([{ url: 'a' }, { url: 'h', isHero: true }])).toBe('h');
  });
});

describe('not available', () => {
  const notAvailable = async (code: string) => {
    const res = await lookup(code);
    expect([res.statusCode, res.json()]).toEqual([404, { detail: `Product '${code}' not available` }]);
  };
  it('unknown', () => notAvailable('NOPE'));
  it('SOLD', async () => {
    await addProduct(h.db, { code: 'S-1', status: 'SOLD' });
    await notAvailable('S-1');
  });
  it('inactive', async () => {
    await addProduct(h.db, { code: 'I-1', isActive: false });
    await notAvailable('I-1');
  });
  it('MELTED', async () => {
    await addProduct(h.db, { code: 'M-1', status: 'MELTED' });
    await notAvailable('M-1');
  });
});

describe('access and input', () => {
  it('a cashier scans; no session → 401', async () => {
    await addProduct(h.db, { code: 'AC-1' });
    expect((await lookup('AC-1', cashier)).statusCode).toBe(200);
    const res = await lookup('AC-1', null);
    expect([res.statusCode, res.json()]).toEqual([401, { detail: 'Not authenticated' }]);
  });

  it('a trailing slash → 404', async () => {
    await addProduct(h.db, { code: 'TS-1' });
    const res = await h.app.inject({ method: 'GET', url: '/api/products/lookup/TS-1/', headers: { cookie: cashier } });
    expect(res.statusCode).toBe(404);
  });

  it('a NUL in the code → 422 value_error, a code over 100 characters → 414', async () => {
    const nul = await lookup('A\0B');
    expect(nul.statusCode).toBe(422);
    expect(nul.json().detail[0].type).toBe('value_error');
    expect((await lookup('x'.repeat(101))).statusCode).toBe(414);
  });

  it('the lookup uses products_code_key', async () => {
    const plan = await h.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const { rows } = await tx.execute<{ 'QUERY PLAN': unknown }>(sql`EXPLAIN (FORMAT JSON) ${LOOKUP_SQL('RING-1')}`);
      return JSON.stringify(rows);
    });
    expect(plan).toContain('products_code_key');
  });
});

describe('no rate', () => {
  it('→ 503 NO_RATE_DETAIL; an unknown code with no rate is still 404', async () => {
    const empty = await harness();
    try {
      await addProduct(empty.db, { code: 'NR-1' });
      const c = await cashierCookie(empty.app, empty.db);
      const get = (code: string) => empty.app.inject({ method: 'GET', url: `/api/products/lookup/${code}`, headers: { cookie: c } });
      const a = await get('NR-1');
      expect([a.statusCode, a.json()]).toEqual([503, { detail: 'No gold rate available yet. Refresh the rate or set an override.' }]);
      const b = await get('UNKNOWN');
      expect([b.statusCode, b.json()]).toEqual([404, { detail: "Product 'UNKNOWN' not available" }]);
    } finally {
      await empty.close();
    }
  });
});
