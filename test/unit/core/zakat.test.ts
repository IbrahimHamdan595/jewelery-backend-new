import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../../src/core/canonical.js';
import type { CurrentRate } from '../../../src/core/gold-rate.js';
import {
  breakdownJson, snapshotOut, snapshotValues, zakatHash, zakatHashFields, zakatHoldings, zakatSummary,
  type HoldingRow, type SnapshotValues, type ZakatHoldings,
} from '../../../src/core/zakat.js';

const row = (source: HoldingRow['source'], karat: HoldingRow['karat'], grams: string): HoldingRow => ({ source, karat, grams });
const bucket = (h: ZakatHoldings, karat: string) => h.by_karat.find((b) => b.karat === karat)!;
const ZERO = { products: '0.000', coins: '0.000', ounces: '0.000', lots: '0.000', used: '0.000' };

const rate = (over: Partial<CurrentRate> = {}): CurrentRate => ({
  source: 'override', rate24k: '2650.40', rate22k: '2430.42', rate21k: '2319.10', rate18k: '1987.80',
  fetchedAt: '2026-11-30 10:00:00.123+00', isStale: false, marketClosed: false, ...over,
});
/** Holdings whose grand total is `totalAu` (only total_au_grams is read by zakatSummary). */
const total = (totalAu: string): ZakatHoldings => ({ ...zakatHoldings([]), total_au_grams: totalAu });

describe('zakatHoldings (port of test_zakat_compute; the SQL multiplies and groups, see the core test)', () => {
  it('sums all four types and all four karats', () => {
    const h = zakatHoldings([
      row('products', 'K18', '5.000'), row('lots', 'K18', '50.000'), row('products', 'K21', '10.000'),
      row('coins', 'K22', '20.000'), row('ounces', 'K24', '31.104'),
    ]);
    expect(h).toEqual({
      by_karat: [
        { karat: 'K18', grams_by_source: { ...ZERO, products: '5.000', lots: '50.000' }, total_weight_grams: '55.000', au_grams: '41.250' },
        { karat: 'K21', grams_by_source: { ...ZERO, products: '10.000' }, total_weight_grams: '10.000', au_grams: '8.750' },
        { karat: 'K22', grams_by_source: { ...ZERO, coins: '20.000' }, total_weight_grams: '20.000', au_grams: '18.340' },
        // 31.104 × 0.999 = 31.072896
        { karat: 'K24', grams_by_source: { ...ZERO, ounces: '31.104' }, total_weight_grams: '31.104', au_grams: '31.073' },
      ],
      total_au_grams: '99.413', // 41.25 + 8.75 + 18.34 + 31.072896, rounded once
    });
  });

  it("empty inventory → '0.000' everywhere, four buckets", () => {
    const h = zakatHoldings([]);
    expect(h.total_au_grams).toBe('0.000');
    expect(h.by_karat).toEqual(
      ['K18', 'K21', 'K22', 'K24'].map((karat) => ({ karat, grams_by_source: ZERO, total_weight_grams: '0.000', au_grams: '0.000' })),
    );
  });

  it('two rows of one source and karat add up (the SQL groups, but a second row must not overwrite the first)', () => {
    const h = zakatHoldings([row('lots', 'K21', '12.000'), row('lots', 'K21', '8.000'), row('products', 'K21', '10.000')]);
    expect(bucket(h, 'K21')).toEqual({ karat: 'K21', grams_by_source: { ...ZERO, products: '10.000', lots: '20.000' }, total_weight_grams: '30.000', au_grams: '26.250' });
  });

  it('by_karat comes back in K18, K21, K22, K24 order, whatever the row order; grams_by_source in products, coins, ounces, lots, used order', () => {
    const h = zakatHoldings([row('lots', 'K24', '1.000'), row('ounces', 'K22', '1.000'), row('coins', 'K21', '1.000'), row('products', 'K18', '1.000')]);
    expect(h.by_karat.map((b) => b.karat)).toEqual(['K18', 'K21', 'K22', 'K24']);
    for (const b of h.by_karat) expect(Object.keys(b.grams_by_source)).toEqual(['products', 'coins', 'ounces', 'lots', 'used']);
    expect(Object.keys(h.by_karat[0]!)).toEqual(['karat', 'grams_by_source', 'total_weight_grams', 'au_grams']);
  });

  describe('half-up at each place, from unrounded sums (each tie has an even digit before the 5, so half-even would differ)', () => {
    it("a source sum of 0.0005 → '0.001'", () => {
      expect(bucket(zakatHoldings([row('coins', 'K21', '0.0005')]), 'K21').grams_by_source.coins).toBe('0.001');
    });

    it("au: a K18 product of 0.006 g → 0.0045 → '0.005'", () => {
      expect(bucket(zakatHoldings([row('products', 'K18', '0.006')]), 'K18').au_grams).toBe('0.005');
    });

    it("total_weight_grams rounds the unrounded sources: 0.0004 + 0.0004 → sources '0.000', total '0.001'", () => {
      const b = bucket(zakatHoldings([row('products', 'K24', '0.0004'), row('coins', 'K24', '0.0004')]), 'K24');
      expect(b.grams_by_source).toEqual({ ...ZERO, products: '0.000', coins: '0.000' });
      expect(b.total_weight_grams).toBe('0.001');
    });

    it("total_au_grams rounds the unrounded au: K18 0.00045 and K22 0.0004585 each print '0.000', the total '0.001'", () => {
      const h = zakatHoldings([row('products', 'K18', '0.0006'), row('products', 'K22', '0.0005')]);
      expect([bucket(h, 'K18').au_grams, bucket(h, 'K22').au_grams]).toEqual(['0.000', '0.000']);
      expect(h.total_au_grams).toBe('0.001');
    });

    it("zakat_au_grams: 0.020 × 0.025 = 0.0005 → '0.001'", () => {
      expect(zakatSummary(total('0.020'), rate(), '85.000').zakat_au_grams).toBe('0.001');
    });

    it("total_au_value_usd: 0.001 g × 105.00 = 0.105 → '0.11'", () => {
      expect(zakatSummary(total('0.001'), rate({ rate24k: '105.00' }), '85.000').total_au_value_usd).toBe('0.11');
    });

    it("zakat_value_usd from the rounded zakat grams: 0.040 g → zakat 0.001 g × 105.00 = 0.105 → '0.11'", () => {
      const s = zakatSummary(total('0.040'), rate({ rate24k: '105.00' }), '85.000');
      expect([s.total_au_value_usd, s.zakat_au_grams, s.zakat_value_usd]).toEqual(['4.20', '0.001', '0.11']);
    });
  });
});

