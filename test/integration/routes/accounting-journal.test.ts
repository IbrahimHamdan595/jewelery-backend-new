import { count, desc, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { lockGlChain, RESERVED_SOURCE_TYPES, reverseEntry } from '../../../src/core/gl.js';
import { INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { glJournalChainHead, glJournalEntries, glJournalLines, glPeriods, users } from '../../../src/db/schema.js';
import { adminCookie, ledgerRows, roleCookie, type Harness } from '../../helpers/app.js';
import { accountingHarness, glState, hold, type Issue, issues, maintain, openPeriodRow, postManual, release, systemAccountId, untilWaiting } from '../../helpers/gl.js';

let h: Harness;
let admin: string;
let accountant: string;
let cashier: string;
let manager: string;
let accountantId: string;
let probe: pg.Client;
let cash: string;
let rev: string;
let cogs: string;
let inv: string;

const BASE = '/api/accounting';
const GL_HEAD = 'inventory_ledger_chain_head'; // lockGlChain takes this head first, so a waiting posting shows here
type M = 'GET' | 'POST';
const call = (method: M, url: string, payload?: unknown, cookie: string | null = accountant) =>
  h.app.inject({ method, url: BASE + url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const post = (payload: unknown, cookie: string | null = accountant) => call('POST', '/journal-entries', payload, cookie);
const get = (id: string, cookie: string | null = accountant) => call('GET', `/journal-entries/${id}`, undefined, cookie);
const reverse = (id: string, cookie: string | null = accountant) => call('POST', `/journal-entries/${id}/reverse`, undefined, cookie);

const sale = (amount = '100', extra: Record<string, unknown> = {}) => ({
  entry_date: '2026-11-15',
  lines: [
    { account_id: cash, money_debit: amount, base_debit: amount },
    { account_id: rev, money_credit: amount, base_credit: amount },
  ],
  ...extra,
});
/** One all-distinct DUAL entry (R15): no two amounts alike, an LBP counter line. Balanced in base and in K21 grams. */
const distinct = () => ({
  entry_date: '2026-11-14',
  memo: 'distinct',
  lines: [
    { account_id: cogs, money_debit: '1.11', money_credit: '2.22', currency: 'USD', fx_rate: '3.333333', base_debit: '4.44', base_credit: '5.55', metal_debit_grams: '6.666', metal_credit_grams: '7.777', karat: 'K21', memo: 'one' },
    { account_id: inv, money_debit: '8.88', money_credit: '9.99', currency: 'LBP', fx_rate: '89500', base_debit: '5.55', base_credit: '4.44', metal_debit_grams: '7.777', metal_credit_grams: '6.666', karat: 'K21' },
  ],
});

const entryRow = async (id: string) => (await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.id, id)))[0]!;

beforeAll(async () => {
  h = await accountingHarness();
  admin = await adminCookie(h.app);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  cashier = await roleCookie(h.app, h.db, 'CASHIER');
  manager = await roleCookie(h.app, h.db, 'MANAGER');
  accountantId = (await h.db.select().from(users).where(eq(users.role, 'ACCOUNTANT')))[0]!.id;
  cash = await systemAccountId(h.db, 'CASH');
  rev = await systemAccountId(h.db, 'SALES_REVENUE');
  cogs = await systemAccountId(h.db, 'METAL_COGS');
  inv = await systemAccountId(h.db, 'METAL_INVENTORY');
  await openPeriodRow(h.db, 2026, 11);
  await openPeriodRow(h.db, 2026, 12);
  probe = new pg.Client({ connectionString: h.url });
  await probe.connect();
}, 30_000);
afterAll(async () => {
  await probe.end();
  await h.close();
});

const ROUTES: Array<[M, string]> = [
  ['GET', '/journal-entries'],
  ['GET', '/journal-entries/x'],
  ['POST', '/journal-entries'],
  ['POST', '/journal-entries/x/reverse'],
  ['GET', '/ledger/verify'],
];

describe('access', () => {
  it('no session → 401 on all five routes', async () => {
    for (const [m, url] of ROUTES) {
      const res = await call(m, url, m === 'POST' ? {} : undefined, null);
      expect(res.statusCode, `${m} ${url}`).toBe(401);
      expect(res.json()).toEqual({ detail: 'Not authenticated' });
    }
  });

  it("cashier and manager → 403 'Accounting access required' on all five, nothing written", async () => {
    const before = await glState(h.db);
    for (const who of [cashier, manager]) {
      for (const [m, url] of ROUTES) {
        const res = await call(m, url, m === 'POST' ? sale() : undefined, who);
        expect(res.statusCode, `${m} ${url}`).toBe(403);
        expect(res.json()).toEqual({ detail: 'Accounting access required' });
      }
    }
    expect(await glState(h.db)).toEqual(before);
  });

  it('accountant and admin → 200 on list and create', async () => {
    for (const who of [accountant, admin]) {
      expect((await call('GET', '/journal-entries', undefined, who)).statusCode).toBe(200);
      expect((await post(sale('1'), who)).statusCode).toBe(200);
    }
  });

  it('a trailing slash → 404 on every route', async () => {
    for (const [m, url] of ROUTES) expect((await call(m, `${url}/`, m === 'POST' ? {} : undefined, admin)).statusCode, `${m} ${url}/`).toBe(404);
  });

  it('a :id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth (get and reverse)', async () => {
    for (const [m, url] of [['GET', `/journal-entries/${'x'.repeat(101)}`], ['POST', `/journal-entries/${'x'.repeat(101)}/reverse`]] as Array<[M, string]>) {
      const res = await call(m, url, undefined, null);
      expect(res.statusCode, url).toBe(414);
      expect(res.json()).toMatchObject({ code: 'FST_ERR_MAX_PARAM_LENGTH' });
    }
  });
});

describe('create', () => {
  it('what the journal screen sends posts: "0" for empty cells, karat null, an LBP line at 89500.00', async () => {
    const empty = { money_credit: '0', base_credit: '0', metal_debit_grams: '0', metal_credit_grams: '0', karat: null, fx_rate: '1', currency: 'USD' };
    const res = await post({
      entry_date: '2026-11-15',
      memo: 'screen',
      lines: [
        { account_id: cash, ...empty, money_debit: '10', base_debit: '10' },
        { account_id: rev, ...empty, money_debit: '0', base_debit: '0', money_credit: '10', base_credit: '10' },
        { account_id: cash, ...empty, currency: 'LBP', fx_rate: '89500.00', money_debit: '895000', base_debit: '10.00' },
        { account_id: rev, ...empty, money_debit: '0', base_debit: '0', money_credit: '10', base_credit: '10.00' },
      ],
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.source_type).toBe('MANUAL');
    expect(body.source_id).toBeNull();
    expect(body.lines[0]).toMatchObject({ line_no: 0, money_debit: '10.00', money_credit: '0.00', fx_rate: '1.000000', base_debit: '10.00', metal_debit_grams: '0.000', karat: null, memo: '' });
    expect(body.lines[2]).toMatchObject({ line_no: 2, currency: 'LBP', money_debit: '895000.00', fx_rate: '89500.000000', base_debit: '10.00', base_credit: '0.00' });
  });

  it("the ledger row names the accountant; the entry is stored as sent: 'MANUAL' by default, 'ref-1' may repeat", async () => {
    const before = (await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).length;
    const one = await post(sale('7', { source_id: 'ref-1', memo: 'm1' }));
    const two = await post(sale('7', { source_id: 'ref-1' }));
    expect([one.statusCode, two.statusCode]).toEqual([200, 200]);
    expect(one.json()).toMatchObject({ source_type: 'MANUAL', source_id: 'ref-1', memo: 'm1', actor_user_id: accountantId, reverses_entry_id: null });
    expect(two.json().entry_no).not.toBe(one.json().entry_no);
    const events = await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED);
    expect(events).toHaveLength(before + 2);
    expect(events.at(-2)).toMatchObject({
      refType: 'gl_journal_entry',
      refId: one.json().id,
      actorUserId: accountantId,
      payload: { entry_no: one.json().entry_no, source_type: 'MANUAL', source_id: 'ref-1', line_count: 2, base_debit_total: '7.00' },
    });
    const stored = await entryRow(one.json().id);
    expect(stored).toMatchObject({ actorUserId: accountantId, memo: 'm1', entryHash: one.json().entry_hash, prevHash: one.json().prev_hash });
  });

  it('source_type is stored untrimmed and in the case sent (a lower-case non-reserved name)', async () => {
    const res = await post(sale('2', { source_type: ' manual-x ' }));
    expect(res.statusCode).toBe(200);
    expect((await entryRow(res.json().id)).sourceType).toBe(' manual-x ');
  });

  it('an entry sent without a memo stores and returns an empty memo', async () => {
    const res = await post(sale('3'));
    expect(res.statusCode).toBe(200);
    expect(res.json().memo).toBe('');
    expect((await entryRow(res.json().id)).memo).toBe('');
  });

  it("the reserved-name strip trims whole runs at both ends only: '  order  ' is refused, 'OR DER' and 'MAN UAL' pass (inner spaces stay)", async () => {
    const both = await post(sale('5', { source_type: '  order  ' }));
    expect(both.statusCode).toBe(422);
    expect(both.json()).toEqual({ detail: "source_type 'order' is reserved for entries the system posts itself. Post manual entries as MANUAL." });
    for (const [i, type] of ['YEAR_ CLOSE', 'OR DER'].entries()) {
      const ok = await post(sale(`${6 + i}`, { source_type: type }));
      expect(ok.statusCode, type).toBe(200);
    }
  });

  it("an all-distinct DUAL entry through HTTP: every column in its own field, in the post, by id and in the list (R15)", async () => {
    const res = await post(distinct());
    expect(res.statusCode).toBe(200);
    const expected = [
      { line_no: 0, account_id: cogs, money_debit: '1.11', money_credit: '2.22', currency: 'USD', fx_rate: '3.333333', base_debit: '4.44', base_credit: '5.55', metal_debit_grams: '6.666', metal_credit_grams: '7.777', karat: 'K21', memo: 'one' },
      { line_no: 1, account_id: inv, money_debit: '8.88', money_credit: '9.99', currency: 'LBP', fx_rate: '89500.000000', base_debit: '5.55', base_credit: '4.44', metal_debit_grams: '7.777', metal_credit_grams: '6.666', karat: 'K21', memo: '' },
    ];
    expect(res.json().lines).toMatchObject(expected);
    const byId = (await get(res.json().id)).json();
    expect(byId.lines).toMatchObject(expected);
    const listed = (await call('GET', '/journal-entries?page_size=200')).json().items.find((e: { id: string }) => e.id === res.json().id);
    expect(listed).toEqual(res.json());
    const stored = await h.db.select().from(glJournalLines).where(eq(glJournalLines.entryId, res.json().id)).orderBy(glJournalLines.lineNo);
    expect(stored[0]).toMatchObject({ moneyDebit: '1.11', moneyCredit: '2.22', fxRate: '3.333333', baseDebit: '4.44', baseCredit: '5.55', metalDebitGrams: '6.666', metalCreditGrams: '7.777' });
    const verify = await call('GET', '/ledger/verify');
    expect(verify.json()).toMatchObject({ status: 'intact', head_matches: true });
  });

  it("every reserved source type → 422 'reserved'; ' order ' and 'order' too; nothing written", async () => {
    const before = await glState(h.db);
    for (const type of RESERVED_SOURCE_TYPES) {
      const res = await post(sale('5', { source_type: type, source_id: 'x' }));
      expect(res.statusCode, type).toBe(422);
      expect(res.json()).toEqual({ detail: `source_type '${type}' is reserved for entries the system posts itself. Post manual entries as MANUAL.` });
    }
    const padded = await post(sale('5', { source_type: ' order ' }));
    expect(padded.statusCode).toBe(422);
    expect(padded.json()).toEqual({ detail: "source_type 'order' is reserved for entries the system posts itself. Post manual entries as MANUAL." });
    // Python's strip() removes the C0 separators \x1c-\x1f too
    const fs = await post(sale('5', { source_type: '\x1fORDER' }));
    expect(fs.statusCode).toBe(422);
    expect(fs.json()).toEqual({ detail: "source_type 'ORDER' is reserved for entries the system posts itself. Post manual entries as MANUAL." });
    expect(await glState(h.db)).toEqual(before);
  });

  it('RESERVED_SOURCE_TYPES has exactly the 15 Python constants', () => {
    expect([...RESERVED_SOURCE_TYPES].sort()).toEqual(
      ['ADJUSTMENT', 'AR_INVOICE', 'AR_RECEIPT', 'BUYBACK', 'MELT', 'OPENING', 'ORDER', 'ORDER_REFUND', 'REVERSAL', 'SUPPLIER_PAYMENT', 'SUPPLIER_PURCHASE', 'TRANSFER', 'VENDOR_BILL', 'VENDOR_PAYMENT', 'YEAR_CLOSE'],
    );
  });

  it('refusals in the body: Pydantic-shaped 422s at the line field, nothing written', async () => {
    const before = await glState(h.db);
    const line = (over: Record<string, unknown>) => sale('5', { lines: [{ account_id: cash, base_debit: '5', ...over }, { account_id: rev, base_credit: '5' }] });
    const cases: Array<[string, unknown, Partial<Issue>]> = [
      ["money_debit '-5'", line({ money_debit: '-5' }), { type: 'greater_than_equal', loc: ['body', 'lines', 0, 'money_debit'], msg: 'Input should be greater than or equal to 0', input: '-5', ctx: { ge: 0 } }],
      ["base_debit '-0.00'", line({ base_debit: '-0.00' }), { type: 'greater_than_equal', loc: ['body', 'lines', 0, 'base_debit'], input: '-0.00', ctx: { ge: 0 } }],
      ["metal_credit_grams '-1'", line({ metal_credit_grams: '-1' }), { type: 'greater_than_equal', loc: ['body', 'lines', 0, 'metal_credit_grams'], input: '-1' }],
      ["money_debit '10000000000000000' (17 whole digits)", line({ money_debit: '10000000000000000' }), { type: 'decimal_whole_digits', loc: ['body', 'lines', 0, 'money_debit'], msg: 'Decimal input should have no more than 16 digits before the decimal point', input: '10000000000000000', ctx: { whole_digits: 16 } }],
      ["money_debit '10.005'", line({ money_debit: '10.005' }), { type: 'decimal_max_places', loc: ['body', 'lines', 0, 'money_debit'], ctx: { decimal_places: 2 } }],
      ["metal_debit_grams '1.0005'", line({ metal_debit_grams: '1.0005' }), { type: 'decimal_max_places', ctx: { decimal_places: 3 } }],
      ["fx_rate '0'", line({ fx_rate: '0' }), { type: 'greater_than', loc: ['body', 'lines', 0, 'fx_rate'], msg: 'Input should be greater than 0', ctx: { gt: 0 } }],
      ["fx_rate '-1'", line({ fx_rate: '-1' }), { type: 'greater_than', loc: ['body', 'lines', 0, 'fx_rate'], msg: 'Input should be greater than 0' }],
      ["karat 'K99'", line({ karat: 'K99' }), { type: 'enum', loc: ['body', 'lines', 0, 'karat'], msg: "Input should be 'K18', 'K21', 'K22' or 'K24'", input: 'K99' }],
      ["currency 'usd'", line({ currency: 'usd' }), { type: 'string_pattern_mismatch', loc: ['body', 'lines', 0, 'currency'], msg: "String should match pattern '^[A-Z]{3}$'", input: 'usd', ctx: { pattern: '^[A-Z]{3}$' } }],
      ["currency 'USDX'", line({ currency: 'USDX' }), { type: 'string_pattern_mismatch', loc: ['body', 'lines', 0, 'currency'] }],
      ['lines []', sale('5', { lines: [] }), { type: 'too_short', loc: ['body', 'lines'], msg: 'List should have at least 1 item after validation, not 0', input: null, ctx: { field_type: 'List', min_length: 1, actual_length: 0 } }],
      ["lines 'x'", sale('5', { lines: 'x' }), { type: 'list_type', loc: ['body', 'lines'], msg: 'Input should be a valid list' }],
      ['NUL in the entry memo', sale('5', { memo: 'a\0b' }), { type: 'value_error', loc: ['body', 'memo'] }],
      ['NUL in a line memo', line({ memo: 'a\0b' }), { type: 'value_error', loc: ['body', 'lines', 0, 'memo'] }],
      ['NUL in account_id', line({ account_id: 'a\0b' }), { type: 'value_error', loc: ['body', 'lines', 0, 'account_id'] }],
      ['entry_date missing', { lines: sale().lines }, { type: 'missing', loc: ['body', 'entry_date'], msg: 'Field required' }],
      ['account_id missing', line({ account_id: undefined }), { type: 'missing', loc: ['body', 'lines', 0, 'account_id'] }],
    ];
    for (const [name, body, want] of cases) {
      const res = await post(body);
      expect(res.statusCode, name).toBe(422);
      expect(issues(res)[0], name).toMatchObject(want);
    }
    expect(await glState(h.db)).toEqual(before);
  });

  it('a line that is not an object → 422 (Node says model_attributes_type where Pydantic says model_type: register row)', async () => {
    const res = await post(sale('5', { lines: ['x'] }));
    expect(res.statusCode).toBe(422);
    expect(issues(res)[0]).toMatchObject({ type: 'model_attributes_type', loc: ['body', 'lines', 0] });
  });

  it('dates: year 0 answers Pydantic\'s exact body; "2026-11-15T00:00:00" is refused (Python accepts it); 2026-02-30 → day text', async () => {
    const before = await glState(h.db);
    const year0 = await post(sale('5', { entry_date: '0000-01-01' }));
    expect(year0.statusCode).toBe(422);
    expect(year0.json()).toEqual({
      detail: [{ type: 'date_parsing', loc: ['body', 'entry_date'], msg: 'Input should be a valid date in the format YYYY-MM-DD, year 0 is out of range', input: '0000-01-01', ctx: { error: 'year 0 is out of range' } }],
    });
    const stamped = await post(sale('5', { entry_date: '2026-11-15T00:00:00' }));
    expect(issues(stamped)[0]).toMatchObject({ type: 'date_from_datetime_parsing', loc: ['body', 'entry_date'], msg: 'Input should be a valid date or datetime, invalid date format' });
    const feb = await post(sale('5', { entry_date: '2026-02-30' }));
    expect(issues(feb)[0]).toMatchObject({ msg: 'Input should be a valid date or datetime, day value is outside expected range' });
    expect(await glState(h.db)).toEqual(before);
  });

  it('source_type and source_id take 255 characters, not 256 (R3): 255 four-byte characters post and read back', async () => {
    const before = await glState(h.db);
    for (const field of ['source_type', 'source_id']) {
      const long = await post(sale('5', { [field]: 'x'.repeat(256) }));
      expect(long.statusCode, field).toBe(422);
      expect(issues(long)[0], field).toMatchObject({ type: 'string_too_long', loc: ['body', field], ctx: { max_length: 255 } });
    }
    expect(await glState(h.db)).toEqual(before);
    const wide = '😀'.repeat(255);
    const ok = await post(sale('5', { source_type: wide, source_id: wide }));
    expect(ok.statusCode).toBe(200);
    const stored = await entryRow(ok.json().id);
    expect([stored.sourceType, stored.sourceId]).toEqual([wide, wide]);
  });

  it("unbalanced, unknown account, inactive account, no period → 422 with Python's texts, nothing written", async () => {
    const before = await glState(h.db);
    const unbalanced = await post(sale('5', { lines: [{ account_id: cash, base_debit: '10' }, { account_id: rev, base_credit: '5' }] }));
    expect(unbalanced.json()).toEqual({ detail: 'money dimension unbalanced: base debits 10.00 != base credits 5.00' });
    const unknown = await post(sale('5', { lines: [{ account_id: 'nope', base_debit: '5' }, { account_id: rev, base_credit: '5' }] }));
    expect(unknown.json()).toEqual({ detail: 'Unknown GL account nope' });
    await h.db.execute(sql`UPDATE gl_accounts SET is_active = false WHERE id = ${rev}`);
    const inactive = await post(sale('5'));
    await h.db.execute(sql`UPDATE gl_accounts SET is_active = true WHERE id = ${rev}`);
    expect(inactive.json()).toEqual({ detail: 'GL account 701000 is inactive' });
    const noPeriod = await post(sale('5', { entry_date: '2031-05-17' }));
    expect(noPeriod.json()).toEqual({ detail: 'No accounting period for 2031-05. Open it first.' });
    expect([unbalanced, unknown, inactive, noPeriod].map((r) => r.statusCode)).toEqual([422, 422, 422, 422]);
    expect(await glState(h.db)).toEqual(before);
  });

  it('a closed period → 422, and the period closes while the request waits (lock first, then check)', async () => {
    const period = await openPeriodRow(h.db, 2027, 1);
    const before = await glState(h.db);
    const holder = await hold(h.url, GL_HEAD);
    const waiting = post(sale('5', { entry_date: '2027-01-10' }));
    await untilWaiting(probe, GL_HEAD, 1);
    await holder.query(`UPDATE gl_periods SET status = 'CLOSED' WHERE id = '${period}'`);
    await release(holder);
    const res = await waiting;
    // a check before the lock would have seen OPEN and posted
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'Accounting period 2027-01 is CLOSED.' });
    // nothing written; the only change is the period the test closed
    expect(await glState(h.db)).toEqual({ ...before, periods: before.periods.map((p) => (p.id === period ? { ...p, status: 'CLOSED' } : p)) });
  });
});

