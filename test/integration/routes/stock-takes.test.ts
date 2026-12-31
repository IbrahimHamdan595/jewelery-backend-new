import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lockTake, unitQty } from '../../../src/core/stock-take.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { coinTypes, manualAdjustments, ounceTypes, products, stockTakeLines, stockTakes, stocktakereftypeEnum, users } from '../../../src/db/schema.js';
import { adminCookie, cashierCookie, harness, holdRowLock, ledgerRows, race as raceOn, roleCookie, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addProduct, addUnitType } from '../../helpers/catalog.js';
import { countQueries } from '../../helpers/gl.js';
import { addOrder, addOrderLine, addTake, addTakeLine } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
let adminId: string;

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  adminId = (await h.db.select({ id: users.id }).from(users))[0]!.id;
});
afterAll(() => h.close());

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, cookie: string | null = admin) =>
  h.app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
const addLine = (takeId: string, over: Record<string, unknown> = {}, cookie: string | null = admin) =>
  call('POST', `/api/stock-takes/${takeId}/lines`, { ref_type: 'COIN_STOCK', ref_id: 'x', counted_qty: 1, ...over }, cookie);
const detail0 = (res: { json(): { detail: Array<{ type: string; loc: string[]; ctx?: unknown }> } }) => res.json().detail[0]!;
const takeRow = async (id: string) => (await h.db.select().from(stockTakes).where(eq(stockTakes.id, id)))[0]!;
const linesOf = (takeId: string) => h.db.select().from(stockTakeLines).where(eq(stockTakeLines.stockTakeId, takeId));
const lineRow = async (id: string) => (await h.db.select().from(stockTakeLines).where(eq(stockTakeLines.id, id)))[0]!;
const ledgerCount = async () => (await ledgerRows(h.db)).length;
const coin = (qty: number) => addUnitType(h.db, 'COIN', { onHandQty: qty });

const LINE_KEYS = [
  'id', 'stock_take_id', 'ref_type', 'ref_id', 'counted_qty', 'expected_qty_at_submit', 'variance', 'resolution',
  'rejection_reason', 'adjustment_id', 'resolved_at', 'resolved_by_user_id', 'created_at',
];
const TAKE_KEYS = ['id', 'started_at', 'started_by_user_id', 'submitted_at', 'closed_at', 'status', 'notes'];

describe('access', () => {
  const ROUTES = [
    ['POST', '/api/stock-takes', {}],
    ['GET', '/api/stock-takes', undefined],
    ['GET', '/api/stock-takes/t1', undefined],
    ['POST', '/api/stock-takes/t1/lines', { ref_type: 'COIN_STOCK', ref_id: 'x', counted_qty: 1 }],
    ['PATCH', '/api/stock-takes/t1/lines/l1', { counted_qty: 1 }],
    ['DELETE', '/api/stock-takes/t1/lines/l1', undefined],
    ['POST', '/api/stock-takes/t1/submit', undefined],
    ['POST', '/api/stock-takes/t1/lines/l1/approve', undefined],
    ['POST', '/api/stock-takes/t1/lines/l1/reject', { reason: 'counted twice' }],
  ] as const;

  it.each(ROUTES)('%s %s: no session → 401, a cashier and an accountant → 403', async (method, url, payload) => {
    const before = await ledgerCount();
    for (const [cookie, status, text] of [
      [null, 401, 'Not authenticated'],
      [cashier, 403, 'Admin access required'],
      [accountant, 403, 'Admin access required'],
    ] as const) {
      const res = await call(method, url, payload, cookie);
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      expect(res.json()).toEqual({ detail: text });
    }
    expect(await ledgerCount()).toBe(before);
  });

  it('/api/stock-takes/ → 404 on GET and POST', async () => {
    expect((await call('GET', '/api/stock-takes/')).statusCode).toBe(404);
    expect((await call('POST', '/api/stock-takes/', {})).statusCode).toBe(404);
  });

  it('a 101-character take id or line id → 414, before auth', async () => {
    const long = 'x'.repeat(101);
    for (const [method, url] of [
      ['GET', `/api/stock-takes/${long}`],
      ['POST', `/api/stock-takes/${long}/lines`],
      ['PATCH', `/api/stock-takes/t1/lines/${long}`],
      ['DELETE', `/api/stock-takes/t1/lines/${long}`],
      ['POST', `/api/stock-takes/${long}/submit`],
      ['POST', `/api/stock-takes/${long}/lines/l1/approve`],
      ['POST', `/api/stock-takes/t1/lines/${long}/approve`],
      ['POST', `/api/stock-takes/t1/lines/${long}/reject`],
    ] as const) {
      expect((await call(method, url, undefined, null)).statusCode, `${method} ${url.slice(0, 40)}`).toBe(414);
    }
  });
});

describe('a NUL in any text → 422 value_error, nothing written', () => {
  it('path ids, the query status and every body text', async () => {
    const take = await addTake(h.db);
    const [takes, lines, ledger] = [(await h.db.select().from(stockTakes)).length, (await linesOf(take.id)).length, await ledgerCount()];
    const get = await call('GET', '/api/stock-takes/a%00b');
    expect(get.statusCode).toBe(422);
    expect(detail0(get)).toMatchObject({ type: 'value_error', loc: ['path', 'takeId'] });
    const patch = await call('PATCH', `/api/stock-takes/${take.id}/lines/a%00b`, { counted_qty: 1 });
    expect(patch.statusCode).toBe(422);
    expect(detail0(patch)).toMatchObject({ type: 'value_error', loc: ['path', 'lineId'] });
    const del = await call('DELETE', `/api/stock-takes/${take.id}/lines/a%00b`);
    expect(detail0(del)).toMatchObject({ type: 'value_error', loc: ['path', 'lineId'] });
    for (const [url, body, loc] of [
      ['/api/stock-takes/a%00b/submit', undefined, 'takeId'],
      ['/api/stock-takes/a%00b/lines/x/approve', undefined, 'takeId'],
      [`/api/stock-takes/${take.id}/lines/a%00b/approve`, undefined, 'lineId'],
      ['/api/stock-takes/a%00b/lines/x/reject', { reason: 'abcd' }, 'takeId'],
      [`/api/stock-takes/${take.id}/lines/a%00b/reject`, { reason: 'abcd' }, 'lineId'],
    ] as const) {
      const res = await call('POST', url, body);
      expect(res.statusCode, url).toBe(422);
      expect(detail0(res), url).toMatchObject({ type: 'value_error', loc: ['path', loc] });
    }
    const list = await call('GET', '/api/stock-takes?status=a%00b');
    expect(detail0(list)).toMatchObject({ type: 'value_error', loc: ['query', 'status'] });
    const notes = await call('POST', '/api/stock-takes', { notes: 'a\u0000b' });
    expect(detail0(notes)).toMatchObject({ type: 'value_error', loc: ['body', 'notes'] });
    for (const field of ['ref_type', 'ref_id']) {
      const res = await addLine(take.id, { [field]: 'a\u0000b' });
      expect(res.statusCode, field).toBe(422);
      expect(detail0(res), field).toMatchObject({ type: 'value_error', loc: ['body', field] });
    }
    expect((await h.db.select().from(stockTakes)).length).toBe(takes);
    expect((await linesOf(take.id)).length).toBe(lines);
    expect(await ledgerCount()).toBe(ledger);
  });
});

describe('create', () => {
  it('201 StockTakeOut, lines [], status DRAFT; STOCK_TAKE_STARTED {notes: null}', async () => {
    // status and id in the body are not inputs
    const res = await call('POST', '/api/stock-takes', { status: 'CLOSED', id: 'mine', started_by_user_id: 'mallory' });
    expect(res.statusCode).toBe(201);
    const out = res.json();
    expect(Object.keys(out)).toEqual([...TAKE_KEYS, 'lines']);
    expect(out).toMatchObject({ status: 'DRAFT', notes: null, lines: [], started_by_user_id: adminId, submitted_at: null, closed_at: null });
    expect(out.id).not.toBe('mine');
    expect(out.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/);
    const rows = (await ledgerRows(h.db, INVENTORY_EVENT.STOCK_TAKE_STARTED)).filter((r) => r.refId === out.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ refType: 'stock_take', actorUserId: adminId, payload: { notes: null } });
    expect((await takeRow(out.id)).status).toBe('DRAFT');
  });

  it('notes are kept and logged; 1000 characters pass, 1001 → string_too_long and nothing written', async () => {
    const res = await call('POST', '/api/stock-takes', { notes: 'shelf 3' });
    expect(res.statusCode).toBe(201);
    expect(res.json().notes).toBe('shelf 3');
    expect((await ledgerRows(h.db, INVENTORY_EVENT.STOCK_TAKE_STARTED)).find((r) => r.refId === res.json().id)!.payload).toEqual({ notes: 'shelf 3' });
    expect((await call('POST', '/api/stock-takes', { notes: 'x'.repeat(1000) })).statusCode).toBe(201);
    const [takes, ledger] = [(await h.db.select().from(stockTakes)).length, await ledgerCount()];
    const long = await call('POST', '/api/stock-takes', { notes: 'x'.repeat(1001) });
    expect(long.statusCode).toBe(422);
    expect(detail0(long)).toMatchObject({ type: 'string_too_long', loc: ['body', 'notes'], ctx: { max_length: 1000 } });
    expect((await h.db.select().from(stockTakes)).length).toBe(takes);
    expect(await ledgerCount()).toBe(ledger);
  });
});

