import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { epochMicros, pydanticJson } from '../../../src/core/datetime-out.js';
import { lockGlChain, postEntry, systemAccountIds } from '../../../src/core/gl.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import type { GlLineIn } from '../../../src/core/gl-lines.js';
import { INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { closeYear } from '../../../src/core/period-close.js';
import type { Db, Tx } from '../../../src/db/client.js';
import { glJournalEntries, glJournalLines, glPeriods } from '../../../src/db/schema.js';
import { adminCookie, ledgerRows, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, glState, hold, issues, maintain, openPeriodRow, periodsOf, postManual, release, snapshotSelects, untilWaiting } from '../../helpers/gl.js';

const BASE = '/api/accounting';
const GL_HEAD = 'gl_journal_chain_head';
const INV_HEAD = 'inventory_ledger_chain_head'; // lockGlChain's first lock: a second request queues here
type M = 'GET' | 'POST';

type Ctx = { h: Harness; admin: string; adminId: string; cash: string; rev: string; rent: string; probe: pg.Client };
const call = (c: Ctx, method: M, url: string, payload?: unknown, cookie: string | null = c.admin) =>
  c.h.app.inject({ method, url: BASE + url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });

async function context(): Promise<Ctx> {
  const h = await accountingHarness();
  const probe = new pg.Client({ connectionString: h.url });
  await probe.connect();
  const ids = await systemAccountIds(h.db, ['CASH', 'SALES_REVENUE', 'RENT_EXPENSE']);
  return { h, admin: await adminCookie(h.app), adminId: await adminId(h.db), cash: ids.CASH, rev: ids.SALES_REVENUE, rent: ids.RENT_EXPENSE, probe };
}
const dispose = async (c: Ctx) => {
  await c.probe.end();
  await c.h.close();
};

/** Shared by the access and validation tests, which write nothing. */
let s: Ctx;
let accountant: string;
let cashier: string;
let manager: string;
beforeAll(async () => {
  s = await context();
  accountant = await roleCookie(s.h.app, s.h.db, 'ACCOUNTANT');
  cashier = await roleCookie(s.h.app, s.h.db, 'CASHIER');
  manager = await roleCookie(s.h.app, s.h.db, 'MANAGER');
}, 30_000);
afterAll(async () => dispose(s));

/** A database of its own: closing needs every earlier month closed, so scenarios never share one. */
const opened: Ctx[] = [];
async function fresh(): Promise<Ctx> {
  const c = await context();
  opened.push(c);
  return c;
}
afterEach(async () => {
  for (const c of opened.splice(0)) await dispose(c);
});

const periodRow = async (db: Db, id: string) => (await db.select().from(glPeriods).where(eq(glPeriods.id, id)))[0]!;
const m = (accountId: string, debit = '0', credit = '0'): GlLineIn => ({ accountId, baseDebit: debit, baseCredit: credit, moneyDebit: debit, moneyCredit: credit });

/** `year` with revenue in `month`, that month and December CLOSED: ready for close-year. */
async function closableYear(c: Ctx, year: number, month = 6): Promise<{ december: string }> {
  const period = await openPeriodRow(c.h.db, year, month);
  await postManual(c.h.db, c.adminId, `${year}-${String(month).padStart(2, '0')}-05`, [m(c.cash, '1000'), m(c.rev, '0', '1000')]);
  await c.h.db.update(glPeriods).set({ status: 'CLOSED' }).where(eq(glPeriods.id, period));
  return { december: await openPeriodRow(c.h.db, year, 12, 'CLOSED') };
}

/** A drizzle transaction holding lockGlChain until `go()`, then running `then` and committing. */
function lockHolder<T>(c: Ctx, then: (tx: Tx) => Promise<T>) {
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  let locked!: () => void;
  const held = new Promise<void>((r) => (locked = r));
  const done = c.h.db.transaction(async (tx) => {
    await lockGlChain(tx);
    locked();
    await gate;
    return then(tx);
  });
  return { held, go, done };
}

const ROUTES: Array<[M, string, unknown?]> = [
  ['GET', '/periods'],
  ['POST', '/periods', { year: 2031, period_no: 1 }],
  ['POST', '/periods/x/close'],
  ['POST', '/periods/x/reopen'],
  ['GET', '/periods/close-readiness?year=2026&period_no=6'],
  ['GET', '/periods/year-close-preview?year=2026'],
  ['POST', '/periods/close-year', { year: 2026 }],
];
const ADMIN_ONLY = new Set(['/periods', '/periods/x/close', '/periods/x/reopen', '/periods/close-year'].map((u) => `POST ${u}`));
const withSlash = (url: string) => url.replace(/(\?|$)/, '/$1');

describe('access', () => {
  it('no session → 401 on all seven routes', async () => {
    for (const [method, url, body] of ROUTES) {
      const res = await call(s, method, url, body, null);
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json()).toEqual({ detail: 'Not authenticated' });
    }
  });

  it("cashier and manager → 403 on all seven ('Admin access required' on the admin four, 'Accounting access required' on the reads); accountant → 403 on the admin four; nothing written", async () => {
    const before = await glState(s.h.db);
    for (const who of [cashier, manager, accountant]) {
      for (const [method, url, body] of ROUTES) {
        const admin = ADMIN_ONLY.has(`${method} ${url}`);
        if (who === accountant && !admin) continue;
        const res = await call(s, method, url, body, who);
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.json()).toEqual({ detail: admin ? 'Admin access required' : 'Accounting access required' });
      }
    }
    expect(await glState(s.h.db)).toEqual(before);
  });

  it('accountant and admin → 200 on the three reads', async () => {
    for (const who of [accountant, s.admin]) {
      for (const [method, url] of ROUTES.filter(([mm, u]) => !ADMIN_ONLY.has(`${mm} ${u}`))) {
        expect((await call(s, method, url, undefined, who)).statusCode, `${method} ${url}`).toBe(200);
      }
    }
  });

  it('a trailing slash → 404 on every route', async () => {
    for (const [method, url, body] of ROUTES) expect((await call(s, method, withSlash(url), body)).statusCode, `${method} ${withSlash(url)}`).toBe(404);
  });

  it('a :id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth (close and reopen)', async () => {
    for (const action of ['close', 'reopen']) {
      const res = await call(s, 'POST', `/periods/${'x'.repeat(101)}/${action}`, undefined, null);
      expect(res.statusCode, action).toBe(414);
      expect(res.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
    }
  });
});

