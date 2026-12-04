import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pydanticJson } from '../../../src/core/datetime-out.js';
import { systemAccountIds } from '../../../src/core/gl.js';
import { INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { coinTypes, glJournalEntries } from '../../../src/db/schema.js';
import { adminCookie, ledgerRows, roleCookie, type Harness } from '../../helpers/app.js';
import { addUnitType } from '../../helpers/catalog.js';
import { accountingHarness, adminId, glState, issues, openPeriodRow } from '../../helpers/gl.js';

const URL = '/api/accounting/opening-balances';

type Ctx = { h: Harness; admin: string; adminId: string };
const post = (c: Ctx, payload: unknown, cookie: string | null = c.admin) =>
  c.h.app.inject({ method: 'POST', url: URL, headers: cookie ? { cookie } : {}, payload: payload as object });

/** A database with the chart and 2026-06 OPEN. */
async function context(): Promise<Ctx> {
  const h = await accountingHarness();
  await openPeriodRow(h.db, 2026, 6);
  return { h, admin: await adminCookie(h.app), adminId: await adminId(h.db) };
}

/** Shared by the access and refusal tests: no opening is ever posted here. */
let s: Ctx;
beforeAll(async () => {
  s = await context();
}, 30_000);
afterAll(() => s.h.close());

/** Its own database: an opening posts once per database (G4). */
const opened: Ctx[] = [];
async function fresh(): Promise<Ctx> {
  const c = await context();
  opened.push(c);
  return c;
}
afterEach(async () => {
  for (const c of opened.splice(0)) await c.h.close();
});


const CASH_ONLY = { as_of: '2026-06-01', cash_lines: [{ system_key: 'CASH', amount: '1500.00' }] };

describe('access', () => {
  it('no session → 401', async () => {
    const res = await post(s, CASH_ONLY, null);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ detail: 'Not authenticated' });
  });

  it("accountant, cashier and manager → 403 'Admin access required'; nothing written", async () => {
    const before = await glState(s.h.db);
    for (const role of ['ACCOUNTANT', 'CASHIER', 'MANAGER'] as const) {
      const res = await post(s, CASH_ONLY, await roleCookie(s.h.app, s.h.db, role));
      expect(res.statusCode, role).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
    expect(await glState(s.h.db)).toEqual(before);
  });

  it('a trailing slash → 404', async () => {
    expect((await s.h.app.inject({ method: 'POST', url: `${URL}/`, headers: { cookie: s.admin }, payload: CASH_ONLY })).statusCode).toBe(404);
  });
});

describe('post', () => {
  it('cash only → JournalEntryOut CASH debit 1500.00 / OBE credit 1500.00; actor and ledger row pinned', async () => {
    const c = await fresh();
    const ids = await systemAccountIds(c.h.db, ['CASH', 'OPENING_BALANCE_EQUITY']);
    const res = await post(c, CASH_ONLY);
    expect(res.statusCode).toBe(200);
    const out = res.json();
    const [entry] = await c.h.db.select().from(glJournalEntries);
    const line = (n: number) => ({ currency: 'USD', fx_rate: '1.000000', metal_debit_grams: '0.000', metal_credit_grams: '0.000', karat: null, line_no: n, id: out.lines[n].id });
    expect(out).toEqual({
      id: entry!.id,
      entry_no: 'JE-20260601-001',
      entry_date: '2026-06-01',
      period_id: entry!.periodId,
      memo: 'Opening balances',
      source_type: 'OPENING',
      source_id: null,
      reverses_entry_id: null,
      actor_user_id: c.adminId,
      occurred_at: pydanticJson(entry!.occurredAt),
      prev_hash: entry!.prevHash,
      entry_hash: entry!.entryHash,
      lines: [
        { ...line(0), account_id: ids.CASH, money_debit: '1500.00', money_credit: '0.00', base_debit: '1500.00', base_credit: '0.00', memo: 'opening cash' },
        { ...line(1), account_id: ids.OPENING_BALANCE_EQUITY, money_debit: '0.00', money_credit: '1500.00', base_debit: '0.00', base_credit: '1500.00', memo: 'opening balance equity' },
      ],
    });
    expect(await ledgerRows(c.h.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).toMatchObject([
      { actorUserId: c.adminId, refType: 'gl_journal_entry', refId: entry!.id, payload: { entry_no: 'JE-20260601-001', source_type: 'OPENING', source_id: null, line_count: 2, base_debit_total: '1500.00' } },
    ]);
  });

  it("gold_rate_24k values coins: 5 × 8 g K21 at 60 → '2100.00' and 40.000 g", async () => {
    const c = await fresh();
    await addUnitType(c.h.db, 'COIN', { code: 'C1', karat: 'K21', weightGrams: '8.000', onHandQty: 5 });
    const res = await post(c, { as_of: '2026-06-01', gold_rate_24k: '60' });
    expect(res.statusCode).toBe(200);
    expect(res.json().lines[0]).toMatchObject({ base_debit: '2100.00', money_debit: '0.00', metal_debit_grams: '40.000', karat: 'K21', memo: 'opening coin C1' });
  });

  it('gold_rate_24k null means "not given": cash only posts; with a coin on hand it is the rate-missing 422', async () => {
    const c = await fresh();
    await addUnitType(c.h.db, 'COIN', { code: 'C1', onHandQty: 1 });
    const before = await glState(c.h.db);
    const missing = await post(c, { ...CASH_ONLY, gold_rate_24k: null });
    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toEqual({ detail: 'Opening balances need gold_rate_24k to value stock without a tracked cost: C1.' });
    expect(await glState(c.h.db)).toEqual(before);
    await c.h.db.update(coinTypes).set({ onHandQty: 0 }).where(eq(coinTypes.code, 'C1'));
    const ok = await post(c, { ...CASH_ONLY, gold_rate_24k: null });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().lines.map((l: { memo: string }) => l.memo)).toEqual(['opening cash', 'opening balance equity']);
  });

  it('a second post → 409 naming the first entry_no', async () => {
    const c = await fresh();
    expect((await post(c, CASH_ONLY)).statusCode).toBe(200);
    const before = await glState(c.h.db);
    const res = await post(c, CASH_ONLY);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Opening balances have already been posted (JE-20260601-001).' });
    expect(await glState(c.h.db)).toEqual(before);
  });
});

