import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { epochMicros } from '../../../src/core/datetime-out.js';
import { historyBetween, historyDailyCloses, historySince, insertRate, lastLiveRate, readRateRow } from '../../../src/core/gold-rate.js';
import { Dec } from '../../../src/core/money.js';
import type { Db, DbOrTx } from '../../../src/db/client.js';
import { goldRateHistory, goldRateOverrides } from '../../../src/db/schema.js';
import { harness, seedRate, type Harness } from '../../helpers/app.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
});
afterAll(() => t.close());
beforeEach(async () => {
  await db.delete(goldRateHistory);
  await db.delete(goldRateOverrides);
});

let n = 0;
const addOverride = (rate24K: string, isActive: boolean, setAt?: string) =>
  db.insert(goldRateOverrides).values({ id: `ov${++n}`, rate24K, setBy: 'admin', isActive, ...(setAt ? { setAt } : {}) });

describe('readRateRow', () => {
  it('empty → null; latest live row; an active override beats a newer live row; an inactive override is ignored', async () => {
    expect(await readRateRow(db)).toBeNull();

    await seedRate(db, { rate24k: '80.00', ageMinutes: 30 });
    await seedRate(db, { rate24k: '85.18', ageMinutes: 5 });
    expect(await readRateRow(db)).toMatchObject({ source: 'live', rate24k: '85.18', rate22k: '78.11', rate21k: '74.53', rate18k: '63.88' });

    await addOverride('99.00', false);
    expect((await readRateRow(db))?.source).toBe('live');

    await addOverride('90.00', true, '2020-01-01 00:00:00+00'); // older than every live row, still wins
    expect(await readRateRow(db)).toEqual({
      source: 'override', rate24k: '90.00', rate22k: null, rate21k: null, rate18k: null, fetchedAt: expect.stringMatching(/^2020-01-01 /),
    });
  });
});

describe('insertRate', () => {
  it('stores the 2-place karats, per_karat_backfilled false, a database-stamped fetched_at', async () => {
    const out = await insertRate(db, new Dec('84.3149'), 'goldapi');
    expect(out.rate24k).toBe('84.31');
    const [row] = await db.select().from(goldRateHistory);
    expect(row).toMatchObject({ id: out.id, rate24K: '84.31', rate22K: '77.32', rate21K: '73.78', rate18K: '63.24', perKaratBackfilled: false, source: 'goldapi' });
    const { rows } = await db.execute<{ d: number }>(sql`SELECT abs(extract(epoch FROM now() - fetched_at))::float AS d FROM gold_rate_history`);
    expect(rows[0]?.d).toBeLessThan(30);
  });
});

describe('history queries', () => {
  it('historySince(24) keeps a 23 h old row, drops a 25 h old one, oldest first', async () => {
    await seedRate(db, { rate24k: '1.00', ageMinutes: 25 * 60 });
    await seedRate(db, { rate24k: '2.00', ageMinutes: 1 });
    await seedRate(db, { rate24k: '3.00', ageMinutes: 23 * 60 });
    expect((await historySince(db, 24)).map((r) => r.rate24k)).toEqual(['3.00', '2.00']);
  });

  it('historyBetween is half-open', async () => {
    const start = '2025-03-15T10:00:00.000Z';
    const end = '2025-03-15T12:00:00.000Z';
    await seedRate(db, { rate24k: '1.00', fetchedAt: start });
    await seedRate(db, { rate24k: '2.00', fetchedAt: '2025-03-15T11:59:59.999999Z' });
    await seedRate(db, { rate24k: '3.00', fetchedAt: end });
    await seedRate(db, { rate24k: '4.00', fetchedAt: '2025-03-15T09:59:59.999999Z' });
    expect((await historyBetween(db, { start, end })).map((r) => r.rate24k)).toEqual(['1.00', '2.00']);
  });

  it("historyDailyCloses keeps each Beirut day's last row", async () => {
    await seedRate(db, { rate24k: '1.00', fetchedAt: '2025-03-15T06:00:00Z' });
    await seedRate(db, { rate24k: '2.00', fetchedAt: '2025-03-15T18:00:00Z' }); // the later one on 03-15
    await seedRate(db, { rate24k: '3.00', fetchedAt: '2024-12-31T22:30:00Z' }); // 00:30 on 2025-01-01 in Beirut
    await seedRate(db, { rate24k: '4.00', fetchedAt: '2024-12-31T21:59:00Z' }); // still 2024: out of the range
    await seedRate(db, { rate24k: '5.00', fetchedAt: '2025-07-01T20:30:00Z' }); // summer (+03): 23:30 on 07-01
    await seedRate(db, { rate24k: '6.00', fetchedAt: '2025-07-01T21:30:00Z' }); // 00:30 on 07-02, its own day
    const rows = await historyDailyCloses(db, { start: '2024-12-31T22:00:00.000Z', end: '2025-12-31T22:00:00.000Z' });
    expect(rows.map((r) => r.rate24k)).toEqual(['3.00', '2.00', '5.00', '6.00']);
    expect(epochMicros(rows[0]?.fetchedAt ?? '')).toBe(Date.UTC(2024, 11, 31, 22, 30) * 1000);
  });
});

