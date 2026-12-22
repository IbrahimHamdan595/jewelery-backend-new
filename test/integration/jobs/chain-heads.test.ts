import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Notify } from '../../../src/core/notify.js';
import type { Db } from '../../../src/db/client.js';
import { authAuditChainHead, glJournalChainHead, inventoryLedgerChainHead } from '../../../src/db/schema.js';
import { chainHeadReport, startChainHeadExport } from '../../../src/jobs/chain-heads.js';
import { harness, TEST_JWT_SECRET, type Harness } from '../../helpers/app.js';

const H = (c: string) => c.repeat(64);
let h: Harness;
let db: Db;
beforeAll(async () => {
  h = await harness();
  db = h.db;
  await db.update(inventoryLedgerChainHead).set({ rowCount: 3, latestEntryHash: H('a') }).where(eq(inventoryLedgerChainHead.id, 1));
  await db.update(glJournalChainHead).set({ rowCount: 5, latestEntryHash: H('b') }).where(eq(glJournalChainHead.id, 1));
  await db.update(authAuditChainHead).set({ rowCount: 7, latestEntryHash: H('c') }).where(eq(authAuditChainHead.id, 1));
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  vi.useRealTimers();
});

const log = () => ({ info: vi.fn(), error: vi.fn() }) as unknown as FastifyBaseLogger & { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
const notifier = () => {
  const lines: string[] = [];
  const notify: Notify = { alert: (m) => void lines.push(m), flush: async () => {} };
  return { lines, notify };
};
const LINE = new RegExp(`^Chain heads \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z: inventory 3 ${H('a')}; journal 5 ${H('b')}; logins 7 ${H('c')}$`);

describe('chainHeadReport', () => {
  it("one line with the three chains' row counts and full latest hashes, read in one snapshot", async () => {
    const spy = vi.spyOn(db, 'transaction');
    try {
      const line = await chainHeadReport(db);
      expect(line).toMatch(LINE);
      expect(line).not.toContain('\n');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    } finally {
      spy.mockRestore();
    }
  });

  it('a chain head table with no row prints ? for its count and hash', async () => {
    const empty = { select: () => ({ from: () => ({ limit: async () => [] }) }) };
    const fake = { transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(empty) } as unknown as Db;
    expect(await chainHeadReport(fake)).toMatch(/^Chain heads \S+: inventory \? \?; journal \? \?; logins \? \?$/);
  });
});

describe('startChainHeadExport', () => {
  it('reports at start and every 24 h', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const every = vi.spyOn(globalThis, 'setInterval');
    const { lines, notify } = notifier();
    const l = log();
    const job = startChainHeadExport({ db, notify, log: l });
    // checked before the clock moves: a wrong period would fire millions of ticks in the advance below
    expect(every).toHaveBeenCalledWith(expect.any(Function), 86_400_000);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toMatch(LINE);
    expect(l.info).toHaveBeenCalledWith(lines[0]);
    await vi.advanceTimersByTimeAsync(24 * 3600_000 - 1);
    expect(lines).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    job.stop();
  });

  it('a database error is logged, not thrown, and the next tick reports again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { lines, notify } = notifier();
    const l = log();
    let fail = true;
    const flaky = { transaction: (...a: Parameters<Db['transaction']>) => (fail ? Promise.reject(new Error('db down')) : db.transaction(...a)) } as unknown as Db;
    const job = startChainHeadExport({ db: flaky, notify, log: l, everyMs: 1000 });
    await vi.waitFor(() => expect(l.error).toHaveBeenCalledTimes(1));
    expect(l.error).toHaveBeenCalledWith({ err: expect.objectContaining({ message: 'db down' }) }, 'chain head export failed');
    expect(lines).toHaveLength(0);
    fail = false;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    job.stop();
  });

  it('stop() clears the timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { lines, notify } = notifier();
    const job = startChainHeadExport({ db, notify, log: log(), everyMs: 1000 });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(vi.getTimerCount()).toBe(1);
    job.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('buildApp', () => {
  const servers: Server[] = [];
  afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))));
  async function hook(): Promise<{ url: string; bodies: string[] }> {
    const bodies: string[] = [];
    const s = createServer((req, res) => {
      let b = '';
      req.on('data', (c: Buffer) => (b += c.toString()));
      req.on('end', () => (bodies.push(b), res.writeHead(204).end()));
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`, bodies };
  }
  const env = (url: string, ENVIRONMENT: string) => ({ ENVIRONMENT, DATABASE_URL: h.url, DISCORD_WEBHOOK_URL: url, JWT_SECRET: TEST_JWT_SECRET.padEnd(40, 'x') });

  it('buildApp starts it only in production', async () => {
    const prod = await hook();
    const dev = await hook();
    const { buildApp } = await import('../../../src/app.js');
    const { testConfig } = await import('../../helpers/app.js');
    const a = await buildApp({ config: testConfig(env(prod.url, 'production')) });
    await a.ready();
    await vi.waitFor(() => expect(prod.bodies).toHaveLength(1));
    expect(JSON.parse(prod.bodies[0] as string).content).toMatch(LINE);
    await a.close();
    const b = await buildApp({ config: testConfig(env(dev.url, 'test')) });
    await b.ready();
    await new Promise((r) => setTimeout(r, 300));
    await b.close();
    expect(dev.bodies).toHaveLength(0);
  });

  it("app.close() stops the export's 24 h timer", async () => {
    const prod = await hook();
    const { buildApp } = await import('../../../src/app.js');
    const { testConfig } = await import('../../helpers/app.js');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const a = await buildApp({ config: testConfig(env(prod.url, 'production')) });
    await a.ready();
    await vi.waitFor(() => expect(prod.bodies).toHaveLength(1));
    expect(vi.getTimerCount()).toBe(1);
    await a.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
