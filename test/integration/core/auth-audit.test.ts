import { eq, sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { appendAuthEvent, verifyAuthAuditChain, type AuthEvent } from '../../../src/core/auth-audit.js';
import { entryHash, formatTimestamp } from '../../../src/core/canonical.js';
import type { Db } from '../../../src/db/client.js';
import { authAuditChainHead, authAuditLog } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
beforeAll(async () => {
  t = await createTestDatabase();
  db = t.db;
  await seedDatabase(db, { email: 'a@example.test', password: 'correct-horse-1' });
});
afterAll(() => t.close());

const ev = (n: number): AuthEvent => ({
  eventType: 'LOGIN_FAILED',
  userId: null,
  claimedEmail: `p${n}@example.test`,
  clientIp: '203.0.113.1',
  userAgent: 'ua',
  detail: 'invalid credentials',
});
const append = (target: Db, e: AuthEvent) => target.transaction((tx) => appendAuthEvent(tx, e));
const rowOf = async (id: string) => (await db.select().from(authAuditLog).where(eq(authAuditLog.id, id)))[0]!;

/** A seeded database of its own, for tests that tamper or need an empty chain. */
async function own<T>(fn: (d: Db) => Promise<T>): Promise<T> {
  const o = await createTestDatabase();
  try {
    await seedDatabase(o.db, { email: 'own@example.test', password: 'correct-horse-1' });
    return await fn(o.db);
  } finally {
    await o.close();
  }
}
const tamper = (d: Db, statement: SQL) =>
  d.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL app.ledger_maintenance = 'on'`);
    await tx.execute(statement);
  });

describe('appendAuthEvent', () => {
  it("writes the row, hashes Python's seven chained fields in Node's format, and moves the head", async () => {
    const s = await append(db, ev(1));
    const row = await rowOf(s.id);
    expect(row).toMatchObject({
      eventType: 'LOGIN_FAILED',
      userId: null,
      claimedEmail: 'p1@example.test',
      clientIp: '203.0.113.1',
      userAgent: 'ua',
      detail: 'invalid credentials',
      prevHash: 'GENESIS',
      entryHash: s.entryHash,
    });
    expect(formatTimestamp(row.occurredAt)).toBe(s.occurredAt);
    const fields = {
      event_type: 'LOGIN_FAILED',
      occurred_at: s.occurredAt,
      user_id: null,
      claimed_email: 'p1@example.test',
      client_ip: '203.0.113.1',
      user_agent: 'ua',
      detail: 'invalid credentials',
    };
    expect(entryHash(fields, 'GENESIS')).toBe(s.entryHash);
    expect((await db.select().from(authAuditChainHead))[0]).toMatchObject({ latestEntryHash: s.entryHash, rowCount: 1 });
  });

  it('keeps the row 540 days and defaults detail to null', async () => {
    const s = await append(db, { ...ev(2), detail: undefined });
    const row = await rowOf(s.id);
    expect(row.detail).toBeNull();
    expect(Date.parse(formatTimestamp(row.retentionUntilAt)) - Date.parse(s.occurredAt)).toBe(540 * 86_400_000);
  });

  it('rows written in one transaction get increasing stamps, so newest-first is chain order', async () => {
    const [a, b] = await db.transaction(async (tx) => [await appendAuthEvent(tx, ev(3)), await appendAuthEvent(tx, ev(4))]);
    expect(b!.prevHash).toBe(a!.entryHash);
    expect(b!.occurredAt > a!.occurredAt).toBe(true);
  });

  it('20 concurrent appendAuthEvent calls all commit and verify intact', async () => {
    const before = (await db.select().from(authAuditChainHead))[0]!.rowCount;
    await Promise.all(Array.from({ length: 20 }, (_, i) => append(db, ev(100 + i))));
    expect(await verifyAuthAuditChain(db)).toMatchObject({ status: 'intact', total_rows: before + 20, head_row_count: before + 20, head_matches: true });
  });

  it('a database without the head row: append refuses, verify throws', async () => {
    const bare = await createTestDatabase();
    try {
      await expect(append(bare.db, ev(1))).rejects.toThrow('auth_audit_chain_head row missing; run the seed');
      await expect(verifyAuthAuditChain(bare.db)).rejects.toThrow('auth_audit_chain_head row missing; run the seed');
    } finally {
      await bare.close();
    }
  });
});

describe('verifyAuthAuditChain', () => {
  it('an empty chain is "empty" and matches its GENESIS head', async () => {
    expect(await own((d) => verifyAuthAuditChain(d))).toEqual({
      status: 'empty',
      total_rows: 0,
      first_break: null,
      head_row_count: 0,
      head_latest_hash: 'GENESIS',
      computed_latest_hash: 'GENESIS',
      head_matches: true,
    });
  });

  it('intact rows under a head that disagrees: still "intact", head_matches false', async () => {
    const r = await own(async (d) => {
      await append(d, ev(1));
      const s = await append(d, ev(2));
      await d.update(authAuditChainHead).set({ rowCount: 5 }).where(eq(authAuditChainHead.id, 1));
      return { last: s.entryHash, report: await verifyAuthAuditChain(d) };
    });
    expect(r.report).toEqual({
      status: 'intact',
      total_rows: 2,
      first_break: null,
      head_row_count: 5,
      head_latest_hash: r.last,
      computed_latest_hash: r.last,
      head_matches: false,
    });
  });

  it('a head whose latest hash is wrong, with the right count: head_matches is false', async () => {
    const r = await own(async (d) => {
      await append(d, ev(1));
      await d.update(authAuditChainHead).set({ latestEntryHash: 'f'.repeat(64) }).where(eq(authAuditChainHead.id, 1));
      return verifyAuthAuditChain(d);
    });
    expect(r).toMatchObject({ status: 'intact', total_rows: 1, head_row_count: 1, head_latest_hash: 'f'.repeat(64), head_matches: false });
  });

  it('a deleted middle row: broken at the row after the gap, which should have followed the last good hash', async () => {
    const r = await own(async (d) => {
      const s1 = await append(d, ev(1));
      const s2 = await append(d, ev(2));
      const s3 = await append(d, ev(3));
      await tamper(d, sql`DELETE FROM auth_audit_log WHERE id = ${s2.id}`);
      return { s1, s2, s3, report: await verifyAuthAuditChain(d) };
    });
    expect(r.report).toEqual({
      status: 'broken',
      total_rows: 2,
      first_break: {
        id: r.s3.id,
        expected_prev_hash: r.s1.entryHash,
        actual_prev_hash: r.s2.entryHash,
        expected_entry_hash: r.s3.entryHash,
        actual_entry_hash: r.s3.entryHash,
      },
      head_row_count: 3,
      head_latest_hash: r.s3.entryHash,
      computed_latest_hash: r.s1.entryHash,
      head_matches: false,
    });
  });

  it('a stamp moved by one microsecond is reported broken at that row', async () => {
    const r = await own(async (d) => {
      const s = await append(d, ev(1));
      await tamper(d, sql`UPDATE auth_audit_log SET occurred_at = occurred_at + interval '1 microsecond' WHERE id = ${s.id}`);
      return { s, report: await verifyAuthAuditChain(d) };
    });
    expect(r.report.status).toBe('broken');
    expect(r.report.first_break).toEqual({
      id: r.s.id,
      expected_prev_hash: 'GENESIS',
      actual_prev_hash: 'GENESIS',
      expected_entry_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      actual_entry_hash: r.s.entryHash,
    });
    expect(r.report.first_break?.expected_entry_hash).not.toBe(r.s.entryHash);
  });

  it('reads rows and head in one repeatable-read, read-only transaction', async () => {
    const spy = vi.spyOn(db, 'transaction');
    try {
      await verifyAuthAuditChain(db);
      expect(spy).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('chain stamps', () => {
  const headAt = (d: Db) => d.execute<{ u: string }>(sql`SELECT updated_at AS u FROM auth_audit_chain_head WHERE id = 1`).then((r) => r.rows[0]!.u);

  it('ignores the process clock: a fake clock an hour ahead still stamps from the database', async () => {
    await own(async (d) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + 3_600_000);
        const s = await append(d, ev(900));
        const { rows } = await d.execute<{ ms: number }>(sql`SELECT abs(extract(epoch FROM now() - ${s.occurredAt}::timestamptz)) * 1000 AS ms`);
        expect(Number(rows[0]!.ms)).toBeLessThan(5_000);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('a head stamped later by another instance: the next row is exactly one millisecond after it', async () => {
    await own(async (d) => {
      await tamper(d, sql`UPDATE auth_audit_chain_head SET updated_at = date_trunc('milliseconds', now()) + interval '1 hour' WHERE id = 1`);
      const before = formatTimestamp(await headAt(d));
      const s = await append(d, ev(901));
      expect(s.occurredAt).toBe(new Date(Date.parse(before) + 1).toISOString());
      const s2 = await append(d, ev(902));
      expect(s2.occurredAt).toBe(new Date(Date.parse(s.occurredAt) + 1).toISOString());
      expect(formatTimestamp(await headAt(d))).toBe(s2.occurredAt);
    });
  });
});
