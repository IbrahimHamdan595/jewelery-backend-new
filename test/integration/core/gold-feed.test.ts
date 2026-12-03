import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGoldFeed, FeedsDownError, type GoldFeed } from '../../../src/core/gold-feed.js';
import { Dec } from '../../../src/core/money.js';
import { startFeedStub, type FeedStub } from '../../../tools/ref/feed-stub.js';

const KEY = 'secret-key-123';
let stub: FeedStub;
beforeAll(async () => {
  stub = await startFeedStub();
});
afterAll(() => stub.close());
beforeEach(() => stub.mode('up'));

const feed = (opts: Parameters<typeof createGoldFeed>[1] = {}, apiUrl = stub.goldapiUrl): GoldFeed =>
  createGoldFeed({ apiUrl, apiKey: KEY, goldpriceUrl: stub.goldpriceUrl }, { timeoutMs: 200, backoffMs: 10, ...opts });

const failure = async (f: GoldFeed): Promise<Error> => {
  const e = await f.fetchGoldRate().then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(FeedsDownError);
  return e as Error;
};

describe('fetchGoldRate', () => {
  it('GoldAPI up → its value, source goldapi, the key sent as x-access-token', async () => {
    const q = await feed().fetchGoldRate();
    expect(q.source).toBe('goldapi');
    expect(q.value.toString()).toBe('85.18');
    expect(stub.headers.goldapi?.['x-access-token']).toBe(KEY);
    expect(stub.hits.goldprice).toBe(0);
  });

  it('GoldAPI 503 → one retry, then goldprice.org: source lbma, 85.21, browser headers sent', async () => {
    stub.set('goldapi', { status: 503 });
    const q = await feed().fetchGoldRate();
    expect(q.source).toBe('lbma');
    expect(q.value.toString()).toBe('85.21');
    expect(stub.hits.goldapi).toBe(2);
    expect(stub.headers.goldprice).toMatchObject({
      'user-agent': expect.stringContaining('Chrome/124.0.0.0'),
      accept: 'application/json, text/plain, */*',
      referer: 'https://goldprice.org/',
    });
  });

  it('GoldAPI fails once, then answers → goldapi after one retry', async () => {
    stub.set('goldapi', { status: 200, body: { price_gram_24k: 84.5 }, failTimes: 1 });
    const q = await feed().fetchGoldRate();
    expect([q.source, q.value.toString(), stub.hits.goldapi, stub.hits.goldprice]).toEqual(['goldapi', '84.5', 2, 0]);
  });

  it('a plain 500 is retried like a 503; a 499 is not', async () => {
    stub.set('goldapi', { status: 500 });
    await feed().fetchGoldRate();
    expect(stub.hits.goldapi).toBe(2);
    stub.mode('up');
    stub.set('goldapi', { status: 499 });
    await feed().fetchGoldRate();
    expect(stub.hits.goldapi).toBe(1);
  });

  it('the pause before the one retry is the backoff plus up to 50% jitter, and only between the attempts', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const real = globalThis.setTimeout;
    const at: string[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) => {
      if (ms === 50) at.push(`${stub.hits.goldapi}:${stub.hits.goldprice}`);
      return real(fn, ms, ...a);
    }) as typeof setTimeout);
    try {
      stub.mode('down');
      await failure(feed({ backoffMs: 40 }));
    } finally {
      vi.restoreAllMocks();
    }
    expect(at).toEqual(['1:0', '2:1']);
  });

  it('a failure that is not an Error, SyntaxError or network trouble is final: unexpected error', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: () => Promise.reject(new RangeError('x')) } as unknown as Response);
    try {
      expect((await failure(feed())).message).toBe('goldapi: unexpected error; goldprice: unexpected error');
      expect(f).toHaveBeenCalledTimes(2);
    } finally {
      f.mockRestore();
    }
  });

  it.each([401, 429])('%i from GoldAPI is not retried', async (status) => {
    stub.set('goldapi', { status });
    expect((await feed().fetchGoldRate()).source).toBe('lbma');
    expect(stub.hits.goldapi).toBe(1);
  });

  it('garbage from GoldAPI falls back without a retry', async () => {
    stub.set('goldapi', { body: { price_gram_24k: 0 } });
    expect((await feed().fetchGoldRate()).source).toBe('lbma');
    expect(stub.hits.goldapi).toBe(1);
  });

  it('a body of the wrong shape falls back without a retry', async () => {
    stub.set('goldapi', { body: [] });
    expect((await feed().fetchGoldRate()).source).toBe('lbma');
    expect(stub.hits.goldapi).toBe(1);
  });

  it('invalid JSON from GoldAPI falls back without a retry', async () => {
    stub.set('goldapi', { raw: '{not json' });
    const q = await feed().fetchGoldRate();
    expect([q.source, stub.hits.goldapi]).toEqual(['lbma', 1]);
    stub.set('goldprice', { status: 503 });
    expect((await failure(feed())).message).toBe('goldapi: invalid JSON; goldprice: HTTP 503');
  });

  it('a redirect is final (HTTP 302) and the key is never sent to the new origin', async () => {
    const seen: (string | string[] | undefined)[] = [];
    let other = 0;
    const second = createServer((req, res) => {
      other++;
      seen.push(req.headers['x-access-token']);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"price_gram_24k": 99}');
    });
    await new Promise<void>((done) => second.listen(0, 'localhost', done));
    try {
      const to = `http://localhost:${(second.address() as AddressInfo).port}/`;
      stub.set('goldapi', { status: 302, location: to });
      const q = await feed().fetchGoldRate();
      expect([q.source, stub.hits.goldapi, other, seen]).toEqual(['lbma', 1, 0, []]);
      stub.set('goldprice', { status: 503 });
      expect((await failure(feed())).message).toBe('goldapi: HTTP 302; goldprice: HTTP 503');
    } finally {
      second.closeAllConnections();
      await new Promise((done) => second.close(done));
    }
  });

  it('both down → FeedsDownError naming both causes; 2 hits each', async () => {
    stub.mode('down');
    const e = await failure(feed());
    expect(e.message).toBe('goldapi: HTTP 503; goldprice: HTTP 503');
    expect([stub.hits.goldapi, stub.hits.goldprice]).toEqual([2, 2]);
  });

  it('a slow feed is cut off at the timeout', async () => {
    stub.set('goldapi', { delayMs: 5000 });
    stub.set('goldprice', { delayMs: 5000 });
    const start = Date.now();
    const e = await failure(feed());
    expect(Date.now() - start).toBeLessThan(2500);
    expect(e.message).toBe('goldapi: timeout after 200 ms; goldprice: timeout after 200 ms');
  });

  it('connection refused is retried once, then falls back', async () => {
    const q = await feed({}, 'http://127.0.0.1:9').fetchGoldRate();
    expect(q.source).toBe('lbma');
    expect(stub.hits.goldapi).toBe(0);
  });

  it('connection refused on both names a network error for each', async () => {
    const f = createGoldFeed({ apiUrl: 'http://127.0.0.1:9', apiKey: KEY, goldpriceUrl: 'http://127.0.0.1:9' }, { timeoutMs: 200, backoffMs: 10 });
    expect((await failure(f)).message).toBe('goldapi: network error; goldprice: network error');
  });

  it('no error message contains the API key', async () => {
    stub.mode('down');
    expect((await failure(feed())).message).not.toContain(KEY);
    stub.set('goldapi', { body: { price_gram_24k: KEY } });
    stub.set('goldprice', { body: { items: [{ xauPrice: KEY }] } });
    expect((await failure(feed())).message).not.toContain(KEY);
  });
});

