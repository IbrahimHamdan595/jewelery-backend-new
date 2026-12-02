import { describe, expect, it } from 'vitest';
import type { Db } from '../../../src/db/client.js';
import { authAuditLog } from '../../../src/db/schema.js';
import { verifyAuthAuditChain } from '../../../src/core/auth-audit.js';
import { entryHash, GENESIS } from '../../../src/core/canonical.js';

// Two rows claim the same predecessor: the report names the chain end the walk reached, not the row's own prev_hash.
describe('verifyAuthAuditChain, fork', () => {
  it('first_break.expected_prev_hash is the chain end, not the forked row prev_hash', async () => {
    const at = '2026-12-01T10:00:00.000Z';
    const fields = (id: string) => ({
      event_type: 'LOGOUT', occurred_at: at, user_id: null, claimed_email: id, client_ip: null, user_agent: null, detail: null,
    });
    const row = (id: string, prevHash: string) => ({
      id, eventType: 'LOGOUT', occurredAt: at, userId: null, claimedEmail: id, clientIp: null, userAgent: null, detail: null,
      retentionUntilAt: at, prevHash, entryHash: entryHash(fields(id), prevHash),
    });
    const a = row('a', GENESIS);
    const b = row('b', a.entryHash);
    const c = row('c', a.entryHash); // forks off a
    const rows = [a, b, c];
    const tx = {
      select: () => ({
        from: (t: unknown) => (t === authAuditLog ? { orderBy: () => Promise.resolve(rows) } : { where: () => Promise.resolve([{ id: 1, latestEntryHash: c.entryHash, rowCount: 3 }]) }),
      }),
    };
    const db = { transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } as unknown as Db;
    const report = await verifyAuthAuditChain(db);
    expect(report.status).toBe('broken');
    expect(report.first_break).toMatchObject({ id: 'c', actual_prev_hash: a.entryHash });
    expect(report.first_break?.expected_prev_hash).toBe(report.computed_latest_hash);
    expect(report.first_break?.expected_prev_hash).not.toBe(a.entryHash);
  });
});
