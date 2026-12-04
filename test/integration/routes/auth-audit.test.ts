import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { appendAuthEvent, type AuthEvent } from '../../../src/core/auth-audit.js';
import { isoformat } from '../../../src/core/datetime-out.js';
import { ADMIN, addUser, auditRows, harness, login, sessionOf, type Harness } from '../../helpers/app.js';

let h: Harness;
let admin: string;
let cashier: string;

const ev = (over: Partial<AuthEvent>): AuthEvent => ({
  eventType: 'LOGIN_FAILED',
  userId: null,
  claimedEmail: 'ghost@example.test',
  clientIp: '203.0.113.5',
  userAgent: 'curl/8',
  detail: 'invalid credentials',
  ...over,
});

// six rows, oldest first: admin LOGIN_SUCCESS, cashier LOGIN_SUCCESS, then the four below
beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: 'Cashier-Pass-1' });
  admin = sessionOf(await login(h.app, ADMIN.email, ADMIN.password, '192.0.2.1'));
  cashier = sessionOf(await login(h.app, 'cashier@example.test', 'Cashier-Pass-1', '192.0.2.2'));
  const extra = [
    ev({}),
    ev({ clientIp: '203.0.113.6' }),
    ev({ eventType: 'ACCOUNT_LOCKED', detail: '10 consecutive failed logins; locked for 15 minutes' }),
    ev({ claimedEmail: 'other@example.test', userAgent: null, detail: null }),
  ];
  for (const e of extra) await h.db.transaction((tx) => appendAuthEvent(tx, e));
});
afterAll(() => h.close());

const get = (url: string, cookie?: string) => h.app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
const ids = (body: { items: { id: string }[] }) => body.items.map((i) => i.id);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?\+00:00$/;

describe('access', () => {
  it.each(['/api/auth-audit', '/api/auth-audit/verify'])('%s: 401 without a session, 403 for a cashier', async (url) => {
    expect((await get(url)).json()).toEqual({ detail: 'Not authenticated' });
    const res = await get(url, cashier);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ detail: 'Admin access required' });
  });

  it('a non-admin is refused before the query is validated, as in FastAPI', async () => {
    expect((await get('/api/auth-audit?page=0', cashier)).statusCode).toBe(403);
  });
});