describe('plausibility against the last live rate', () => {
  const ref = (v: string) => async () => new Dec(v);

  it('a GoldAPI value 31× too high (per-ounce) falls back to goldprice.org without a retry', async () => {
    stub.set('goldapi', { body: { price_gram_24k: 2650.4 } });
    const q = await feed({ reference: ref('85.00') }).fetchGoldRate();
    expect(q.source).toBe('lbma');
    expect(stub.hits.goldapi).toBe(1);
  });

  it("both feeds implausible → FeedsDownError naming 'implausible' for both", async () => {
    stub.set('goldapi', { body: { price_gram_24k: 2650.4 } });
    const e = await failure(feed({ reference: ref('50.00') })); // goldprice gives 85.21: 70% away
    expect(e.message).toBe('goldapi: implausible: 2650.4 vs last live 50; goldprice: implausible: 85.21 vs last live 50');
    expect([stub.hits.goldapi, stub.hits.goldprice]).toEqual([1, 1]);
  });

  it('exactly 20% away is accepted; 20.01% is not', async () => {
    const at = async (price: number) => {
      stub.set('goldapi', { body: { price_gram_24k: price } });
      stub.set('goldprice', { status: 503 });
      return feed({ reference: ref('85.00') }).fetchGoldRate();
    };
    expect((await at(102)).source).toBe('goldapi');
    expect((await at(68)).source).toBe('goldapi'); // 20% below
    await expect(at(102.01)).rejects.toBeInstanceOf(FeedsDownError);
    await expect(at(67.99)).rejects.toBeInstanceOf(FeedsDownError);
  });

  it('no reference → only the bounds apply', async () => {
    stub.set('goldapi', { body: { price_gram_24k: 2650.4 } });
    expect((await feed({ reference: async () => null }).fetchGoldRate()).value.toString()).toBe('2650.4');
  });

  it('a reference() that throws is logged and treated as no reference', async () => {
    const warn = vi.fn();
    stub.set('goldapi', { body: { price_gram_24k: 2650.4 } });
    const q = await feed({
      reference: async () => {
        throw new Error('db down');
      },
      log: { warn },
    }).fetchGoldRate();
    expect(q.source).toBe('goldapi');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ err: new Error('db down') }, 'gold feed: reference rate unavailable, plausibility check skipped');
  });

  it('calls reference() once per fetch, before the first feed', async () => {
    const reference = vi.fn(async () => new Dec('85.00'));
    stub.mode('down');
    await failure(feed({ reference }));
    expect(reference).toHaveBeenCalledTimes(1);
  });
});

describe('the stub', () => {
  it('mode() resets counters, headers and leftover failTimes', async () => {
    stub.set('goldapi', { failTimes: 5 });
    await feed().fetchGoldRate();
    expect(stub.hits.goldapi).toBeGreaterThan(0);
    stub.mode('up');
    expect(stub.hits).toEqual({ goldapi: 0, goldprice: 0 });
    expect(stub.headers).toEqual({});
    expect((await feed().fetchGoldRate()).source).toBe('goldapi');
  });

  it('PUT /__mode/down answers 204 and switches both feeds', async () => {
    const r = await fetch(`${stub.controlUrl}/__mode/down`, { method: 'PUT' });
    expect(r.status).toBe(204);
    expect((await fetch(stub.goldapiUrl)).status).toBe(503);
    expect((await fetch(`${stub.controlUrl}/nope`)).status).toBe(404);
  });
});