describe('refusals (nothing written)', () => {
  const refused = async (payload: unknown, status: number) => {
    const before = await glState(s.h.db);
    const res = await post(s, payload);
    expect(res.statusCode).toBe(status);
    expect(await glState(s.h.db)).toEqual(before);
    return res;
  };

  it("unknown key → 422 'GL system account NOPE not seeded' (R38: a body string reaches the lookup)", async () => {
    const res = await refused({ as_of: '2026-06-01', cash_lines: [{ system_key: 'CASH', amount: '1' }, { system_key: 'NOPE', amount: '2' }] }, 422);
    expect(res.json()).toEqual({ detail: 'GL system account NOPE not seeded' });
  });

  it("amount '-1' and '-0.00' → 422 greater_than_equal {ge: 0} (R40: an overdrawn bank is a manual entry after the OPENING)", async () => {
    for (const amount of ['-1', '-0.00']) {
      const res = await refused({ as_of: '2026-06-01', cash_lines: [{ system_key: 'CASH', amount }] }, 422);
      expect(issues(res)).toEqual([
        { type: 'greater_than_equal', loc: ['body', 'cash_lines', 0, 'amount'], msg: 'Input should be greater than or equal to 0', input: amount, ctx: { ge: 0 } },
      ]);
    }
  });

  it("as_of without a period → 422 'No accounting period for 2027-01. Open it first.'", async () => {
    const res = await refused({ ...CASH_ONLY, as_of: '2027-01-01' }, 422);
    expect(res.json()).toEqual({ detail: 'No accounting period for 2027-01. Open it first.' });
  });

  it("gold_rate_24k '0' and '-0' → 422 greater_than {gt: 0}; 'abc' → decimal_parsing; 3 decimals → decimal_max_places", async () => {
    for (const rate of ['0', '-0']) {
      const res = await refused({ ...CASH_ONLY, gold_rate_24k: rate }, 422);
      expect(issues(res)).toEqual([{ type: 'greater_than', loc: ['body', 'gold_rate_24k'], msg: 'Input should be greater than 0', input: rate, ctx: { gt: 0 } }]);
    }
    expect(issues(await refused({ ...CASH_ONLY, gold_rate_24k: 'abc' }, 422))).toMatchObject([{ type: 'decimal_parsing', loc: ['body', 'gold_rate_24k'] }]);
    expect(issues(await refused({ ...CASH_ONLY, gold_rate_24k: '60.001' }, 422))).toMatchObject([{ type: 'decimal_max_places', loc: ['body', 'gold_rate_24k'] }]);
  });

  it("system_key 'CA\\u0000SH' → 422 value_error", async () => {
    const res = await refused({ as_of: '2026-06-01', cash_lines: [{ system_key: 'CA\u0000SH', amount: '1' }] }, 422);
    expect(issues(res)).toMatchObject([{ type: 'value_error', loc: ['body', 'cash_lines', 0, 'system_key'] }]);
  });

  it('system_key: 256 characters → 422 string_too_long (R3); as_of missing → missing', async () => {
    const long = await refused({ as_of: '2026-06-01', cash_lines: [{ system_key: 'K'.repeat(256), amount: '1' }] }, 422);
    expect(issues(long)).toMatchObject([{ type: 'string_too_long', loc: ['body', 'cash_lines', 0, 'system_key'], ctx: { max_length: 255 } }]);
    const missing = await refused({ cash_lines: [] }, 422);
    expect(issues(missing)).toMatchObject([{ type: 'missing', loc: ['body', 'as_of'], msg: 'Field required' }]);
  });
});
