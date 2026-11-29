import { expect, it, vi } from 'vitest';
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
