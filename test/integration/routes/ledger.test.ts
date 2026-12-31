import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pydanticJson } from '../../../src/core/datetime-out.js';
import { appendInventoryEvent, INVENTORY_EVENT } from '../../../src/core/inventory-ledger.js';
import { ledgerLabels } from '../../../src/core/ledger-labels.js';
import { users } from '../../../src/db/schema.js';
import { addLot, addProduct } from '../../helpers/catalog.js';
import { countQueries } from '../../helpers/gl.js';
import { addPurchase, addSupplier } from '../../helpers/stock.js';
import { adminCookie, harness, roleCookie, ledgerRows, cashierCookie, type Harness } from '../../helpers/app.js';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
let actor: string;
let actorName: string;
const stamps: string[] = [];

const append = (eventType: string, refType: string, refId: string, payload: Record<string, string | number> = {}) =>
  h.db.transaction((tx) => appendInventoryEvent(tx, { eventType, actorUserId: actor, refType, refId, payload }));
const get = (url: string, cookie?: string) => h.app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
const ids = (body: { items: { id: string }[] }) => body.items.map((i) => i.id);

// four rows, oldest first: a1 (ref r1), a2 (ref r1), b1 (ref r2), b2 (ref r2)
const made: { id: string; occurredAt: string }[] = [];
beforeAll(async () => {
  h = await harness();
  const [first] = await h.db.select({ id: users.id, name: users.name }).from(users);
  actor = first!.id;
  actorName = first!.name;
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  made.push(await append('EV_A', 'thing', 'r1', { n: 1, note: 'فواز' }));
  made.push(await append('EV_A', 'thing', 'r1', { n: 2 }));
  made.push(await append('EV_B', 'other', 'r2', { n: 3 }));
  made.push(await append('EV_B', 'thing', 'r2', { n: 4 }));
  stamps.push(...made.map((m) => m.occurredAt));
});
afterAll(() => h.close());

