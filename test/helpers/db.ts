import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createDb, type Db } from '../../src/db/client.js';

// globalSetup creates one template per runner process (Stryker runs several), so the name is handed over via env
export const templateName = (): string =>
  process.env.JEWELRY_TEST_TEMPLATE ?? `jewelry_test_template_${process.pid}`;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// these helpers drop databases: never let them near anything but a local server
export function adminUrl(): string {
  const url = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://localhost/postgres';
  const host = new URL(url).hostname.toLowerCase();
  if (!LOCAL_HOSTS.has(host)) throw new Error(`TEST_DATABASE_ADMIN_URL must point at localhost, got host "${host}"`);
  return url;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'; // EPERM: alive, owned by someone else
  }
};

/** Drops throwaway databases left by runs that died: owner pid gone, or the old pid-less naming. */
export async function sweepStaleDatabases(c: pg.Client): Promise<string[]> {
  const { rows } = await c.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname LIKE 'jewelry_test_%'`);
  const dropped: string[] = [];
  for (const { datname } of rows) {
    const owner = /^jewelry_test_template_(\d+)$/.exec(datname) ?? /^jewelry_test_(\d+)_[0-9a-f]+$/.exec(datname);
    const legacy = /^jewelry_test_[0-9a-f]{12}$/.test(datname);
    if (!legacy && (!owner || isAlive(Number(owner[1])))) continue;
    await c.query(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
    dropped.push(datname);
  }
  return dropped;
}

export function urlFor(name: string): string {
  const u = new URL(adminUrl());
  u.pathname = `/${name}`;
  return u.toString();
}

export async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl() });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

export async function createTestDatabase(): Promise<{
  url: string;
  db: Db;
  close(): Promise<void>;
}> {
  const name = `jewelry_test_${process.pid}_${randomBytes(6).toString('hex')}`;
  await withAdmin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${templateName()}`));
  const url = urlFor(name);
  const { db, pool } = createDb(url);
  return {
    url,
    db,
    async close() {
      await pool.end();
      await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}
