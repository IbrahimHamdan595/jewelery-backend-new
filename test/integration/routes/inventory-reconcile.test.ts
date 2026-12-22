import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminCookie, cashierCookie, harness, roleCookie, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addUnitType } from '../../helpers/catalog.js';
import { addPurchase, addSupplier, addSupplierBalance, addTake, addTakeLine } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
const servers: Server[] = [];

beforeAll(async () => {
  h = await harness();
  admin = await adminCookie(h.app);
  cashier = await cashierCookie(h.app, h.db);
  accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
});
afterAll(() => h.close());
beforeEach(async () => {
  await h.db.execute(sql`TRUNCATE supplier_purchase_items, supplier_purchases, supplier_balances, manual_adjustments, stock_take_lines, stock_takes, suppliers, coin_types, ounce_types CASCADE`);
});
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => (s.closeAllConnections(), s.close(r)));
});

/** A Discord stand-in: records every POST body; answers after `delayMs`. */
async function webhook(delayMs = 0): Promise<{ url: string; bodies: string[]; answered: () => number }> {
  const bodies: string[] = [];
  let answered = 0;
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c: Buffer) => (b += c.toString()));
    req.on('end', () => {
      bodies.push(b);
      setTimeout(() => (res.writeHead(204).end(), answered++), delayMs);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, bodies, answered: () => answered };
}

const get = (app: Harness['app'], url: string, cookie: string | null = admin) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
const call = (url: string, cookie: string | null = admin) => get(h.app, url, cookie);
const coin = (qty: number) => addUnitType(h.db, 'COIN', { onHandQty: qty });
const driftySupplier = async (app = h) => {
  const s = await addSupplier(app.db);
  await addSupplierBalance(app.db, { supplierId: s.id, unit: 'GOLD', karat: 'K21', balance: '12.500' });
  return s;
};

describe.each([['/api/inventory/reconcile'], ['/api/inventory/reconcile-units']])('%s', (url) => {
  it('no session → 401, a cashier and an accountant → 403', async () => {
    for (const [cookie, status, text] of [[null, 401, 'Not authenticated'], [cashier, 403, 'Admin access required'], [accountant, 403, 'Admin access required']] as const) {
      const res = await call(url, cookie);
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({ detail: text });
      expect((await call(`${url}?alert=true`, cookie)).statusCode).toBe(status);
    }
  });

  it('alert=maybe → 422 bool_parsing', async () => {
    const res = await call(`${url}?alert=maybe`);
    expect(res.statusCode).toBe(422);
    expect(res.json().detail[0]).toMatchObject({ type: 'bool_parsing', loc: ['query', 'alert'] });
  });

  it('a clean database answers an empty report and alerts nothing', async () => {
    const w = await webhook();
    const app = await harness({ DISCORD_WEBHOOK_URL: w.url });
    try {
      const res = await get(app.app, `${url}?alert=true`, await adminCookie(app.app));
      expect(res.json()).toMatchObject({ drift_count: 0, discord_alerted: false });
      expect(Object.values(res.json())[0]).toEqual([]);
    } finally {
      await app.close();
    }
    expect(w.bodies).toEqual([]);
  });
});

