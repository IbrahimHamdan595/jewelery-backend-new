import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import pg from 'pg';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig, type Config } from '../../src/config.js';
import { deriveStoredKarats } from '../../src/core/gold-rate.js';
import type { PdfRenderer } from '../../src/core/pdf-renderer.js';
import { Dec } from '../../src/core/money.js';
import { newId } from '../../src/core/ids.js';
import { hashPassword } from '../../src/core/password.js';
import type { Db } from '../../src/db/client.js';
import { SYSTEM_ACCOUNT_KEYS } from '../../src/core/auto-post.js';
import { authAuditLog, glAccounts, goldRateHistory, inventoryLedger, users } from '../../src/db/schema.js';
import { seedDatabase } from '../../src/db/seed.js';
import { createTestDatabase } from './db.js';

export const TEST_JWT_SECRET = 'test-only-jwt-secret';
export const ADMIN = { email: 'owner@example.test', password: 'Owner-Pass-2026' };

/** A test config. DATABASE_URL points nowhere unless given: the pool only connects on first use. */
export const testConfig = (env: NodeJS.ProcessEnv = {}): Config =>
  loadConfig({
    DATABASE_URL: 'postgres://invalid:1/none',
    ENVIRONMENT: 'test',
    CORS_ORIGINS: 'http://localhost:3000',
    JWT_SECRET: TEST_JWT_SECRET,
    // port 9 is closed: no test can reach a real feed
    GOLD_POLLER_ENABLED: 'false',
    GOLD_API_URL: 'http://127.0.0.1:9/goldapi',
    GOLDPRICE_URL: 'http://127.0.0.1:9/goldprice',
    ...env,
  });

export type Harness = { app: FastifyInstance; db: Db; url: string; close(): Promise<void> };

/** A throwaway database with the seed (admin ADMIN), and an app on it; `opts.pdf` replaces the Chromium renderer (fakePdf()). */
export async function harness(env: NodeJS.ProcessEnv = {}, opts: { pdf?: PdfRenderer } = {}): Promise<Harness> {
  const t = await createTestDatabase();
  try {
    await seedDatabase(t.db, ADMIN);
    const app = await buildApp({ config: testConfig({ ...env, DATABASE_URL: t.url }), pdf: opts.pdf });
    return {
      app,
      db: t.db,
      url: t.url,
      async close() {
        await app.close();
        await t.close();
      },
    };
  } catch (e) {
    await t.close();
    throw e;
  }
}

type Role = 'ADMIN' | 'CASHIER' | 'ACCOUNTANT' | 'MANAGER' | 'SALES';

export async function addUser(
  db: Db,
  u: { email: string; password: string; name?: string; role?: Role; isActive?: boolean },
): Promise<typeof users.$inferSelect> {
  const [row] = await db
    .insert(users)
    .values({
      id: newId(),
      email: u.email,
      name: u.name ?? 'Test User',
      passwordHash: await hashPassword(u.password),
      role: u.role ?? 'CASHIER',
      isActive: u.isActive ?? true,
      tokenVersion: 0,
    })
    .returning();
  if (!row) throw new Error('user not inserted');
  return row;
}

/**
 * The rate limit counts database-clock minutes: start a counting loop at the top of a minute so it cannot straddle one.
 * Waits to second 1 of the next minute when fewer than `marginSeconds` (default 10) are left.
 */
export async function freshMinute(db: Db, marginSeconds = 10): Promise<void> {
  const { rows } = await db.execute<{ s: number }>(sql`SELECT extract(second FROM now())::float AS s`);
  const s = rows[0]?.s ?? 0;
  if (s > 60 - marginSeconds) await new Promise((r) => setTimeout(r, (61 - s) * 1000));
}

let ipCount = 0;
/** A new client address per call, so the 5-a-minute login limit trips only where a test means it to. */
export function freshIp(): string {
  ipCount++;
  return `10.${(ipCount >> 16) & 255}.${(ipCount >> 8) & 255}.${ipCount & 255}`;
}

export const login = (app: FastifyInstance, email: string, password: string, remoteAddress = freshIp()): Promise<LightMyRequestResponse> =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password }, remoteAddress });

/** The Cookie header carrying a response's mz_token. */
export function sessionOf(res: LightMyRequestResponse): string {
  const c = res.cookies.find((x) => x.name === 'mz_token');
  if (!c) throw new Error(`no mz_token cookie (status ${res.statusCode})`);
  return `mz_token=${c.value}`;
}