describe('open and list', () => {
  it("open → PeriodOut OPEN; again → 409 'Period already exists'; neither writes a ledger row (Python)", async () => {
    const c = await fresh();
    const ledger = (await ledgerRows(c.h.db)).length;
    const res = await call(c, 'POST', '/periods', { year: 2026, period_no: 10 });
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(Object.keys(out)).toEqual(['id', 'year', 'period_no', 'status', 'closed_at']);
    expect(out).toEqual({ id: expect.any(String), year: 2026, period_no: 10, status: 'OPEN', closed_at: null });
    expect(await periodRow(c.h.db, out.id)).toMatchObject({ year: 2026, periodNo: 10, status: 'OPEN', closedAt: null, closedByUserId: null });
    const before = await glState(c.h.db);
    const again = await call(c, 'POST', '/periods', { year: 2026, period_no: 10 });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ detail: 'Period already exists' });
    expect(await glState(c.h.db)).toEqual(before);
    expect((await ledgerRows(c.h.db)).length).toBe(ledger);
  });

  it("period_no 13 → 422 less_than_equal {le: 12}; year '2026' (a string) → 422 int_type; missing → missing; year 0 → greater_than_equal; nothing written", async () => {
    const before = await glState(s.h.db);
    const cases: Array<[unknown, unknown[]]> = [
      [{ year: 2026, period_no: 13 }, [{ type: 'less_than_equal', loc: ['body', 'period_no'], msg: 'Input should be less than or equal to 12', input: 13, ctx: { le: 12 } }]],
      [{ year: '2026', period_no: 1 }, [{ type: 'int_type', loc: ['body', 'year'], msg: 'Input should be a valid integer', input: '2026' }]],
      [{ year: 0, period_no: 0 }, [
        { type: 'greater_than_equal', loc: ['body', 'year'], msg: 'Input should be greater than or equal to 1', input: 0, ctx: { ge: 1 } },
        { type: 'greater_than_equal', loc: ['body', 'period_no'], msg: 'Input should be greater than or equal to 1', input: 0, ctx: { ge: 1 } },
      ]],
      [{ year: 10000, period_no: 1.5 }, [
        { type: 'less_than_equal', loc: ['body', 'year'], msg: 'Input should be less than or equal to 9999', input: 10000, ctx: { le: 9999 } },
        { type: 'int_from_float', loc: ['body', 'period_no'], msg: 'Input should be a valid integer, got a number with a fractional part', input: 1.5 },
      ]],
    ];
    for (const [body, expected] of cases) {
      const res = await call(s, 'POST', '/periods', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(422);
      expect(issues(res), JSON.stringify(body)).toEqual(expected);
    }
    const missing = await call(s, 'POST', '/periods', {});
    expect(issues(missing)).toEqual([
      // the inherited 422 redaction: a missing field's parent echoes null (Pydantic echoes {})
      { type: 'missing', loc: ['body', 'year'], msg: 'Field required', input: null },
      { type: 'missing', loc: ['body', 'period_no'], msg: 'Field required', input: null },
    ]);
    expect(await glState(s.h.db)).toEqual(before);
  });

  it('the list is ordered by (year, period_no), whatever the insert order', async () => {
    const c = await fresh();
    const late = await openPeriodRow(c.h.db, 2026, 10);
    const early = await openPeriodRow(c.h.db, 2025, 12, 'CLOSED');
    const mid = await openPeriodRow(c.h.db, 2026, 2);
    const res = await call(c, 'GET', '/periods');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      items: [
        { id: early, year: 2025, period_no: 12, status: 'CLOSED', closed_at: null },
        { id: mid, year: 2026, period_no: 2, status: 'OPEN', closed_at: null },
        { id: late, year: 2026, period_no: 10, status: 'OPEN', closed_at: null },
      ],
    });
  });
});