describe('zakatSummary', () => {
  it('ZakatSummaryOut keys in order, with the rounded figures (Python: value and zakat from the rounded total)', () => {
    const h = zakatHoldings([row('lots', 'K18', '50.000'), row('products', 'K21', '20.000'), row('coins', 'K22', '20.000'), row('ounces', 'K24', '62.208')]);
    const s = zakatSummary(h, rate({ isStale: true, source: 'live' }), '85.000');
    expect(s).toEqual({
      holdings: h,
      gold_rate_24k: '2650.40',
      gold_rate_source: 'live',
      gold_rate_is_stale: true,
      gold_rate_fetched_at: '2026-11-30T10:00:00.123000Z',
      nisab_grams: '85.000',
      meets_nisab: true,
      total_au_value_usd: '359092.09', // 135.486 × 2650.40 = 359092.0944
      zakat_au_grams: '3.387', // 135.486 × 0.025 = 3.38715
      zakat_value_usd: '8976.90', // 3.387 × 2650.40 = 8976.9048
    });
    expect(Object.keys(s)).toEqual([
      'holdings', 'gold_rate_24k', 'gold_rate_source', 'gold_rate_is_stale', 'gold_rate_fetched_at', 'nisab_grams', 'meets_nisab',
      'total_au_value_usd', 'zakat_au_grams', 'zakat_value_usd',
    ]);
  });

  it('meets_nisab: equal to the nisab → true; one milligram under → false', () => {
    expect(zakatSummary(total('85.000'), rate(), '85.000').meets_nisab).toBe(true);
    expect(zakatSummary(total('84.999'), rate(), '85.000').meets_nisab).toBe(false);
  });

  it("gold_rate_24k prints '2650.40', not '2650.4' (I7), whatever text the rate arrives as", () => {
    for (const [given, printed] of [['2650.40', '2650.40'], ['2650.4', '2650.40'], ['100', '100.00']]) {
      expect(zakatSummary(total('0.000'), rate({ rate24k: given }), '85.000').gold_rate_24k, given).toBe(printed);
    }
    expect(zakatSummary(total('0.000'), rate(), '85').nisab_grams).toBe('85.000');
  });
});

