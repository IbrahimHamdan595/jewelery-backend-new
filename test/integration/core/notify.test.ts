import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNotifier } from '../../../src/core/notify.js';

const log = () => ({ debug: vi.fn(), error: vi.fn() }) as unknown as FastifyBaseLogger & { debug: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let server: Server | undefined;
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s) await new Promise((r) => (s.closeAllConnections(), s.close(r)));
});

async function webhook(handler: (body: string, res: import('node:http').ServerResponse) => void): Promise<{ url: string; bodies: string[]; heads: { method?: string; type?: string }[] }> {
  const bodies: string[] = [];
  const heads: { method?: string; type?: string }[] = [];
  server = createServer((req, res) => {
    let b = '';
    req.on('data', (c: Buffer) => (b += c.toString()));
    req.on('end', () => {
      bodies.push(b);
      heads.push({ method: req.method, type: req.headers['content-type'] });
      handler(b, res);
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/secret-token-path`, bodies, heads };
}

describe('createNotifier', () => {
  it('posts the payload as JSON', async () => {
    const w = await webhook((_b, res) => res.writeHead(204).end());
    const n = createNotifier({ webhookUrl: w.url, alertUserId: '42' }, log());
    n.alert('stale', { mention: true });
    await n.flush();
    expect(JSON.parse(w.bodies[0] ?? '')).toEqual({ content: '<@42> stale', allowed_mentions: { parse: [], users: ['42'] } });
    expect(w.heads[0]).toEqual({ method: 'POST', type: 'application/json' });
  });

  it('a plain alert never pings, even with a user id configured, and a 204 logs no error', async () => {
    const w = await webhook((_b, res) => res.writeHead(204).end());
    const l = log();
    const n = createNotifier({ webhookUrl: w.url, alertUserId: '42' }, l);
    n.alert('quiet');
    await n.flush();
    expect(JSON.parse(w.bodies[0] ?? '')).toEqual({ content: 'quiet', allowed_mentions: { parse: [] } });
    expect(l.error).not.toHaveBeenCalled();
  });

  it('a rejection that is not an Error is logged as unknown', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockRejectedValue('boom');
    const l = log();
    const n = createNotifier({ webhookUrl: 'http://127.0.0.1:1/x', alertUserId: '' }, l);
    n.alert('x');
    await n.flush();
    f.mockRestore();
    expect(l.error).toHaveBeenCalledWith({ error: 'unknown' }, 'discord alert failed');
  });

  it('no webhook configured → no request', async () => {
    const w = await webhook((_b, res) => res.writeHead(204).end());
    const l = log();
    const n = createNotifier({ webhookUrl: '', alertUserId: '' }, l);
    n.alert('x');
    await n.flush();
    expect(w.bodies).toEqual([]);
    expect(l.debug).toHaveBeenCalledWith('discord alert skipped: no webhook configured');
  });

  it('a hanging webhook does not delay the tick, and the log carries no URL', async () => {
    const w = await webhook(() => {}); // never answers
    const l = log();
    const n = createNotifier({ webhookUrl: w.url, alertUserId: '' }, l, 100);
    expect(n.alert('x')).toBeUndefined();
    await expect(n.flush()).resolves.toBeUndefined();
    expect(l.error).toHaveBeenCalledTimes(1);
    expect(l.error).toHaveBeenCalledWith({ error: 'TimeoutError' }, 'discord alert failed');
    expect(JSON.stringify(l.error.mock.calls)).not.toContain('secret-token-path');
  });

  it('a 500 from Discord is logged, not thrown', async () => {
    const w = await webhook((_b, res) => res.writeHead(500).end());
    const l = log();
    const n = createNotifier({ webhookUrl: w.url, alertUserId: '' }, l);
    n.alert('x');
    await expect(n.flush()).resolves.toBeUndefined();
    expect(l.error).toHaveBeenCalledWith({ status: 500 }, 'discord alert rejected');
    expect(JSON.stringify(l.error.mock.calls)).not.toContain('secret-token-path');
  });
});
