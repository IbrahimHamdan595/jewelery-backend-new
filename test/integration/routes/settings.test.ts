import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { beirutMonth } from '../../../src/core/auto-post.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { glAccounts, glPeriods, settings } from '../../../src/db/schema.js';
import { addUser, adminCookie, harness, ledgerRows, login, roleCookie, seedSystemAccounts, sessionOf, type Harness } from '../../helpers/app.js';

const SEEDED_AT = '2020-01-01T00:00:00Z';
let h: Harness;
let admin: string;
let cashier: string;

beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: 'Cashier-Pass-1' });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', 'Cashier-Pass-1'));
});
afterAll(() => h.close());

// every test starts from the seeded row, with no chart and no period (the ledger only grows, so its chain stays whole)
beforeEach(async () => {
  await h.db.delete(glAccounts);
  await h.db.delete(glPeriods);
  await h.db
    .update(settings)
    .set({
      storeName: 'Fawaz El Namel', storeNameAr: null, logoUrl: null, address: '', phone: '', vatNumber: null,
      defaultMarginPct: '15', defaultMakingCharge: '25', markupK18: '0', markupK21: '0', markupK24: '0',
      vatPercent: '11', lbpExchangeRate: '89500', receiptFooter: null, goldRefreshMinutes: 15,
      defaultBuybackMarginMode: 'USD_PER_GRAM', defaultBuybackMarginValue: '2', buybackRateDriftPctMax: '2',
      nisabGrams: '85.000', maxDiscountPercent: '0', accountingAutoPostEnabled: false,
      updatedAt: SEEDED_AT,
    })
    .where(eq(settings.id, 'singleton'));
});

const get = (cookie?: string) => h.app.inject({ method: 'GET', url: '/api/settings', headers: cookie ? { cookie } : {} });
const patch = (payload: unknown, cookie = admin, url = '/api/settings') => h.app.inject({ method: 'PATCH', url, headers: { cookie }, payload: payload as object });
const stored = async () => {
  const [row] = await h.db.select().from(settings);
  return row!;
};
const ledgerCount = async () => (await ledgerRows(h.db, INVENTORY_EVENT.SETTINGS_CHANGED)).length;
const lastDiff = async () => ((await ledgerRows(h.db, INVENTORY_EVENT.SETTINGS_CHANGED)).at(-1)?.payload as { diff: unknown }).diff;
const turnFlagOn = () => h.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));

describe('access', () => {
  it("GET without a session → 401 'Not authenticated'", async () => {
    const res = await get();
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Not authenticated' });
  });

  it('GET as a cashier → 200 with the contract keys', async () => {
    const res = await get(cashier);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual([
      'id', 'store_name', 'store_name_ar', 'logo_url', 'address', 'phone', 'vat_number', 'default_margin_pct', 'default_making_charge',
      'markup_k18', 'markup_k21', 'markup_k24', 'vat_percent', 'lbp_exchange_rate', 'receipt_footer', 'gold_refresh_minutes',
      'default_buyback_margin_mode', 'default_buyback_margin_value', 'buyback_rate_drift_pct_max', 'nisab_grams',
      'max_discount_percent', 'accounting_auto_post_enabled', 'updated_at',
    ]);
  });

  it('the margins and karat markups are null for CASHIER and SALES, the making charge is not; the figures for ADMIN and ACCOUNTANT', async () => {
    const none = {
      default_margin_pct: null, default_buyback_margin_mode: null, default_buyback_margin_value: null, markup_k18: null, markup_k21: null, markup_k24: null,
      default_making_charge: '25.00',
    };
    const all = {
      default_margin_pct: '15.00', default_buyback_margin_mode: 'USD_PER_GRAM', default_buyback_margin_value: '2.0000',
      markup_k18: '0.00', markup_k21: '0.00', markup_k24: '0.00', default_making_charge: '25.00',
    };
    for (const [role, want] of [['CASHIER', none], ['SALES', none], ['ADMIN', all], ['ACCOUNTANT', all]] as const) {
      expect((await get(await roleCookie(h.app, h.db, role))).json(), role).toMatchObject(want);
    }
  });

  it("PATCH as a cashier → 403 'Admin access required', nothing written", async () => {
    const before = await ledgerCount();
    const res = await patch({ vat_percent: '12' }, cashier);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ detail: 'Admin access required' });
    expect((await stored()).vatPercent).toBe('11.00');
    expect(await ledgerCount()).toBe(before);
  });

  it.each(['GET', 'PATCH'] as const)('%s /api/settings/ → 404 (FastAPI answers 307)', async (method) => {
    const res = await h.app.inject({ method, url: '/api/settings/', headers: { cookie: admin }, payload: method === 'PATCH' ? {} : undefined });
    expect(res.statusCode).toBe(404);
  });
});

