import { existsSync, readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { FEEDS_DOWN_DETAIL } from '../../../src/routes/gold-price/routes.js';
import { startFeedStub, type FeedStub } from '../../../tools/ref/feed-stub.js';
import { testConfig } from '../../helpers/app.js';
import {
  node422,
  nullInputs,
  replayRecording,
  seedReferenceUsers,
  type PlannedDifferences,
  type RecordedResponse,
  type Recording,
} from '../../helpers/contract.js';
import { createTestDatabase } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feeds pointed at tools/ref/feed-stub.ts) after reset-ref.sql and seed-gold.sql
// on a fresh start of the reference. Node gets the same users, the same seeded rates and the same stub.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const recorded = (name: string) => rec.steps.find((s) => s.name === name)!.response;

const A6 = 'A6: both reads need a login';
const A7 = 'A7: the override rate is a 2-place decimal under 10 digits';
const unauthenticated = (): RecordedResponse => ({ status: 401, contentType: 'application/json', body: { detail: 'Not authenticated' } });

// [SCALE] year history: one point per Beirut day, the day's last (the recorded points are every row)
const beirutDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Beirut' });
const dailyCloses = (r: RecordedResponse): RecordedResponse => {
  const last = new Map<string, unknown>();
  for (const p of r.body as { fetched_at: string }[]) last.set(beirutDay.format(new Date(p.fetched_at)), p);
  return { ...r, body: [...last.values()] };
};

const planned: PlannedDifferences = {
  'rate-without-session': { why: A6, expect: unauthenticated },
  'history-without-session': { why: A6, expect: unauthenticated },
  'history-year': { why: '[SCALE] year history is one point per Beirut day, the last of the day', expect: dailyCloses },
  'override-missing-fields': { why: '422 redaction: a missing field echoes its container in FastAPI, null in Node', expect: nullInputs },
  'refresh-feeds-down': {
    why: 'A8: both feeds down is a 502 with a text (Python answers a bare 500)',
    expect: () => ({ status: 502, contentType: 'application/json', body: { detail: FEEDS_DOWN_DETAIL } }),
  },
  'override-three-places': {
    why: `${A7}; Python saves 4500.13 and audits 4500.125`,
    expect: node422('rate_24k', 'decimal_max_places', 'Decimal input should have no more than 2 decimal places', '4500.125', { decimal_places: 2 }),
  },
  'override-ten-digits': {
    why: `${A7}; Python answers 500 (numeric overflow)`,
    expect: node422('rate_24k', 'decimal_whole_digits', 'Decimal input should have no more than 8 digits before the decimal point', '1000000000', { whole_digits: 8 }),
  },
};

// Differences the recording cannot show; each is pinned by the named test, which must exist.
const NOT_IN_THE_RECORDING = [
  {
    why: 'no rate → 503; a 502 writes no history and no ledger row; reason trimmed and whitespace-only refused (decision 4); NUL in reason → 422; exponent and hex rates refused; the refresh payload holds the stored rate; clear writes a row only when an override was active (decision 1); a repeated query key → 422 (FastAPI keeps the last); /api/gold-price/ → 404',
    pinnedBy: 'test/integration/routes/gold-price.test.ts',
  },
  { why: 'one active override (unique index)', pinnedBy: 'test/integration/core/gold-rate.test.ts' },
  { why: 'feed values checked, and plausibility (decision 3)', pinnedBy: 'test/integration/core/gold-feed.test.ts' },
  { why: 'one poll per interval, a shared failure count, the recovered message quotes the stored rate', pinnedBy: 'test/integration/jobs/gold-poller.test.ts' },
  { why: 'allowed_mentions: {parse: []} on every Discord message', pinnedBy: 'test/unit/core/notify.test.ts' },
  { why: 'YYYY-MM-DD only (Python 3.12 also takes 20250330 and ISO week dates)', pinnedBy: 'test/unit/core/daterange.test.ts' },
  { why: 'a zone-less ack timestamp is refused', pinnedBy: 'test/unit/core/gold-guard.test.ts' },
  { why: 'rate_24k is written as a money string', pinnedBy: 'test/integration/core/gold-guard.test.ts' },
];

let app: FastifyInstance;
let stub: FeedStub;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // the admin exists: this adds the chain heads and settings
  await t.db.execute(sql.raw(readFileSync('tools/ref/seed-gold.sql', 'utf8')));
  stub = await startFeedStub();
  app = await buildApp({
    config: testConfig({
      DATABASE_URL: t.url,
      TRUST_PROXY: 'true',
      COOKIE_SECURE: 'false',
      COOKIE_SAMESITE: 'lax',
      JWT_EXPIRES_MINUTES: '480',
      GOLD_API_KEY: 'reference-stub-key',
      GOLD_API_URL: stub.goldapiUrl,
      GOLDPRICE_URL: stub.goldpriceUrl,
      GOLD_REFRESH_MINUTES: '15',
      GOLD_ALERT_FAILURE_THRESHOLD: '3',
    }),
  });
  close = async () => {
    await app.close();
    await stub.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 04 contract', () => {
  it('every planned difference names a recorded step', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
  });

  it('every difference outside the recording is pinned by a test that exists', () => {
    for (const d of NOT_IN_THE_RECORDING) expect(existsSync(d.pinnedBy), d.why).toBe(true);
  });

  it('the recording holds what the plan expects of the reference', () => {
    expect(recorded('rate-as-cashier').body).toMatchObject({ rate_18k: '63.23', market_closed: true });
    expect(recorded('refresh').body).toEqual({ rate: '85.18', source: 'goldapi' });
    expect(recorded('rate-after-refresh').body).toMatchObject({ rate_18k: '63.88' });
    expect(recorded('rate-with-override').body).toMatchObject({ rate_18k: '63.89' });
    expect(recorded('history-year').body).toHaveLength(6);
  });

  it('Node matches the FastAPI recording for phase 04, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned, { beforeStep: (r) => r.feed && stub.mode(r.feed) });
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