describe('list', () => {
  const at = (iso: string, over: Partial<typeof stockTakes.$inferInsert> = {}) => addTake(h.db, { startedAt: iso, ...over });

  it('summary counts after a mixed take: line_count 3, variance_line_count 2, approved 1, rejected 1', async () => {
    const take = await at('2090-01-01T00:00:00Z', { status: 'SUBMITTED' });
    const [a, b, c] = [await coin(1), await coin(1), await coin(1)];
    // direct updates stand in for submit, approve and reject (Task 6)
    await addTakeLine(h.db, take.id, { refId: a.id, variance: 0, resolution: 'NO_VARIANCE' });
    await addTakeLine(h.db, take.id, { refId: b.id, variance: 2, resolution: 'APPROVED' });
    await addTakeLine(h.db, take.id, { refId: c.id, variance: -1, resolution: 'REJECTED' });
    const empty = await at('2089-01-01T00:00:00Z');
    const pending = await at('2088-01-01T00:00:00Z');
    await addTakeLine(h.db, pending.id, { refId: a.id }); // variance null, PENDING
    const res = await call('GET', '/api/stock-takes?page_size=3');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['items', 'total', 'page', 'page_size']);
    expect(body.items.map((i: { id: string }) => i.id)).toEqual([take.id, empty.id, pending.id]);
    const [mixed, none, pend] = body.items;
    expect(Object.keys(mixed)).toEqual([...TAKE_KEYS, 'line_count', 'variance_line_count', 'approved_count', 'rejected_count']);
    expect(mixed).toMatchObject({ status: 'SUBMITTED', line_count: 3, variance_line_count: 2, approved_count: 1, rejected_count: 1 });
    expect(none).toMatchObject({ line_count: 0, variance_line_count: 0, approved_count: 0, rejected_count: 0 });
    expect(pend).toMatchObject({ line_count: 1, variance_line_count: 0, approved_count: 0, rejected_count: 0 });
    expect(body).toMatchObject({ total: (await h.db.select().from(stockTakes)).length, page: 1, page_size: 3 });
  });

  it('?status=CLOSED filters; ?status=OPEN → 422 "Invalid status \'OPEN\'"; page_size 201 → 422', async () => {
    const closed = await at('2091-01-01T00:00:00Z', { status: 'CLOSED' });
    const res = await call('GET', '/api/stock-takes?status=CLOSED&page_size=200');
    const body = res.json();
    expect(body.items.map((i: { id: string }) => i.id)).toContain(closed.id);
    expect(body.items.every((i: { status: string }) => i.status === 'CLOSED')).toBe(true);
    expect(body.total).toBe((await h.db.select().from(stockTakes).where(eq(stockTakes.status, 'CLOSED'))).length);
    const bad = await call('GET', '/api/stock-takes?status=OPEN');
    expect(bad.statusCode).toBe(422);
    expect(bad.json()).toEqual({ detail: "Invalid status 'OPEN'" });
    expect((await call('GET', '/api/stock-takes?status=closed')).statusCode).toBe(422);
    // an empty status is no filter
    expect((await call('GET', '/api/stock-takes?status=')).json().total).toBe((await h.db.select().from(stockTakes)).length);
    const big = await call('GET', '/api/stock-takes?page_size=201');
    expect(big.statusCode).toBe(422);
    expect(detail0(big)).toMatchObject({ type: 'less_than_equal', loc: ['query', 'page_size'] });
    expect(detail0(await call('GET', '/api/stock-takes?page=0'))).toMatchObject({ type: 'greater_than_equal', loc: ['query', 'page'] });
  });

  it('newest first; two takes with one started_at order by id DESC', async () => {
    const newest = await at('2095-06-01T00:00:00Z');
    // inserted in ascending id order, so a missing tie-break would list them oldest-id first
    const [lo, hi] = [await at('2095-01-01T00:00:00Z', { id: 'zz-a' }), await at('2095-01-01T00:00:00Z', { id: 'zz-b' })];
    const res = await call('GET', '/api/stock-takes?page_size=3');
    expect(res.json().items.map((i: { id: string }) => i.id)).toEqual([newest.id, hi.id, lo.id]);
    const page2 = await call('GET', '/api/stock-takes?page_size=1&page=3');
    expect(page2.json().items.map((i: { id: string }) => i.id)).toEqual([lo.id]);
    expect(page2.json()).toMatchObject({ page: 3, page_size: 1 });
  });
});

describe('get', () => {
  it('lines in created_at then id order', async () => {
    const take = await addTake(h.db);
    const [a, b, c] = [await coin(1), await coin(1), await coin(1)];
    const late = await addTakeLine(h.db, take.id, { id: 'a-late', refId: a.id, createdAt: '2030-01-02T00:00:00Z' });
    const z = await addTakeLine(h.db, take.id, { id: 'z-early', refId: b.id, createdAt: '2030-01-01T00:00:00Z' });
    const bb = await addTakeLine(h.db, take.id, { id: 'b-early', refId: c.id, createdAt: '2030-01-01T00:00:00Z' });
    const res = await call('GET', `/api/stock-takes/${take.id}`);
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(Object.keys(out)).toEqual([...TAKE_KEYS, 'lines']);
    expect(out.id).toBe(take.id);
    expect(out.lines.map((l: { id: string }) => l.id)).toEqual([bb.id, z.id, late.id]);
    expect(Object.keys(out.lines[0])).toEqual(LINE_KEYS);
    expect(out.lines[0].created_at).toBe('2030-01-01T00:00:00Z');
  });

  it("unknown → 404 'Stock-take no-such-take not found'", async () => {
    const res = await call('GET', '/api/stock-takes/no-such-take');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'Stock-take no-such-take not found' });
  });
});