describe('get and list', () => {
  it('by id → JournalEntryOut with every key and the lines in line_no order', async () => {
    const posted = await post(sale('12', { memo: 'three', lines: [
      { account_id: cash, money_debit: '12', base_debit: '12', memo: 'a' },
      { account_id: rev, money_credit: '5', base_credit: '5', memo: 'b' },
      { account_id: rev, money_credit: '7', base_credit: '7', memo: 'c' },
    ] }));
    const res = await get(posted.json().id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['id', 'entry_no', 'entry_date', 'period_id', 'memo', 'source_type', 'source_id', 'reverses_entry_id', 'actor_user_id', 'occurred_at', 'prev_hash', 'entry_hash', 'lines']);
    expect(body).toEqual(posted.json());
    expect(body.lines.map((l: { line_no: number; memo: string }) => [l.line_no, l.memo])).toEqual([[0, 'a'], [1, 'b'], [2, 'c']]);
    expect(Object.keys(body.lines[0])).toEqual(['id', 'line_no', 'account_id', 'money_debit', 'money_credit', 'currency', 'fx_rate', 'base_debit', 'base_credit', 'metal_debit_grams', 'metal_credit_grams', 'karat', 'memo']);
    expect(body.occurred_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?Z$/);
    expect(body.entry_date).toBe('2026-11-15');
    const stored = await entryRow(body.id);
    expect(body.period_id).toBe(stored.periodId);
  });

  it("unknown → 404 'Entry not found'; a NUL id → 422", async () => {
    const res = await get('does-not-exist');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Entry not found' });
    expect(issues(await get('a%00b'))[0]).toMatchObject({ type: 'value_error', loc: ['path', 'id'] });
  });

  it('newest first; total; page 2 of size 3 holds the 4th entry', async () => {
    const marker = await post(sale('3', { memo: 'newest' }));
    const ids = (await h.db.select({ id: glJournalEntries.id }).from(glJournalEntries).orderBy(desc(glJournalEntries.occurredAt), desc(glJournalEntries.id))).map((r) => r.id);
    expect(ids.length).toBeGreaterThanOrEqual(4);
    const first = (await call('GET', '/journal-entries')).json();
    expect(first).toMatchObject({ total: ids.length, page: 1, page_size: 50 });
    expect(first.items[0].id).toBe(marker.json().id);
    expect(first.items.map((e: { id: string }) => e.id)).toEqual(ids.slice(0, 50));
    expect(first.items[0].lines).toHaveLength(2);
    const p1 = (await call('GET', '/journal-entries?page=1&page_size=3')).json();
    const p2 = (await call('GET', '/journal-entries?page=2&page_size=3')).json();
    expect(p1.items.map((e: { id: string }) => e.id)).toEqual(ids.slice(0, 3));
    expect(p2).toMatchObject({ total: ids.length, page: 2, page_size: 3 });
    expect(p2.items[0].id).toBe(ids[3]);
    expect(p2.items.map((e: { id: string }) => e.id)).toEqual(ids.slice(3, 6));
    const past = (await call('GET', '/journal-entries?page=100000000000&page_size=200')).json();
    expect(past).toMatchObject({ items: [], total: ids.length });
  });

  it('bad query → 422 with Pydantic words, in query order', async () => {
    const big = await call('GET', '/journal-entries?page_size=500');
    expect(issues(big)[0]).toEqual({ type: 'less_than_equal', loc: ['query', 'page_size'], msg: 'Input should be less than or equal to 200', input: '500', ctx: { le: 200 } });
    const both = issues(await call('GET', '/journal-entries?page=0&page_size=x'));
    expect(both.map((i) => [i.loc[1], i.type])).toEqual([['page', 'greater_than_equal'], ['page_size', 'int_parsing']]);
  });

  it('three entries with one occurred_at come back in id DESC order (the tie-break)', async () => {
    const entries = [await post(sale('1')), await post(sale('2')), await post(sale('3'))].map((r) => r.json() as { id: string; occurred_at: string });
    const original = await Promise.all(entries.map(async (e) => (await entryRow(e.id)).occurredAt));
    const set = (stamps: string[]) =>
      maintain(h.db, async (tx) => {
        for (const [i, e] of entries.entries()) await tx.update(glJournalEntries).set({ occurredAt: stamps[i]! }).where(eq(glJournalEntries.id, e.id));
      });
    await set(['2099-01-01 00:00:00+00', '2099-01-01 00:00:00+00', '2099-01-01 00:00:00+00']);
    try {
      const page = (await call('GET', '/journal-entries?page_size=3')).json();
      expect(page.items.map((e: { id: string }) => e.id)).toEqual(entries.map((e) => e.id).sort().reverse());
      expect(new Set(page.items.map((e: { occurred_at: string }) => e.occurred_at))).toEqual(new Set(['2099-01-01T00:00:00Z']));
      const next = (await call('GET', '/journal-entries?page=2&page_size=2')).json();
      expect(next.items[0].id).toBe(entries.map((e) => e.id).sort().reverse()[2]);
    } finally {
      await set(original);
    }
  });
});

