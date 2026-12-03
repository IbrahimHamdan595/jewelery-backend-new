import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig, type Config } from '../../src/config.js';
import { newId } from '../../src/core/ids.js';
import { hashPassword } from '../../src/core/password.js';
import type { Db } from '../../src/db/client.js';
import { SYSTEM_ACCOUNT_KEYS } from '../../src/core/auto-post.js';
import { authAuditLog, glAccounts, inventoryLedger, users } from '../../src/db/schema.js';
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
    ...env,
  });

export type Harness = { app: FastifyInstance; db: Db; url: string; close(): Promise<void> };

/** A throwaway database with the seed (admin ADMIN), and an app on it. */
export async function harness(env: NodeJS.ProcessEnv = {}): Promise<Harness> {
  const t = await createTestDatabase();
  try {
    await seedDatabase(t.db, ADMIN);
    const app = await buildApp({ config: testConfig({ ...env, DATABASE_URL: t.url }) });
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

type Role = 'ADMIN' | 'CASHIER' | 'ACCOUNTANT' | 'MANAGER';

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