describe('close and reopen', () => {
  it("close is blocked with 'Cannot close: earlier period(s) still open: 2025-12, 2026-10' (calendar order, inserted out of it); nothing written", async () => {
    const c = await fresh();
    await openPeriodRow(c.h.db, 2026, 10);
    await openPeriodRow(c.h.db, 2025, 12);
    const nov = await openPeriodRow(c.h.db, 2026, 11);
    const before = await glState(c.h.db);
    const res = await call(c, 'POST', `/periods/${nov}/close`);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Cannot close: earlier period(s) still open: 2025-12, 2026-10' });
    expect(await glState(c.h.db)).toEqual(before);
  });

  it("a broken chain and an open earlier month → both details joined by '; '", async () => {
    const c = await fresh();
    await openPeriodRow(c.h.db, 2026, 10);
    const nov = await openPeriodRow(c.h.db, 2026, 11);
    const posted = await postManual(c.h.db, c.adminId, '2026-11-05', [m(c.cash, '5'), m(c.rev, '0', '5')]);
    await maintain(c.h.db, async (tx) => {
      await tx.update(glJournalLines).set({ baseDebit: '6.00' }).where(eq(glJournalLines.id, posted.lines[0]!.id));
    });
    const res = await call(c, 'POST', `/periods/${nov}/close`);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Cannot close: earlier period(s) still open: 2026-10; ledger hash chain BROKEN' });
    expect((await periodRow(c.h.db, nov)).status).toBe('OPEN');
  });

  it('close → CLOSED, closed_at set, closed by the admin, GL_PERIOD_CLOSED {year, period_no}; closing it again re-closes (Python): closed_at moves, a second row', async () => {
    const c = await fresh();
    await openPeriodRow(c.h.db, 2026, 10, 'CLOSED');
    const nov = await openPeriodRow(c.h.db, 2026, 11);
    const res = await call(c, 'POST', `/periods/${nov}/close`);
    expect(res.statusCode).toBe(200);
    const row = await periodRow(c.h.db, nov);
    expect(row).toMatchObject({ status: 'CLOSED', closedByUserId: c.adminId });
    expect(res.json()).toEqual({ id: nov, year: 2026, period_no: 11, status: 'CLOSED', closed_at: pydanticJson(row.closedAt!) });
    expect(res.json().closed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/);
    const closed = await ledgerRows(c.h.db, INVENTORY_EVENT.GL_PERIOD_CLOSED);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ refType: 'gl_period', refId: nov, actorUserId: c.adminId, payload: { year: 2026, period_no: 11 } });

    const again = await call(c, 'POST', `/periods/${nov}/close`);
    expect(again.statusCode).toBe(200);
    expect(epochMicros((await periodRow(c.h.db, nov)).closedAt!)).toBeGreaterThan(epochMicros(row.closedAt!));
    expect(await ledgerRows(c.h.db, INVENTORY_EVENT.GL_PERIOD_CLOSED)).toHaveLength(2);
  });

  it('reopen → OPEN, closed_at null, closed_by kept; GL_PERIOD_REOPENED {year, period_no}', async () => {
    const c = await fresh();
    const nov = await openPeriodRow(c.h.db, 2026, 11);
    expect((await call(c, 'POST', `/periods/${nov}/close`)).statusCode).toBe(200);
    const res = await call(c, 'POST', `/periods/${nov}/reopen`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: nov, year: 2026, period_no: 11, status: 'OPEN', closed_at: null });
    expect(await periodRow(c.h.db, nov)).toMatchObject({ status: 'OPEN', closedAt: null, closedByUserId: c.adminId });
    const reopened = await ledgerRows(c.h.db, INVENTORY_EVENT.GL_PERIOD_REOPENED);
    expect(reopened).toHaveLength(1);
    expect(reopened[0]).toMatchObject({ refType: 'gl_period', refId: nov, actorUserId: c.adminId, payload: { year: 2026, period_no: 11 } });
  });

  it("unknown id → 404 'Period not found' on close and reopen; a NUL id → 422; nothing written", async () => {
    const before = await glState(s.h.db);
    for (const action of ['close', 'reopen']) {
      const res = await call(s, 'POST', `/periods/nope/${action}`);
      expect(res.statusCode, action).toBe(404);
      expect(res.json()).toEqual({ detail: 'Period not found' });
      const nul = await call(s, 'POST', `/periods/a%00b/${action}`);
      expect(nul.statusCode, action).toBe(422);
      expect(issues(nul)[0]).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
    }
    expect(await glState(s.h.db)).toEqual(before);
  });

  it('R22: closed_at is clock_timestamp(): a close that waited behind a posting is stamped after that posting', async () => {
    const c = await fresh();
    const nov = await openPeriodRow(c.h.db, 2026, 11);
    await openPeriodRow(c.h.db, 2026, 12);
    const holder = lockHolder(c, (tx) => postEntry(tx, { entryDate: '2026-12-02', memo: 'x', sourceType: 'MANUAL', sourceId: null, lines: [m(c.cash, '7'), m(c.rev, '0', '7')], actorId: c.adminId }));
    await holder.held;
    const closing = call(c, 'POST', `/periods/${nov}/close`);
    await untilWaiting(c.probe, INV_HEAD, 1);
    holder.go();
    const posted = await holder.done;
    expect((await closing).statusCode).toBe(200);
    // now() would be the close's transaction start, before the wait and before the posting
    expect(epochMicros((await periodRow(c.h.db, nov)).closedAt!)).toBeGreaterThanOrEqual(epochMicros(posted.entry.occurredAt));
  });
});