describe('reverse', () => {
  // the session token's exp is real-now based, so only fake dates before now
  /** The route's "today" is Beirut's: the clock is set to 22:30 UTC, which is already tomorrow in Beirut. */
  async function reverseAt(id: string, iso: string) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
    try {
      return { res: await reverse(id), today: beirutDate(new Date()) };
    } finally {
      vi.useRealTimers();
    }
  }

  it('accountant reverses: dated Beirut today (not the UTC day), REVERSAL, reverses_entry_id set, entry_no on that day, lines swapped', async () => {
    const original = (await post(distinct())).json();
    const events = (await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).length;
    const { res, today } = await reverseAt(original.id, '2026-11-30T22:30:00Z');
    expect(today).toBe('2026-12-01');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      entry_date: '2026-12-01',
      source_type: 'REVERSAL',
      source_id: original.id,
      reverses_entry_id: original.id,
      memo: `Reversal of ${original.entry_no}`,
      actor_user_id: accountantId,
    });
    expect(body.entry_no).toMatch(/^JE-20261201-\d{3}$/);
    expect(body.lines).toMatchObject([
      { line_no: 0, account_id: cogs, money_debit: '2.22', money_credit: '1.11', currency: 'USD', fx_rate: '3.333333', base_debit: '5.55', base_credit: '4.44', metal_debit_grams: '7.777', metal_credit_grams: '6.666', karat: 'K21', memo: 'reversal of one' },
      { line_no: 1, account_id: inv, money_debit: '9.99', money_credit: '8.88', currency: 'LBP', fx_rate: '89500.000000', base_debit: '4.44', base_credit: '5.55', metal_debit_grams: '6.666', metal_credit_grams: '7.777', karat: 'K21', memo: 'reversal' },
    ]);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).length).toBe(events + 1);
    expect((await call('GET', '/ledger/verify')).json()).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('DST edges at the route: 21:30Z on 30 Nov is still 30 Nov in Beirut (UTC+2); 21:30Z on 30 Sep is already 1 Oct (UTC+3)', async () => {
    const original = (await post(sale('9'))).json();
    const nov = await reverseAt(original.id, '2026-11-30T21:30:00Z');
    expect(nov.today).toBe('2026-11-30');
    expect(nov.res.statusCode).toBe(200);
    expect(nov.res.json()).toMatchObject({ entry_date: '2026-11-30' });
    expect(nov.res.json().entry_no).toMatch(/^JE-20261130-\d{3}$/);
    const second = (await post(sale('9'))).json();
    const sep = await reverseAt(second.id, '2026-09-30T21:30:00Z');
    expect(sep.today).toBe('2026-10-01');
    expect(sep.res.json()).toEqual({ detail: 'No accounting period for 2026-10. Open it first.' }); // the period is looked up by Beirut's day
  });

  it('twice → 409 with the sequential text, and nothing more is written', async () => {
    const original = (await post(sale('9'))).json();
    const first = await reverse(original.id);
    expect(first.statusCode).toBe(200);
    const before = await glState(h.db);
    const second = await reverse(original.id);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ detail: `Entry ${original.entry_no} has already been reversed by ${first.json().entry_no}.` });
    expect(await glState(h.db)).toEqual(before);
  });

  it('a reversal cannot itself be reversed → 409', async () => {
    const original = (await post(sale('9'))).json();
    const rev1 = (await reverse(original.id)).json();
    const res = await reverse(rev1.id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: `Entry ${rev1.entry_no} is a reversal and cannot itself be reversed. Post a correcting manual entry instead.` });
  });

  it("today's period missing → 422 'No accounting period for …' and nothing is created (no openPeriod)", async () => {
    const original = (await post(sale('9'))).json();
    const before = await glState(h.db);
    const periods = (await h.db.select({ n: count() }).from(glPeriods))[0]!.n;
    const { res } = await reverseAt(original.id, '2026-09-30T22:30:00Z'); // Beirut: 1 October, no period
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'No accounting period for 2026-10. Open it first.' });
    expect(await glState(h.db)).toEqual(before);
    expect((await h.db.select({ n: count() }).from(glPeriods))[0]!.n).toBe(periods);
  });

  it("unknown → 404 'Entry to reverse not found'", async () => {
    const res = await reverse('does-not-exist');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Entry to reverse not found' });
  });

  it('lock first, then check: a reversal that posts while the request waits turns it into a 409', async () => {
    const original = (await post(sale('4'))).json();
    let gate!: () => void;
    const open = new Promise<void>((r) => (gate = r));
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const holder = h.db.transaction(async (tx) => {
      await lockGlChain(tx);
      locked();
      await open;
      return reverseEntry(tx, { originalId: original.id, actorId: accountantId, entryDate: '2026-11-16' });
    });
    await held;
    const waiting = reverse(original.id);
    await untilWaiting(probe, GL_HEAD, 1);
    gate();
    const winner = await holder;
    const res = await waiting;
    // a check before the lock would have passed and hit postEntry's backstop text instead
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ detail: `Entry ${original.entry_no} has already been reversed by ${winner.entry.entryNo}.` });
  });

  it('two reversals at once → one 200, one 409, one REVERSAL row, chain intact', async () => {
    const original = (await post(sale('6'))).json();
    const holder = await hold(h.url, GL_HEAD);
    const both = Promise.all([reverse(original.id), reverse(original.id)]);
    await untilWaiting(probe, GL_HEAD, 2);
    await release(holder);
    const codes = (await both).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);
    const rows = await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.reversesEntryId, original.id));
    expect(rows).toHaveLength(1);
    expect((await call('GET', '/ledger/verify')).json()).toMatchObject({ status: 'intact', head_matches: true });
  });

  it('two POSTs at once → two entries, consecutive numbers, chain intact', async () => {
    const before = await glState(h.db);
    // a date no other test posts on, so the numbers below do not depend on test order
    expect(await h.db.select().from(glJournalEntries).where(eq(glJournalEntries.entryDate, '2026-11-20'))).toHaveLength(0);
    const holder = await hold(h.url, GL_HEAD);
    const both = Promise.all([post(sale('8', { entry_date: '2026-11-20' })), post(sale('8', { entry_date: '2026-11-20' }))]);
    await untilWaiting(probe, GL_HEAD, 2);
    await release(holder);
    const res = await both;
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(res.map((r) => r.json().entry_no).sort()).toEqual(['JE-20261120-001', 'JE-20261120-002']);
    const after = await glState(h.db);
    expect(after.entries).toBe(before.entries + 2);
    expect(after.rows).toBe(before.rows + 2);
    expect((await call('GET', '/ledger/verify')).json()).toMatchObject({ status: 'intact', head_matches: true });
  });
});