describe('GET /api/auth-audit', () => {
  it("newest first, Python's item shape, isoformat times, kept 540 days", async () => {
    const res = await get('/api/auth-audit', admin);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ total: 6, page: 1, page_size: 50 });
    expect(body.items.map((i: { event_type: string }) => i.event_type)).toEqual([
      'LOGIN_FAILED',
      'ACCOUNT_LOCKED',
      'LOGIN_FAILED',
      'LOGIN_FAILED',
      'LOGIN_SUCCESS',
      'LOGIN_SUCCESS',
    ]);
    const newest = (await auditRows(h.db)).at(-1)!;
    expect(body.items[0]).toEqual({
      id: newest.id,
      event_type: 'LOGIN_FAILED',
      occurred_at: isoformat(newest.occurredAt),
      user_id: null,
      claimed_email: 'other@example.test',
      client_ip: '203.0.113.5',
      user_agent: null,
      detail: null,
      retention_until_at: isoformat(newest.retentionUntilAt),
      prev_hash: newest.prevHash,
      entry_hash: newest.entryHash,
    });
    for (const item of body.items) {
      expect(item.occurred_at).toMatch(ISO);
      expect(Date.parse(item.retention_until_at) - Date.parse(item.occurred_at)).toBe(540 * 86_400_000);
    }
  });

  it.each([
    ['event_type=ACCOUNT_LOCKED', 1],
    ['claimed_email=ghost@example.test', 3],
    ['client_ip=203.0.113.6', 1],
    ['event_type=LOGIN_FAILED&claimed_email=ghost@example.test', 2],
    ['event_type=', 6],
    ['claimed_email=Ghost@example.test', 3],
    ['claimed_email=%20GHOST@Example.TEST%20', 3],
  ])('filter %s → %i rows', async (query, n) => {
    const body = (await get(`/api/auth-audit?${query}`, admin)).json();
    expect(body.total).toBe(n);
    expect(body.items).toHaveLength(n);
  });

  it('filter user_id', async () => {
    const [first] = await auditRows(h.db);
    expect(ids((await get(`/api/auth-audit?user_id=${first!.userId}`, admin)).json())).toEqual([first!.id]);
  });

  it('since and until are inclusive bounds on occurred_at; a date alone is midnight UTC', async () => {
    const mid = (await auditRows(h.db))[2]!;
    const at = encodeURIComponent(isoformat(mid.occurredAt));
    expect((await get(`/api/auth-audit?since=${at}`, admin)).json().total).toBe(4);
    expect((await get(`/api/auth-audit?until=${at}`, admin)).json().total).toBe(3);
    expect(ids((await get(`/api/auth-audit?since=${at}&until=${at}`, admin)).json())).toEqual([mid.id]);
    expect((await get('/api/auth-audit?since=2999-01-01', admin)).json().total).toBe(0);
    expect((await get('/api/auth-audit?until=2000-01-01T00:00:00', admin)).json().total).toBe(0);
  });

  it('pages: page and page_size, the total of all pages, and an empty page far past the end', async () => {
    const all = ids((await get('/api/auth-audit', admin)).json());
    const second = (await get('/api/auth-audit?page=2&page_size=4', admin)).json();
    expect(second).toMatchObject({ total: 6, page: 2, page_size: 4 });
    expect(ids(second)).toEqual(all.slice(4));
    const far = (await get('/api/auth-audit?page=99999999999999999999&page_size=200', admin)).json();
    expect(far).toMatchObject({ items: [], total: 6, page: 1e20, page_size: 200 });
  });

  it.each(['page=1&page_size=1', 'page=%2B1', 'page_size=200', 'page_size=%2B5'])('%s is within bounds', async (query) => {
    expect((await get(`/api/auth-audit?${query}`, admin)).statusCode).toBe(200);
  });

  it.each(['page=x1', 'page=1x', 'page=--1', 'page='])('%s is not an integer', async (query) => {
    const res = await get(`/api/auth-audit?${query}`, admin);
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0].type).toBe('int_parsing');
  });

  it.each(['x2026-12-01', '2026-12-01x', '2026-12-01T10:00:00+0200', '2026-12-01T1:00'])('since=%s is not a date', async (value) => {
    const res = await get(`/api/auth-audit?since=${encodeURIComponent(value)}`, admin);
    expect(res.statusCode).toBe(422);
  });

  it('since=0000-01-01 is a 422, not a Postgres 500', async () => {
    expect((await get('/api/auth-audit?since=0000-01-01', admin)).statusCode).toBe(422);
  });

  it.each(['2026-12-01T10:00', '2026-12-01 10:00:00', '2026-12-01T10:00:00.5', '2026-12-01T10:00:00z', '2026-12-01T10:00:00+02:00'])('since=%s is a date-time', async (value) => {
    expect((await get(`/api/auth-audit?since=${encodeURIComponent(value)}`, admin)).statusCode).toBe(200);
  });

  it('only the no-slash path is served', async () => {
    expect((await get('/api/auth-audit/', admin)).statusCode).toBe(404);
  });

  it('the count and the page are read in one repeatable-read, read-only transaction', async () => {
    const begins: string[] = [];
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text;
      if (text && /^begin/i.test(text)) begins.push(text.toLowerCase());
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      expect((await get('/api/auth-audit', admin)).statusCode).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(begins).toContain('begin isolation level repeatable read read only');
  });

  it.each([
    ['page=0', [{ type: 'greater_than_equal', loc: ['query', 'page'], msg: 'Input should be greater than or equal to 1', input: '0', ctx: { ge: 1 } }]],
    ['page_size=0', [{ type: 'greater_than_equal', loc: ['query', 'page_size'], msg: 'Input should be greater than or equal to 1', input: '0', ctx: { ge: 1 } }]],
    ['page_size=201', [{ type: 'less_than_equal', loc: ['query', 'page_size'], msg: 'Input should be less than or equal to 200', input: '201', ctx: { le: 200 } }]],
    ['page=abc', [{ type: 'int_parsing', loc: ['query', 'page'], msg: 'Input should be a valid integer, unable to parse string as an integer', input: 'abc' }]],
    ['page=1.5', [{ type: 'int_parsing', loc: ['query', 'page'], msg: 'Input should be a valid integer, unable to parse string as an integer', input: '1.5' }]],
    [
      'since=notadate',
      [{ type: 'datetime_from_date_parsing', loc: ['query', 'since'], msg: 'Input should be a valid datetime or date, invalid datetime', input: 'notadate', ctx: { error: 'invalid datetime' } }],
    ],
    [
      'until=2026-02-30',
      [{ type: 'datetime_from_date_parsing', loc: ['query', 'until'], msg: 'Input should be a valid datetime or date, invalid datetime', input: '2026-02-30', ctx: { error: 'invalid datetime' } }],
    ],
    [
      'page=abc&page_size=201',
      [
        { type: 'int_parsing', loc: ['query', 'page'], msg: 'Input should be a valid integer, unable to parse string as an integer', input: 'abc' },
        { type: 'less_than_equal', loc: ['query', 'page_size'], msg: 'Input should be less than or equal to 200', input: '201', ctx: { le: 200 } },
      ],
    ],
  ])('%s → FastAPI 422', async (query, detail) => {
    const res = await get(`/api/auth-audit?${query}`, admin);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail });
  });
});