// R4: the format every stored snapshot depends on, written by hand (keys sorted at every level, no whitespace, no __prev).
// The digest was taken outside the code: printf %s '<CANONICAL>' | shasum -a 256
const VECTOR: SnapshotValues = {
  assessmentDate: '2026-11-30',
  goldRate24KUsdPerGram: '2650.40',
  goldRateSource: 'override',
  nisabGramsUsed: '85.000',
  totalAuGrams: '135.486',
  totalAuValueUsd: '359092.09',
  zakatAuGrams: '3.387',
  zakatValueUsd: '8976.90',
  meetsNisab: true,
  breakdownByKarat: {
    K18: { products: '0.000', coins: '0.000', ounces: '0.000', lots: '50.000', total_weight_grams: '50.000', au_grams: '37.500' },
    K21: { products: '20.000', coins: '0.000', ounces: '0.000', lots: '0.000', total_weight_grams: '20.000', au_grams: '17.500' },
    K22: { products: '0.000', coins: '20.000', ounces: '0.000', lots: '0.000', total_weight_grams: '20.000', au_grams: '18.340' },
    K24: { products: '0.000', coins: '0.000', ounces: '62.208', lots: '0.000', total_weight_grams: '62.208', au_grams: '62.146' },
  },
};
const CANONICAL =
  '{"assessment_date":"2026-11-30","breakdown_by_karat":{' +
  '"K18":{"au_grams":"37.500","coins":"0.000","lots":"50.000","ounces":"0.000","products":"0.000","total_weight_grams":"50.000"},' +
  '"K21":{"au_grams":"17.500","coins":"0.000","lots":"0.000","ounces":"0.000","products":"20.000","total_weight_grams":"20.000"},' +
  '"K22":{"au_grams":"18.340","coins":"20.000","lots":"0.000","ounces":"0.000","products":"0.000","total_weight_grams":"20.000"},' +
  '"K24":{"au_grams":"62.146","coins":"0.000","lots":"0.000","ounces":"62.208","products":"0.000","total_weight_grams":"62.208"}},' +
  '"gold_rate_24k_usd_per_gram":"2650.40","gold_rate_source":"override","meets_nisab":true,"nisab_grams_used":"85.000",' +
  '"total_au_grams":"135.486","total_au_value_usd":"359092.09","zakat_au_grams":"3.387","zakat_value_usd":"8976.90"}';
const SHA = 'acce0cac1c8ec0f2471365031db659a6bec727106b334718de38db2801c85b4f';

const PYTHON_INTEGRITY_FIELDS = [
  'assessment_date', 'gold_rate_24k_usd_per_gram', 'gold_rate_source', 'nisab_grams_used', 'total_au_grams',
  'total_au_value_usd', 'zakat_au_grams', 'zakat_value_usd', 'meets_nisab', 'breakdown_by_karat',
];

const clone = (): SnapshotValues => structuredClone(VECTOR);

