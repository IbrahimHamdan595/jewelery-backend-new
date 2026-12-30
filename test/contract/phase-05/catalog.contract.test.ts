import { existsSync, readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { UNSUPPORTED_IMAGE_DETAIL } from '../../../src/core/image-type.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { testConfig } from '../../helpers/app.js';
import {
  node422,
  noContentType,
  nullInputs,
  replayRecording,
  runSqlFile,
  seedReferenceUsers,
  type PlannedDifferences,
  type RecordedResponse,
  type Recording,
} from '../../helpers/contract.js';
import { createTestDatabase, templateName, urlFor, withAdmin } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099, R2 blank) after reset-ref.sql and seed-catalog.sql on a
// fresh start of the reference. Node gets the same users and the same seed file, loaded with runSqlFile.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

const NO_204_CT = 'a 204 has no content type in Node; Starlette labels it application/json';
const REDACTION = '422 redaction: a missing field echoes its container in FastAPI, null in Node';
const I4 = 'I4: a limit on every catalog number';
const json = (status: number, body: unknown) => (): RecordedResponse => ({ status, contentType: 'application/json', body });
const detail422 = (what: string) => json(422, { detail: what });
const invalidKarat = detail422("Invalid karat 'K99'");
const GE0 = ['greater_than_equal', 'Input should be greater than or equal to 0'] as const;
const GT0 = ['greater_than', 'Input should be greater than 0'] as const;
const THREE_PLACES = ['decimal_max_places', 'Decimal input should have no more than 3 decimal places'] as const;
const KARAT_ORDER = ['K18', 'K21', 'K22', 'K24'];

const sortedByKarat = (r: RecordedResponse): RecordedResponse => {
  const body = r.body as { by_karat: { karat: string }[] };
  return { ...r, body: { ...body, by_karat: [...body.by_karat].sort((a, b) => KARAT_ORDER.indexOf(a.karat) - KARAT_ORDER.indexOf(b.karat)) } };
};

// audit #4: what a piece cost is the shop's margin, so the counter reads products without it (Python showed it to a cashier)
const hideCost = (r: RecordedResponse): RecordedResponse => ({
  ...r,
  body: { ...(r.body as { items: object[] }), items: (r.body as { items: object[] }).items.map((i) => ({ ...i, cost_basis_usd: null, stone_cost_usd: null, margin_percent: null })) },
});

const hideOne = (keys: string[]) => (r: RecordedResponse): RecordedResponse => ({ ...r, body: { ...(r.body as object), ...Object.fromEntries(keys.map((k) => [k, null])) } });

const UNIT_MARGIN = 'the margin is confidential: a cashier reads a coin or bar without its margin and markup';
const NO_UNIT_MARGIN = { markup_per_gram: null, margin_mode: null, margin_value: null };