/** The auth audit rows, oldest first (stamps strictly increase in chain order). */
export const auditRows = (db: Db) => db.select().from(authAuditLog).orderBy(authAuditLog.occurredAt);

/** One gl_accounts row per system key (minus `skip`), inactive for `inactive`. */
export async function seedSystemAccounts(db: Db, opts: { skip?: string[]; inactive?: string[] } = {}): Promise<void> {
  const rows = SYSTEM_ACCOUNT_KEYS.map((key, i) => ({ key, i })).filter(({ key }) => !opts.skip?.includes(key));
  if (rows.length === 0) return;
  await db.insert(glAccounts).values(
    rows.map(({ key, i }) => ({
      id: newId(),
      code: String(900000 + i),
      name: key,
      systemKey: key,
      type: 'ASSET' as const,
      denomination: 'MONEY' as const,
      normalBalance: 'DEBIT' as const,
      isActive: !opts.inactive?.includes(key),
    })),
  );
}

/** The Cookie header of a fresh admin session. */
export const adminCookie = async (app: FastifyInstance): Promise<string> => sessionOf(await login(app, ADMIN.email, ADMIN.password));

/** The inventory ledger rows, oldest first (stamps strictly increase in chain order). */
export const ledgerRows = (db: Db, eventType?: string) =>
  db
    .select()
    .from(inventoryLedger)
    .where(eventType ? eq(inventoryLedger.eventType, eventType) : undefined)
    .orderBy(inventoryLedger.occurredAt);

/**
 * A live gold_rate_history row; returns its id. Karats default to the polled derivation, `null` leaves them unset (a pre-backfill row).
 * The age is on the database clock, the one that `historySince` and the stamps use; `fetchedAt` wins when given.
 */
export async function seedRate(
  db: Db,
  r: { rate24k: string; ageMinutes?: number; fetchedAt?: string; karats?: [string, string, string] | null; backfilled?: boolean },
): Promise<string> {
  const k = r.karats === undefined ? deriveStoredKarats(new Dec(r.rate24k)) : null;
  const [r22, r21, r18] = r.karats ?? (k ? [k.rate22k, k.rate21k, k.rate18k] : [null, null, null]);
  const id = newId();
  await db.insert(goldRateHistory).values({
    id,
    rate24K: r.rate24k,
    rate22K: r22,
    rate21K: r21,
    rate18K: r18,
    perKaratBackfilled: r.backfilled ?? false,
    source: 'goldapi',
    fetchedAt: r.fetchedAt ?? sql`now() - ${r.ageMinutes ?? 0}::float8 * interval '1 minute'`,
  });
  return id;
}

/** The Cookie header of a fresh session for a new user of `role` (bcrypt: call once per file, in beforeAll). */
export async function roleCookie(app: FastifyInstance, db: Db, role: Role): Promise<string> {
  const email = `${role.toLowerCase()}-${newId()}@example.test`;
  await addUser(db, { email, password: 'Role-Pass-2026', role });
  return sessionOf(await login(app, email, 'Role-Pass-2026'));
}

/** The Cookie header of a fresh cashier session. */
export const cashierCookie = (app: FastifyInstance, db: Db): Promise<string> => roleCookie(app, db, 'CASHIER');

const keyColumn = (table: string): string => (table === 'gl_entry_sequence' ? 'day_key' : 'id');

/**
 * Holds `FOR UPDATE` on one row from its own connection until `release`. `before` runs on that connection ahead of
 * COMMIT (a test's own UPDATE). `table` comes from the test's own code, never from input.
 * Use as `try { ... } finally { await hold.release() }`: a failing test must not leave the lock held.
 */