describe('add a line', () => {
  it('201 StockTakeLineOut with expected_qty_at_submit null; the stored expected_qty_at_count is the coin quantity then', async () => {
    const take = await addTake(h.db);
    const c = await coin(7); // 7, not the default 0: a stored 0 must differ from the count-time number
    const before = await ledgerCount();
    const res = await addLine(take.id, { ref_id: c.id, counted_qty: 9 });
    expect(res.statusCode).toBe(201);
    const out = res.json();
    expect(Object.keys(out)).toEqual(LINE_KEYS);
    expect(out).toMatchObject({
      stock_take_id: take.id, ref_type: 'COIN_STOCK', ref_id: c.id, counted_qty: 9, expected_qty_at_submit: null, variance: null,
      resolution: 'PENDING', rejection_reason: null, adjustment_id: null, resolved_at: null, resolved_by_user_id: null,
    });
    expect(out).not.toHaveProperty('expected_qty_at_count');
    expect((await lineRow(out.id)).expectedQtyAtCount).toBe(7);
    expect(await ledgerCount()).toBe(before);
  });

  it('a coin and a bar with one id: each ref_type reads its own table, and 0 is stored as 0', async () => {
    const take = await addTake(h.db);
    await addUnitType(h.db, 'COIN', { id: 'same-id', onHandQty: 3 });
    await addUnitType(h.db, 'OUNCE', { id: 'same-id', onHandQty: 5 });
    const zero = await addUnitType(h.db, 'OUNCE', { onHandQty: 0 });
    const [c, o, z] = [
      await addLine(take.id, { ref_id: 'same-id' }),
      await addLine(take.id, { ref_type: 'OUNCE_STOCK', ref_id: 'same-id' }),
      await addLine(take.id, { ref_type: 'OUNCE_STOCK', ref_id: zero.id }),
    ];
    expect([c.statusCode, o.statusCode, z.statusCode]).toEqual([201, 201, 201]);
    expect((await lineRow(c.json().id)).expectedQtyAtCount).toBe(3);
    expect((await lineRow(o.json().id)).expectedQtyAtCount).toBe(5);
    expect((await lineRow(z.json().id)).expectedQtyAtCount).toBe(0);
  });

  it('mass assignment: expected_qty_at_count, variance, resolution and stock_take_id in the body are ignored', async () => {
    const take = await addTake(h.db);
    const c = await coin(7);
    const res = await addLine(take.id, {
      ref_id: c.id, counted_qty: 9, expected_qty_at_count: 99, expected_qty_at_submit: 98, variance: 5, resolution: 'APPROVED', stock_take_id: 'x', id: 'mine',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ stock_take_id: take.id, expected_qty_at_submit: null, variance: null, resolution: 'PENDING' });
    expect(res.json().id).not.toBe('mine');
    expect((await lineRow(res.json().id)).expectedQtyAtCount).toBe(7);
  });

  it('a duplicate → 409 with Python\'s text, one line stays', async () => {
    const take = await addTake(h.db);
    const c = await coin(2);
    expect((await addLine(take.id, { ref_id: c.id })).statusCode).toBe(201);
    const dup = await addLine(take.id, { ref_id: c.id, counted_qty: 5 });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toEqual({ detail: `A line for (COIN_STOCK, ${c.id}) already exists in this stock-take.` });
    const lines = await linesOf(take.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.countedQty).toBe(1);
  });

  it('an unknown ref_type → 422; a wrong case is also refused', async () => {
    const take = await addTake(h.db);
    for (const v of ['LOT', 'product', 'coin_stock', ' COIN_STOCK']) {
      const res = await addLine(take.id, { ref_type: v });
      expect(res.statusCode, v).toBe(422);
      expect(res.json()).toEqual({ detail: `Invalid ref_type '${v}'; expected COIN_STOCK, OUNCE_STOCK or PRODUCT` });
    }
    expect(await linesOf(take.id)).toHaveLength(0);
  });

  it("unknown coin → 404 'COIN_STOCK no-such-coin not found at submit time'; unknown bar likewise", async () => {
    const take = await addTake(h.db);
    const res = await addLine(take.id, { ref_id: 'no-such-coin' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: 'COIN_STOCK no-such-coin not found at submit time' });
    const bar = await addLine(take.id, { ref_type: 'OUNCE_STOCK', ref_id: 'no-such-bar' });
    expect(bar.json()).toEqual({ detail: 'OUNCE_STOCK no-such-bar not found at submit time' });
    // a coin id is not a bar id
    const c = await coin(1);
    expect((await addLine(take.id, { ref_type: 'OUNCE_STOCK', ref_id: c.id })).statusCode).toBe(404);
    expect(await linesOf(take.id)).toHaveLength(0);
  });

  it("Python's order: the take (404), then its status (409), then ref_type (422), then the target (404)", async () => {
    expect((await addLine('no-such-take', { ref_type: 'LOT' })).json()).toEqual({ detail: 'Stock-take no-such-take not found' });
    const closed = await addTake(h.db, { status: 'CLOSED' });
    expect((await addLine(closed.id, { ref_type: 'LOT' })).json()).toEqual({ detail: 'Cannot add lines to stock-take in status CLOSED' });
    const draft = await addTake(h.db);
    expect((await addLine(draft.id, { ref_type: 'LOT', ref_id: 'nope' })).statusCode).toBe(422);
  });

  it("counted_qty -1 → greater_than_equal; '5', true → int_type; 1.5 → int_from_float; 2147483648 → less_than_equal; missing → missing", async () => {
    const take = await addTake(h.db);
    const c = await coin(1);
    for (const [v, type] of [[-1, 'greater_than_equal'], ['5', 'int_type'], [true, 'int_type'], [1.5, 'int_from_float'], [2147483648, 'less_than_equal']] as const) {
      const res = await addLine(take.id, { ref_id: c.id, counted_qty: v });
      expect(res.statusCode, String(v)).toBe(422);
      expect(detail0(res), String(v)).toMatchObject({ type, loc: ['body', 'counted_qty'] });
    }
    const missing = await call('POST', `/api/stock-takes/${take.id}/lines`, { ref_type: 'COIN_STOCK', ref_id: c.id });
    expect(detail0(missing)).toMatchObject({ type: 'missing', loc: ['body', 'counted_qty'] });
    expect(await linesOf(take.id)).toHaveLength(0);
  });

  it('counted_qty 2147483647 and 0 are stored; -0 is stored as 0', async () => {
    const take = await addTake(h.db);
    const [a, b, c] = [await coin(1), await coin(1), await coin(1)];
    expect((await addLine(take.id, { ref_id: a.id, counted_qty: 2147483647 })).json().counted_qty).toBe(2147483647);
    expect((await addLine(take.id, { ref_id: b.id, counted_qty: 0 })).json().counted_qty).toBe(0);
    const raw = await h.app.inject({
      method: 'POST', url: `/api/stock-takes/${take.id}/lines`, headers: { cookie: admin, 'content-type': 'application/json' },
      payload: `{"ref_type":"COIN_STOCK","ref_id":"${c.id}","counted_qty":-0}`,
    });
    expect(raw.statusCode).toBe(201);
    expect(Object.is(raw.json().counted_qty, 0)).toBe(true);
  });

  it('ref_id of 256 characters → string_too_long; 255 reaches the lookup (404)', async () => {
    const take = await addTake(h.db);
    const long = await addLine(take.id, { ref_id: 'x'.repeat(256) });
    expect(long.statusCode).toBe(422);
    expect(detail0(long)).toMatchObject({ type: 'string_too_long', loc: ['body', 'ref_id'], ctx: { max_length: 255 } });
    const ok = await addLine(take.id, { ref_id: 'x'.repeat(255) });
    expect(ok.statusCode).toBe(404);
    expect(ok.json().detail).toBe(`COIN_STOCK ${'x'.repeat(255)} not found at submit time`);
  });
});

describe('edit a line', () => {
  it('after a coin adjustment, an edit re-reads expected_qty_at_count', async () => {
    const take = await addTake(h.db);
    const c = await coin(7);
    const line = (await addLine(take.id, { ref_id: c.id, counted_qty: 9 })).json();
    expect((await lineRow(line.id)).expectedQtyAtCount).toBe(7);
    const adj = await call('POST', '/api/adjustments', { target_type: 'COIN_STOCK', target_id: c.id, delta: '5', reason: 'CORRECTION', notes: 'n' });
    expect(adj.statusCode).toBe(201);
    // the line is untouched by the adjustment
    expect((await lineRow(line.id)).expectedQtyAtCount).toBe(7);
    const before = await ledgerCount();
    const res = await call('PATCH', `/api/stock-takes/${take.id}/lines/${line.id}`, { counted_qty: 3, expected_qty_at_count: 99, resolution: 'APPROVED' });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(LINE_KEYS);
    expect(res.json()).toMatchObject({ id: line.id, counted_qty: 3, resolution: 'PENDING', created_at: line.created_at });
    expect((await lineRow(line.id)).expectedQtyAtCount).toBe(12);
    expect(await ledgerCount()).toBe(before);
  });

  it('a bar line re-reads the bar table, and a row with no count-time number gets one', async () => {
    const take = await addTake(h.db);
    const bar = await addUnitType(h.db, 'OUNCE', { id: 'same-edit', onHandQty: 4 });
    await addUnitType(h.db, 'COIN', { id: 'same-edit', onHandQty: 8 });
    const old = await addTakeLine(h.db, take.id, { refType: 'OUNCE_STOCK', refId: bar.id });
    expect(old.expectedQtyAtCount).toBeNull();
    const res = await call('PATCH', `/api/stock-takes/${take.id}/lines/${old.id}`, { counted_qty: 0 });
    expect(res.json().counted_qty).toBe(0);
    expect((await lineRow(old.id)).expectedQtyAtCount).toBe(4);
  });

  it("a line of another take → 404 'Line … not found', unchanged; an unknown line and take → 404", async () => {
    const [a, b] = [await addTake(h.db), await addTake(h.db)];
    const c = await coin(2);
    const line = await addTakeLine(h.db, b.id, { refId: c.id, countedQty: 1 });
    const res = await call('PATCH', `/api/stock-takes/${a.id}/lines/${line.id}`, { counted_qty: 6 });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: `Line ${line.id} not found` });
    expect(await lineRow(line.id)).toMatchObject({ countedQty: 1, expectedQtyAtCount: null });
    expect((await call('PATCH', `/api/stock-takes/${a.id}/lines/nope`, { counted_qty: 6 })).json()).toEqual({ detail: 'Line nope not found' });
    expect((await call('PATCH', '/api/stock-takes/no-such-take/lines/nope', { counted_qty: 6 })).json()).toEqual({ detail: 'Stock-take no-such-take not found' });
  });

  it('counted_qty is validated like the add', async () => {
    const take = await addTake(h.db);
    const line = await addTakeLine(h.db, take.id, { refId: (await coin(1)).id });
    for (const [v, type] of [[-1, 'greater_than_equal'], ['5', 'int_type'], [2147483648, 'less_than_equal']] as const) {
      const res = await call('PATCH', `/api/stock-takes/${take.id}/lines/${line.id}`, { counted_qty: v });
      expect(detail0(res), String(v)).toMatchObject({ type, loc: ['body', 'counted_qty'] });
    }
    expect(detail0(await call('PATCH', `/api/stock-takes/${take.id}/lines/${line.id}`, {}))).toMatchObject({ type: 'missing' });
    expect((await lineRow(line.id)).countedQty).toBe(1);
  });
});

