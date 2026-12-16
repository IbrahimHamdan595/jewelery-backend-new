import { and, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { verifyGlChain } from '../../../src/core/gl-chain.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import {
  glAccounts, glJournalEntries, glJournalLines, goldLotConsumptions, goldLots, inventoryLedger, settings, supplierBalances, supplierPayments,
} from '../../../src/db/schema.js';
import { addUser, adminCookie, heldNoKeyUpdate, holdRowLock, ledgerRows, login, queued, race, sessionOf, waitForLockWaiters, type Harness } from '../../helpers/app.js';
import { addLot } from '../../helpers/catalog.js';
import { accountingHarness, issues } from '../../helpers/gl.js';
import { addSupplier, addSupplierBalance } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
const PW = 'Cashier-Pass-1';
const PAYMENT_KEYS = ['id', 'supplier_id', 'paid_at', 'unit', 'karat', 'amount', 'source_lot_ids', 'paid_by_user_id', 'notes'];

beforeAll(async () => {
  h = await accountingHarness();
  await addUser(h.db, { email: 'cashier@example.test', password: PW });
  await addUser(h.db, { email: 'accountant@example.test', password: PW, role: 'ACCOUNTANT' });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', PW));
  accountant = sessionOf(await login(h.app, 'accountant@example.test', PW));
}, 30_000);
afterAll(() => h.close());

type Res = Awaited<ReturnType<typeof pay>>;
const pay = (supplierId: string, payload: unknown, cookie: string | null = admin) =>
  h.app.inject({ method: 'POST', url: `/api/suppliers/${supplierId}/payments`, headers: cookie ? { cookie } : {}, payload: payload as object });
const buy = (supplierId: string, payload: unknown) => h.app.inject({ method: 'POST', url: `/api/suppliers/${supplierId}/purchases`, headers: { cookie: admin }, payload: payload as object });
const detail = (res: Res) => (res.json() as { detail: unknown }).detail;
const draw = (lot: string, grams: string, karat = 'K21') => ({ lot_id: lot, grams, karat });
const cash = (amount: string, over: Record<string, unknown> = {}) => ({ unit: 'CASH', amount, ...over });
const goldPay = (amount: string, draws: unknown[], over: Record<string, unknown> = {}) => ({ unit: 'GOLD', karat: 'K21', amount, gold_payments: draws, ...over });
const owe = (supplierId: string, unit: 'CASH' | 'GOLD', balance: string, karat = '') => addSupplierBalance(h.db, { supplierId, unit, karat, balance });
const balance = async (supplierId: string, unit: 'CASH' | 'GOLD', karat: string) =>
  (await h.db.select().from(supplierBalances).where(eq(supplierBalances.supplierId, supplierId))).find((b) => b.unit === unit && b.karat === karat)?.balance;
const lotRow = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
const chainOk = async () => expect((await verifyInventoryChain(h.db)).ok).toBe(true);
const k21Lot = (grams: string) => addLot(h.db, { karat: 'K21', weightGrams: grams, weightRemainingGrams: grams, costBasisUsd: '1000.00' });
const flag = (on: boolean) => h.db.update(settings).set({ accountingAutoPostEnabled: on }).where(eq(settings.id, 'singleton'));

/** Every row a payment could write: a refusal must leave all of it as it was. */
async function state() {
  return {
    payments: await h.db.$count(supplierPayments), consumptions: await h.db.$count(goldLotConsumptions), ledger: await h.db.$count(inventoryLedger),
    balances: await h.db.select().from(supplierBalances).orderBy(supplierBalances.supplierId, supplierBalances.unit, supplierBalances.karat),
    lots: await h.db.select().from(goldLots).orderBy(goldLots.id), entries: await h.db.$count(glJournalEntries),
  };
}

/** The ledger rows written since `from`, as [event, ref type, payload]. */
async function rowsSince(from: number) {
  return (await ledgerRows(h.db)).slice(from).map((r) => [r.eventType, r.refType, r.payload] as const);
}

