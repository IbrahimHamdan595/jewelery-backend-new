import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSettings, settingsOut } from '../../../src/core/settings.js';
import type { Db } from '../../../src/db/client.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await seedDatabase(db, { email: 'a@example.com', password: 'correct-horse-1' });
});
afterAll(() => t.close());

describe('settings read path', () => {
  it('getSettings returns the seed row', async () => {
    expect((await getSettings(db))?.id).toBe('singleton');
  });
  it('getSettings is undefined without the row', async () => {
    const empty = await createTestDatabase();
    try {
      expect(await getSettings(empty.db)).toBeUndefined();
    } finally {
      await empty.close();
    }
  });
  it('settingsOut gives the contract keys in order with column-scale strings', async () => {
    const out = settingsOut((await getSettings(db))!);
    expect(Object.keys(out)).toEqual([
      'id', 'store_name', 'store_name_ar', 'logo_url', 'address', 'phone', 'vat_number', 'default_margin_pct',
      'default_making_charge', 'markup_k18', 'markup_k21', 'markup_k24', 'vat_percent', 'lbp_exchange_rate',
      'receipt_footer', 'gold_refresh_minutes', 'default_buyback_margin_mode', 'default_buyback_margin_value',
      'buyback_rate_drift_pct_max', 'nisab_grams', 'max_discount_percent', 'accounting_auto_post_enabled', 'updated_at',
    ]);
    expect(out).toMatchObject({
      default_margin_pct: '15.00',
      nisab_grams: '85.000',
      default_buyback_margin_value: '2.0000',
      gold_refresh_minutes: 15,
    });
    expect(out.updated_at).toMatch(/Z$/);
  });
});