describe('whole-form save', () => {
  it('a GET body sent back with edits writes one ledger row with only the real changes', async () => {
    const form = get(admin).then((r) => r.json() as Record<string, unknown>);
    const body = await form;
    delete body.accounting_auto_post_enabled;
    Object.assign(body, { vat_percent: '11.5', store_name_ar: 'متجر', gold_refresh_minutes: 30, markup_k21: '' });
    const before = await ledgerCount();
    const res = await patch(body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ vat_percent: '11.50', gold_refresh_minutes: 15, markup_k21: '0.00', store_name_ar: 'متجر' });
    expect(await ledgerCount()).toBe(before + 1);
    expect(await lastDiff()).toEqual({
      vat_percent: { from: '11.00', to: '11.50' },
      store_name_ar: { from: null, to: 'متجر' },
    });
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});

describe('no-ops', () => {
  it.each([{ vat_percent: '11' }, { vat_percent: 11 }, { vat_percent: '11.0000' }])(
    'same value in another notation (%j) → no ledger row and updated_at unchanged',
    async (body) => {
      const before = await ledgerCount();
      const res = await patch(body);
      expect(res.statusCode).toBe(200);
      expect(res.json().vat_percent).toBe('11.00');
      expect(await ledgerCount()).toBe(before);
      expect(res.json().updated_at).toBe(SEEDED_AT);
    },
  );

  it('an empty body is a plain read', async () => {
    const before = await ledgerCount();
    const res = await patch({});
    expect(res.statusCode).toBe(200);
    expect(res.json().updated_at).toBe(SEEDED_AT);
    expect(await ledgerCount()).toBe(before);
  });

  it('a real change moves updated_at', async () => {
    const res = await patch({ vat_percent: '12' });
    expect(res.statusCode).toBe(200);
    expect(res.json().updated_at).not.toBe(SEEDED_AT);
    expect(Date.parse(res.json().updated_at)).toBeGreaterThan(Date.parse('2020-01-02'));
  });

  it('a blank decimal → dropped before fieldDiff: 200, no change, no ledger row', async () => {
    const before = await ledgerCount();
    const res = await patch({ vat_percent: '', markup_k18: '   ', default_buyback_margin_mode: '' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ vat_percent: '11.00', markup_k18: '0.00', default_buyback_margin_mode: 'USD_PER_GRAM' });
    expect(await ledgerCount()).toBe(before);
    expect(res.json().updated_at).toBe(SEEDED_AT);
  });

  it('a key absent from the body is unchanged, never a decimal failure', async () => {
    const res = await patch({ receipt_footer: 'Thank you' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ vat_percent: '11.00', receipt_footer: 'Thank you' });
    expect(await lastDiff()).toEqual({ receipt_footer: { from: null, to: 'Thank you' } });
  });
  // The "required decimal absent from a z.object answers 'missing'" half: no Phase 3 field is required (every
  // settings key is optional), so there is nothing to pin here; Task 1's fields unit test covers decimalString(undefined).
});

describe('A5 limits', () => {
  const dp = (n: number) => ({ type: 'decimal_max_places', msg: `Decimal input should have no more than ${n} decimal places`, ctx: { decimal_places: n } });
  const ge = (n: number) => ({ type: 'greater_than_equal', msg: `Input should be greater than or equal to ${n}`, ctx: { ge: n } });
  const gt = (n: number) => ({ type: 'greater_than', msg: `Input should be greater than ${n}`, ctx: { gt: n } });
  const le = (n: number) => ({ type: 'less_than_equal', msg: `Input should be less than or equal to ${n}`, ctx: { le: n } });
  const cases: [string, unknown, Record<string, unknown>][] = [
    ['vat_percent', '-11', ge(0)],
    ['vat_percent', '1000', le(100)],
    ['vat_percent', '11.005', dp(2)],
    ['max_discount_percent', '150', le(100)],
    ['default_margin_pct', '1000', { type: 'decimal_whole_digits', msg: 'Decimal input should have no more than 3 digits before the decimal point', ctx: { whole_digits: 3 } }],
    ['buyback_rate_drift_pct_max', '-1', ge(0)],
    ['default_making_charge', '-5', ge(0)],
    ['markup_k18', '-0.01', ge(0)],
    ['lbp_exchange_rate', '0', gt(0)],
    ['nisab_grams', '0', gt(0)],
    ['nisab_grams', '1.0001', dp(3)],
    ['default_buyback_margin_value', '-1', ge(0)],
    ['default_buyback_margin_value', '1.00001', dp(4)],
    ['default_buyback_margin_mode', 'FLAT', { type: 'enum', msg: "Input should be 'USD_PER_GRAM' or 'PERCENT'", ctx: { expected: "'USD_PER_GRAM' or 'PERCENT'" } }],
    ['store_name', 5, { type: 'string_type', msg: 'Input should be a valid string' }],
  ];
  it.each(cases)('%s %j → 422', async (field, value, want) => {
    const before = await ledgerCount();
    const res = await patch({ [field]: value });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: [{ ...want, loc: ['body', field], input: value }] });
    expect(await ledgerCount()).toBe(before);
  });

  it("default_margin_pct '150' is accepted (owner decision 2)", async () => {
    const res = await patch({ default_margin_pct: '150' });
    expect(res.statusCode).toBe(200);
    expect(res.json().default_margin_pct).toBe('150.00');
  });
});

