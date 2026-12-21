import { asc, count, eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BANK_ACCOUNT_CODE_LOCK_KEY, cashPosition } from '../../../src/core/bank.js';
import { bankAccounts, glAccounts, inventoryLedger } from '../../../src/db/schema.js';
import { GOLD_OVERRIDE_LOCK_KEY } from '../../../src/routes/gold-price/routes.js';
import { adminCookie, roleCookie, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { accountingHarness, adminId, countQueries, issues, openPeriodRow, postManual, systemAccountId } from '../../helpers/gl.js';

const BASE = '/api/accounting/bank';
type Method = 'GET' | 'POST';
const send = (h: Harness, cookie: string | null, method: Method, url: string, payload?: unknown) =>
  h.app.inject({ method, url: BASE + url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });

const rowsOf = (h: Harness) => h.db.select().from(bankAccounts).orderBy(asc(bankAccounts.name));
const glByCode = async (h: Harness, code: string) => (await h.db.select().from(glAccounts).where(eq(glAccounts.code, code)))[0];
const events = (h: Harness) => h.db.select().from(inventoryLedger).where(eq(inventoryLedger.eventType, 'GL_ACCOUNT_CREATED'));
const nGl = async (h: Harness) => (await h.db.select({ n: count() }).from(glAccounts))[0]?.n;

/** A client that holds a transaction open until `end`. */
async function holder(url: string, setup: (c: pg.Client) => Promise<unknown>) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('BEGIN');
  await setup(c);
  return { commit: async () => { await c.query('COMMIT'); await c.end(); }, rollback: async () => { await c.query('ROLLBACK'); await c.end(); } };
}

describe('access', () => {
  let h: Harness;
  let admin: string;
  let accountant: string;
  beforeAll(async () => {
    h = await accountingHarness();
    admin = await adminCookie(h.app);
    accountant = await roleCookie(h.app, h.db, 'ACCOUNTANT');
  }, 30_000);
  afterAll(() => h.close());

  const ROUTES: Array<[Method, string]> = [['POST', '/adopt-seeded'], ['GET', '/accounts'], ['POST', '/accounts'], ['GET', '/cash-position']];

  it('no session → 401 "Not authenticated"', async () => {
    for (const [m, url] of ROUTES) {
      const res = await send(h, null, m, url, m === 'POST' ? {} : undefined);
      expect(res.statusCode, `${m} ${url}`).toBe(401);
      expect(res.json()).toEqual({ detail: 'Not authenticated' });
    }
  });

  it('a cashier → 403 "Accounting access required"', async () => {
    const cashier = await roleCookie(h.app, h.db, 'CASHIER');
    for (const [m, url] of ROUTES) {
      const res = await send(h, cashier, m, url, m === 'POST' ? {} : undefined);
      expect(res.statusCode, `${m} ${url}`).toBe(403);
      expect(res.json()).toEqual({ detail: 'Accounting access required' });
    }
  });

  it('an accountant and an admin → 200', async () => {
    for (const who of [accountant, admin]) {
      for (const [m, url] of ROUTES) {
        // the create gets a real body: 200 on its own merits, not only "past the access check"
        const res = await send(h, who, m, url, url === '/accounts' && m === 'POST' ? { name: `Acc ${who === admin}`, account_type: 'CASH' } : undefined);
        expect(res.statusCode, `${m} ${url}`).toBe(200);
      }
    }
  });

  it('a NUL in name → 422', async () => {
    const before = await nGl(h);
    expect((await send(h, accountant, 'POST', '/accounts', { name: 'a\0b', account_type: 'CASH' })).statusCode).toBe(422);
    expect(await nGl(h)).toBe(before);
  });

  it('a trailing slash → 404 on every route', async () => {
    // R6: the statement routes too (the import in its own multipart scope)
    const statements: Array<[Method, string]> = [['POST', '/accounts/x/statement-import'], ['GET', '/accounts/x/statement-lines']];
    for (const [m, url] of [...ROUTES, ...statements]) {
      expect((await send(h, admin, m, `${url}/`, m === 'POST' ? {} : undefined)).statusCode, `${m} ${url}/`).toBe(404);
    }
  });

  it('the bank code key differs from the gold override key', () => {
    expect(BANK_ACCOUNT_CODE_LOCK_KEY).not.toBe(GOLD_OVERRIDE_LOCK_KEY);
  });
});