describe('delete a line', () => {
  it('204 with no body and no content type; the line is gone', async () => {
    const take = await addTake(h.db);
    const line = await addTakeLine(h.db, take.id, { refId: (await coin(1)).id });
    const keep = await addTakeLine(h.db, take.id, { refId: (await coin(1)).id });
    const before = await ledgerCount();
    const res = await call('DELETE', `/api/stock-takes/${take.id}/lines/${line.id}`);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(res.headers['content-type']).toBeUndefined();
    expect((await linesOf(take.id)).map((l) => l.id)).toEqual([keep.id]);
    expect(await ledgerCount()).toBe(before);
  });

  it("unknown → 404; a line of another take → 404 and it stays; unknown take → 404", async () => {
    const [a, b] = [await addTake(h.db), await addTake(h.db)];
    const line = await addTakeLine(h.db, b.id, { refId: (await coin(1)).id });
    expect((await call('DELETE', `/api/stock-takes/${a.id}/lines/nope`)).json()).toEqual({ detail: 'Line nope not found' });
    const other = await call('DELETE', `/api/stock-takes/${a.id}/lines/${line.id}`);
    expect(other.statusCode).toBe(404);
    expect(other.json()).toEqual({ detail: `Line ${line.id} not found` });
    expect(await linesOf(b.id)).toHaveLength(1);
    expect((await call('DELETE', '/api/stock-takes/no-such-take/lines/x')).json()).toEqual({ detail: 'Stock-take no-such-take not found' });
  });
});

describe('a take that is not a DRAFT', () => {
  it.each(['SUBMITTED', 'CLOSED'] as const)('add, edit and delete on a %s take → 409 with each text; lines write no ledger rows', async (status) => {
    const take = await addTake(h.db, { status });
    const c = await coin(1);
    const line = await addTakeLine(h.db, take.id, { refId: c.id });
    const before = await ledgerCount();
    const add = await addLine(take.id, { ref_id: (await coin(1)).id });
    expect([add.statusCode, add.json().detail]).toEqual([409, `Cannot add lines to stock-take in status ${status}`]);
    const edit = await call('PATCH', `/api/stock-takes/${take.id}/lines/${line.id}`, { counted_qty: 9 });
    expect([edit.statusCode, edit.json().detail]).toEqual([409, `Cannot edit lines on stock-take in status ${status}`]);
    const del = await call('DELETE', `/api/stock-takes/${take.id}/lines/${line.id}`);
    expect([del.statusCode, del.json().detail]).toEqual([409, `Cannot delete lines on stock-take in status ${status}`]);
    expect(await linesOf(take.id)).toHaveLength(1);
    expect(await lineRow(line.id)).toMatchObject({ countedQty: 1, expectedQtyAtCount: null });
    expect(await ledgerCount()).toBe(before);
  });

  it('add, edit and delete on a DRAFT write no ledger rows', async () => {
    const take = await addTake(h.db);
    const c = await coin(1);
    const before = await ledgerCount();
    const line = (await addLine(take.id, { ref_id: c.id })).json();
    await call('PATCH', `/api/stock-takes/${take.id}/lines/${line.id}`, { counted_qty: 2 });
    await call('DELETE', `/api/stock-takes/${take.id}/lines/${line.id}`);
    expect(await ledgerCount()).toBe(before);
  });
});

describe('the take lock', () => {
  const setSubmitted = (id: string) => async (c: pg.Client) => {
    await c.query("UPDATE stock_takes SET status = 'SUBMITTED' WHERE id = $1", [id]);
  };

  it('a line add waits for a take held the way a submit holds it (an open UPDATE, NO KEY UPDATE) and answers 409 once it commits', async () => {
    const take = await addTake(h.db);
    const c = await coin(1);
    // a plain UPDATE of status takes FOR NO KEY UPDATE: a key share lock in lockTake would not wait for it
    const holder = new pg.Client({ connectionString: h.url });
    await holder.connect();
    let res: Promise<{ statusCode: number; json(): { detail: string } }> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query("UPDATE stock_takes SET status = 'SUBMITTED' WHERE id = $1", [take.id]);
      res = addLine(take.id, { ref_id: c.id });
      await waitForLockWaiters(h.url, 1, 'stock_takes');
      // still waiting: nothing has been written
      expect(await linesOf(take.id)).toHaveLength(0);
      await holder.query('COMMIT');
    } finally {
      await holder.end();
    }
    const out = await res;
    expect([out.statusCode, out.json().detail]).toEqual([409, 'Cannot add lines to stock-take in status SUBMITTED']);
    expect(await linesOf(take.id)).toHaveLength(0);
  });

  it('a line edit and a line delete wait the same way and judge the status afterwards', async () => {
    const take = await addTake(h.db);
    const line = await addTakeLine(h.db, take.id, { refId: (await coin(1)).id });
    const other = await addTakeLine(h.db, take.id, { refId: (await coin(1)).id });
    const hold = await holdRowLock(h.url, 'stock_takes', take.id, setSubmitted(take.id));
    let edit: ReturnType<typeof call> | undefined;
    let del: ReturnType<typeof call> | undefined;
    try {
      edit = call('PATCH', `/api/stock-takes/${take.id}/lines/${line.id}`, { counted_qty: 9 });
      del = call('DELETE', `/api/stock-takes/${take.id}/lines/${other.id}`);
      await waitForLockWaiters(h.url, 2, 'stock_takes');
    } finally {
      await hold.release();
    }
    expect([(await edit)!.statusCode, (await edit)!.json().detail]).toEqual([409, 'Cannot edit lines on stock-take in status SUBMITTED']);
    expect([(await del)!.statusCode, (await del)!.json().detail]).toEqual([409, 'Cannot delete lines on stock-take in status SUBMITTED']);
    expect((await lineRow(line.id)).countedQty).toBe(1);
    expect(await linesOf(take.id)).toHaveLength(2);
  });

  // passes without lockTake's lock too: the holder's lock blocks the FK check, and the unique index decides
  it('two adds of one coin, both held at the take: one 201 and one 409, one line (the unique index decides)', async () => {
    const take = await addTake(h.db);
    const c = await coin(4);
    const hold = await holdRowLock(h.url, 'stock_takes', take.id);
    let both: Array<Awaited<ReturnType<typeof addLine>>> = [];
    let pending: Promise<typeof both> | undefined;
    try {
      pending = Promise.all([addLine(take.id, { ref_id: c.id, counted_qty: 1 }), addLine(take.id, { ref_id: c.id, counted_qty: 2 })]);
      await waitForLockWaiters(h.url, 2, 'stock_takes');
    } finally {
      await hold.release();
    }
    both = await pending;
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const lines = await linesOf(take.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.id).toBe(both.find((r) => r.statusCode === 201)!.json().id);
    expect(lines[0]!.expectedQtyAtCount).toBe(4);
  });

  it('lock mode: a stock_take_lines row for the take inserts while lockTake holds it (FOR NO KEY UPDATE)', async () => {
    const take = await addTake(h.db);
    const c = await coin(1);
    await h.db.transaction(async (tx) => {
      await lockTake(tx, take.id);
      const client = new pg.Client({ connectionString: h.url });
      await client.connect();
      try {
        await client.query("SET lock_timeout = '1s'");
        await client.query("INSERT INTO stock_take_lines (id, stock_take_id, ref_type, ref_id, counted_qty) VALUES ($1, $2, 'COIN_STOCK', $3, 1)", [
          newId(), take.id, c.id,
        ]);
      } finally {
        await client.end();
      }
    });
    expect(await linesOf(take.id)).toHaveLength(1);
  });
});

describe('Phase 5 carry: coin and bar types have no hard delete, and a line names only a coin, bar or product', () => {
  it('a line can only name a coin, bar or product, and deleting a coin or bar type is soft: the line\'s target still exists', async () => {
    expect(stocktakereftypeEnum.enumValues).toEqual(['COIN_STOCK', 'OUNCE_STOCK', 'PRODUCT']);
    const take = await addTake(h.db);
    // the column refuses any other value, even to a direct insert
    await expect(addTakeLine(h.db, take.id, { refType: 'LOT' as 'COIN_STOCK', refId: 'p' })).rejects.toHaveProperty('cause.message', expect.stringMatching(/invalid input value for enum/));
    for (const [kind, ref, route, table] of [
      ['COIN', 'COIN_STOCK', 'coins', coinTypes],
      ['OUNCE', 'OUNCE_STOCK', 'ounces', ounceTypes],
    ] as const) {
      const unit = await addUnitType(h.db, kind, { onHandQty: 6 });
      const line = (await addLine(take.id, { ref_type: ref, ref_id: unit.id, counted_qty: 6 })).json();
      expect((await call('DELETE', `/api/${route}/${unit.id}`)).statusCode).toBe(204);
      const [after] = await h.db.select().from(table).where(eq(table.id, unit.id));
      expect(after).toMatchObject({ id: unit.id, isActive: false, onHandQty: 6 });
      // the line still resolves its target: a re-count reads it
      const edit = await call('PATCH', `/api/stock-takes/${take.id}/lines/${line.id}`, { counted_qty: 5 });
      expect(edit.statusCode).toBe(200);
      expect((await lineRow(line.id)).expectedQtyAtCount).toBe(6);
    }
  });
});

