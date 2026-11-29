import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { seedDatabase } from '../../../src/db/seed.js';
import { authAuditChainHead, glJournalChainHead, inventoryLedgerChainHead, settings, users } from '../../../src/db/schema.js';
import { createTestDatabase } from '../../helpers/db.js';

let t: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(() => t.close());

const admin = { email: ' Owner@Example.TEST ', password: 'correct horse' };

test('seeds settings defaults, three GENESIS heads and the admin', async () => {
  expect(await seedDatabase(t.db, admin)).toEqual({ adminCreated: true });
  const [s] = await t.db.select().from(settings);
  expect(s).toMatchObject({ id: 'singleton', storeName: 'Fawaz El Namel', address: '', phone: '' });
  expect(s?.vatPercent).toBe('11.00');
  expect(s?.lbpExchangeRate).toBe('89500.00');
  expect(s?.nisabGrams).toBe('85.000');
  expect(s?.defaultBuybackMarginMode).toBe('USD_PER_GRAM');
  expect(s?.accountingAutoPostEnabled).toBe(false);
  for (const table of [inventoryLedgerChainHead, authAuditChainHead, glJournalChainHead]) {
    const rows = await t.db.select().from(table);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 1, latestEntryHash: 'GENESIS', rowCount: 0 });
  }
  const [u] = await t.db.select().from(users);
  expect(u).toMatchObject({ email: 'owner@example.test', name: 'Store Owner', role: 'ADMIN', isActive: true, tokenVersion: 0 });
});

test('running the seed twice changes nothing', async () => {
  expect(await seedDatabase(t.db, admin)).toEqual({ adminCreated: false });
  const count = async (table: string): Promise<string> =>
    (await t.db.execute<{ n: string }>(sql.raw(`select count(*) n from ${table}`))).rows[0]!.n;
  expect(await count('users')).toBe('1');
  expect(await count('settings')).toBe('1');
  for (const h of ['inventory_ledger_chain_head', 'auth_audit_chain_head', 'gl_journal_chain_head']) {
    expect(await count(h)).toBe('1');
  }
});

test('never creates a cashier', async () => {
  const r = await t.db.execute<{ n: string }>(sql`select count(*) n from users where role='CASHIER'`);
  expect(r.rows[0]?.n).toBe('0');
});

test('concurrent seeds both succeed and create exactly one admin', async () => {
  const c = await createTestDatabase();
  try {
    const results = await Promise.all([seedDatabase(c.db, admin), seedDatabase(c.db, admin)]);
    expect(results.filter((r) => r.adminCreated)).toHaveLength(1);
    expect(await c.db.select().from(users)).toHaveLength(1);
  } finally {
    await c.close();
  }
});