describe('adopt', () => {
  let h: Harness;
  let cookie: string;
  beforeAll(async () => {
    h = await accountingHarness();
    cookie = await adminCookie(h.app);
  }, 30_000);
  afterAll(() => h.close());

  it('adopt wraps the five seeded keys: created 5, then 0; currencies {USD, LBP}; CASH_PETTY → PETTY_CASH and CREDIT_CARD_CLEARING → BANK', async () => {
    expect(await rowsOf(h)).toHaveLength(0);
    const first = await send(h, cookie, 'POST', '/adopt-seeded');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ created: 5 });
    expect((await send(h, cookie, 'POST', '/adopt-seeded')).json()).toEqual({ created: 0 });
    const rows = await rowsOf(h);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r.currency))).toEqual(new Set(['USD', 'LBP']));
    const byKey = async (key: string) => {
      const [g] = await h.db.select({ id: glAccounts.id }).from(glAccounts).where(eq(glAccounts.systemKey, key));
      return rows.find((r) => r.glAccountId === g?.id);
    };
    expect(await byKey('CASH_PETTY')).toMatchObject({ accountType: 'PETTY_CASH', currency: 'USD', name: 'Petty Cash' });
    expect(await byKey('CREDIT_CARD_CLEARING')).toMatchObject({ accountType: 'BANK', currency: 'USD' });
    expect(await byKey('CASH_LBP')).toMatchObject({ accountType: 'CASH', currency: 'LBP' });
    expect(await byKey('CASH')).toMatchObject({ accountType: 'CASH', currency: 'USD' });
    expect(await byKey('BANK')).toMatchObject({ accountType: 'BANK', currency: 'USD' });
    expect(rows.every((r) => r.isActive && r.lastReconciledAt === null)).toBe(true);
  });
});