export async function holdRowLock(
  url: string,
  table: 'gold_lots' | 'coin_types' | 'ounce_types' | 'products' | 'stock_takes' | 'inventory_ledger_chain_head' | 'gl_journal_chain_head' | 'users' | 'walkin_buybacks' | 'orders' | 'customers' | 'ar_invoices' | 'gl_entry_sequence' | 'suppliers' | 'categories' | 'bank_accounts' | 'reconciliations' | 'vendor_bills' | 'bank_statement_lines',
  id: string,
  before?: (c: pg.Client) => Promise<void>,
): Promise<{ release(): Promise<void> }> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT 1 FROM ${table} WHERE ${keyColumn(table)} = $1 FOR UPDATE`, [id]);
  } catch (e) {
    await c.end();
    throw e;
  }
  let done = false;
  return {
    async release() {
      if (done) return;
      done = true;
      try {
        if (before) await before(c);
        await c.query('COMMIT');
      } finally {
        await c.end();
      }
    },
  };
}

/** Proves the row is held FOR NO KEY UPDATE by another connection: a FOR UPDATE probe fails (55P03), a FOR KEY SHARE probe (conflicts only with FOR UPDATE) gets through. */
export async function heldNoKeyUpdate(url: string, table: Parameters<typeof holdRowLock>[1], id: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await expect(c.query(`SELECT 1 FROM ${table} WHERE ${keyColumn(table)} = $1 FOR UPDATE NOWAIT`, [id])).rejects.toMatchObject({ code: '55P03' });
    expect((await c.query(`SELECT 1 FROM ${table} WHERE ${keyColumn(table)} = $1 FOR KEY SHARE NOWAIT`, [id])).rowCount).toBe(1);
  } finally {
    await c.end();
  }
}

type Sent = Promise<{ statusCode: number; json(): unknown }>;

/** Holds the row, fires the requests, waits until both wait on a lock, releases (also when a step throws), and returns the replies. */
export async function race(
  hd: { db: Db; url: string },
  table: Parameters<typeof holdRowLock>[1],
  id: string,
  send: () => Sent[],
): Promise<Array<Awaited<Sent>>> {
  const hold = await holdRowLock(hd.url, table, id);
  let pending: Sent[];
  try {
    pending = send();
    await waitForLockWaiters(hd.url, 2, table);
  } finally {
    await hold.release();
  }
  return Promise.all(pending);
}

/**
 * Ruling 7: holds the row, fires `first`, waits until it queues, then fires `second` and waits for both; releases (also when a step throws).
 * The queue order is fixed, so a race between two different operations cannot pass by luck.
 */
export async function queued<T>(
  hd: { db: Db; url: string },
  table: Parameters<typeof holdRowLock>[1],
  id: string,
  first: () => Promise<T>,
  second: () => Promise<T>,
): Promise<[T, T]> {
  const hold = await holdRowLock(hd.url, table, id);
  let a: Promise<T>;
  let b: Promise<T>;
  try {
    a = first();
    await waitForLockWaiters(hd.url, 1, table);
    b = second();
    await waitForLockWaiters(hd.url, 2, table);
  } finally {
    await hold.release();
  }
  return [await a, await b];
}

/** Inserts one child row from its own connection under lock_timeout 1s: a FOR UPDATE on the parent makes it fail (55P03) instead of hang. */
export async function childInsert(url: string, sqlText: string, params: unknown[]): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("SET lock_timeout = '1s'");
    await c.query(sqlText, params);
  } finally {
    await c.end();
  }
}

/** childInsert's order line pointing at one parent through `col`: $1 id, $2 order id, $3 item_kind, $4 the parent's id. */
export const orderLineSql = (col: 'coin_type_id' | 'ounce_type_id' | 'product_id'): string =>
  `INSERT INTO order_items (id, order_id, product_code, product_name, karat, weight_grams, gold_rate_at_sale, margin_percent, making_charge, final_price, item_kind, ${col})
    VALUES ($1, $2, 'C', 'C', 'K22', 8, 100, 0, 0, 10, $3, $4)`;

/**
 * Waits until at least `n` backends of this database wait on a lock while running a statement that names `table`; throws
 * at `timeoutMs`. It polls on its own autocommit connection: inside a transaction pg_stat_activity is a snapshot taken at
 * its first read, so a new waiter never shows, and a pooled query would queue behind the very waiters it counts.
 */
export async function waitForLockWaiters(url: string, n: number, table: string, timeoutMs = 5000): Promise<void> {
  const probe = new pg.Client({ connectionString: url });
  await probe.connect();
  try {
    const deadline = Date.now() + timeoutMs;
    let waiting = 0;
    while (Date.now() < deadline) {
      const r = await probe.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database() AND a.query ILIKE $1`,
        [`%${table}%`],
      );
      waiting = r.rows[0]?.n ?? 0;
      if (waiting >= n) return;
      await new Promise((res) => setTimeout(res, 20));
    }
    throw new Error(`expected ${n} sessions waiting on ${table}, saw ${waiting} after ${timeoutMs} ms`);
  } finally {
    await probe.end();
  }
}