describe('readiness and preview', () => {
  it('readiness: the contract shape, read in one repeatable-read snapshot (7 selects)', async () => {
    const { result, texts } = await countQueries(() => call(s, 'GET', '/periods/close-readiness?year=2026&period_no=6'));
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({
      year: 2026,
      period_no: 6,
      can_close: true,
      hard: [
        { key: 'prior_periods_closed', ok: true, detail: 'all earlier periods closed' },
        { key: 'chain_intact', ok: true, detail: 'ledger hash chain intact' },
      ],
      soft: [
        { key: 'unreconciled_bank_lines', count: 0, detail: '0 unreconciled bank statement line(s) this month' },
        { key: 'open_vendor_bills', count: 0, detail: '0 open vendor bill(s) dated this month' },
      ],
    });
    expect(snapshotSelects(texts)).toBe(7);
  });

  it("readiness: missing period_no → 422 missing; 13 → 422 less_than_equal; 'x' → int_parsing; year 0 → greater_than_equal", async () => {
    const cases: Array<[string, unknown[]]> = [
      ['year=2026', [{ type: 'missing', loc: ['query', 'period_no'], msg: 'Field required', input: null }]],
      ['year=2026&period_no=13', [{ type: 'less_than_equal', loc: ['query', 'period_no'], msg: 'Input should be less than or equal to 12', input: '13', ctx: { le: 12 } }]],
      ['year=2026&period_no=x', [{ type: 'int_parsing', loc: ['query', 'period_no'], msg: 'Input should be a valid integer, unable to parse string as an integer', input: 'x' }]],
      ['year=0&period_no=1', [{ type: 'greater_than_equal', loc: ['query', 'year'], msg: 'Input should be greater than or equal to 1', input: '0', ctx: { ge: 1 } }]],
    ];
    for (const [query, expected] of cases) {
      const res = await call(s, 'GET', `/periods/close-readiness?${query}`);
      expect(res.statusCode, query).toBe(422);
      expect(issues(res), query).toEqual(expected);
    }
  });

  it('a year below 1000 still builds its dates zero-padded: year 5 previews and reads readiness without a database error', async () => {
    const preview = await call(s, 'GET', '/periods/year-close-preview?year=5');
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ year: 5, lines: [], already_closed: false });
    const ready = await call(s, 'GET', '/periods/close-readiness?year=5&period_no=3');
    expect(ready.statusCode).toBe(200);
  });

  it("preview: the contract shape (nothing to close yet), read in one snapshot (4 selects); missing year → 422; 10000 → 422", async () => {
    const { result, texts } = await countQueries(() => call(s, 'GET', '/periods/year-close-preview?year=2026'));
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ year: 2026, lines: [], net_income: '0.00', retained_earnings_delta: '0.00', already_closed: false });
    expect(snapshotSelects(texts)).toBe(4);
    const missing = await call(s, 'GET', '/periods/year-close-preview');
    expect(missing.statusCode).toBe(422);
    expect(issues(missing)).toMatchObject([{ type: 'missing', loc: ['query', 'year'], msg: 'Field required' }]);
    const big = await call(s, 'GET', '/periods/year-close-preview?year=10000');
    expect(issues(big)).toEqual([{ type: 'less_than_equal', loc: ['query', 'year'], msg: 'Input should be less than or equal to 9999', input: '10000', ctx: { le: 9999 } }]);
  });
});