describe('the snapshot fingerprint (I7, design §7)', () => {
  it('the frozen vector: the canonical text and its sha256, both written outside the code (R4)', () => {
    expect(canonicalJson(zakatHashFields(VECTOR))).toBe(CANONICAL);
    expect(zakatHash(VECTOR)).toBe(SHA);
    expect(Object.keys(zakatHashFields(VECTOR)).sort()).toEqual([...PYTHON_INTEGRITY_FIELDS].sort());
  });

  it('snapshotValues and breakdownJson build that same vector from the summary (the one object insert and hash share)', () => {
    const h = zakatHoldings([row('lots', 'K18', '50.000'), row('products', 'K21', '20.000'), row('coins', 'K22', '20.000'), row('ounces', 'K24', '62.208')]);
    const v = snapshotValues('2026-11-30', zakatSummary(h, rate(), '85.000'));
    // R22(a): new snapshots carry the fifth key; VECTOR stays the old 4-key shape (frozen above, still verifies)
    const withUsed = clone();
    for (const k of Object.keys(withUsed.breakdownByKarat as object)) {
      const e = (withUsed.breakdownByKarat as Record<string, Record<string, string>>)[k]!;
      (withUsed.breakdownByKarat as Record<string, unknown>)[k] = { products: e.products, coins: e.coins, ounces: e.ounces, lots: e.lots, used: '0.000', total_weight_grams: e.total_weight_grams, au_grams: e.au_grams };
    }
    expect(v).toEqual(withUsed);
    expect(Object.keys(breakdownJson(h).K18)).toEqual(['products', 'coins', 'ounces', 'lots', 'used', 'total_weight_grams', 'au_grams']);
    expect(zakatHash(v)).not.toBe(SHA);
  });

  it('hash is deterministic', () => {
    expect(zakatHash(clone())).toBe(zakatHash(clone()));
    expect(zakatHash(clone())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hash changes when any of the ten fields changes', () => {
    const edits: Array<(v: SnapshotValues) => void> = [
      (v) => (v.assessmentDate = '2026-12-01'),
      (v) => (v.goldRate24KUsdPerGram = '2650.41'),
      (v) => (v.goldRateSource = 'live'),
      (v) => (v.nisabGramsUsed = '85.001'),
      (v) => (v.totalAuGrams = '135.487'),
      (v) => (v.totalAuValueUsd = '359092.10'),
      (v) => (v.zakatAuGrams = '3.388'),
      (v) => (v.zakatValueUsd = '8976.91'),
      (v) => (v.meetsNisab = false),
      (v) => ((v.breakdownByKarat as Record<string, Record<string, string>>).K18!.products = '0.001'),
    ];
    expect(edits).toHaveLength(PYTHON_INTEGRITY_FIELDS.length);
    for (const [i, edit] of edits.entries()) {
      const v = clone();
      edit(v);
      expect(zakatHash(v), PYTHON_INTEGRITY_FIELDS[i]).not.toBe(SHA);
    }
  });

  it("a decimal's printed scale is part of the fingerprint: '2650.4' is not '2650.40' (the I7 bug)", () => {
    expect(zakatHash({ ...clone(), goldRate24KUsdPerGram: '2650.4' })).not.toBe(SHA);
  });

  it('hash ignores key order, at every level of the breakdown', () => {
    const v = clone();
    const b = v.breakdownByKarat as Record<string, Record<string, string>>;
    v.breakdownByKarat = Object.fromEntries(Object.entries(b).reverse().map(([k, x]) => [k, Object.fromEntries(Object.entries(x).reverse())]));
    expect(Object.keys(v.breakdownByKarat as object)[0]).toBe('K24');
    expect(zakatHash(v)).toBe(SHA);
  });
});

describe('snapshotOut', () => {
  const stored = (over: Partial<Parameters<typeof snapshotOut>[0]> = {}): Parameters<typeof snapshotOut>[0] => ({
    id: 'zs1', takenAt: '2026-11-30 10:00:00.5+00', takenByUserId: 'u1', notes: null, integrityHash: SHA, createdAt: '2026-11-30 10:00:00.5+00',
    ...clone(), ...over,
  });

  it('ZakatSnapshotOut keys in order; integrity_ok true for the row as stored', () => {
    const out = snapshotOut(stored());
    expect(Object.keys(out)).toEqual([
      'id', 'taken_at', 'assessment_date', 'taken_by_user_id', 'notes', 'gold_rate_24k_usd_per_gram', 'gold_rate_source', 'nisab_grams_used',
      'total_au_grams', 'total_au_value_usd', 'zakat_au_grams', 'zakat_value_usd', 'meets_nisab', 'breakdown_by_karat', 'integrity_hash', 'integrity_ok',
    ]);
    expect(out).toMatchObject({ taken_at: '2026-11-30T10:00:00.500000Z', gold_rate_24k_usd_per_gram: '2650.40', integrity_ok: true });
  });

  it('R3: a tampered breakdown holding a float, or nested past the stack, reads integrity_ok false instead of throwing', () => {
    const float = stored({ breakdownByKarat: { K18: { products: 1.5 } } });
    expect(() => zakatHash(float)).toThrow(TypeError);
    expect(snapshotOut(float).integrity_ok).toBe(false);
    let deep: unknown = 'x';
    for (let i = 0; i < 100_000; i++) deep = [deep];
    const nested = stored({ breakdownByKarat: deep });
    expect(() => zakatHash(nested)).toThrow(RangeError);
    expect(snapshotOut(nested).integrity_ok).toBe(false);
    expect(snapshotOut(stored({ breakdownByKarat: { K18: { products: 2 } } })).integrity_ok).toBe(false); // an integer prints; it just differs
  });

  it('any other error while hashing is a bug and surfaces, not integrity_ok false', () => {
    const bug = stored({ breakdownByKarat: { get K18(): never { throw new Error('boom'); } } });
    expect(() => snapshotOut(bug)).toThrow('boom');
  });
});