// ---- Task 6: submit, approve, reject; a take closes exactly once (I6) ----

const submit = (takeId: string, cookie: string | null = admin) => call('POST', `/api/stock-takes/${takeId}/submit`, undefined, cookie);
const approve = (takeId: string, lineId: string) => call('POST', `/api/stock-takes/${takeId}/lines/${lineId}/approve`);
const reject = (takeId: string, lineId: string, reason: unknown = 'counted twice') => call('POST', `/api/stock-takes/${takeId}/lines/${lineId}/reject`, { reason });
const setQty = (table: typeof coinTypes | typeof ounceTypes, id: string, qty: number) => h.db.update(table).set({ onHandQty: qty }).where(eq(table.id, id));
const qtyOf = async (id: string) => (await h.db.select().from(coinTypes).where(eq(coinTypes.id, id)))[0]!.onHandQty;
const adjustmentsOf = (targetId: string) => h.db.select().from(manualAdjustments).where(eq(manualAdjustments.targetId, targetId));
/** The ledger event types of these refs, oldest first. */
const eventsOf = async (...refIds: string[]) => (await ledgerRows(h.db)).filter((r) => refIds.includes(r.refId ?? '')).map((r) => r.eventType);
const eventOf = async (type: string, refId: string) => (await ledgerRows(h.db, type)).filter((r) => r.refId === refId);
/** A DRAFT take holding one coin line per [stock, counted] pair, built through the routes (count-time quantity recorded). */
async function draft(...specs: Array<[number, number]>) {
  const take = await addTake(h.db);
  const coins = [];
  const lines = [];
  for (const [stock, counted] of specs) {
    const c = await coin(stock);
    coins.push(c);
    lines.push((await addLine(take.id, { ref_id: c.id, counted_qty: counted })).json());
  }
  return { take, coins, lines };
}
/** The same, submitted through the route. */
async function submitted(...specs: Array<[number, number]>) {
  const d = await draft(...specs);
  const res = await submit(d.take.id);
  expect(res.statusCode).toBe(200);
  const lines = res.json().lines as Array<{ id: string; ref_id: string }>;
  // lines come back in created order, as the specs were added
  return { ...d, lines };
}