describe('blanks and nulls', () => {
  it('null for address, phone and every decimal is dropped', async () => {
    await h.db.update(settings).set({ address: 'Hamra', phone: '01' }).where(eq(settings.id, 'singleton'));
    const before = await ledgerCount();
    const body = Object.fromEntries(['address', 'phone', 'default_buyback_margin_mode', ...Object.keys((await get(admin)).json()).filter((k) => /pct|charge|markup|vat_percent|rate|value|nisab|discount/.test(k))].map((k) => [k, null]));
    const res = await patch(body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ address: 'Hamra', phone: '01', vat_percent: '11.00', nisab_grams: '85.000' });
    expect(await ledgerCount()).toBe(before);
  });

  it('a blank store_name → 422 string_too_short, nothing written', async () => {
    const before = await ledgerCount();
    const res = await patch({ store_name: '   ', vat_percent: '12' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      detail: [{ type: 'string_too_short', loc: ['body', 'store_name'], msg: 'String should have at least 1 character', input: '   ', ctx: { min_length: 1 } }],
    });
    expect((await stored()).vatPercent).toBe('11.00');
    expect(await ledgerCount()).toBe(before);
  });

  it('null store_name → 422 string_type', async () => {
    const res = await patch({ store_name: null });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: [{ type: 'string_type', loc: ['body', 'store_name'], msg: 'Input should be a valid string', input: null }] });
  });

  it('null clears store_name_ar, logo_url, vat_number and receipt_footer', async () => {
    await h.db.update(settings).set({ storeNameAr: 'م', logoUrl: 'u', vatNumber: 'v', receiptFooter: 'f' }).where(eq(settings.id, 'singleton'));
    const res = await patch({ store_name_ar: null, logo_url: null, vat_number: null, receipt_footer: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ store_name_ar: null, logo_url: null, vat_number: null, receipt_footer: null });
  });

  it("'' is kept for address", async () => {
    await h.db.update(settings).set({ address: 'Hamra' }).where(eq(settings.id, 'singleton'));
    const res = await patch({ address: '' });
    expect(res.statusCode).toBe(200);
    expect(res.json().address).toBe('');
    expect((await stored()).address).toBe('');
  });
});