describe('close-year', () => {
  it('→ {entry_id, entry_no, opened_periods}: the YEAR_CLOSE entry and every month of the next year', async () => {
    const c = await fresh();
    await closableYear(c, 2025);
    const res = await call(c, 'POST', '/periods/close-year', { year: 2025 });
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(Object.keys(out)).toEqual(['entry_id', 'entry_no', 'opened_periods']);
    const [entry] = await c.h.db.select().from(glJournalEntries).where(eq(glJournalEntries.sourceType, 'YEAR_CLOSE'));
    expect(out).toEqual({ entry_id: entry!.id, entry_no: 'JE-20251231-001', opened_periods: Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`) });
    expect(entry).toMatchObject({ entryDate: '2025-12-31', actorUserId: c.adminId });
  });

  it("the body: '2025' (a string) → int_type, missing → missing, 0 and 10000 → out of range; nothing written (Python: int(body['year']) took '2025', 500'd on missing)", async () => {
    const before = await glState(s.h.db);
    const cases: Array<[unknown, Partial<{ type: string; input: unknown; ctx: unknown; msg: string }>]> = [
      [{ year: '2025' }, { type: 'int_type', input: '2025', msg: 'Input should be a valid integer' }],
      [{}, { type: 'missing', msg: 'Field required' }],
      [{ year: 0 }, { type: 'greater_than_equal', input: 0, ctx: { ge: 1 } }],
      [{ year: 10000 }, { type: 'less_than_equal', input: 10000, ctx: { le: 9999 } }],
    ];
    for (const [body, expected] of cases) {
      const res = await call(s, 'POST', '/periods/close-year', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(422);
      expect(issues(res), JSON.stringify(body)).toMatchObject([{ loc: ['body', 'year'], ...expected }]);
    }
    expect(await glState(s.h.db)).toEqual(before);
  });

  it("G10 after close-year 2025: reopen 2025-12 → 409 'Fiscal year 2025 is closed.'; open 2025-06 (and the existing 2025-12) → 409; a manual entry dated 2025-06-15 → 422 'No accounting period for 2025-06. Open it first.'; nothing written", async () => {
    const c = await fresh();
    const { december } = await closableYear(c, 2025, 3);
    expect((await call(c, 'POST', '/periods/close-year', { year: 2025 })).statusCode).toBe(200);
    const before = await glState(c.h.db);
    const reopen = await call(c, 'POST', `/periods/${december}/reopen`);
    expect(reopen.statusCode).toBe(409);
    expect(reopen.json()).toEqual({ detail: 'Fiscal year 2025 is closed.' });
    for (const period_no of [6, 12]) {
      const open = await call(c, 'POST', '/periods', { year: 2025, period_no });
      expect(open.statusCode, String(period_no)).toBe(409);
      expect(open.json()).toEqual({ detail: 'Fiscal year 2025 is closed.' });
    }
    const manual = await call(c, 'POST', '/journal-entries', { entry_date: '2025-06-15', lines: [{ account_id: c.cash, base_debit: '5' }, { account_id: c.rev, base_credit: '5' }] });
    expect(manual.statusCode).toBe(422);
    expect(manual.json()).toEqual({ detail: 'No accounting period for 2025-06. Open it first.' });
    expect(await glState(c.h.db)).toEqual(before);
    expect((await periodRow(c.h.db, december)).status).toBe('CLOSED');
  });
});

describe('races (Review Focus 2)', () => {
  it('double-click close-year → one 200, one 409, exactly one YEAR_CLOSE entry, exactly 12 periods in 2026, chain intact', async () => {
    const c = await fresh();
    await closableYear(c, 2025);
    const holder = await hold(c.h.url, INV_HEAD);
    const both = Promise.all([call(c, 'POST', '/periods/close-year', { year: 2025 }), call(c, 'POST', '/periods/close-year', { year: 2025 })]);
    await untilWaiting(c.probe, INV_HEAD, 2);
    await release(holder);
    const res = await both;
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: 'Fiscal year 2025 is already closed.' });
    expect(await c.h.db.select().from(glJournalEntries).where(eq(glJournalEntries.sourceType, 'YEAR_CLOSE'))).toHaveLength(1);
    expect(await periodsOf(c.h.db, 2026)).toHaveLength(12);
    expect(await ledgerRows(c.h.db, INVENTORY_EVENT.GL_YEAR_CLOSED)).toHaveLength(1);
    expect(await verifyGlChain(c.h.db)).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('two opens of 2026-10 → one 200, one 409, one row', async () => {
    const c = await fresh();
    const holder = await hold(c.h.url, INV_HEAD);
    const both = Promise.all([call(c, 'POST', '/periods', { year: 2026, period_no: 10 }), call(c, 'POST', '/periods', { year: 2026, period_no: 10 })]);
    await untilWaiting(c.probe, INV_HEAD, 2);
    await release(holder);
    const res = await both;
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: 'Period already exists' });
    expect(await periodsOf(c.h.db, 2026)).toHaveLength(1);
  });
});

describe('lock first, then check (G4, Review Focus 4): each request waits on a held GL chain head; the state changes while it waits', () => {
  it("close: an earlier month opened while the close waits → 422 'Cannot close: earlier period(s) still open: 2026-10'", async () => {
    const c = await fresh();
    const nov = await openPeriodRow(c.h.db, 2026, 11);
    const holder = await hold(c.h.url, GL_HEAD);
    const waiting = call(c, 'POST', `/periods/${nov}/close`);
    await untilWaiting(c.probe, GL_HEAD, 1);
    await holder.query(`INSERT INTO gl_periods (id, year, period_no, status) VALUES ('held-oct', 2026, 10, 'OPEN')`);
    await release(holder);
    const res = await waiting;
    // a check before the lock would have seen no earlier month and closed November
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Cannot close: earlier period(s) still open: 2026-10' });
    expect((await periodRow(c.h.db, nov)).status).toBe('OPEN');
  });

  it("open: the month inserted while the open waits → 409 'Period already exists', one row", async () => {
    const c = await fresh();
    const holder = await hold(c.h.url, GL_HEAD);
    const waiting = call(c, 'POST', '/periods', { year: 2026, period_no: 10 });
    await untilWaiting(c.probe, GL_HEAD, 1);
    await holder.query(`INSERT INTO gl_periods (id, year, period_no, status) VALUES ('held-oct', 2026, 10, 'OPEN')`);
    await release(holder);
    const res = await waiting;
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: 'Period already exists' });
    expect((await periodsOf(c.h.db, 2026)).map((p) => p.id)).toEqual(['held-oct']);
  });

  it("reopen and open (G10): the year closed while they wait → both 409 'Fiscal year 2025 is closed.'; December stays CLOSED, July is not created", async () => {
    const c = await fresh();
    const { december } = await closableYear(c, 2025);
    const holder = lockHolder(c, (tx) => closeYear(tx, 2025, c.adminId));
    await holder.held;
    const waiting = Promise.all([call(c, 'POST', `/periods/${december}/reopen`), call(c, 'POST', '/periods', { year: 2025, period_no: 7 })]);
    await untilWaiting(c.probe, INV_HEAD, 2);
    holder.go();
    await holder.done;
    const res = await waiting;
    // a check before the lock would have reopened December and opened July inside the closed year
    expect(res.map((r) => [r.statusCode, r.json()])).toEqual([
      [409, { detail: 'Fiscal year 2025 is closed.' }],
      [409, { detail: 'Fiscal year 2025 is closed.' }],
    ]);
    expect((await periodRow(c.h.db, december)).status).toBe('CLOSED');
    expect((await periodsOf(c.h.db, 2025)).map((p) => p.periodNo)).toEqual([6, 12]);
  });

  it("close-year: a month of the year opened while it waits → 422 'Cannot close year — open period(s): 2025-09'; no entry, no December, no 2026", async () => {
    const c = await fresh();
    const june = await openPeriodRow(c.h.db, 2025, 6);
    await postManual(c.h.db, c.adminId, '2025-06-05', [m(c.cash, '1000'), m(c.rev, '0', '1000')]);
    await c.h.db.update(glPeriods).set({ status: 'CLOSED' }).where(eq(glPeriods.id, june));
    const entries = (await c.h.db.select().from(glJournalEntries)).length;
    const holder = await hold(c.h.url, GL_HEAD);
    const waiting = call(c, 'POST', '/periods/close-year', { year: 2025 });
    await untilWaiting(c.probe, GL_HEAD, 1);
    await holder.query(`INSERT INTO gl_periods (id, year, period_no, status) VALUES ('held-sep', 2025, 9, 'OPEN')`);
    await release(holder);
    const res = await waiting;
    // a check before the lock would have seen every month closed and posted the close
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Cannot close year — open period(s): 2025-09' });
    expect((await c.h.db.select().from(glJournalEntries)).length).toBe(entries);
    expect((await periodsOf(c.h.db, 2025)).map((p) => p.periodNo)).toEqual([6, 9]);
    expect(await periodsOf(c.h.db, 2026)).toHaveLength(0);
  });
});
