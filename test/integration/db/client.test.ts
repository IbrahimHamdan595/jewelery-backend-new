import { expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../helpers/db.js';
import { createDb } from '../../../src/db/client.js';

it('an idle pool error is logged, not thrown', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { pool } = createDb('postgres://localhost/none');
  try {
    expect(() => pool.emit('error', new Error('terminating connection'))).not.toThrow();
    expect(log).toHaveBeenCalledWith('idle database client error:', 'terminating connection');
  } finally {
    log.mockRestore();
    await pool.end();
  }
});

it('the pool gives up connecting after 5 seconds instead of waiting forever', async () => {
  const { pool } = createDb('postgres://localhost/none');
  try {
    expect((pool as unknown as { options: { connectionTimeoutMillis?: number } }).options.connectionTimeoutMillis).toBe(5000);
  } finally {
    await pool.end();
  }
});

it('raw pool queries get strings for numeric, timestamptz and date, and numbers for int4', async () => {
  const t = await createTestDatabase();
  const { pool } = createDb(t.url);
  try {
    const r = await pool.query<Record<string, unknown>>(
      `select 11::numeric(5,2) as n, now() as ts, current_date as d, 7::int4 as i, '[1]'::jsonb as j, array[1.10, 0.12345678901234567890123456789]::numeric[] as na`,
    );
    const row = r.rows[0]!;
    expect(row.n).toBe('11.00');
    expect(typeof row.ts).toBe('string');
    expect(typeof row.d).toBe('string');
    expect(row.i).toBe(7);
    expect(row.j).toEqual([1]);
    expect(row.na).toEqual(['1.10', '0.12345678901234567890123456789']);
  } finally {
    await pool.end();
    await t.close();
  }
});