describe('adopt race', () => {
  let h: Harness;
  let cookie: string;
  beforeAll(async () => {
    h = await accountingHarness();
    cookie = await adminCookie(h.app);
  }, 30_000);
  afterAll(() => h.close());

  it('two adopts at once, both held on the CASH row → 5 rows, created 5 and 0, no 23505', async () => {
    const cashGl = await systemAccountId(h.db, 'CASH');
    const hold = await holder(h.url, (c) =>
      c.query(`INSERT INTO bank_accounts (id, name, gl_account_id, account_type, currency, is_active) VALUES ('held', 'Held', $1, 'CASH', 'USD', true)`, [cashGl]),
    );
    let pending: ReturnType<typeof send>[];
    try {
      pending = [send(h, cookie, 'POST', '/adopt-seeded'), send(h, cookie, 'POST', '/adopt-seeded')];
      await waitForLockWaiters(h.url, 2, 'bank_accounts');
    } finally {
      await hold.rollback();
    }
    const replies = await Promise.all(pending);
    expect(replies.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(replies.map((r) => (r.json() as { created: number }).created).sort()).toEqual([0, 5]);
    expect(await rowsOf(h)).toHaveLength(5);
  });
});

describe('create', () => {
  let h: Harness;
  let cookie: string;
  beforeAll(async () => {
    h = await accountingHarness();
    cookie = await adminCookie(h.app);
  }, 30_000);
  afterAll(() => h.close());
  const create = (payload: unknown) => send(h, cookie, 'POST', '/accounts', payload);

  it("create Vault CASH USD → 200 with Python's keys in order; GL account 530003 ASSET MONEY DEBIT USD with no system key; one GL_ACCOUNT_CREATED {name: 'Vault', gl_code: '530003', type: 'CASH'}", async () => {
    const res = await create({ name: 'Vault', account_type: 'CASH' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['id', 'name', 'gl_account_id', 'account_type', 'currency', 'bank_name', 'account_number', 'last_reconciled_at', 'is_active']);
    expect(body).toMatchObject({ name: 'Vault', account_type: 'CASH', currency: 'USD', bank_name: null, account_number: null, last_reconciled_at: null, is_active: true });
    const gl = await glByCode(h, '530003');
    expect(gl).toMatchObject({ id: body.gl_account_id, name: 'Vault', type: 'ASSET', denomination: 'MONEY', normalBalance: 'DEBIT', currency: 'USD', systemKey: null, isActive: true });
    const ev = await events(h);
    const mine = ev.filter((e) => e.refType === 'bank_account');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ refId: body.id, actorUserId: await adminId(h.db), payload: { name: 'Vault', gl_code: '530003', type: 'CASH' } });
  });

  it('a BANK account takes 512202 after the seeded 512201; PETTY_CASH shares 530000-530999', async () => {
    const bank = await create({ name: 'BLOM', account_type: 'BANK', currency: 'LBP', bank_name: 'Blom', account_number: '123' });
    expect(bank.json()).toMatchObject({ account_type: 'BANK', currency: 'LBP', bank_name: 'Blom', account_number: '123' });
    expect((await glByCode(h, '512202'))?.id).toBe((bank.json() as { gl_account_id: string }).gl_account_id);
    expect((await glByCode(h, '512202'))?.currency).toBe('LBP');
    const petty = await create({ name: 'Drawer', account_type: 'PETTY_CASH' });
    // Vault took 530003 in the test above
    expect((await glByCode(h, '530004'))?.id).toBe((petty.json() as { gl_account_id: string }).gl_account_id);
  });

  it("currency 'EUR' → 422 \"Invalid currency 'EUR'\"; account_type 'SAFE' → 422 \"Invalid account_type 'SAFE'\"; both write nothing", async () => {
    const before = [await nGl(h), (await rowsOf(h)).length, (await events(h)).length];
    const eur = await create({ name: 'Euro', account_type: 'CASH', currency: 'EUR' });
    expect(eur.statusCode).toBe(422);
    expect(eur.json()).toEqual({ detail: "Invalid currency 'EUR'" });
    const safe = await create({ name: 'Safe', account_type: 'SAFE' });
    expect(safe.statusCode).toBe(422);
    expect(safe.json()).toEqual({ detail: "Invalid account_type 'SAFE'" });
    // the type is checked first when both are wrong
    expect((await create({ name: 'Both', account_type: 'SAFE', currency: 'EUR' })).json()).toEqual({ detail: "Invalid account_type 'SAFE'" });
    expect([await nGl(h), (await rowsOf(h)).length, (await events(h)).length]).toEqual(before);
  });

  it("a missing name or account_type → Pydantic's 'missing' at the body", async () => {
    const res = await create({});
    expect(res.statusCode).toBe(422);
    expect(issues(res).map((i) => [i.type, i.loc])).toEqual([['missing', ['body', 'name']], ['missing', ['body', 'account_type']]]);
  });

  it("a full BANK band → 422 'No free BANK code in 512200-512999', nothing written", async () => {
    await h.db.execute(sql`
      INSERT INTO gl_accounts (id, code, name, type, denomination, normal_balance, is_active)
      SELECT 'fill' || n, n::text, 'Fill ' || n, 'ASSET', 'MONEY', 'DEBIT', true FROM generate_series(512202, 512999) n WHERE NOT EXISTS (SELECT 1 FROM gl_accounts WHERE code = n::text)`);
    const before = [await nGl(h), (await rowsOf(h)).length, (await events(h)).length];
    const res = await create({ name: 'Late', account_type: 'BANK' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ detail: 'No free BANK code in 512200-512999' });
    expect([await nGl(h), (await rowsOf(h)).length, (await events(h)).length]).toEqual(before);
  });
});

describe('manual code', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await accountingHarness();
  }, 30_000);
  afterAll(() => h.close());

  it('a code taken by a manual account is skipped: 530003 manual → Vault gets 530004', async () => {
    const cookie = await adminCookie(h.app);
    const manual = await h.app.inject({
      method: 'POST', url: '/api/accounting/accounts', headers: { cookie },
      payload: { code: '530003', name: 'Manual', type: 'ASSET', denomination: 'MONEY', normal_balance: 'DEBIT', currency: 'USD' },
    });
    expect(manual.statusCode).toBe(200);
    const res = await send(h, cookie, 'POST', '/accounts', { name: 'Vault', account_type: 'CASH' });
    expect(res.statusCode).toBe(200);
    expect((await glByCode(h, '530004'))?.id).toBe((res.json() as { gl_account_id: string }).gl_account_id);
  });
});