describe('submit, approve and reject', () => {
  it('pieces a PENDING order holds are still on the shelf: counting them is no variance (re-audit)', async () => {
    const take = await addTake(h.db);
    const c = await coin(1); // 2 in the shop, 1 taken off on_hand by an unpaid order
    const o = await addOrder(h.db, { status: 'PENDING' });
    await addOrderLine(h.db, o.id, { itemKind: 'COIN', coinTypeId: c.id, quantity: 1 });
    await addLine(take.id, { ref_id: c.id, counted_qty: 2 });
    const res = await submit(take.id);
    expect(res.json().lines[0]).toMatchObject({ expected_qty_at_submit: 2, variance: 0, resolution: 'NO_VARIANCE' });
  });

  describe('the expected count while the till keeps selling', () => {
    const KINDS = [
      ['PRODUCT', products, 'PRODUCT', 'productId'],
      ['COIN_STOCK', coinTypes, 'COIN', 'coinTypeId'],
      ['OUNCE_STOCK', ounceTypes, 'OUNCE', 'ounceTypeId'],
    ] as const;
    const add = (kind: 'PRODUCT' | 'COIN' | 'OUNCE') => (kind === 'PRODUCT' ? addProduct(h.db, { onHandQty: 1 }) : addUnitType(h.db, kind, { onHandQty: 1 }));

    it.each(KINDS)('%s: a pending order landing during the read never counts its piece twice', async (ref, table, itemKind, idCol) => {
      const seen: (number | null)[] = [];
      for (let i = 0; i < 20; i++) {
        const { id } = await add(itemKind);
        const sell = h.db.transaction(async (tx) => {
          await tx.update(table).set({ onHandQty: sql`on_hand_qty - 1` }).where(eq(table.id, id));
          const o = await addOrder(tx as unknown as typeof h.db, { status: 'PENDING' });
          await addOrderLine(tx as unknown as typeof h.db, o.id, { itemKind, [idCol]: id, quantity: 1 });
        });
        const reads = Array.from({ length: 5 }, () => unitQty(h.db, ref, id));
        seen.push(...(await Promise.all(reads)), await unitQty(h.db, ref, id));
        await sell;
        seen.push(await unitQty(h.db, ref, id));
      }
      expect(seen).toEqual(seen.map(() => 1));
    });

    // the race above depends on timing; this is what rules it out
    it.each(KINDS)('%s: on hand and held are read in one statement', async (ref, _table, itemKind) => {
      const { id } = await add(itemKind);
      expect(await countQueries(() => unitQty(h.db, ref, id))).toMatchObject({ result: 1, queries: 1 });
    });
  });

  it('happy path: approve adjusts qty and links the adjustment', async () => {
    const { take, coins, lines } = await draft([10, 12]);
    const c = coins[0]!;
    const sub = await submit(take.id);
    expect(sub.statusCode).toBe(200);
    expect(Object.keys(sub.json())).toEqual([...TAKE_KEYS, 'lines']);
    expect(sub.json()).toMatchObject({ status: 'SUBMITTED', closed_at: null });
    expect(sub.json().submitted_at).not.toBeNull();
    expect(Object.keys(sub.json().lines[0])).toEqual(LINE_KEYS);
    expect(sub.json().lines[0]).toMatchObject({ expected_qty_at_submit: 10, variance: 2, resolution: 'PENDING', resolved_at: null });
    const [submittedEvent] = await eventOf(INVENTORY_EVENT.STOCK_TAKE_SUBMITTED, take.id);
    expect(submittedEvent!.payload).toEqual({ line_count: 1, variance_count: 1, total_variance_abs: 2 });

    const res = await approve(take.id, lines[0]!.id);
    expect(res.statusCode).toBe(200);
    const [adj] = await adjustmentsOf(c.id);
    expect(adj).toMatchObject({
      targetType: 'COIN_STOCK', targetId: c.id, delta: '2.000', reason: 'CORRECTION', actorUserId: adminId,
      notes: `Stock-take ${take.id} approval (line ${lines[0]!.id})`,
    });
    expect(res.json()).toMatchObject({ resolution: 'APPROVED', adjustment_id: adj!.id, resolved_by_user_id: adminId, variance: 2, expected_qty_at_submit: 10 });
    expect(res.json().resolved_at).not.toBeNull();
    expect(await qtyOf(c.id)).toBe(12);
    const closed = await takeRow(take.id);
    expect(closed.status).toBe('CLOSED');
    expect(closed.closedAt).not.toBeNull();
    expect((await eventOf(INVENTORY_EVENT.STOCK_TAKE_LINE_APPROVED, lines[0]!.id))[0]!.payload).toEqual({
      stock_take_id: take.id, ref_type: 'COIN_STOCK', ref_id: c.id, counted_qty: 12, expected_qty: 10, variance: 2, adjustment_id: adj!.id,
    });
    expect((await eventOf(INVENTORY_EVENT.STOCK_TAKE_CLOSED, take.id))[0]!.payload).toEqual({ approved_count: 1, rejected_count: 0, no_variance_count: 0 });
  });

  it('no variance auto-resolves and closes', async () => {
    const { take, coins, lines } = await draft([5, 5]);
    const res = await submit(take.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'CLOSED' });
    expect(res.json().closed_at).not.toBeNull();
    expect(res.json().submitted_at).not.toBeNull();
    expect(res.json().lines[0]).toMatchObject({
      id: lines[0]!.id, expected_qty_at_submit: 5, variance: 0, resolution: 'NO_VARIANCE', resolved_by_user_id: adminId, adjustment_id: null,
    });
    expect(res.json().lines[0].resolved_at).not.toBeNull();
    expect(await qtyOf(coins[0]!.id)).toBe(5);
    expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(0);
    expect(await eventsOf(take.id)).toEqual(['STOCK_TAKE_SUBMITTED', 'STOCK_TAKE_CLOSED']);
    expect((await eventOf(INVENTORY_EVENT.STOCK_TAKE_CLOSED, take.id))[0]!.payload).toEqual({ approved_count: 0, rejected_count: 0, no_variance_count: 1 });
  });

  it('reject records the reason and does not touch inventory', async () => {
    const { take, coins, lines } = await submitted([10, 7]);
    const before = await ledgerCount();
    const res = await reject(take.id, lines[0]!.id, 'recount tomorrow');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ resolution: 'REJECTED', rejection_reason: 'recount tomorrow', adjustment_id: null, resolved_by_user_id: adminId, variance: -3 });
    expect(res.json().resolved_at).not.toBeNull();
    expect(await qtyOf(coins[0]!.id)).toBe(10);
    expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(0);
    expect((await eventOf(INVENTORY_EVENT.STOCK_TAKE_LINE_REJECTED, lines[0]!.id))[0]!.payload).toEqual({
      stock_take_id: take.id, ref_type: 'COIN_STOCK', ref_id: coins[0]!.id, counted_qty: 7, expected_qty: 10, variance: -3, reason: 'recount tomorrow',
    });
    expect((await eventOf(INVENTORY_EVENT.STOCK_TAKE_LINE_REJECTED, lines[0]!.id))[0]!.refType).toBe('stock_take_line');
    // the reject and the close are the two new rows
    expect(await ledgerCount()).toBe(before + 2);
    expect((await eventOf(INVENTORY_EVENT.STOCK_TAKE_CLOSED, take.id))[0]!.payload).toEqual({ approved_count: 0, rejected_count: 1, no_variance_count: 0 });
    expect((await takeRow(take.id)).status).toBe('CLOSED');
  });

  it("double approve → 409 'Line is already APPROVED; cannot approve.' and no second adjustment", async () => {
    const { take, coins, lines } = await submitted([10, 12], [4, 9]);
    expect((await approve(take.id, lines[0]!.id)).statusCode).toBe(200);
    const again = await approve(take.id, lines[0]!.id);
    expect([again.statusCode, again.json()]).toEqual([409, { detail: 'Line is already APPROVED; cannot approve.' }]);
    expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(1);
    expect(await qtyOf(coins[0]!.id)).toBe(12);
    // the other line is still PENDING, so the take is still open
    expect((await takeRow(take.id)).status).toBe('SUBMITTED');
  });

  it('expected qty frozen at submit survives concurrent changes', async () => {
    const { take, coins, lines } = await submitted([10, 12]);
    await setQty(coinTypes, coins[0]!.id, 7); // a sale of 3 after submit
    const res = await approve(take.id, lines[0]!.id);
    expect(res.json()).toMatchObject({ expected_qty_at_submit: 10, variance: 2 });
    expect(await qtyOf(coins[0]!.id)).toBe(9);
  });

  it('status guards block invalid transitions', async () => {
    const t = async (status: 'DRAFT' | 'SUBMITTED' | 'CLOSED') => {
      const take = await addTake(h.db, { status });
      const line = await addTakeLine(h.db, take.id, { refId: (await coin(1)).id, variance: 1 });
      return { take, line };
    };
    const text = async (res: Promise<{ statusCode: number; json(): { detail: string } }>) => {
      const r = await res;
      return [r.statusCode, r.json().detail];
    };
    for (const status of ['SUBMITTED', 'CLOSED'] as const) {
      const { take } = await t(status);
      expect(await text(submit(take.id)), `submit ${status}`).toEqual([409, `Cannot submit stock-take in status ${status}`]);
    }
    for (const status of ['DRAFT', 'CLOSED'] as const) {
      const { take, line } = await t(status);
      expect(await text(approve(take.id, line.id)), `approve ${status}`).toEqual([409, `Cannot approve lines on stock-take in status ${status}`]);
      expect(await text(reject(take.id, line.id)), `reject ${status}`).toEqual([409, `Cannot reject lines on stock-take in status ${status}`]);
      expect((await lineRow(line.id)).resolution).toBe('PENDING');
    }
    // a resolved line, either way
    const { take, line } = await t('SUBMITTED');
    await h.db.update(stockTakeLines).set({ resolution: 'REJECTED' }).where(eq(stockTakeLines.id, line.id));
    expect(await text(approve(take.id, line.id))).toEqual([409, 'Line is already REJECTED; cannot approve.']);
    expect(await text(reject(take.id, line.id))).toEqual([409, 'Line is already REJECTED; cannot reject.']);
    await h.db.update(stockTakeLines).set({ resolution: 'NO_VARIANCE' }).where(eq(stockTakeLines.id, line.id));
    expect(await text(reject(take.id, line.id))).toEqual([409, 'Line is already NO_VARIANCE; cannot reject.']);
    expect(await text(approve(take.id, line.id))).toEqual([409, 'Line is already NO_VARIANCE; cannot approve.']);
    expect((await takeRow(take.id)).status).toBe('SUBMITTED');
  });

  it('unknown take or line → 404 with Python texts; a line of another take is not found either', async () => {
    const { take, lines } = await submitted([3, 4]);
    const other = await addTake(h.db, { status: 'SUBMITTED' });
    for (const [url, text] of [
      ['/api/stock-takes/no-take/submit', 'Stock-take no-take not found'],
      ['/api/stock-takes/no-take/lines/x/approve', 'Stock-take no-take not found'],
      ['/api/stock-takes/no-take/lines/x/reject', 'Stock-take no-take not found'],
      [`/api/stock-takes/${take.id}/lines/no-line/approve`, 'Line no-line not found'],
      [`/api/stock-takes/${take.id}/lines/no-line/reject`, 'Line no-line not found'],
      [`/api/stock-takes/${other.id}/lines/${lines[0]!.id}/approve`, `Line ${lines[0]!.id} not found`],
      [`/api/stock-takes/${other.id}/lines/${lines[0]!.id}/reject`, `Line ${lines[0]!.id} not found`],
    ] as const) {
      const res = await call('POST', url, url.endsWith('reject') ? { reason: 'abcd' } : undefined);
      expect([res.statusCode, res.json()], url).toEqual([404, { detail: text }]);
    }
    expect((await lineRow(lines[0]!.id)).resolution).toBe('PENDING');
  });

  it('submit with zero lines → 422 and the take stays a DRAFT', async () => {
    const take = await addTake(h.db);
    const before = await ledgerCount();
    const res = await submit(take.id);
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Cannot submit a stock-take with zero lines' }]);
    expect((await takeRow(take.id)).status).toBe('DRAFT');
    expect(await ledgerCount()).toBe(before);
  });

  it('approving a coin line posts an adjustment with target COIN_STOCK exactly; a bar line OUNCE_STOCK', async () => {
    const take = await addTake(h.db);
    const c = await coin(2);
    const o = await addUnitType(h.db, 'OUNCE', { onHandQty: 6 });
    const cl = (await addLine(take.id, { ref_id: c.id, counted_qty: 5 })).json();
    const ol = (await addLine(take.id, { ref_type: 'OUNCE_STOCK', ref_id: o.id, counted_qty: 4 })).json();
    expect((await submit(take.id)).statusCode).toBe(200);
    expect((await approve(take.id, cl.id)).statusCode).toBe(200);
    expect((await approve(take.id, ol.id)).statusCode).toBe(200);
    expect((await adjustmentsOf(c.id)).map((a) => [a.targetType, a.delta])).toEqual([['COIN_STOCK', '3.000']]);
    expect((await adjustmentsOf(o.id)).map((a) => [a.targetType, a.delta])).toEqual([['OUNCE_STOCK', '-2.000']]);
    expect(await qtyOf(c.id)).toBe(5);
    expect((await h.db.select().from(ounceTypes).where(eq(ounceTypes.id, o.id)))[0]!.onHandQty).toBe(4);
    expect(await eventsOf(c.id, o.id)).toEqual(['COIN_STOCK_ADJUSTED', 'OUNCE_STOCK_ADJUSTED']);
  });
});