describe('access and input', () => {
  it('401 without a session; 403 for a cashier and an accountant; :id of 101 characters → 414', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'CASH', '50.000');
    const before = await state();
    expect((await pay(s.id, cash('1.00'), null)).statusCode).toBe(401);
    for (const who of [cashier, accountant]) {
      const res = await pay(s.id, cash('1.00'), who);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
    expect((await pay('a'.repeat(101), cash('1.00'))).statusCode).toBe(414);
    expect(await state()).toEqual(before);
  });

  it('a NUL in notes, in the unit or in :id → 422', async () => {
    const s = await addSupplier(h.db);
    const before = await state();
    expect((await pay(s.id, cash('1.00', { notes: 'a\u0000b' }))).statusCode).toBe(422);
    expect((await pay(s.id, { unit: 'CA\u0000SH', amount: '1' })).statusCode).toBe(422);
    expect((await pay('a%00b', cash('1.00'))).statusCode).toBe(422);
    expect(await state()).toEqual(before);
  });
});

describe('S9: the amount takes its unit-dependent rule', () => {
  it("a CASH amount of 10.005 → 422 decimal_max_places (2) at ['body','amount']", async () => {
    const res = await pay((await addSupplier(h.db)).id, cash('10.005'));
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toMatchObject([{ type: 'decimal_max_places', loc: ['body', 'amount'], ctx: { decimal_places: 2 } }]);
  });

  it("a GOLD amount of 10.0005 → 422 decimal_max_places (3) at ['body','amount']", async () => {
    const res = await pay((await addSupplier(h.db)).id, goldPay('10.0005', []));
    expect(issues(res)).toMatchObject([{ type: 'decimal_max_places', loc: ['body', 'amount'], ctx: { decimal_places: 3 } }]);
  });

  it("a zero amount and a missing amount → greater_than and missing at ['body','amount']", async () => {
    const s = await addSupplier(h.db);
    expect(issues(await pay(s.id, cash('0')))).toMatchObject([{ type: 'greater_than', loc: ['body', 'amount'] }]);
    expect(issues(await pay(s.id, { unit: 'CASH' }))).toMatchObject([{ type: 'missing', loc: ['body', 'amount'] }]);
  });
});

describe('cash', () => {
  it("300.00 of 700.000 owed → 201, amount '300.000', karat null, source_lot_ids null; balance 400.000; SUPPLIER_PAYMENT_CASH then SUPPLIER_BALANCE_CHANGED", async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'CASH', '700.000');
    const from = (await ledgerRows(h.db)).length;
    const res = await pay(s.id, cash('300.00', { notes: 'Friday' }));
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body)).toEqual(PAYMENT_KEYS);
    expect(body).toMatchObject({ supplier_id: s.id, unit: 'CASH', karat: null, amount: '300.000', source_lot_ids: null, notes: 'Friday' });
    expect(await balance(s.id, 'CASH', '')).toBe('400.000');
    expect(await rowsSince(from)).toEqual([
      ['SUPPLIER_PAYMENT_CASH', 'supplier_payment', { supplier_id: s.id, amount: '300.000', balance_before: '700.000', balance_after: '400.000', notes: 'Friday' }],
      [
        'SUPPLIER_BALANCE_CHANGED', 'supplier_balance',
        { supplier_id: s.id, unit: 'CASH', karat: null, delta: '-300.000', before: '700.000', after: '400.000', reason: 'payment', payment_id: body.id },
      ],
    ]);
    const rows = (await ledgerRows(h.db)).slice(from);
    expect(rows.map((r) => r.refId)).toEqual([body.id, `${s.id}:CASH:`]);
    await chainOk();
  });

  it('a payment to an inactive supplier is not refused for being inactive (Python)', async () => {
    const s = await addSupplier(h.db, { isActive: false });
    await owe(s.id, 'CASH', '10.000');
    expect((await pay(s.id, cash('10.00'))).statusCode).toBe(201);
    expect(await balance(s.id, 'CASH', '')).toBe('0.000');
  });

  it("two cash payments of 300.00 on 500.000 owed queue on the supplier: one 201, one 422 'Repayment of 300.00 CASH exceeds outstanding balance 200.000. Refusing to overpay.'", async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'CASH', '500.000');
    const [a, b] = await race(h, 'suppliers', s.id, () => [pay(s.id, cash('300.00')), pay(s.id, cash('300.00'))]);
    expect([a!.statusCode, b!.statusCode].sort()).toEqual([201, 422]);
    expect(detail((a!.statusCode === 422 ? a : b) as Res)).toBe('Repayment of 300.00 CASH exceeds outstanding balance 200.000. Refusing to overpay.');
    expect(await balance(s.id, 'CASH', '')).toBe('200.000');
    expect(await h.db.$count(supplierPayments, eq(supplierPayments.supplierId, s.id))).toBe(1);
    await chainOk();
  });
});