const planned: PlannedDifferences = {
  'product-as-cashier': { why: 'a cashier reads a product without its margin or cost (audit #4)', expect: hideOne(['cost_basis_usd', 'stone_cost_usd', 'margin_percent']) },
  'lookup-chain': { why: 'a cashier scans a piece without seeing its margin', expect: hideOne(['margin_percent']) },
  'products-as-cashier': { why: 'a cashier reads products without cost_basis_usd, stone_cost_usd and margin_percent (audit #4)', expect: hideCost },
  'coins-as-cashier': {
    why: UNIT_MARGIN,
    expect: (r) => ({ ...r, body: { ...(r.body as { items: object[] }), items: (r.body as { items: object[] }).items.map((i) => ({ ...i, ...NO_UNIT_MARGIN })) } }),
  },
  'coin-as-cashier': { why: UNIT_MARGIN, expect: hideOne(Object.keys(NO_UNIT_MARGIN)) },
  'category-delete-soft': { why: NO_204_CT, expect: noContentType },
  'category-hard-delete': { why: NO_204_CT, expect: noContentType },
  'product-delete-soft': { why: NO_204_CT, expect: noContentType },
  'product-hard-delete': { why: NO_204_CT, expect: noContentType },
  'ounce-delete': { why: NO_204_CT, expect: noContentType },
  'category-create-missing-name': { why: REDACTION, expect: nullInputs },
  'product-create-missing-fields': { why: REDACTION, expect: nullInputs },
  'lot-totals-after': { why: 'stable order: by_karat is ordered by karat (Python: hash order)', expect: sortedByKarat },
  'coin-price': {
    why: 'a unit is priced at its karat, as a product is (Python: every unit at 24K, 822.00 for this K22 lira); a cashier sees no margin_amount',
    expect: (r) => ({ ...r, body: { ...(r.body as object), effective_rate: '93.20', metal_value: '745.60', margin_amount: null, final_price: '755.60' } }),
  },
  'ounce-price': {
    why: 'a unit is priced at its karat, as a product is: K24 is 0.999 (Python: 3172.51); a cashier sees no margin_amount',
    expect: (r) => ({ ...r, body: { ...(r.body as object), effective_rate: '99.90', metal_value: '3107.19', margin_amount: null, final_price: '3169.33' } }),
  },
  'lookup-ring': {
    why: 'P1: the lookup final_price includes stone_value_usd (Python 555.00)',
    expect: (r) => ({ ...r, body: { ...(r.body as object), final_price: '855.00' } }),
  },
  'products-search-wildcard': {
    why: 'search treats % literally (Python: a wildcard that matches everything)',
    expect: json(200, { items: [], total: 0, page: 1, page_size: 20 }),
  },
  'products-bad-karat': { why: 'I4: an unknown karat is a 422 (Python answers 500)', expect: invalidKarat },
  'lots-bad-karat': { why: 'I4: an unknown karat is a 422 (Python answers 500)', expect: invalidKarat },
  'product-create-bad-karat': { why: 'I4: an unknown karat is a 422 (Python answers 500)', expect: invalidKarat },
  'product-update-bad-karat': { why: 'I4: an unknown karat is a 422 (Python answers 500)', expect: invalidKarat },
  'lots-bad-source': { why: 'an unknown lot source is a 422 (Python answers 500)', expect: detail422("Invalid source 'GIFT'") },
  'lots-page-size-200': {
    why: 'open point 2: lots page_size up to 200 (Python 422 above 100)',
    expect: () => ({ ...step('lots-list-final'), body: { ...(step('lots-list-final').body as object), page_size: 200 } }),
  },
  'product-create-negative-weight': { why: `${I4}; Python saves it`, expect: node422('weight_grams', ...GT0, -5, { gt: 0 }) },
  'product-create-four-places': { why: `${I4}; Python saves 1.235`, expect: node422('weight_grams', ...THREE_PLACES, '1.2345', { decimal_places: 3 }) },
  'product-create-negative-qty': { why: `${I4}; Python saves -1`, expect: node422('on_hand_qty', ...GE0, -1, { ge: 0 }) },
  'product-create-huge-qty': {
    why: `${I4}; Python answers 500`,
    expect: node422('on_hand_qty', 'less_than_equal', 'Input should be less than or equal to 2147483647', 3000000000, { le: 2147483647 }),
  },
  'product-create-negative-margin': { why: `${I4}; Python saves it`, expect: node422('margin_percent', ...GE0, -5, { ge: 0 }) },
  'product-create-unknown-category': { why: 'an unknown category_id is a 422 (Python answers 500)', expect: detail422('Category not found') },
  'product-update-quantity': {
    why: 'I2: PATCH ignores on_hand_qty (Python sets 99)',
    expect: (r) => ({ ...r, body: { ...(r.body as object), on_hand_qty: 5 } }),
  },
  'product-update-null-weight': {
    why: 'a null for a NOT NULL field is dropped (Python answers 500): nothing changes, as in product-update-quantity',
    expect: () => planned['product-update-quantity']!.expect(step('product-update-quantity')),
  },
  'product-hard-delete-melted': {
    why: 'I11: a melt lot points at the product, so a hard delete is refused (Python deletes)',
    expect: json(409, { detail: 'Cannot permanently delete: this product has sales/buyback/purchase history. Deactivate it instead.' }),
  },
  'category-create-taken-name': { why: 'a duplicate name is a 409 (Python answers 500)', expect: json(409, { detail: 'Category name already exists' }) },
  'category-update-taken-slug': { why: 'a slug taken by an update is a 409 (Python answers 500)', expect: json(409, { detail: 'Category slug already exists' }) },
  'category-update-null-name': {
    why: 'a null for a NOT NULL field is dropped (Python answers 500): nothing changes',
    expect: () => step('category-update'),
  },
  'coin-update-negative-weight': { why: `${I4}: also on update; Python saves it`, expect: node422('weight_grams', ...GT0, '-5', { gt: 0 }) },
  'coin-update-negative-min-stock': { why: `${I4}: also on update; Python saves it`, expect: node422('min_stock_qty', ...GE0, -1, { ge: 0 }) },
  'lot-create-four-places': { why: `${I4}; Python saves 1.235`, expect: node422('weight_grams', ...THREE_PLACES, '1.2345', { decimal_places: 3 }) },
  'upload-svg': { why: 'I9: only bytes that are an image pass (Python answers 503 before looking)', expect: json(400, { detail: UNSUPPORTED_IMAGE_DETAIL }) },
  'upload-html-as-jpeg': { why: 'I9: the bytes decide, not the declared type (Python answers 503)', expect: json(400, { detail: UNSUPPORTED_IMAGE_DETAIL }) },
};