describe('create race', () => {
  let h: Harness;
  let cookie: string;
  beforeAll(async () => {
    h = await accountingHarness();
    cookie = await adminCookie(h.app);
  }, 30_000);
  afterAll(() => h.close());

  it('two creates at once take 530003 and 530004', async () => {
    const hold = await holder(h.url, (c) => c.query('SELECT pg_advisory_xact_lock($1)', [BANK_ACCOUNT_CODE_LOCK_KEY]));
    let pending: ReturnType<typeof send>[];
    try {
      pending = [send(h, cookie, 'POST', '/accounts', { name: 'A', account_type: 'CASH' }), send(h, cookie, 'POST', '/accounts', { name: 'B', account_type: 'CASH' })];
      await waitForLockWaiters(h.url, 2, 'pg_advisory_xact_lock');
    } finally {
      await hold.commit();
    }
    const replies = await Promise.all(pending);
    expect(replies.map((r) => r.statusCode)).toEqual([200, 200]);
    const codes = await h.db.select({ code: glAccounts.code }).from(glAccounts).where(sql`${glAccounts.code} in ('530003', '530004')`);
    expect(codes.map((c) => c.code).sort()).toEqual(['530003', '530004']);
    expect(await rowsOf(h)).toHaveLength(2);
  });
});

describe('create against a manual account', () => {
  let h: Harness;
  let cookie: string;
  beforeAll(async () => {
    h = await accountingHarness();
    cookie = await adminCookie(h.app);
  }, 30_000);
  afterAll(() => h.close());

  it("a manual account inserting the chosen code at the same instant (no advisory lock) → 409 'Account code 530003 already exists', nothing written", async () => {
    const hold = await holder(h.url, (c) =>
      c.query(`INSERT INTO gl_accounts (id, code, name, type, denomination, normal_balance, currency, is_active) VALUES ('manual-530003', '530003', 'Manual', 'ASSET', 'MONEY', 'DEBIT', 'USD', true)`),
    );
    let pending: ReturnType<typeof send>;
    try {
      pending = send(h, cookie, 'POST', '/accounts', { name: 'C', account_type: 'CASH' });
      await waitForLockWaiters(h.url, 1, 'gl_accounts');
    } finally {
      await hold.commit();
    }
    const res = await pending;
    expect([res.statusCode, res.json()]).toEqual([409, { detail: 'Account code 530003 already exists' }]);
    expect(await rowsOf(h)).toHaveLength(0);
    expect(await events(h)).toHaveLength(0);
  });
});