describe('gold', () => {
  it('30.000 g K21 from two lots (20 + 10) → two consumptions, source_lot_ids in the order sent, balance −30.000, lots_consumed {K21: 30.000}', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'GOLD', '50.000', 'K21');
    const [big, small] = [await k21Lot('20.000'), await k21Lot('10.000')];
    const from = (await ledgerRows(h.db)).length;
    const res = await pay(s.id, goldPay('30', [draw(small.id, '10'), draw(big.id, '20')]));
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ unit: 'GOLD', karat: 'K21', amount: '30.000', source_lot_ids: [small.id, big.id] });
    expect(await balance(s.id, 'GOLD', 'K21')).toBe('20.000');
    expect([await lotRow(big.id), await lotRow(small.id)]).toMatchObject([
      { weightRemainingGrams: '0.000', isDepleted: true }, { weightRemainingGrams: '0.000', isDepleted: true },
    ]);
    const used = await h.db.select().from(goldLotConsumptions).where(eq(goldLotConsumptions.refId, body.id));
    expect(used.map((c) => [c.lotId, c.grams, c.refType]).sort()).toEqual([[big.id, '20.000', 'supplier_payment'], [small.id, '10.000', 'supplier_payment']].sort());
    const rows = await rowsSince(from);
    expect(rows.map((r) => r[0])).toEqual([
      'LOT_CONSUMED', 'LOT_DEPLETED', 'LOT_CONSUMED', 'LOT_DEPLETED', 'SUPPLIER_PAYMENT_GOLD', 'SUPPLIER_BALANCE_CHANGED',
    ]);
    expect(rows[4]![2]).toEqual({
      supplier_id: s.id, karat: 'K21', amount_grams: '30.000', lots_consumed: { K21: '30.000' }, balance_before: '50.000', balance_after: '20.000', notes: null,
    });
    expect(rows[5]![2]).toEqual({
      supplier_id: s.id, unit: 'GOLD', karat: 'K21', delta: '-30.000', before: '50.000', after: '20.000', reason: 'payment', payment_id: body.id,
    });
    expect((await ledgerRows(h.db)).slice(from)[5]!.refId).toBe(`${s.id}:GOLD:K21`);
    await chainOk();
  });

  it('two draws on one lot are planned against what the first left: 6 + 6 g on a 10 g lot → 422, nothing written', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'GOLD', '20.000', 'K21');
    const lot = await k21Lot('10.000');
    const before = await state();
    const res = await pay(s.id, goldPay('12', [draw(lot.id, '6'), draw(lot.id, '6')]));
    expect([res.statusCode, detail(res)]).toEqual([422, `Insufficient grams in lot ${lot.id}: requested 6.000, remaining 4.000`]);
    expect(await state()).toEqual(before);
  });
});