describe('the hot queries use the indexes', () => {
  // runs the function's own statement under EXPLAIN: the fake db prefixes it and hands back the plan rows
  async function planOf(run: (d: DbOrTx) => Promise<unknown>): Promise<string> {
    let plan = '';
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const fake = {
        execute: async (q: ReturnType<typeof sql>) => {
          const res = await tx.execute(sql`EXPLAIN (FORMAT JSON) ${q}`);
          plan = JSON.stringify(res.rows);
          return res;
        },
      } as unknown as DbOrTx;
      await run(fake);
    });
    return plan;
  }
  const range = { start: '2025-01-01T00:00:00Z', end: '2025-02-01T00:00:00Z' };

  it('readRateRow reads the override and the history through their indexes', async () => {
    const plan = await planOf(readRateRow);
    expect(plan).toContain('uq_gold_rate_overrides_one_active');
    expect(plan).toContain('ix_gold_history_fetched_at');
  });
  it('historyBetween and historyDailyCloses use ix_gold_history_fetched_at', async () => {
    expect(await planOf((d) => historyBetween(d, range))).toContain('ix_gold_history_fetched_at');
    expect(await planOf((d) => historyDailyCloses(d, range))).toContain('ix_gold_history_fetched_at');
  });
});

describe('one active override', () => {
  it('a second active override is refused by the database (23505); inactive rows are unlimited', async () => {
    await addOverride('90.00', true);
    await addOverride('91.00', false);
    await addOverride('92.00', false);
    const err = await addOverride('93.00', true).then(
      () => null,
      (e: { code?: string; cause?: { code?: string } }) => e,
    );
    expect(err?.cause?.code ?? err?.code).toBe('23505');
  });
});

describe('migration 0005', () => {
  it('deactivates all but the newest active override before the unique index builds', async () => {
    const file = readFileSync(new URL('../../../drizzle/0005_gold_override_one_active.sql', import.meta.url), 'utf8');
    const statements = file.split('--> statement-breakpoint').map((x) => x.trim());
    const update = statements.findIndex((x) => /UPDATE gold_rate_overrides/.test(x));
    const create = statements.findIndex((x) => /^CREATE UNIQUE INDEX/.test(x));
    expect(update).toBeGreaterThanOrEqual(0);
    expect(update).toBeLessThan(create);

    class Rollback extends Error {}
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`DROP INDEX uq_gold_rate_overrides_one_active`);
        for (const [id, at] of [['m1', '2026-01-01'], ['m2', '2026-02-01'], ['m3', '2026-03-01']] as const) {
          await tx.insert(goldRateOverrides).values({ id, rate24K: '90.00', setBy: 'admin', isActive: true, setAt: at });
        }
        for (const st of statements.slice(update, create + 1)) await tx.execute(sql.raw(st.replace(/^--.*\n/gm, '')));
        const rows = await tx.select().from(goldRateOverrides).orderBy(goldRateOverrides.id);
        expect(rows.map((r) => [r.id, r.isActive, r.clearedAt !== null])).toEqual([['m1', false, true], ['m2', false, true], ['m3', true, false]]);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
  });
});

describe('the app cache', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  it('goldRates reads null, then sees a seeded row after invalidate()', async () => {
    expect(await h.app.goldRates.get()).toBeNull();
    await seedRate(h.db, { rate24k: '85.18' });
    h.app.goldRates.invalidate();
    expect(await h.app.goldRates.get()).toMatchObject({ source: 'live', rate24k: '85.18' });
  });
});

describe('lastLiveRate', () => {
  const add = (rate24K: string, source: string, ageMinutes: number) =>
    db.insert(goldRateHistory).values({ id: `ll${++n}`, rate24K, source, fetchedAt: sql`now() - ${ageMinutes}::float8 * interval '1 minute'` });

  it('ignores seed/manual sources and rows older than 24 h; the newest live wins', async () => {
    expect(await lastLiveRate(db)).toBeNull();

    await add('70.00', 'goldapi', 25 * 60); // too old
    await add('90.00', 'seed', 1);
    await add('91.00', 'manual', 1);
    expect(await lastLiveRate(db)).toBeNull();

    await add('80.00', 'lbma', 120);
    expect((await lastLiveRate(db))?.toFixed(2)).toBe('80.00');
    await add('85.18', 'goldapi', 10);
    await add('99.00', 'goldapi', 23 * 60); // older live row loses
    expect((await lastLiveRate(db))?.toFixed(2)).toBe('85.18');
  });
});
