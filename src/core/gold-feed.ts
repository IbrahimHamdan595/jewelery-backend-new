import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.js';
import { DECIMAL_TEXT } from './fields.js';
import { Dec, roundHalfEven, roundHalfUp } from './money.js';

export type GoldQuote = { value: Dec; source: 'goldapi' | 'lbma' };
export type GoldFeed = { fetchGoldRate(): Promise<GoldQuote> };

/** A feed answered, but not with a usable price. Never retried. */
export class FeedValueError extends Error {
  override name = 'FeedValueError';
}
/** Both feeds failed; the message names both causes (never the key or a body). */
export class FeedsDownError extends Error {
  override name = 'FeedsDownError';
}

const OUNCE_GRAMS = '31.1035';
export const MAX_PLAUSIBLE_DRIFT = '0.20';
// NUMERIC(10,2) holds below this
const LIMIT = new Dec('100000000');
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  Referer: 'https://goldprice.org/',
};

function toDec(raw: unknown, what: string): Dec {
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Dec(String(raw));
  if (typeof raw === 'string' && DECIMAL_TEXT.test(raw)) return new Dec(raw);
  throw new FeedValueError(`${what} is not a number`);
}

/** The bounds apply to the value that will be stored (2 places): 0.004 would store as 0.00. */
function checkStorable(stored: Dec, what: string): void {
  if (!stored.gt(0) || !stored.lt(LIMIT)) throw new FeedValueError(`${what} is out of range`);
}

const field = (json: unknown, key: string): unknown =>
  typeof json === 'object' && json !== null && !Array.isArray(json) ? (json as Record<string, unknown>)[key] : undefined;

export function parseGoldapi(json: unknown): Dec {
  const v = toDec(field(json, 'price_gram_24k'), 'price_gram_24k');
  checkStorable(roundHalfUp(v, 2), 'price_gram_24k');
  return v;
}

export function parseGoldprice(json: unknown): Dec {
  const items = field(json, 'items');
  const xau = toDec(Array.isArray(items) ? field(items[0], 'xauPrice') : undefined, 'xauPrice');
  const grams = roundHalfEven(xau.div(OUNCE_GRAMS), 2);
  checkStorable(grams, 'xauPrice');
  return grams;
}

function checkPlausible(v: Dec, ref: Dec | null): Dec {
  if (ref && ref.gt(0) && v.minus(ref).abs().div(ref).gt(MAX_PLAUSIBLE_DRIFT)) {
    throw new FeedValueError(`implausible: ${v.toString()} vs last live ${ref.toString()}`);
  }
  return v;
}

type Attempt = { ok: Dec } | { retry: string } | { final: string };
type FeedOptions = {
  timeoutMs?: number;
  backoffMs?: number;
  reference?: () => Promise<Dec | null>;
  log?: Pick<FastifyBaseLogger, 'warn'>;
};

/** One request, classified: the signal covers the body read too. */
async function attempt(url: string, headers: Record<string, string>, parse: (j: unknown) => Dec, timeoutMs: number): Promise<Attempt> {
  try {
    // never follow a redirect: fetch would re-send the key header to the new origin
    const res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel(); // an unread body would hold the connection
      return res.status >= 500 ? { retry: `HTTP ${res.status}` } : { final: `HTTP ${res.status}` };
    }
    return { ok: parse(await res.json()) };
  } catch (e) {
    if (e instanceof FeedValueError) return { final: e.message };
    if (e instanceof Error && e.name === 'TimeoutError') return { retry: `timeout after ${timeoutMs} ms` };
    if (e instanceof TypeError) return { retry: 'network error' };
    return { final: e instanceof SyntaxError ? 'invalid JSON' : 'unexpected error' };
  }
}

/** Two attempts; only network trouble, a timeout or a 5xx earns the second. A 429 is final (GoldAPI quota). */
async function fetchFeed(url: string, headers: Record<string, string>, parse: (j: unknown) => Dec, o: Required<Pick<FeedOptions, 'timeoutMs' | 'backoffMs'>>): Promise<Dec> {
  let cause = '';
  for (let i = 0; i < 2; i++) {
    const r = await attempt(url, headers, parse, o.timeoutMs);
    if ('ok' in r) return r.ok;
    if ('final' in r) throw new Error(r.final);
    cause = r.retry;
    if (i === 0) await new Promise((done) => setTimeout(done, o.backoffMs * (1 + Math.random() * 0.5)));
  }
  throw new Error(cause);
}

export function createGoldFeed(cfg: Pick<Config['gold'], 'apiUrl' | 'apiKey' | 'goldpriceUrl'>, opts: FeedOptions = {}): GoldFeed {
  const o = { timeoutMs: opts.timeoutMs ?? 4000, backoffMs: opts.backoffMs ?? 500 };

  async function reference(): Promise<Dec | null> {
    try {
      return (await opts.reference?.()) ?? null;
    } catch (e) {
      opts.log?.warn({ err: e }, 'gold feed: reference rate unavailable, plausibility check skipped');
      return null;
    }
  }

  const causeOf = (e: unknown): string => (e instanceof Error ? e.message : 'unexpected error');

  return {
    async fetchGoldRate() {
      const ref = await reference();
      const causes: string[] = [];
      try {
        const value = await fetchFeed(cfg.apiUrl, { 'x-access-token': cfg.apiKey }, (j) => checkPlausible(parseGoldapi(j), ref), o);
        return { value, source: 'goldapi' };
      } catch (e) {
        causes.push(`goldapi: ${causeOf(e)}`);
      }
      try {
        const value = await fetchFeed(cfg.goldpriceUrl, BROWSER_HEADERS, (j) => checkPlausible(parseGoldprice(j), ref), o);
        return { value, source: 'lbma' };
      } catch (e) {
        causes.push(`goldprice: ${causeOf(e)}`);
      }
      throw new FeedsDownError(causes.join('; '));
    },
  };
}