describe('access', () => {
  it.each(['/api/ledger', '/api/ledger/verify'])('%s: 401 without a session, 403 for a cashier and for an accountant', async (url) => {
    const none = await get(url);
    expect(none.statusCode).toBe(401);
    expect(none.json()).toEqual({ detail: 'Not authenticated' });
    // an accountant passes requireAccounting; only requireAdmin refuses them
    for (const cookie of [cashier, accountant]) {
      const res = await get(url, cookie);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
  });

  it('/api/ledger/ → 404', async () => {
    expect((await get('/api/ledger/', admin)).statusCode).toBe(404);
  });
});

describe('GET /api/ledger', () => {
  it('newest first, LedgerEntryOut keys only, payload as stored', async () => {
    const res = await get('/api/ledger', admin);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['items', 'total', 'page', 'page_size']);
    expect(body).toMatchObject({ total: 4, page: 1, page_size: 50 });
    expect(ids(body)).toEqual(made.map((m) => m.id).reverse());
    const rows = await ledgerRows(h.db);
    const newest = rows[3]!;
    expect(Object.keys(body.items[0])).toEqual([
      'id', 'event_type', 'actor_user_id', 'actor_name', 'occurred_at', 'ref_type', 'ref_id', 'ref_label', 'payload', 'created_at',
    ]);
    expect(body.items[0]).toEqual({
      id: newest.id,
      event_type: 'EV_B',
      actor_user_id: actor,
      actor_name: actorName,
      occurred_at: pydanticJson(newest.occurredAt!),
      ref_type: 'thing',
      ref_id: 'r2',
      ref_label: null, // no name for an unknown ref_type
      payload: { n: 4 },
      created_at: pydanticJson(newest.createdAt!),
    });
    expect(body.items[0].occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?Z$/);
    expect(body.items[3].payload).toEqual({ n: 1, note: 'فواز' });
  });

  it("event_type, ref_type and ref_id filter exactly; '' means no filter", async () => {
    const idsOf = async (qs: string) => ids((await get(`/api/ledger?${qs}`, admin)).json());
    const [a1, a2, b1, b2] = made.map((m) => m.id) as [string, string, string, string];
    expect(await idsOf('event_type=EV_A')).toEqual([a2, a1]);
    expect(await idsOf('event_type=EV_')).toEqual([]); // exact, not a prefix
    expect(await idsOf('ref_type=other')).toEqual([b1]);
    expect(await idsOf('ref_id=r2')).toEqual([b2, b1]);
    expect(await idsOf('ref_type=thing&ref_id=r2')).toEqual([b2]);
    expect(await idsOf('event_type=EV_B&ref_type=thing')).toEqual([b2]);
    expect(await idsOf('event_type=&ref_type=&ref_id=')).toEqual([b2, b1, a2, a1]);
    const none = (await get('/api/ledger?ref_id=r%25', admin)).json();
    expect(none).toMatchObject({ items: [], total: 0 }); // % is a literal, not a wildcard
  });

  it('since and until are inclusive', async () => {
    const [s1, s2, s3] = stamps as [string, string, string];
    const q = async (qs: string) => (await get(`/api/ledger?${qs}`, admin)).json();
    expect((await q(`since=${encodeURIComponent(s2)}`)).total).toBe(3);
    expect(ids(await q(`since=${encodeURIComponent(s2)}&until=${encodeURIComponent(s3)}`))).toEqual([made[2]!.id, made[1]!.id]);
    expect(ids(await q(`until=${encodeURIComponent(s1)}`))).toEqual([made[0]!.id]);
  });

  it('page 2 of size 2 holds the 3rd and 4th rows; total counts all matches', async () => {
    const body = (await get('/api/ledger?page=2&page_size=2', admin)).json();
    expect(body).toMatchObject({ total: 4, page: 2, page_size: 2 });
    expect(ids(body)).toEqual([made[1]!.id, made[0]!.id]);
    const filtered = (await get('/api/ledger?event_type=EV_A&page=2&page_size=1', admin)).json();
    expect(filtered).toMatchObject({ total: 2 });
    expect(ids(filtered)).toEqual([made[0]!.id]);
    const past = (await get('/api/ledger?page=9&page_size=2', admin)).json();
    expect(past).toMatchObject({ items: [], total: 4 });
  });

  it('page_size 201 → 422 less_than_equal {le: 200}', async () => {
    const res = await get('/api/ledger?page_size=201', admin);
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toEqual([
      { type: 'less_than_equal', loc: ['query', 'page_size'], msg: 'Input should be less than or equal to 200', input: '201', ctx: { le: 200 } },
    ]);
  });

  it("since 'yesterday' → 422 in Node's one datetime wording (planned difference ledger-bad-since)", async () => {
    const res = await get('/api/ledger?since=yesterday', admin);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      detail: [
        {
          type: 'datetime_from_date_parsing',
          loc: ['query', 'since'],
          msg: 'Input should be a valid datetime or date, invalid datetime',
          input: 'yesterday',
          ctx: { error: 'invalid datetime' },
        },
      ],
    });
  });

  it("since '0000-01-01' → 422", async () => {
    const res = await get('/api/ledger?since=0000-01-01', admin);
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ loc: ['query', 'since'] });
  });

  it.each(['event_type', 'ref_type', 'ref_id'])('a NUL in %s → 422', async (field) => {
    const res = await get(`/api/ledger?${field}=a%00b`, admin);
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'value_error', loc: ['query', field] });
  });

  it('a non-admin is refused before the query is validated, as in FastAPI', async () => {
    expect((await get('/api/ledger?page=0', cashier)).statusCode).toBe(403);
  });
});