describe('buyback margin (owner decision 2)', () => {
  const lt100 = (input: string) => ({
    detail: [{ type: 'less_than', loc: ['body', 'default_buyback_margin_value'], msg: 'Input should be less than 100', input, ctx: { lt: 100 } }],
  });

  it("PERCENT with value '100' → 422 less_than {lt: 100}", async () => {
    const before = await ledgerCount();
    const res = await patch({ default_buyback_margin_mode: 'PERCENT', default_buyback_margin_value: '100' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(lt100('100.0000'));
    expect((await stored()).defaultBuybackMarginMode).toBe('USD_PER_GRAM');
    expect(await ledgerCount()).toBe(before);
  });

  it("stored mode PERCENT, patch value '120' only → 422 echoing the normalised string", async () => {
    await h.db.update(settings).set({ defaultBuybackMarginMode: 'PERCENT' }).where(eq(settings.id, 'singleton'));
    const res = await patch({ default_buyback_margin_value: '120' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(lt100('120.0000'));
  });

  it('stored value 150 (USD_PER_GRAM), patch mode PERCENT only → 422 naming default_buyback_margin_value', async () => {
    await h.db.update(settings).set({ defaultBuybackMarginValue: '150' }).where(eq(settings.id, 'singleton'));
    const res = await patch({ default_buyback_margin_mode: 'PERCENT' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual(lt100('150.0000'));
    expect((await stored()).defaultBuybackMarginMode).toBe('USD_PER_GRAM');
  });

  it('a stored PERCENT 150 does not block a save that sends neither mode nor value', async () => {
    await h.db.update(settings).set({ defaultBuybackMarginMode: 'PERCENT', defaultBuybackMarginValue: '150' }).where(eq(settings.id, 'singleton'));
    await turnFlagOn();
    expect((await patch({ accounting_auto_post_enabled: false })).statusCode).toBe(200);
    const res = await patch({ receipt_footer: 'Hi' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ receipt_footer: 'Hi', accounting_auto_post_enabled: false });
  });

  it("USD_PER_GRAM with value '150' → 200", async () => {
    const res = await patch({ default_buyback_margin_mode: 'USD_PER_GRAM', default_buyback_margin_value: '150' });
    expect(res.statusCode).toBe(200);
    expect(res.json().default_buyback_margin_value).toBe('150.0000');
  });

  it("PERCENT with value '99.9999' → 200", async () => {
    const res = await patch({ default_buyback_margin_mode: 'PERCENT', default_buyback_margin_value: '99.9999' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ default_buyback_margin_mode: 'PERCENT', default_buyback_margin_value: '99.9999' });
  });
});

describe('unknown keys', () => {
  it('id, updated_at, gold_refresh_minutes and foo are ignored', async () => {
    const before = await ledgerCount();
    const res = await patch({ id: 'other', gold_refresh_minutes: 30, updated_at: '2000-01-01T00:00:00Z', foo: 1 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 'singleton', gold_refresh_minutes: 15, updated_at: SEEDED_AT });
    const row = await stored();
    expect([row.id, row.goldRefreshMinutes]).toEqual(['singleton', 15]);
    expect(await ledgerCount()).toBe(before);
  });
});

describe('auto-post flag', () => {
  it.each(['true', 'off', 1, 0, 'yes', ''])('only a real boolean moves the flag: %j → 422 bool_type', async (value) => {
    const res = await patch({ accounting_auto_post_enabled: value });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      detail: [{ type: 'bool_type', loc: ['body', 'accounting_auto_post_enabled'], msg: 'Input should be a valid boolean', input: value }],
    });
  });

  it('null leaves it on and the rest of the save applies', async () => {
    await turnFlagOn();
    const res = await patch({ accounting_auto_post_enabled: null, receipt_footer: 'Hi' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accounting_auto_post_enabled: true, receipt_footer: 'Hi' });
    expect((await stored()).accountingAutoPostEnabled).toBe(true);
  });

  it('absent leaves it on', async () => {
    await turnFlagOn();
    const res = await patch({ receipt_footer: 'Hi' });
    expect(res.json().accounting_auto_post_enabled).toBe(true);
    expect((await stored()).accountingAutoPostEnabled).toBe(true);
  });

  it('turning it on without a chart → 409 with the exact 67-missing text; receipt_footer in the same PATCH is not saved', async () => {
    const before = await ledgerCount();
    const res = await patch({ accounting_auto_post_enabled: true, receipt_footer: 'Hi' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      detail:
        'The chart of accounts is not ready: 67 missing (CASH, CASH_LBP, BANK, AR, METAL_INVENTORY, …). Seed or reactivate them under Accounting › Chart of accounts before turning auto-posting on.',
    });
    const row = await stored();
    expect([row.accountingAutoPostEnabled, row.receiptFooter]).toEqual([false, null]);
    expect(await ledgerCount()).toBe(before);
  });

  it('one missing and one inactive account are both named', async () => {
    await seedSystemAccounts(h.db, { skip: ['CASH'], inactive: ['BANK'] });
    const res = await patch({ accounting_auto_post_enabled: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toContain('1 missing (CASH), 1 inactive (BANK)');
  });

  it('a CLOSED period for the current Beirut month → 409', async () => {
    await seedSystemAccounts(h.db);
    const { year, month } = beirutMonth(new Date());
    await h.db.insert(glPeriods).values({ id: newId(), year, periodNo: month, status: 'CLOSED' });
    const res = await patch({ accounting_auto_post_enabled: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toContain(`The accounting period ${year}-${String(month).padStart(2, '0')} is CLOSED`);
  });

  it('with the chart seeded and no period, it turns on; the ledger diff is {accounting_auto_post_enabled: {from: false, to: true}}', async () => {
    await seedSystemAccounts(h.db);
    const res = await patch({ accounting_auto_post_enabled: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().accounting_auto_post_enabled).toBe(true);
    expect(await lastDiff()).toEqual({ accounting_auto_post_enabled: { from: false, to: true } });
  });

  it('turning it off is never blocked, even with the chart gone and the period closed', async () => {
    await turnFlagOn();
    const { year, month } = beirutMonth(new Date());
    await h.db.insert(glPeriods).values({ id: newId(), year, periodNo: month, status: 'CLOSED' });
    const res = await patch({ accounting_auto_post_enabled: false });
    expect(res.statusCode).toBe(200);
    expect(res.json().accounting_auto_post_enabled).toBe(false);
    expect(await lastDiff()).toEqual({ accounting_auto_post_enabled: { from: true, to: false } });
  });
});

describe('the ledger row and the lock', () => {
  it('a one-character store name is accepted; a blank one is refused', async () => {
    expect((await patch({ store_name: 'Z' })).statusCode).toBe(200);
    expect((await stored()).storeName).toBe('Z');
    expect((await patch({ store_name: '  ' })).statusCode).toBe(422);
  });

  it('a change is one SETTINGS_CHANGED row on settings/singleton, written by the admin', async () => {
    expect((await patch({ vat_percent: '12' })).statusCode).toBe(200);
    const last = (await ledgerRows(h.db, INVENTORY_EVENT.SETTINGS_CHANGED)).at(-1)!;
    expect(last).toMatchObject({ refType: 'settings', refId: 'singleton' });
    expect(last.actorUserId).not.toBeNull();
  });

  it('an empty PATCH is a plain read: it answers while another transaction holds the settings row', async () => {
    let release!: () => void;
    let held!: () => void;
    const mayRelease = new Promise<void>((r) => (release = r));
    const isHeld = new Promise<void>((r) => (held = r));
    const holder = h.db.transaction(async (tx) => {
      await tx.select().from(settings).where(eq(settings.id, 'singleton')).for('update');
      held();
      await mayRelease;
    });
    await isHeld;
    try {
      const res = await Promise.race([patch({}), new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
      expect(res?.statusCode).toBe(200);
    } finally {
      release();
      await holder;
    }
  });

  it('no settings row → 404 Settings not found, on GET and on PATCH', async () => {
    const saved = await stored();
    await h.db.delete(settings).where(eq(settings.id, 'singleton'));
    try {
      for (const res of [await get(admin), await patch({ vat_percent: '12' })]) {
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ detail: 'Settings not found' });
      }
    } finally {
      await h.db.insert(settings).values(saved);
    }
  });
});

describe('race', () => {
  it('two PATCHes at once (vat 12 and 13): both 200, the chain of from/to holds', async () => {
    const before = await ledgerCount();
    const [a, b] = await Promise.all([patch({ vat_percent: '12' }), patch({ vat_percent: '13' })]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const rows = (await ledgerRows(h.db, INVENTORY_EVENT.SETTINGS_CHANGED)).slice(before);
    expect(rows).toHaveLength(2);
    const [first, second] = rows.map((r) => (r.payload as { diff: { vat_percent: { from: string; to: string } } }).diff.vat_percent);
    expect(first!.from).toBe('11.00');
    expect(second!.from).toBe(first!.to);
    expect((await stored()).vatPercent).toBe(second!.to);
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });
});

describe('a NUL in text', () => {
  it.each(['store_name', 'store_name_ar', 'logo_url', 'address', 'phone', 'vat_number', 'receipt_footer'])(
    '%s with a NUL → 422 value_error at body.%s, nothing written',
    async (name) => {
      const before = await stored();
      const res = await patch({ [name]: 'a\0b' });
      expect(res.statusCode).toBe(422);
      expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['body', name] });
      expect(await stored()).toEqual(before);
    },
  );
});

describe('every writable key reaches its own column', () => {
  it('20 distinct values: the response and the stored row agree, column by column', async () => {
    const body = {
      store_name: 'N1', store_name_ar: 'N2', logo_url: 'N3', address: 'N4', phone: 'N5', vat_number: 'N6',
      default_margin_pct: '1.01', default_making_charge: '2.02', markup_k18: '3.03', markup_k21: '4.04', markup_k24: '5.05',
      vat_percent: '6.06', lbp_exchange_rate: '7.07', receipt_footer: 'N7', default_buyback_margin_mode: 'PERCENT',
      default_buyback_margin_value: '8.0808', buyback_rate_drift_pct_max: '9.09', nisab_grams: '10.101', max_discount_percent: '11.11',
      accounting_auto_post_enabled: false,
    };
    await turnFlagOn(); // so that false is a change a swapped column would miss
    const res = await patch(body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject(body);
    expect(await stored()).toMatchObject({
      storeName: 'N1', storeNameAr: 'N2', logoUrl: 'N3', address: 'N4', phone: 'N5', vatNumber: 'N6',
      defaultMarginPct: '1.01', defaultMakingCharge: '2.02', markupK18: '3.03', markupK21: '4.04', markupK24: '5.05',
      vatPercent: '6.06', lbpExchangeRate: '7.07', receiptFooter: 'N7', defaultBuybackMarginMode: 'PERCENT',
      defaultBuybackMarginValue: '8.0808', buybackRateDriftPctMax: '9.09', nisabGrams: '10.101', maxDiscountPercent: '11.11',
      accountingAutoPostEnabled: false,
    });
  });
});

describe('gold_refresh_minutes is the poller interval (audit #17)', () => {
  it('reads GOLD_REFRESH_MINUTES, not the unused column', async () => {
    const h7 = await harness({ GOLD_REFRESH_MINUTES: '7' });
    try {
      const res = await h7.app.inject({ method: 'GET', url: '/api/settings', headers: { cookie: await adminCookie(h7.app) } });
      expect(res.json().gold_refresh_minutes).toBe(7);
    } finally {
      await h7.close();
    }
  });
});