describe('I6: the expected quantity is the count-time number', () => {
  it('counted 10 at 10, a sale of 1 before submit → expected 10, variance 0, NO_VARIANCE, take CLOSED, qty 9', async () => {
    const { take, coins } = await draft([10, 10]);
    await setQty(coinTypes, coins[0]!.id, 9);
    const res = await submit(take.id);
    expect(res.json().status).toBe('CLOSED');
    expect(res.json().lines[0]).toMatchObject({ expected_qty_at_submit: 10, variance: 0, resolution: 'NO_VARIANCE' });
    expect(await qtyOf(coins[0]!.id)).toBe(9);
    expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(0);
  });

  it('counted 12 at 10, 3 sold before submit → variance +2; approve → 9', async () => {
    const { take, coins, lines } = await draft([10, 12]);
    await setQty(coinTypes, coins[0]!.id, 7);
    const res = await submit(take.id);
    expect(res.json().lines[0]).toMatchObject({ expected_qty_at_submit: 10, variance: 2, resolution: 'PENDING' });
    await approve(take.id, lines[0]!.id);
    expect(await qtyOf(coins[0]!.id)).toBe(9);
  });

  it('a line inserted with no expected_qty_at_count uses the quantity at submit', async () => {
    const take = await addTake(h.db);
    const c = await coin(4);
    const o = await addUnitType(h.db, 'OUNCE', { onHandQty: 3 });
    await addTakeLine(h.db, take.id, { refId: c.id, countedQty: 6 });
    await addTakeLine(h.db, take.id, { refType: 'OUNCE_STOCK', refId: o.id, countedQty: 3 });
    const res = await submit(take.id);
    const by = Object.fromEntries((res.json().lines as Array<{ ref_id: string }>).map((x) => [x.ref_id, x]));
    expect(by[c.id]).toMatchObject({ expected_qty_at_submit: 4, variance: 2, resolution: 'PENDING' });
    expect(by[o.id]).toMatchObject({ expected_qty_at_submit: 3, variance: 0, resolution: 'NO_VARIANCE' });
    expect(res.json().status).toBe('SUBMITTED');
  });

  it('a mixed take: variance_count and total_variance_abs count only the lines that moved', async () => {
    const { take } = await draft([10, 12], [5, 1], [3, 3]);
    const res = await submit(take.id);
    expect((res.json().lines as Array<{ variance: number }>).map((x) => x.variance)).toEqual([2, -4, 0]);
    expect((await eventOf(INVENTORY_EVENT.STOCK_TAKE_SUBMITTED, take.id))[0]!.payload).toEqual({ line_count: 3, variance_count: 2, total_variance_abs: 6 });
    expect(res.json().status).toBe('SUBMITTED');
  });

  it("an unreachable branch: PENDING with variance 0 on a SUBMITTED take → approve 409 'Line has no variance …'", async () => {
    const take = await addTake(h.db, { status: 'SUBMITTED' });
    const c = await coin(1);
    const line = await addTakeLine(h.db, take.id, { refId: c.id, variance: 0 });
    const nul = await addTakeLine(h.db, take.id, { refId: (await coin(1)).id });
    const before = await ledgerCount();
    for (const id of [line.id, nul.id]) {
      const res = await approve(take.id, id);
      expect([res.statusCode, res.json()]).toEqual([409, { detail: 'Line has no variance to approve (should have been NO_VARIANCE).' }]);
    }
    expect(await ledgerCount()).toBe(before);
    expect(await adjustmentsOf(c.id)).toHaveLength(0);
  });

  it("an unreachable branch: a line whose type is gone and has no count-time number → submit 404, nothing written", async () => {
    const take = await addTake(h.db);
    const c = await coin(2);
    const ok = await addTakeLine(h.db, take.id, { refId: c.id, countedQty: 5 });
    // two gone lines: the later one is inserted first, so the first by created_at is the 404
    await addTakeLine(h.db, take.id, { refId: 'gone-late', createdAt: '2030-01-01T00:00:00Z' });
    await addTakeLine(h.db, take.id, { refId: 'gone', createdAt: '2020-01-01T00:00:00Z' });
    const before = await ledgerCount();
    const res = await submit(take.id);
    expect([res.statusCode, res.json()]).toEqual([404, { detail: 'COIN_STOCK gone not found at submit time' }]);
    expect(await takeRow(take.id)).toMatchObject({ status: 'DRAFT', submittedAt: null });
    expect(await lineRow(ok.id)).toMatchObject({ expectedQtyAtSubmit: null, variance: null, resolution: 'PENDING' });
    expect(await ledgerCount()).toBe(before);
    // a bar too
    const t2 = await addTake(h.db);
    await addTakeLine(h.db, t2.id, { refType: 'OUNCE_STOCK', refId: 'gone-bar' });
    expect((await submit(t2.id)).json()).toEqual({ detail: 'OUNCE_STOCK gone-bar not found at submit time' });
  });

  it('an unreachable branch: a line whose type is gone but has a count-time number submits from that number (Python 404s)', async () => {
    // unreachable through the API: coin and bar types have no hard delete, and adding a line needs the type
    const take = await addTake(h.db);
    await addTakeLine(h.db, take.id, { refId: 'gone', countedQty: 4, expectedQtyAtCount: 3 });
    const res = await submit(take.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'SUBMITTED', lines: [{ ref_id: 'gone', expected_qty_at_submit: 3, variance: 1, resolution: 'PENDING' }] });
  });
});

describe('line order', () => {
  /** Two lines with these ids inserted in this order in one transaction (one now()); the submit reply's ids, checked against GET. */
  const tiedLines = async (first: string, second: string) => {
    const take = await addTake(h.db);
    const [a, b] = [await coin(1), await coin(1)];
    await h.db.transaction(async (tx) => {
      for (const [id, c] of [[first, a], [second, b]] as const) {
        await tx.insert(stockTakeLines).values({ id, stockTakeId: take.id, refType: 'COIN_STOCK', refId: c.id, countedQty: 2, expectedQtyAtCount: 1 });
      }
    });
    const reply = (await submit(take.id)).json().lines.map((x: { id: string }) => x.id);
    expect((await call('GET', `/api/stock-takes/${take.id}`)).json().lines.map((x: { id: string }) => x.id)).toEqual(reply);
    return reply;
  };

  it('two lines inserted in one transaction (one now()), ids in reverse insert order: the submit reply lists them as GET does', async () => {
    expect(await tiedLines('zz-line', 'aa-line')).toEqual(['aa-line', 'zz-line']);
  });

  it('the same with ids in insert order: still id order (the tie-break compares ids, it does not just flip)', async () => {
    expect(await tiedLines('aa-line2', 'zz-line2')).toEqual(['aa-line2', 'zz-line2']);
  });
});