describe('GET /api/ledger/verify', () => {
  it('reports an intact chain in the auth-audit report shape', async () => {
    const res = await get('/api/ledger/verify', admin);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body)).toEqual([
      'status', 'total_rows', 'first_break', 'head_row_count', 'head_latest_hash', 'computed_latest_hash', 'head_matches',
    ]);
    const rows = await ledgerRows(h.db);
    expect(body).toMatchObject({ status: 'intact', total_rows: 4, first_break: null, head_row_count: 4, head_matches: true });
    expect(body.computed_latest_hash).toBe(rows[3]!.entryHash);
  });

  it('a deleted tail row shows head_matches false', async () => {
    const tail = made[3]!.id;
    await h.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL app.ledger_maintenance='on'`);
      await tx.execute(sql`DELETE FROM inventory_ledger WHERE id = ${tail}`);
    });
    const body = (await get('/api/ledger/verify', admin)).json();
    expect(body).toMatchObject({ status: 'intact', total_rows: 3, head_row_count: 4, head_matches: false });
  });

  it('names the row of a payload edited under app.ledger_maintenance', async () => {
    const victim = made[1]!.id;
    await h.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL app.ledger_maintenance='on'`);
      await tx.execute(sql`UPDATE inventory_ledger SET payload='{"n":99}' WHERE id = ${victim}`);
    });
    const body = (await get('/api/ledger/verify', admin)).json();
    expect(body).toMatchObject({ status: 'broken', first_break: { id: victim } });
  });
});

it('the Phase 7 event names are the ten the plan lists', () => {
  const names = [
    'MANUAL_ADJUSTMENT', 'COIN_STOCK_ADJUSTED', 'OUNCE_STOCK_ADJUSTED', 'PRODUCT_STOCK_ADJUSTED', 'STOCK_TAKE_STARTED',
    'STOCK_TAKE_SUBMITTED', 'STOCK_TAKE_LINE_APPROVED', 'STOCK_TAKE_LINE_REJECTED', 'STOCK_TAKE_CLOSED', 'ZAKAT_SNAPSHOT_CREATED',
  ] as const;
  for (const n of names) expect(INVENTORY_EVENT[n]).toBe(n);
});

// last: it adds rows, which the counts above do not expect
describe('GET /api/ledger names', () => {
  it('ref_label names the product, lot, supplier, its purchase and balance; a missing row and a nameless type give null', async () => {
    const product = await addProduct(h.db, { code: 'FN-21K-0009', nameEn: 'Ring' });
    const named = await addLot(h.db, { label: 'Scrap from Ahmad' });
    const plain = await addLot(h.db, { karat: 'K21', weightGrams: '20.000' });
    const supplier = await addSupplier(h.db, { name: 'Ibrahim' });
    const purchase = await addPurchase(h.db, { supplierId: supplier.id });
    const refs: [string, string, string | null][] = [
      ['product', product.id, 'FN-21K-0009 · Ring'],
      ['gold_lot', named.id, 'Scrap from Ahmad'],
      ['gold_lot', plain.id, '21K · 20.000g'],
      ['supplier', supplier.id, 'Ibrahim'],
      ['supplier_purchase', purchase.id, 'Ibrahim'],
      ['supplier_balance', `${supplier.id}:GOLD:K21`, 'Ibrahim'],
      ['user', actor, actorName],
      ['product', 'gone', null],
      ['stock_take', 'st1', null],
    ];
    for (const [refType, refId] of refs) await append('EV_NAMES', refType, refId);
    const body = (await get('/api/ledger?event_type=EV_NAMES&page_size=200', admin)).json();
    const got = body.items.map((i: { ref_type: string; ref_id: string; ref_label: string | null }) => [i.ref_type, i.ref_id, i.ref_label]);
    expect(got).toEqual([...refs].reverse());
    expect(body.items.every((i: { actor_name: string }) => i.actor_name === actorName)).toBe(true);
  });

  it('a page with no actor on any row looks no user up', async () => {
    const row = { refType: 'stock_take', refId: 'st1', actorUserId: null };
    const { result, texts } = await countQueries(() => ledgerLabels(h.db, [row]));
    expect([result.actorName(row), result.refLabel(row), texts]).toEqual([null, null, []]);
  });
});
