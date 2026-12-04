import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(() => t.close());

it("beirutDate agrees with Postgres AT TIME ZONE 'Asia/Beirut' every 30 minutes from 2026-03-27 to 2026-03-31 and from 2026-10-23 to 2026-10-27", async () => {
  const { rows } = await t.db.execute<{ at: string; day: string }>(sql`
    SELECT g::text AS at, (g AT TIME ZONE 'Asia/Beirut')::date::text AS day
    FROM (
      SELECT generate_series('2026-03-27 00:00+00'::timestamptz, '2026-03-31 00:00+00', interval '30 minutes') AS g
      UNION ALL
      SELECT generate_series('2026-10-23 00:00+00'::timestamptz, '2026-10-27 00:00+00', interval '30 minutes')
    ) s ORDER BY g`);
  expect(rows.length).toBe(2 * (4 * 48 + 1));
  const wrong = rows.filter((r) => beirutDate(r.at) !== r.day);
  expect(wrong).toEqual([]);
  expect(new Set(rows.map((r) => r.day)).size).toBeGreaterThan(8);
});