// Differences the recording cannot show; each is pinned by the named test, which must exist.
const NOT_IN_THE_RECORDING = [
  {
    why: 'strict integers and booleans; photo keys dropped; photo and unit photo_url must be http(s); on_hand_qty ignored on PATCH; category_id "" is null; an unknown category_id is a 422; the 255-character limit on names, slug, category and category_id (Python has none and answers 500); PATCH with an invalid karat answers 422 before the 404 (Python 404)',
    pinnedBy: 'test/integration/routes/products.test.ts',
  },
  { why: 'the 255-character limit on category name_en, name_ar and slug (Python has none and answers 500)', pinnedBy: 'test/integration/routes/categories.test.ts' },
  { why: 'unit photo_url must be http(s); strict integers; PATCH with an invalid karat answers 422 before the 404 (Python 404)', pinnedBy: 'test/integration/routes/unit-types.test.ts' },
  { why: 'a NUL in ids, queries and text is a 422; /api/<root>/ is a 404', pinnedBy: 'test/integration/routes/lots.test.ts' },
  { why: 'P2: distinct concurrent codes, 9999 is followed by 10000, a rollback leaves a gap', pinnedBy: 'test/integration/core/item-code.test.ts' },
  { why: 'an auto unit code skips a taken one, up to 3 attempts, then 409 (Python takes max+1); create races are 409', pinnedBy: 'test/integration/routes/unit-types.test.ts' },
  { why: 'I11: the status toggle writes a row; an adjustment reference blocks a hard delete; a double soft delete or a no-op writes nothing', pinnedBy: 'test/integration/routes/products.test.ts' },
  { why: 'a double soft delete or a no-op writes nothing; an omitted slug comes from the name; a duplicate name is 409; create races are 409', pinnedBy: 'test/integration/routes/categories.test.ts' },
  {
    why: 'I9: type and extension from the bytes; 10 MiB checked while streaming; the 502 text; multipart limits answer 413 (11 text fields) and a malformed or truncated body answers 400 "There was an error parsing the body" (Ruling 8)',
    pinnedBy: 'test/integration/routes/product-upload.test.ts',
  },
  { why: 'I9: the R2 put and its failure', pinnedBy: 'test/integration/core/r2.test.ts' },
  { why: 'R2 half configured fails the start (Python answers 503 at upload time)', pinnedBy: 'test/unit/config.test.ts' },
  {
    why: 'P1: the lookup equals checkout; no rate is a 503; a code over 100 characters gets Fastify\'s 414 (FST_ERR_MAX_PARAM_LENGTH, before auth) where Python answers 404',
    pinnedBy: 'test/integration/routes/product-lookup.test.ts',
  },
  { why: 'no rate is a 503 for coin and bar prices', pinnedBy: 'test/integration/routes/unit-types.test.ts' },
  { why: 'stable alert order (COIN, OUNCE, PRODUCT, then code)', pinnedBy: 'test/integration/routes/inventory-alerts.test.ts' },
  {
    why: 'an instant (acquired_at, auth-audit since/until) before 0001-01-02 or from 9999-12-31 UTC is a 422; Python refuses year 0 with a 422 and answers 500 or stores an unreadable row at the edges',
    pinnedBy: 'test/integration/routes/lots.test.ts',
  },
  { why: 'by_karat order; acquired_at text rules (Pydantic words an impossible day as "day value is outside expected range", Node as "invalid datetime")', pinnedBy: 'test/integration/routes/lots.test.ts' },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // the admin exists: this adds the chain heads and settings
  await runSqlFile(t.url, 'tools/ref/seed-catalog.sql');
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 05 contract', () => {
  it('every planned difference names a recorded step', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
  });

  it('every difference outside the recording is pinned by a test that exists', () => {
    for (const d of NOT_IN_THE_RECORDING) expect(existsSync(d.pinnedBy), d.why).toBe(true);
  });

  it('seed-catalog.sql refuses a database with another name and writes nothing', async () => {
    const name = `jewelry_guardcheck_${process.pid}`;
    await withAdmin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${templateName()}`));
    try {
      await expect(runSqlFile(urlFor(name), 'tools/ref/seed-catalog.sql')).rejects.toThrow(/refusing: seed-catalog.sql is for jewelry_ref/);
      const c = new pg.Client({ connectionString: urlFor(name) });
      await c.connect();
      try {
        expect((await c.query('SELECT count(*)::int AS n FROM categories')).rows[0]).toEqual({ n: 0 });
      } finally {
        await c.end();
      }
    } finally {
      await withAdmin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`));
    }
  });

  it('the recording holds what the plan expects of the reference', () => {
    expect(step('lookup-ring').body).toMatchObject({ final_price: '555.00' });
    expect(step('lookup-chain').body).toMatchObject({ final_price: '458.30' });
    expect(step('coin-price').body).toMatchObject({ final_price: '822.00', rate_source: 'override' });
    expect(step('ounce-price').body).toMatchObject({ final_price: '3172.51' });
    expect(step('product-create').body).toMatchObject({ code: 'FN-21K-0001' });
    expect(step('product-create-same-karat').body).toMatchObject({ code: 'FN-21K-0002' });
    expect(step('coin-create').body).toMatchObject({ code: 'FN-COIN-22K-0001' });
    expect((step('alerts').body as { below_threshold: { code: string }[] }).below_threshold.map((a) => a.code)).toEqual(['REF-COIN-LIRA', 'REF-OZ-1', 'REF-RING-0001']);
    expect(step('upload-png').status).toBe(503);
    expect(step('upload-too-large').status).toBe(400);
    for (const n of ['upload-not-multipart', 'upload-wrong-field']) {
      expect(step(n)).toMatchObject({ status: 422, body: { detail: [{ loc: ['body', 'file'] }] } });
    }
  });

  it('Node matches the FastAPI recording for phase 05, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r, r.diff).toMatchObject({ ok: true });
  }, 120_000);
});