describe('GET /api/auth-audit/verify', () => {
  it("Python's report for an intact chain", async () => {
    const rows = await auditRows(h.db);
    const last = rows.at(-1)!.entryHash;
    expect((await get('/api/auth-audit/verify', admin)).json()).toEqual({
      status: 'intact',
      total_rows: rows.length,
      first_break: null,
      head_row_count: rows.length,
      head_latest_hash: last,
      computed_latest_hash: last,
      head_matches: true,
    });
  });

  it('a row edited under the maintenance flag is reported broken, with first_break', async () => {
    const own = await harness();
    try {
      const cookie = sessionOf(await login(own.app, ADMIN.email, ADMIN.password));
      await own.db.transaction((tx) => appendAuthEvent(tx, ev({})));
      const [first, second] = await auditRows(own.db);
      await own.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
        await tx.execute(sql`UPDATE auth_audit_log SET detail = 'edited' WHERE id = ${first!.id}`);
      });
      const report = (await own.app.inject({ method: 'GET', url: '/api/auth-audit/verify', headers: { cookie } })).json();
      expect(report).toEqual({
        status: 'broken',
        total_rows: 2,
        first_break: {
          id: first!.id,
          expected_prev_hash: 'GENESIS',
          actual_prev_hash: 'GENESIS',
          expected_entry_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
          actual_entry_hash: first!.entryHash,
        },
        head_row_count: 2,
        head_latest_hash: second!.entryHash,
        computed_latest_hash: second!.entryHash,
        head_matches: true,
      });
      expect(report.first_break.expected_entry_hash).not.toBe(first!.entryHash);
    } finally {
      await own.close();
    }
  });
});

describe('a date-time without a zone is UTC, whatever zone the database session runs in', () => {
  it('until=<an hour before the row>, written without a zone, leaves the row out', async () => {
    const other = await harness();
    try {
      const name = (await other.db.execute<{ n: string }>(sql`SELECT current_database() AS n`)).rows[0]!.n;
      await other.db.execute(sql.raw(`ALTER DATABASE "${name}" SET timezone TO 'America/Los_Angeles'`));
      const adminCookie = sessionOf(await login(other.app, ADMIN.email, ADMIN.password));
      const row = (await auditRows(other.db))[0]!;
      const hourBefore = new Date(Date.parse(isoformat(row.occurredAt)) - 3_600_000).toISOString().slice(0, 19);
      const res = await other.app.inject({ method: 'GET', url: `/api/auth-audit?until=${hourBefore}`, headers: { cookie: adminCookie } });
      expect(res.json().total).toBe(0);
      const dateOnly = await other.app.inject({ method: 'GET', url: '/api/auth-audit?until=2000-01-01', headers: { cookie: adminCookie } });
      expect(dateOnly.json().total).toBe(0);
      const later = await other.app.inject({ method: 'GET', url: '/api/auth-audit?since=2999-01-01', headers: { cookie: adminCookie } });
      expect(later.json().total).toBe(0);
    } finally {
      await other.close();
    }
  });
});

describe('a NUL in a text filter', () => {
  it.each(['event_type', 'user_id', 'claimed_email', 'client_ip'])('%s with a NUL → 422 value_error at query.%s, never 500', async (name) => {
    const res = await get(`/api/auth-audit?${name}=a%00b`, admin);
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['query', name] });
  });
});
