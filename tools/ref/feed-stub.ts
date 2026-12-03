import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

export type FeedName = 'goldapi' | 'goldprice';
export type FeedMode = 'up' | 'down';
export type FeedBehavior = { status?: number; body?: unknown; delayMs?: number; failTimes?: number; raw?: string; location?: string };
export type FeedStub = {
  goldapiUrl: string;
  goldpriceUrl: string;
  controlUrl: string;
  mode(m: FeedMode): void;
  set(feed: FeedName, b: FeedBehavior): void;
  hits: Record<FeedName, number>;
  headers: Partial<Record<FeedName, IncomingHttpHeaders>>;
  close(): Promise<void>;
};

const STUB_GOLDAPI_PRICE = 85.18;
const STUB_XAU_PRICE = 2650.4;

const PATHS: Record<string, FeedName> = { '/goldapi/XAU/USD': 'goldapi', '/goldprice/dbXRates/USD': 'goldprice' };
const UP: Record<FeedName, FeedBehavior> = {
  goldapi: { status: 200, body: { price_gram_24k: STUB_GOLDAPI_PRICE } },
  goldprice: { status: 200, body: { items: [{ xauPrice: STUB_XAU_PRICE }] } },
};
const DOWN: FeedBehavior = { status: 503, body: { error: 'stub down' } };

export async function startFeedStub(port = 0): Promise<FeedStub> {
  const stub = { hits: { goldapi: 0, goldprice: 0 }, headers: {} } as Pick<FeedStub, 'hits' | 'headers'>;
  let behavior: Record<FeedName, FeedBehavior> = { ...UP };
  let failLeft: Record<FeedName, number> = { goldapi: 0, goldprice: 0 };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub');
    const mode = /^\/__mode\/(up|down)$/.exec(url.pathname)?.[1];
    if (req.method === 'PUT' && mode) {
      api.mode(mode as FeedMode);
      res.writeHead(204).end();
      return;
    }
    const feed = PATHS[url.pathname];
    if (req.method !== 'GET' || !feed) {
      res.writeHead(404).end();
      return;
    }
    stub.hits[feed]++;
    stub.headers[feed] = req.headers;
    const failing = failLeft[feed] > 0;
    if (failing) failLeft[feed]--;
    const b = failing ? DOWN : behavior[feed];
    // a destroyed socket (client timed out) must not make the stub throw
    setTimeout(() => {
      if (res.destroyed) return;
      const headers = { 'content-type': 'application/json', ...(b.location ? { location: b.location } : {}) };
      res.writeHead(b.status ?? 200, headers).end(b.raw ?? JSON.stringify(b.body ?? {}));
    }, b.delayMs ?? 0);
  });

  const api: FeedStub = {
    ...stub,
    goldapiUrl: '',
    goldpriceUrl: '',
    controlUrl: '',
    // also resets counters, captured headers and leftover failTimes, so each test starts clean
    mode(m) {
      behavior = m === 'up' ? { ...UP } : { goldapi: DOWN, goldprice: DOWN };
      failLeft = { goldapi: 0, goldprice: 0 };
      api.hits.goldapi = 0;
      api.hits.goldprice = 0;
      for (const k of Object.keys(api.headers) as FeedName[]) delete api.headers[k];
    },
    set(feed, b) {
      const { failTimes, ...rest } = b;
      behavior[feed] = rest;
      failLeft[feed] = failTimes ?? 0;
    },
    close: () =>
      new Promise((done, fail) => {
        server.close((e) => (e ? fail(e) : done()));
        server.closeAllConnections();
      }),
  };

  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api.goldapiUrl = `${base}/goldapi/XAU/USD`;
  api.goldpriceUrl = `${base}/goldprice/dbXRates/USD`;
  api.controlUrl = base;
  return api;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const s = await startFeedStub(Number(process.env.FEED_STUB_PORT ?? 8099));
  console.log(`feed stub up: goldapi ${s.goldapiUrl}\n  goldprice ${s.goldpriceUrl}\n  control PUT ${s.controlUrl}/__mode/up|down`);
}