describe('list and cash position', () => {
  let h: Harness;
  let cookie: string;
  beforeAll(async () => {
    h = await accountingHarness();
    cookie = await adminCookie(h.app);
  }, 30_000);
  afterAll(() => h.close());

  it('the API path: adopt, create Vault, cash position lists Vault', async () => {
    await send(h, cookie, 'POST', '/adopt-seeded');
    const vault = (await send(h, cookie, 'POST', '/accounts', { name: 'Vault', account_type: 'CASH' })).json() as { id: string };
    const pos = (await send(h, cookie, 'GET', '/cash-position')).json() as { accounts: Array<{ id: string; name: string }> };
    expect(pos.accounts.some((a) => a.id === vault.id && a.name === 'Vault')).toBe(true);
  });

  it('list: every account by name with last_reconciled_at null', async () => {
    const res = await send(h, cookie, 'GET', '/accounts');
    expect(res.statusCode).toBe(200);
    const { items } = res.json() as { items: Array<{ name: string; last_reconciled_at: null }> };
    expect(Object.keys(res.json())).toEqual(['items']);
    expect(items.map((i) => i.name)).toEqual(['Bank', 'Cash (LBP)', 'Cash (USD)', 'Credit Cards (clearing)', 'Petty Cash', 'Vault']);
    expect(items.every((i) => i.last_reconciled_at === null)).toBe(true);
  });

  it('cash position: active only, by name; 0.00/0.00 with no lines; after a 250.00 transfer in: "250.00"/"250.00"; an LBP account holding 9,000,000 at 89,500: "9000000.00"/"100.56"', async () => {
    const pos = async () => ((await send(h, cookie, 'GET', '/cash-position')).json() as { accounts: Array<Record<string, string | null>> }).accounts;
    const before = await pos();
    expect(before.map((a) => a.name)).toEqual(['Bank', 'Cash (LBP)', 'Cash (USD)', 'Credit Cards (clearing)', 'Petty Cash', 'Vault']);
    expect(Object.keys(before[0] as object)).toEqual(['id', 'name', 'account_type', 'currency', 'balance_money', 'balance_base', 'last_reconciled_at']);
    expect(before.every((a) => a.balance_money === '0.00' && a.balance_base === '0.00')).toBe(true);

    await openPeriodRow(h.db, 2026, 12);
    const actor = await adminId(h.db);
    const [vault, lbp, equity] = await Promise.all([glByCode(h, '530003'), systemAccountId(h.db, 'CASH_LBP'), systemAccountId(h.db, 'BANK')]);
    await postManual(h.db, actor, '2026-12-05', [
      { accountId: vault?.id as string, moneyDebit: '250.00', baseDebit: '250.00' },
      { accountId: equity, moneyCredit: '250.00', baseCredit: '250.00' },
    ]);
    await postManual(h.db, actor, '2026-12-06', [
      { accountId: lbp, moneyDebit: '9000000', currency: 'LBP', fxRate: '89500', baseDebit: '100.56' },
      { accountId: equity, moneyCredit: '9000000', currency: 'LBP', fxRate: '89500', baseCredit: '100.56' },
    ]);
    const after = Object.fromEntries((await pos()).map((a) => [a.name, a]));
    expect(after.Vault).toMatchObject({ balance_money: '250.00', balance_base: '250.00' });
    expect(after['Cash (LBP)']).toMatchObject({ balance_money: '9000000.00', balance_base: '100.56', currency: 'LBP' });
    // the credit side shows as a negative on the bank account, in each currency's own money
    expect(after.Bank).toMatchObject({ balance_money: '-9000250.00', balance_base: '-350.56' });

    await h.db.update(bankAccounts).set({ isActive: false }).where(eq(bankAccounts.name, 'Petty Cash'));
    expect((await pos()).map((a) => a.name)).not.toContain('Petty Cash');
  });

  it('cash position is one query whatever the number of accounts', async () => {
    const f = await accountingHarness();
    try {
      const c = await adminCookie(f.app);
      const mk = (name: string) => f.app.inject({ method: 'POST', url: `${BASE}/accounts`, headers: { cookie: c }, payload: { name, account_type: 'CASH' } });
      await mk('A');
      await mk('B');
      const two = await countQueries(() => cashPosition(f.db));
      for (const n of ['C', 'D', 'E', 'F', 'G']) await mk(n);
      const seven = await countQueries(() => cashPosition(f.db));
      expect([two.result.length, two.queries, seven.result.length, seven.queries]).toEqual([2, 1, 7, 1]);
    } finally {
      await f.close();
    }
  }, 30_000);

  it('last_reconciled_at prints +00:00 in the cash position and Z in the list', async () => {
    await h.db.update(bankAccounts).set({ lastReconciledAt: '2026-12-01 10:00:00.5+00' }).where(eq(bankAccounts.name, 'Vault'));
    const pos = ((await send(h, cookie, 'GET', '/cash-position')).json() as { accounts: Array<{ name: string; last_reconciled_at: string | null }> }).accounts;
    expect(pos.find((a) => a.name === 'Vault')?.last_reconciled_at).toBe('2026-12-01T10:00:00.500000+00:00');
    expect(pos.find((a) => a.name === 'Bank')?.last_reconciled_at).toBeNull();
    const list = ((await send(h, cookie, 'GET', '/accounts')).json() as { items: Array<{ name: string; last_reconciled_at: string | null }> }).items;
    expect(list.find((a) => a.name === 'Vault')?.last_reconciled_at).toBe('2026-12-01T10:00:00.500000Z');
  });
});