describe('GET /reconcile', () => {
  it('reports the drifts in Python\'s key order, without alerting unless asked', async () => {
    const s = await driftySupplier();
    const res = await call('/api/inventory/reconcile');
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['supplier_balance_drifts', 'drift_count', 'discord_alerted']);
    expect(res.json()).toEqual({
      supplier_balance_drifts: [{ supplier_id: s.id, unit: 'GOLD', karat: 'K21', stored: '12.500', computed: '0.000', drift: '12.500', supplier_name: s.name }],
      drift_count: 1,
      discord_alerted: false,
    });
    expect(Object.keys(res.json().supplier_balance_drifts[0])).toEqual(['supplier_id', 'unit', 'karat', 'stored', 'computed', 'drift', 'supplier_name']);
  });

  it("alert=true with drifts and a webhook stub → discord_alerted true and one POST carrying Python's text", async () => {
    const w = await webhook();
    const app = await harness({ DISCORD_WEBHOOK_URL: w.url });
    try {
      const s = await driftySupplier(app);
      const res = await get(app.app, '/api/inventory/reconcile?alert=true', await adminCookie(app.app));
      expect(res.json().discord_alerted).toBe(true);
      await vi.waitFor(() => expect(w.bodies).toHaveLength(1));
      expect(JSON.parse(w.bodies[0] ?? '').content).toBe(`⚠️ Supplier-balance drift detected (1 row(s)).\n  • ${s.name} (GOLD K21): stored=12.500, expected=0.000, drift=12.500`);
      expect(w.bodies).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('alert=true with a blank webhook and drifts → true (Python parity); with no drift → false', async () => {
    expect((await call('/api/inventory/reconcile?alert=true')).json().discord_alerted).toBe(false);
    await driftySupplier();
    expect((await call('/api/inventory/reconcile?alert=true')).json().discord_alerted).toBe(true);
  });

  it('an alert still in flight when the app closes is delivered (R14: flush at shutdown)', async () => {
    const w = await webhook(500);
    const app = await harness({ DISCORD_WEBHOOK_URL: w.url });
    await driftySupplier(app);
    await get(app.app, '/api/inventory/reconcile?alert=true', await adminCookie(app.app));
    try {
      await app.app.close();
      // read before the database drop, which can outlast the webhook's 500 ms on its own
      expect(w.answered()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('an alert raised by a request finishing during close() is sent before close() resolves (R16: flush after the drain)', async () => {
    const w = await webhook(300);
    const app = await harness({ DISCORD_WEBHOOK_URL: w.url });
    const lock = new pg.Client({ connectionString: app.url });
    try {
      await driftySupplier(app);
      const cookie = await adminCookie(app.app);
      const base = await app.app.listen({ port: 0, host: '127.0.0.1' });
      await lock.connect();
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE supplier_balances IN ACCESS EXCLUSIVE MODE');
      const res = fetch(`${base}/api/inventory/reconcile?alert=true`, { headers: { cookie } }).then((r) => r.json());
      await waitForLockWaiters(app.url, 1, 'supplier_balances');
      const closed = app.app.close();
      await vi.waitFor(() => expect(app.app.server.listening).toBe(false)); // preClose is over and the drain has begun
      await lock.query('ROLLBACK');
      expect(await res).toMatchObject({ discord_alerted: true });
      await closed;
      expect(w.answered()).toBe(1);
    } finally {
      await lock.end();
      await app.close();
    }
  });
});

describe('GET /reconcile-units', () => {
  it('reports the drifts in Python\'s key order', async () => {
    const c = await coin(10);
    const res = await call('/api/inventory/reconcile-units');
    expect(Object.keys(res.json())).toEqual(['unit_drifts', 'drift_count', 'discord_alerted']);
    expect(res.json()).toEqual({
      unit_drifts: [{ kind: 'COIN', id: c.id, code: c.code, name_en: c.nameEn, stored: 10, computed: 0, drift: 10 }],
      drift_count: 1,
      discord_alerted: false,
    });
    expect(Object.keys(res.json().unit_drifts[0])).toEqual(['kind', 'id', 'code', 'name_en', 'stored', 'computed', 'drift']);
  });

  it("alert=true with drifts and a webhook stub → discord_alerted true and one POST carrying Python's text", async () => {
    const w = await webhook();
    const app = await harness({ DISCORD_WEBHOOK_URL: w.url });
    try {
      const c = await addUnitType(app.db, 'COIN', { onHandQty: 10 });
      await addPurchase(app.db, {}, [{ itemKind: 'COIN', coinTypeId: c.id, quantity: 8 }]);
      const res = await get(app.app, '/api/inventory/reconcile-units?alert=true', await adminCookie(app.app));
      expect(res.json().discord_alerted).toBe(true);
      await vi.waitFor(() => expect(w.bodies).toHaveLength(1));
      expect(JSON.parse(w.bodies[0] ?? '').content).toBe(`⚠️ Coin/ounce stock drift detected (1 row(s)).\n  • COIN ${c.code} (${c.nameEn}): stored=10, expected=8, drift=+2`);
      expect(w.bodies).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('alert=true with a blank webhook and drifts → true (Python parity)', async () => {
    await coin(3);
    expect((await call('/api/inventory/reconcile-units?alert=true')).json().discord_alerted).toBe(true);
  });

  it('a stock adjustment made through the API keeps stored and history in step (no false drift)', async () => {
    const c = await coin(5);
    await addPurchase(h.db, {}, [{ itemKind: 'COIN', coinTypeId: c.id, quantity: 5 }]);
    const res = await h.app.inject({
      method: 'POST', url: '/api/adjustments', headers: { cookie: admin },
      payload: { target_type: 'COIN_STOCK', target_id: c.id, delta: '-2', reason: 'LOSS', notes: 'dropped' },
    });
    expect(res.statusCode).toBe(201);
    expect((await call('/api/inventory/reconcile-units')).json().drift_count).toBe(0);
    await h.db.execute(sql`DELETE FROM manual_adjustments`);
    expect((await call('/api/inventory/reconcile-units')).json().unit_drifts[0]).toMatchObject({ stored: 3, computed: 5, drift: -2 });
  });
});

describe('R24: a stock take never absolves a drift (port of test_rejected_variance_stays_visible_as_live_drift)', () => {
  const drifts = async () => (await call('/api/inventory/reconcile-units')).json().unit_drifts as Array<{ id: string; drift: number; stored: number }>;
  const take = async (coinId: string, counted: number) => {
    const t = await addTake(h.db);
    const line = await addTakeLine(h.db, t.id, { refId: coinId, countedQty: counted });
    const res = await h.app.inject({ method: 'POST', url: `/api/stock-takes/${t.id}/submit`, headers: { cookie: admin } });
    expect(res.statusCode).toBe(200);
    return { take: t, line, res: res.json() };
  };

  it('a coin stored at 10 with no history drifts +10; a take counting 10 and a rejected take counting 8 leave it', async () => {
    const c = await coin(10);
    expect(await drifts()).toMatchObject([{ id: c.id, drift: 10 }]);

    const first = await take(c.id, 10);
    expect(first.res.status).toBe('CLOSED');
    expect(first.res.lines[0].resolution).toBe('NO_VARIANCE');
    expect(await drifts()).toMatchObject([{ id: c.id, drift: 10 }]);

    const second = await take(c.id, 8);
    expect(second.res.lines[0].variance).toBe(-2);
    const rej = await h.app.inject({
      method: 'POST', url: `/api/stock-takes/${second.take.id}/lines/${second.line.id}/reject`, headers: { cookie: admin }, payload: { reason: 'acceptable shrinkage' },
    });
    expect(rej.statusCode).toBe(200);
    expect(rej.json().resolution).toBe('REJECTED');
    expect(await drifts()).toMatchObject([{ id: c.id, stored: 10, drift: 10 }]);
  });

  it('an approved variance writes an adjustment, and the drift is still +10 (stored and computed move together)', async () => {
    const c = await coin(10);
    const t = await take(c.id, 8);
    const ok = await h.app.inject({ method: 'POST', url: `/api/stock-takes/${t.take.id}/lines/${t.line.id}/approve`, headers: { cookie: admin } });
    expect(ok.statusCode).toBe(200);
    expect(await drifts()).toMatchObject([{ id: c.id, stored: 8, drift: 10 }]);
  });
});
