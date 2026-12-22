import { spawn, spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { seedDatabase } from '../../src/db/seed.js';
import { ADMIN, waitForLockWaiters } from '../helpers/app.js';
import { createTestDatabase } from '../helpers/db.js';

// node with tsx's loader, not the tsx CLI: the CLI relays SIGTERM and SIGKILLs a child that acknowledges it more than ~30 ms late
const SERVER = ['--import', 'tsx', 'src/server.ts'];

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

// every variable explicit: the app's .env never reaches the tests
const envFor = (url: string, port: number) => ({
  PATH: process.env.PATH ?? '',
  USER: process.env.USER ?? '',
  DATABASE_URL: url,
  ENVIRONMENT: 'development',
  PORT: String(port),
  GOLD_POLLER_ENABLED: 'false',
  JWT_SECRET: 'x'.repeat(32),
});

it('SIGTERM: a request in flight still gets its answer, new connections are refused, and the process exits 0', async () => {
  const t = await createTestDatabase();
  const lock = new pg.Client({ connectionString: t.url });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let output = '';
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await seedDatabase(t.db, ADMIN);
    child = spawn(process.execPath, SERVER, { env: envFor(t.url, port) });
    child.stdout?.on('data', (b: Buffer) => (output += b.toString()));
    child.stderr?.on('data', (b: Buffer) => (output += b.toString()));
    const exited = new Promise<number | null>((r) => child?.once('exit', (code) => r(code)));
    await vi.waitFor(async () => expect((await fetch(`${base}/health`)).status).toBe(200), { timeout: 15_000, interval: 100 });

    await lock.connect();
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
    const login = fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.test', password: 'Nobody-Pass-2026' }),
    }).then(
      async (r) => ({ status: r.status, body: await r.json() }),
      (e: unknown) => ({ status: 'no answer', body: String((e as { cause?: unknown }).cause ?? e) }),
    );
    await waitForLockWaiters(t.url, 1, 'users');

    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    const fresh = await fetch(`${base}/health`).then((r) => r.status, (e: unknown) => (e as { cause?: { code?: string } }).cause?.code);
    expect([503, 'ECONNREFUSED']).toContain(fresh);
    await lock.query('ROLLBACK');

    expect(await login, output).toEqual({ status: 401, body: { detail: 'Invalid credentials' } });
    const timeout = new Promise((r) => setTimeout(r, 10_000, 'still running after 10 s'));
    expect(await Promise.race([exited, timeout]), output).toBe(0);
  } finally {
    child?.kill('SIGKILL');
    await lock.end();
    await t.close();
  }
}, 45_000);

it('a database behind the build: exits 1 and prints Run npm run db:migrate', async () => {
  const t = await createTestDatabase();
  try {
    await seedDatabase(t.db, ADMIN);
    await t.db.execute(sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)`);
    // a client left open would hold the process until this timeout kills it (status null)
    const r = spawnSync(process.execPath, SERVER, { encoding: 'utf8', env: envFor(t.url, await freePort()), timeout: 15_000 });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toMatch(/Run npm run db:migrate/);
    expect(r.stdout).not.toMatch(/Server listening/);
  } finally {
    await t.close();
  }
}, 30_000);