describe('the audit chain', () => {
  it('approving the last line writes COIN_STOCK_ADJUSTED (with stock_take_line_id), STOCK_TAKE_LINE_APPROVED, STOCK_TAKE_CLOSED in that order, and the chain verifies', async () => {
    const { take, coins, lines } = await submitted([10, 12]);
    const before = await ledgerCount();
    await approve(take.id, lines[0]!.id);
    const rows = (await ledgerRows(h.db)).slice(before);
    expect(rows.map((r) => r.eventType)).toEqual(['COIN_STOCK_ADJUSTED', 'STOCK_TAKE_LINE_APPROVED', 'STOCK_TAKE_CLOSED']);
    expect(rows.map((r) => r.refId)).toEqual([coins[0]!.id, lines[0]!.id, take.id]);
    expect(rows[0]!.payload).toMatchObject({ stock_take_line_id: lines[0]!.id, delta_qty: 2, qty_before: 10, qty_after: 12, reason: 'CORRECTION' });
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it('an approve that would push the coin below 0 → 422; the line stays PENDING; nothing written', async () => {
    const { take, coins, lines } = await submitted([5, 0]);
    await setQty(coinTypes, coins[0]!.id, 2); // 3 sold after submit; the variance is -5
    const before = await ledgerCount();
    const res = await approve(take.id, lines[0]!.id);
    expect([res.statusCode, res.json()]).toEqual([422, { detail: 'Adjustment would push on_hand_qty below zero: current 2, delta -5' }]);
    expect(await lineRow(lines[0]!.id)).toMatchObject({ resolution: 'PENDING', adjustmentId: null, resolvedAt: null, resolvedByUserId: null });
    expect(await qtyOf(coins[0]!.id)).toBe(2);
    expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(0);
    expect((await takeRow(take.id)).status).toBe('SUBMITTED');
    expect(await ledgerCount()).toBe(before);
  });
});

describe('reject reason', () => {
  it("'no' → string_too_short (3); 501 characters → string_too_long; a NUL → 422; missing → missing; 3 and 500 pass", async () => {
    const { take, lines } = await submitted([10, 7], [10, 7], [10, 7]);
    const url = (i: number) => `/api/stock-takes/${take.id}/lines/${lines[i]!.id}/reject`;
    const bad = async (payload: unknown) => {
      const res = await call('POST', url(0), payload);
      expect(res.statusCode).toBe(422);
      return detail0(res);
    };
    expect(await bad({ reason: 'no' })).toMatchObject({ type: 'string_too_short', loc: ['body', 'reason'], ctx: { min_length: 3 } });
    expect(await bad({ reason: 'x'.repeat(501) })).toMatchObject({ type: 'string_too_long', loc: ['body', 'reason'], ctx: { max_length: 500 } });
    expect(await bad({ reason: 'a\u0000bc' })).toMatchObject({ type: 'value_error', loc: ['body', 'reason'] });
    expect(await bad({})).toMatchObject({ type: 'missing', loc: ['body', 'reason'] });
    expect((await lineRow(lines[0]!.id)).resolution).toBe('PENDING');
    expect((await call('POST', url(1), { reason: 'abc' })).statusCode).toBe(200);
    expect((await call('POST', url(2), { reason: 'y'.repeat(500) })).statusCode).toBe(200);
    expect((await lineRow(lines[2]!.id)).rejectionReason).toHaveLength(500);
  });
});

describe('a take closes exactly once (I6)', () => {
  const race = (id: string, send: Parameters<typeof raceOn>[3]) => raceOn(h, 'stock_takes', id, send);

  it('double submit → one 200, one 409; one STOCK_TAKE_SUBMITTED', async () => {
    const { take, lines } = await draft([10, 12]);
    const res = await race(take.id, () => [submit(take.id), submit(take.id)]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: 'Cannot submit stock-take in status SUBMITTED' });
    expect(await eventOf(INVENTORY_EVENT.STOCK_TAKE_SUBMITTED, take.id)).toHaveLength(1);
    expect(await lineRow(lines[0]!.id)).toMatchObject({ expectedQtyAtSubmit: 10, variance: 2 });
  });

  it('two approves of one line → one 200, one 409; one adjustment', async () => {
    const { take, coins, lines } = await submitted([10, 12], [3, 9]);
    const res = await race(take.id, () => [approve(take.id, lines[0]!.id), approve(take.id, lines[0]!.id)]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(res.find((r) => r.statusCode === 409)!.json()).toEqual({ detail: 'Line is already APPROVED; cannot approve.' });
    expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(1);
    expect(await eventOf(INVENTORY_EVENT.COIN_STOCK_ADJUSTED, coins[0]!.id)).toHaveLength(1);
    expect(await qtyOf(coins[0]!.id)).toBe(12);
  });

  it('the last two lines approved at once → both 200, exactly one STOCK_TAKE_CLOSED', async () => {
    const { take, coins, lines } = await submitted([10, 12], [4, 1]);
    const res = await race(take.id, () => [approve(take.id, lines[0]!.id), approve(take.id, lines[1]!.id)]);
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(await eventOf(INVENTORY_EVENT.STOCK_TAKE_CLOSED, take.id)).toHaveLength(1);
    expect((await eventOf(INVENTORY_EVENT.STOCK_TAKE_CLOSED, take.id))[0]!.payload).toEqual({ approved_count: 2, rejected_count: 0, no_variance_count: 0 });
    expect(await qtyOf(coins[0]!.id)).toBe(12);
    expect(await qtyOf(coins[1]!.id)).toBe(1);
    expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(1);
    expect(await adjustmentsOf(coins[1]!.id)).toHaveLength(1);
    expect((await takeRow(take.id)).status).toBe('CLOSED');
    expect(await verifyInventoryChain(h.db)).toMatchObject({ ok: true });
  });

  it('an approve racing a reject of one line → one 200, one 409; the final state is the winner alone', async () => {
    const { take, coins, lines } = await submitted([10, 12], [4, 1]);
    const [a, r] = await race(take.id, () => [approve(take.id, lines[0]!.id), reject(take.id, lines[0]!.id)]);
    expect([a!.statusCode, r!.statusCode].sort()).toEqual([200, 409]);
    const line = await lineRow(lines[0]!.id);
    if (a!.statusCode === 200) {
      expect(r!.json()).toEqual({ detail: 'Line is already APPROVED; cannot reject.' });
      expect(line).toMatchObject({ resolution: 'APPROVED', rejectionReason: null });
      expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(1);
      expect(await qtyOf(coins[0]!.id)).toBe(12);
      expect(await eventOf(INVENTORY_EVENT.STOCK_TAKE_LINE_REJECTED, lines[0]!.id)).toHaveLength(0);
    } else {
      expect(a!.json()).toEqual({ detail: 'Line is already REJECTED; cannot approve.' });
      expect(line).toMatchObject({ resolution: 'REJECTED', rejectionReason: 'counted twice', adjustmentId: null });
      expect(await adjustmentsOf(coins[0]!.id)).toHaveLength(0);
      expect(await qtyOf(coins[0]!.id)).toBe(10);
      expect(await eventOf(INVENTORY_EVENT.STOCK_TAKE_LINE_APPROVED, lines[0]!.id)).toHaveLength(0);
    }
    // the second line is still PENDING: the take is open and nothing closed it
    expect(await eventOf(INVENTORY_EVENT.STOCK_TAKE_CLOSED, take.id)).toHaveLength(0);
    expect((await takeRow(take.id)).status).toBe('SUBMITTED');
  });

  it('a submit racing an edit: whichever the lock admits first, the final line is that serial result', async () => {
    const { take, coins, lines } = await draft([10, 12]);
    const [sub, edit] = (await race(take.id, () => [submit(take.id), call('PATCH', `/api/stock-takes/${take.id}/lines/${lines[0]!.id}`, { counted_qty: 10 })])) as [Awaited<ReturnType<typeof submit>>, Awaited<ReturnType<typeof submit>>];
    const line = await lineRow(lines[0]!.id);
    expect(sub.statusCode === 200 || edit.statusCode === 200).toBe(true);
    if (edit.statusCode === 200) {
      // the edit first: submit sees the new count, 10 at 10, and the take closes
      expect([sub.statusCode, line.countedQty, line.variance, line.resolution]).toEqual([200, 10, 0, 'NO_VARIANCE']);
      expect((await takeRow(take.id)).status).toBe('CLOSED');
    } else {
      expect([sub.statusCode, edit.statusCode, edit.json().detail]).toEqual([200, 409, 'Cannot edit lines on stock-take in status SUBMITTED']);
      expect([line.countedQty, line.variance, line.resolution]).toEqual([12, 2, 'PENDING']);
      expect((await takeRow(take.id)).status).toBe('SUBMITTED');
    }
    expect(line.expectedQtyAtSubmit).toBe(10);
    expect(await qtyOf(coins[0]!.id)).toBe(10);
    expect(await eventOf(INVENTORY_EVENT.STOCK_TAKE_SUBMITTED, take.id)).toHaveLength(1);
  });
});

describe('products in a stock-take', () => {
  const productRow = async (id: string) => (await h.db.select().from(products).where(eq(products.id, id)))[0]!;

  it('a product line records the count-time quantity; approval adjusts the product and its status, with the line in the ledger', async () => {
    const p = await addProduct(h.db, { onHandQty: 2 });
    const take = await addTake(h.db);
    const add = await addLine(take.id, { ref_type: 'PRODUCT', ref_id: p.id, counted_qty: 0 });
    expect(add.statusCode, add.body).toBe(201);
    expect(add.json()).toMatchObject({ ref_type: 'PRODUCT', ref_id: p.id, counted_qty: 0 });
    expect((await lineRow(add.json().id)).expectedQtyAtCount).toBe(2);

    const sub = await submit(take.id);
    expect(sub.statusCode).toBe(200);
    expect(sub.json().lines[0]).toMatchObject({ expected_qty_at_submit: 2, variance: -2, resolution: 'PENDING' });

    const res = await approve(take.id, add.json().id);
    expect(res.statusCode, res.body).toBe(200);
    expect(await productRow(p.id)).toMatchObject({ onHandQty: 0, status: 'SOLD' });
    const [adj] = await adjustmentsOf(p.id);
    expect(adj).toMatchObject({ targetType: 'PRODUCT', delta: '-2.000', reason: 'CORRECTION' });
    expect(res.json()).toMatchObject({ resolution: 'APPROVED', adjustment_id: adj!.id });
    const [event] = await eventOf(INVENTORY_EVENT.PRODUCT_STOCK_ADJUSTED, p.id);
    expect(event!.payload).toMatchObject({ delta_qty: -2, qty_before: 2, qty_after: 0, stock_take_line_id: add.json().id });
    expect(await takeRow(take.id)).toMatchObject({ status: 'CLOSED' });
    expect((await verifyInventoryChain(h.db)).ok).toBe(true);
  });

  it('a re-count re-reads the product quantity; a matching count closes as NO_VARIANCE', async () => {
    const p = await addProduct(h.db, { onHandQty: 3 });
    const take = await addTake(h.db);
    const line = (await addLine(take.id, { ref_type: 'PRODUCT', ref_id: p.id, counted_qty: 1 })).json();
    await h.db.update(products).set({ onHandQty: 4 }).where(eq(products.id, p.id));
    expect((await call('PATCH', `/api/stock-takes/${take.id}/lines/${line.id}`, { counted_qty: 4 })).statusCode).toBe(200);
    expect((await lineRow(line.id)).expectedQtyAtCount).toBe(4);
    const sub = await submit(take.id);
    expect(sub.json()).toMatchObject({ status: 'CLOSED', lines: [{ resolution: 'NO_VARIANCE', variance: 0 }] });
  });

  it('an unknown product → 404; the same product twice → 409', async () => {
    const take = await addTake(h.db);
    expect((await addLine(take.id, { ref_type: 'PRODUCT', ref_id: 'no-such-product' })).statusCode).toBe(404);
    const p = await addProduct(h.db, { onHandQty: 1 });
    expect((await addLine(take.id, { ref_type: 'PRODUCT', ref_id: p.id })).statusCode).toBe(201);
    expect((await addLine(take.id, { ref_type: 'PRODUCT', ref_id: p.id })).statusCode).toBe(409);
  });

  it('a counted product cannot be hard-deleted: the line keeps its target', async () => {
    const p = await addProduct(h.db, { onHandQty: 1 });
    const take = await addTake(h.db);
    expect((await addLine(take.id, { ref_type: 'PRODUCT', ref_id: p.id })).statusCode).toBe(201);
    expect((await call('DELETE', `/api/products/${p.id}?hard=true`)).statusCode).toBe(409);
    expect(await productRow(p.id)).toBeDefined();
  });
});