/** One refusal: its setup returns the supplier id and the body. */
type Refusal = [name: string, setup: () => Promise<[string, unknown]>, status: number, text: (id: string) => string];
const withBalance = async (unit: 'CASH' | 'GOLD', balance: string, karat = ''): Promise<string> => {
  const s = await addSupplier(h.db);
  await owe(s.id, unit, balance, karat);
  return s.id;
};
const lotCase = async (lotOver: Parameters<typeof addLot>[1], amount = '5'): Promise<[string, unknown, string]> => {
  const id = await withBalance('GOLD', '50.000', 'K21');
  const lot = await addLot(h.db, lotOver);
  return [id, goldPay(amount, [draw(lot.id, amount)]), lot.id];
};

describe('refusals, in Python order, with nothing written', () => {
  let lotId = '';
  const refusals: Refusal[] = [
    ['an unknown supplier', async () => ['nope', cash('1.00')], 404, () => 'Supplier not found'],
    ['an unknown unit', async () => [(await addSupplier(h.db)).id, { unit: 'GRAMS', amount: '1' }], 422, () => "Invalid unit 'GRAMS'"],
    ['CASH with a karat', async () => [await withBalance('CASH', '9.000'), cash('1.00', { karat: 'K21' })], 422, () => 'CASH payment must not specify karat'],
    ['CASH with a gold payment', async () => [await withBalance('CASH', '9.000'), cash('1.00', { gold_payments: [draw('x', '1')] })], 422, () => 'CASH payment must not specify gold_payments'],
    ['GOLD with no karat → carry g', async () => [await withBalance('GOLD', '9.000', 'K21'), { unit: 'GOLD', amount: '1', gold_payments: [draw('x', '1')] }], 422, () => 'GOLD payment requires karat'],
    ['GOLD with an empty karat', async () => [await withBalance('GOLD', '9.000', 'K21'), goldPay('1', [draw('x', '1')], { karat: '' })], 422, () => 'GOLD payment requires karat'],
    ['GOLD with a karat that is not one', async () => [await withBalance('GOLD', '9.000', 'K21'), goldPay('1', [draw('x', '1')], { karat: 'K99' })], 422, () => "Invalid karat 'K99'"],
    ['GOLD with no gold payments', async () => [await withBalance('GOLD', '9.000', 'K21'), goldPay('1', [])], 422, () => 'GOLD payment requires gold_payments (which lots to draw)'],
    ['grams drawn that do not add up to the amount', async () => [await withBalance('GOLD', '9.000', 'K21'), goldPay('5', [draw('x', '4')])], 422, () => 'GOLD payment amount (5.000) must equal sum of grams drawn (4.000)'],
    ['a draw of another karat', async () => [await withBalance('GOLD', '9.000', 'K21'), goldPay('5', [draw('x', '5', 'K18')])], 422, () => 'All gold_payments must match payment karat K21'],
    ['two draws, the second of another karat', async () => [await withBalance('GOLD', '9.000', 'K21'), goldPay('5', [draw('x', '3'), draw('y', '2', 'K18')])], 422, () => 'All gold_payments must match payment karat K21'],
    ['CASH with no balance row', async () => [(await addSupplier(h.db)).id, cash('100.00')], 422, () => 'Cannot repay 100.00 of CASH — no outstanding balance'],
    ['GOLD with no balance row (the karat prints once)', async () => [(await addSupplier(h.db)).id, goldPay('5', [draw('x', '5')])], 422, () => 'Cannot repay 5.000 of GOLD K21 — no outstanding balance'],
    ['CASH over the balance', async () => [await withBalance('CASH', '500.000'), cash('9999.00')], 422, () => 'Repayment of 9999.00 CASH exceeds outstanding balance 500.000. Refusing to overpay.'],
    ['a zero balance row', async () => [await withBalance('GOLD', '0.000', 'K21'), goldPay('5', [draw('x', '5')])], 422, () => 'Repayment of 5.000 GOLD K21 exceeds outstanding balance 0.000. Refusing to overpay.'],
    ['a lot that is not there', async () => [await withBalance('GOLD', '9.000', 'K21'), goldPay('5', [draw('missing-lot', '5')])], 404, () => 'Lot missing-lot not found'],
    ['a lot of another karat', async () => { const [id, body, l] = await lotCase({ karat: 'K18' }); lotId = l; return [id, body]; }, 422, () => `Lot ${lotId} is K18, payment claims K21`],
    ['a depleted lot', async () => { const [id, body, l] = await lotCase({ karat: 'K21', weightRemainingGrams: '0.000', isDepleted: true }); lotId = l; return [id, body]; }, 422, () => `Lot ${lotId} is depleted`],
    ['a lot with too little left', async () => { const [id, body, l] = await lotCase({ karat: 'K21', weightRemainingGrams: '2.000' }); lotId = l; return [id, body]; }, 422, () => `Insufficient grams in lot ${lotId}: requested 5.000, remaining 2.000`],
  ];

  it.each(refusals)('%s', async (_name, setup, status, text) => {
    const [id, body] = await setup();
    const before = await state();
    const res = await pay(id, body);
    expect([res.statusCode, detail(res)]).toEqual([status, text(id)]);
    expect(await state()).toEqual(before);
  });
});