describe('ledger verify', () => {
  it("three entries → {status: 'intact', total_rows: 3, first_break: null, head_row_count: 3, head_matches: true}; a tampered entry → broken", async () => {
    const v = await accountingHarness();
    try {
      const who = await roleCookie(v.app, v.db, 'ACCOUNTANT');
      const a = await systemAccountId(v.db, 'CASH');
      const b = await systemAccountId(v.db, 'SALES_REVENUE');
      await openPeriodRow(v.db, 2026, 11);
      const adminId = (await v.db.select().from(users).where(eq(users.role, 'ADMIN')))[0]!.id;
      const lines = [{ accountId: a, baseDebit: '5' }, { accountId: b, baseCredit: '5' }];
      const posted = [await postManual(v.db, adminId, '2026-11-15', lines), await postManual(v.db, adminId, '2026-11-15', lines), await postManual(v.db, adminId, '2026-11-15', lines)];
      const verify = () => v.app.inject({ method: 'GET', url: `${BASE}/ledger/verify`, headers: { cookie: who } });
      const ok = await verify();
      expect(ok.statusCode).toBe(200);
      const [head] = await v.db.select().from(glJournalChainHead);
      expect(ok.json()).toEqual({
        status: 'intact',
        total_rows: 3,
        first_break: null,
        head_row_count: 3,
        head_latest_hash: posted[2]!.entry.entryHash,
        computed_latest_hash: posted[2]!.entry.entryHash,
        head_matches: true,
      });
      expect(head!.latestEntryHash).toBe(posted[2]!.entry.entryHash);
      await maintain(v.db, async (tx) => {
        await tx.update(glJournalEntries).set({ memo: 'edited' }).where(eq(glJournalEntries.id, posted[1]!.entry.id));
      });
      const broken = (await verify()).json();
      expect(broken).toMatchObject({ status: 'broken', total_rows: 3, head_matches: true });
      expect(broken.first_break).toMatchObject({ id: posted[1]!.entry.id });
    } finally {
      await v.close();
    }
  }, 30_000);
});