describe('with auto-posting on (ports of test_gl_postings_supplier)', () => {
  beforeAll(() => flag(true));
  afterAll(() => flag(false));

  const entryOf = async (paymentId: string) => {
    const [e] = await h.db.select().from(glJournalEntries).where(and(eq(glJournalEntries.sourceType, 'SUPPLIER_PAYMENT'), eq(glJournalEntries.sourceId, paymentId)));
    const lines = await h.db
      .select({ key: glAccounts.systemKey, l: glJournalLines })
      .from(glJournalLines)
      .innerJoin(glAccounts, eq(glAccounts.id, glJournalLines.accountId))
      .where(eq(glJournalLines.entryId, e!.id))
      .orderBy(glJournalLines.lineNo);
    return { e: e!, lines };
  };

  it('cash 2000.00 → DR AP 2000.00 / CR CASH 2000.00, dated on the Beirut day of paid_at', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'CASH', '2500.000');
    const res = await pay(s.id, cash('2000.00'));
    expect(res.statusCode).toBe(201);
    const id = res.json().id as string;
    const { e, lines } = await entryOf(id);
    const [row] = await h.db.select().from(supplierPayments).where(eq(supplierPayments.id, id));
    expect(e).toMatchObject({ memo: 'Supplier payment', entryDate: beirutDate(row!.paidAt!) });
    expect(lines.map(({ key, l }) => [key, l.baseDebit, l.baseCredit, l.moneyDebit, l.moneyCredit, l.metalDebitGrams, l.metalCreditGrams])).toEqual([
      ['AP', '2000.00', '0.00', '2000.00', '0.00', '0.000', '0.000'],
      ['CASH', '0.00', '2000.00', '0.00', '2000.00', '0.000', '0.000'],
    ]);
    expect((await ledgerRows(h.db, INVENTORY_EVENT.GL_ENTRY_POSTED)).some((r) => r.refId === e.id)).toBe(true);
  });

  it('gold 30.000 g K21 → DR METAL_AP 30.000 g / CR METAL_INVENTORY 30.000 g, no money', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'GOLD', '40.000', 'K21');
    const lot = await k21Lot('30.000');
    const res = await pay(s.id, goldPay('30', [draw(lot.id, '30')]));
    expect(res.statusCode).toBe(201);
    const { lines } = await entryOf(res.json().id);
    expect(lines.map(({ key, l }) => [key, l.baseDebit, l.baseCredit, l.metalDebitGrams, l.metalCreditGrams, l.karat])).toEqual([
      ['METAL_AP', '0.00', '0.00', '30.000', '0.000', 'K21'],
      ['METAL_INVENTORY', '0.00', '0.00', '0.000', '30.000', 'K21'],
    ]);
    expect(await verifyGlChain(h.db)).toMatchObject({ status: 'intact', head_matches: true });
    await chainOk();
  });
});

/** NOWAIT: the supplier is free only while the request has not locked it yet. */
async function supplierFree(id: string): Promise<void> {
  const c = new pg.Client({ connectionString: h.url });
  await c.connect();
  try {
    expect((await c.query('SELECT 1 FROM suppliers WHERE id = $1 FOR UPDATE NOWAIT', [id])).rowCount).toBe(1);
  } finally {
    await c.end();
  }
}

describe('races and locks', () => {
  it("two 8.000 g K21 gold payments, to two suppliers each owed 20.000 g, on one 10.000 g lot → one 201, one 422 'Insufficient grams … remaining 2.000'; one consumption; the lot at 2.000", async () => {
    const [a, b] = [await addSupplier(h.db), await addSupplier(h.db)];
    for (const s of [a, b]) await owe(s.id, 'GOLD', '20.000', 'K21');
    const lot = await k21Lot('10.000');
    const hold = await holdRowLock(h.url, 'gold_lots', lot.id);
    let sent: Array<Promise<Res>>;
    try {
      sent = [pay(a.id, goldPay('8', [draw(lot.id, '8')])), pay(b.id, goldPay('8', [draw(lot.id, '8')]))];
      await waitForLockWaiters(h.url, 2, 'gold_lots');
      // R11: the lot is locked before the supplier, so neither request holds its supplier while it waits
      for (const s of [a, b]) await supplierFree(s.id);
    } finally {
      await hold.release();
    }
    const res = await Promise.all(sent);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(detail(res.find((r) => r.statusCode === 422)!)).toBe(`Insufficient grams in lot ${lot.id}: requested 8.000, remaining 2.000`);
    expect(await lotRow(lot.id)).toMatchObject({ weightRemainingGrams: '2.000', isDepleted: false });
    expect(await h.db.$count(goldLotConsumptions, eq(goldLotConsumptions.lotId, lot.id))).toBe(1);
    expect([await balance(a.id, 'GOLD', 'K21'), await balance(b.id, 'GOLD', 'K21')].sort()).toEqual(['12.000', '20.000']);
    await chainOk();
  });

  const purchase = (supplierId: string, lotId: string) =>
    buy(supplierId, { payment_mode: 'GOLD', total_grams_due_by_karat: { K21: '10' }, gold_payments_at_creation: [draw(lotId, '4')] });

  it.each([['purchase first', true], ['payment first', false]])(
    'a 4.000 g purchase and a 5.000 g gold payment on lot A for one supplier, %s, queued on the lot → both 201; lot A 11.000 of 20.000; K21 balance 10 + 6 − 5 = 11.000; no 40P01',
    async (_name, purchaseFirst) => {
      const s = await addSupplier(h.db);
      await owe(s.id, 'GOLD', '10.000', 'K21');
      const lot = await k21Lot('20.000');
      const p = () => purchase(s.id, lot.id);
      const g = () => pay(s.id, goldPay('5', [draw(lot.id, '5')]));
      const [first, second] = await queued(h, 'gold_lots', lot.id, purchaseFirst ? p : g, purchaseFirst ? g : p);
      expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
      expect(await lotRow(lot.id)).toMatchObject({ weightRemainingGrams: '11.000' });
      expect(await balance(s.id, 'GOLD', 'K21')).toBe('11.000');
      await chainOk();
    },
  );

  it('with a payment held up on the inventory head: heldNoKeyUpdate on its supplier and its drawn lot', async () => {
    const s = await addSupplier(h.db);
    await owe(s.id, 'GOLD', '5.000', 'K21');
    const lot = await k21Lot('5.000');
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: Promise<Res>;
    try {
      res = pay(s.id, goldPay('1', [draw(lot.id, '1')]));
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'suppliers', s.id);
      await heldNoKeyUpdate(h.url, 'gold_lots', lot.id);
    } finally {
      await hold.release();
    }
    expect((await res).statusCode).toBe(201);
    await chainOk();
  });
});
