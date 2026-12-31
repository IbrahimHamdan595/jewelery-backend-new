import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { beirutDate } from '../../../src/core/daterange.js';
import { newId } from '../../../src/core/ids.js';
import { INVENTORY_EVENT, verifyInventoryChain } from '../../../src/core/inventory-ledger.js';
import { supplierDrifts, unitDrifts } from '../../../src/core/reconcile.js';
import { growBalance } from '../../../src/core/supplier-balances.js';
import { createPurchase } from '../../../src/core/supplier-purchases.js';
import {
  coinTypes, goldLotConsumptions, goldLots, inventoryLedger, ounceTypes, products, supplierBalances, supplierPurchaseItems, supplierPurchases,
} from '../../../src/db/schema.js';
import { purchaseBody } from '../../../src/routes/suppliers/schemas.js';
import {
  addUser, adminCookie, harness, heldNoKeyUpdate, holdRowLock, ledgerRows, login, queued, race, sessionOf, waitForLockWaiters, type Harness,
} from '../../helpers/app.js';
import { addCategory, addLot, addUnitType, firstUserId } from '../../helpers/catalog.js';
import { issues } from '../../helpers/gl.js';
import { addSupplier } from '../../helpers/stock.js';

let h: Harness;
let admin: string;
let cashier: string;
let accountant: string;
const PW = 'Cashier-Pass-1';
const PURCHASE_KEYS = [
  'id', 'supplier_id', 'occurred_at', 'payment_mode', 'trade_markup_per_gram', 'total_cash_due', 'total_grams_due_by_karat',
  'cash_paid_at_creation', 'grams_paid_at_creation_by_karat', 'notes', 'created_by_user_id', 'created_at', 'items',
];
const ITEM_KEYS = ['id', 'item_kind', 'product_id', 'coin_type_id', 'ounce_type_id', 'lot_id', 'quantity', 'weight_grams', 'karat', 'unit_cost_usd', 'notes'];

beforeAll(async () => {
  h = await harness();
  await addUser(h.db, { email: 'cashier@example.test', password: PW });
  await addUser(h.db, { email: 'accountant@example.test', password: PW, role: 'ACCOUNTANT' });
  admin = await adminCookie(h.app);
  cashier = sessionOf(await login(h.app, 'cashier@example.test', PW));
  accountant = sessionOf(await login(h.app, 'accountant@example.test', PW));
});
afterAll(() => h.close());

type Item = { id: string; item_kind: string; product_id: string | null; coin_type_id: string | null; lot_id: string | null; quantity: number | null; weight_grams: string; karat: string };
type Out = { id: string; items: Item[]; total_grams_due_by_karat: unknown; grams_paid_at_creation_by_karat: unknown; occurred_at: string };
type Res = Awaited<ReturnType<typeof buy>>;

const buy = (supplierId: string, payload: unknown, cookie: string | null = admin) =>
  h.app.inject({ method: 'POST', url: `/api/suppliers/${supplierId}/purchases`, headers: cookie ? { cookie } : {}, payload: payload as object });
const out = (res: Res) => res.json() as Out;
const detail = (res: Res) => (res.json() as { detail: unknown }).detail;
const ring = (over: Record<string, unknown> = {}) => ({
  name_en: 'Ring', category: 'Rings', karat: 'K21', weight_grams: '10.000', margin_percent: '0', making_charge: '0', ...over,
});
const balance = async (supplierId: string, unit: 'CASH' | 'GOLD', karat: string) =>
  (await h.db.select().from(supplierBalances).where(eq(supplierBalances.supplierId, supplierId))).find((b) => b.unit === unit && b.karat === karat)?.balance;
const ledgerCount = async () => (await ledgerRows(h.db)).length;
const lotRow = async (id: string) => (await h.db.select().from(goldLots).where(eq(goldLots.id, id)))[0]!;
const coinQty = async (id: string) => (await h.db.select().from(coinTypes).where(eq(coinTypes.id, id)))[0]!.onHandQty;
const purchasesOf = (supplierId: string) => h.db.select().from(supplierPurchases).where(eq(supplierPurchases.supplierId, supplierId));
const chainOk = async () => expect((await verifyInventoryChain(h.db)).ok).toBe(true);
const rawJson = async (id: string) =>
  (await h.db.execute<{ due: string; paid: string }>(sql`SELECT total_grams_due_by_karat::text AS due, grams_paid_at_creation_by_karat::text AS paid FROM supplier_purchases WHERE id = ${id}`)).rows[0]!;

/** Every row a purchase could write: a refusal must leave all of it as it was. */
async function state() {
  return {
    purchases: await h.db.$count(supplierPurchases), items: await h.db.$count(supplierPurchaseItems), products: await h.db.$count(products),
    consumptions: await h.db.$count(goldLotConsumptions), ledger: await h.db.$count(inventoryLedger), balances: await h.db.select().from(supplierBalances).orderBy(supplierBalances.supplierId, supplierBalances.unit, supplierBalances.karat),
    lots: await h.db.select().from(goldLots).orderBy(goldLots.id),
    coins: await h.db.select({ id: coinTypes.id, q: coinTypes.onHandQty, at: coinTypes.updatedAt }).from(coinTypes).orderBy(coinTypes.id),
    ounces: await h.db.select({ id: ounceTypes.id, q: ounceTypes.onHandQty, at: ounceTypes.updatedAt }).from(ounceTypes).orderBy(ounceTypes.id),
  };
}

/** 10 Half Liras at 60.00, 5 half-ounce bars at 80.00 and one K21 ring at 600.00: due 1600.00, paid 900.00. */
async function cashPurchase() {
  const s = await addSupplier(h.db);
  const lira = await addUnitType(h.db, 'COIN', { nameEn: 'Half Lira', karat: 'K22', weightGrams: '4.000', onHandQty: 0 });
  const bar = await addUnitType(h.db, 'OUNCE', { nameEn: 'Half ounce', karat: 'K24', weightGrams: '15.552', onHandQty: 0 });
  const res = await buy(s.id, {
    payment_mode: 'CASH',
    total_cash_due: '1600.00',
    cash_paid_at_creation: '900.00',
    items: [
      { item_kind: 'COIN', coin_type_id: lira.id, quantity: 10, unit_cost_usd: '60.00' },
      { item_kind: 'OUNCE', ounce_type_id: bar.id, quantity: 5, unit_cost_usd: '80.00' },
      { item_kind: 'PRODUCT', unit_cost_usd: '600.00', product: ring() },
    ],
  });
  return { s, lira, bar, res };
}

describe('access and input', () => {
  it('401 without a session; 403 for a cashier and an accountant; :id of 101 characters → 414', async () => {
    const s = await addSupplier(h.db);
    const before = await state();
    expect((await buy(s.id, {}, null)).statusCode).toBe(401);
    for (const who of [cashier, accountant]) {
      const res = await buy(s.id, {}, who);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ detail: 'Admin access required' });
    }
    expect((await buy('a'.repeat(101), { payment_mode: 'CASH' })).statusCode).toBe(414);
    expect(await state()).toEqual(before);
  });

  it("quantity '2' → 422 int_type", async () => {
    const coin = await addUnitType(h.db, 'COIN');
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'CASH', items: [{ item_kind: 'COIN', coin_type_id: coin.id, quantity: '2', unit_cost_usd: '1' }] });
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toMatchObject([{ type: 'int_type', loc: ['body', 'items', 0, 'quantity'] }]);
  });

  it('a NUL in notes, a spec name or :id → 422', async () => {
    const s = await addSupplier(h.db);
    const before = await state();
    expect((await buy(s.id, { payment_mode: 'CASH', notes: 'a\u0000b' })).statusCode).toBe(422);
    const spec = await buy(s.id, { payment_mode: 'CASH', items: [{ item_kind: 'PRODUCT', unit_cost_usd: '1', product: ring({ name_en: 'a\u0000b' }) }] });
    expect(issues(spec)).toMatchObject([{ type: 'value_error', loc: ['body', 'items', 0, 'product', 'name_en'] }]);
    expect((await buy('a%00b', { payment_mode: 'CASH' })).statusCode).toBe(422);
    expect(await state()).toEqual(before);
  });
});

describe('S9: amounts limited to their column', () => {
  it("total_cash_due 100.005 → 422 decimal_max_places at ['body','total_cash_due']", async () => {
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'CASH', total_cash_due: '100.005' });
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toMatchObject([{ type: 'decimal_max_places', loc: ['body', 'total_cash_due'] }]);
  });

  it("{K21: '1.0005'} → 422 at ['body','total_grams_due_by_karat','K21']", async () => {
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'GOLD', total_grams_due_by_karat: { K21: '1.0005' } });
    expect(issues(res)).toMatchObject([{ type: 'decimal_max_places', loc: ['body', 'total_grams_due_by_karat', 'K21'] }]);
  });

  it("{K21: '-1'} → 422 greater_than_equal", async () => {
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'GOLD', total_grams_due_by_karat: { K21: '-1' } });
    expect(issues(res)).toMatchObject([{ type: 'greater_than_equal', loc: ['body', 'total_grams_due_by_karat', 'K21'], ctx: { ge: 0 } }]);
  });

  it("cash_paid '-0' → 422", async () => {
    const res = await buy((await addSupplier(h.db)).id, { payment_mode: 'CASH', cash_paid_at_creation: '-0' });
    expect(issues(res)).toMatchObject([{ type: 'greater_than_equal', loc: ['body', 'cash_paid_at_creation'] }]);
  });
});

describe('a cash purchase', () => {
  it("10 Half Liras at 60.00, 5 half-ounce bars at 80.00 and one K21 ring at 600.00, due 1600.00, paid 900.00 → 201 with Python's keys; coin and bar stock +10 and +5; items with quantity, the type's karat and weight × q; the ring AVAILABLE with 1 on hand, cost 600.00 and supplier_purchase/id; CASH balance 700.000", async () => {
    const { s, lira, bar, res } = await cashPurchase();
    expect(res.statusCode).toBe(201);
    const o = out(res);
    expect(Object.keys(o)).toEqual(PURCHASE_KEYS);
    expect(o).toMatchObject({
      supplier_id: s.id, payment_mode: 'CASH', trade_markup_per_gram: null, total_cash_due: '1600.00', total_grams_due_by_karat: {},
      cash_paid_at_creation: '900.00', grams_paid_at_creation_by_karat: {}, notes: null,
    });
    for (const i of o.items) expect(Object.keys(i)).toEqual(ITEM_KEYS);
    const [coin, oz, piece] = o.items;
    expect(coin).toMatchObject({ item_kind: 'COIN', coin_type_id: lira.id, ounce_type_id: null, lot_id: null, product_id: null, quantity: 10, karat: 'K22', weight_grams: '40.000', unit_cost_usd: '60.00' });
    expect(oz).toMatchObject({ item_kind: 'OUNCE', coin_type_id: null, ounce_type_id: bar.id, quantity: 5, karat: 'K24', weight_grams: '77.760', unit_cost_usd: '80.00' });
    expect(piece).toMatchObject({ item_kind: 'PRODUCT', quantity: null, karat: 'K21', weight_grams: '10.000', unit_cost_usd: '600.00' });
    expect(await coinQty(lira.id)).toBe(10);
    expect((await h.db.select().from(ounceTypes).where(eq(ounceTypes.id, bar.id)))[0]!.onHandQty).toBe(5);
    const [p] = await h.db.select().from(products).where(eq(products.id, piece!.product_id!));
    expect(p).toMatchObject({
      status: 'AVAILABLE', onHandQty: 1, costBasisUsd: '600.00', sourceRefType: 'supplier_purchase', sourceRefId: o.id, isUsed: false, isActive: true,
      nameAr: '', photos: [], categoryId: null, stoneCostUsd: null, karat: 'K21', weightGrams: '10.000',
    });
    expect(p!.code).toMatch(/^FN-21K-\d{4}$/);
    expect(await balance(s.id, 'CASH', '')).toBe('700.000');
  });

  it("ledger rows in Python's order with exact payloads: SUPPLIER_BALANCE_CHANGED (cash), SUPPLIER_PURCHASE", async () => {
    const before = await ledgerCount();
    const { s, res } = await cashPurchase();
    const id = out(res).id;
    const rows = (await ledgerRows(h.db)).slice(before);
    expect(rows.map((r) => [r.eventType, r.refType, r.refId])).toEqual([
      [INVENTORY_EVENT.SUPPLIER_BALANCE_CHANGED, 'supplier_balance', `${s.id}:CASH:`],
      [INVENTORY_EVENT.SUPPLIER_PURCHASE, 'supplier_purchase', id],
    ]);
    expect(rows[0]!.payload).toEqual({ supplier_id: s.id, unit: 'CASH', karat: null, delta: '700.000', before: '0.000', after: '700.000', reason: 'purchase', purchase_id: id });
    expect(rows[1]!.payload).toEqual({
      supplier_id: s.id, supplier_name: s.name, payment_mode: 'CASH', total_cash_due: '1600.00', total_grams_due_by_karat: {},
      cash_paid_at_creation: '900.00', grams_paid_at_creation_by_karat: {}, trade_markup_per_gram: null, items: 3,
    });
    await chainOk();
  });

  it('no PRODUCT_CREATED row', async () => {
    const { res } = await cashPurchase();
    const pieceId = out(res).items[2]!.product_id!;
    expect((await ledgerRows(h.db, INVENTORY_EVENT.PRODUCT_CREATED)).filter((r) => r.refId === pieceId)).toEqual([]);
  });

  it("two purchases on one supplier's CASH row, one after the other (R13: the supplier lock serialises them at the route): before 700.000, after 750.000", async () => {
    const { s } = await cashPurchase();
    const before = await ledgerCount();
    expect((await buy(s.id, { payment_mode: 'CASH', total_cash_due: '50.00' })).statusCode).toBe(201);
    const [changed] = (await ledgerRows(h.db)).slice(before);
    expect(changed!.payload).toMatchObject({ delta: '50.000', before: '700.000', after: '750.000' });
    expect(await balance(s.id, 'CASH', '')).toBe('750.000');
  });

  it('after it, unitDrifts and supplierDrifts are both empty', async () => {
    const s = await addSupplier(h.db);
    const lot = await addLot(h.db, { karat: 'K21', weightGrams: '30.000', weightRemainingGrams: '30.000' });
    const lira = await addUnitType(h.db, 'COIN', { onHandQty: 0 });
    const res = await buy(s.id, {
      payment_mode: 'MIXED', total_cash_due: '100.00', cash_paid_at_creation: '40.00', total_grams_due_by_karat: { K21: '12.5' },
      gold_payments_at_creation: [{ lot_id: lot.id, grams: '2.25', karat: 'K21' }],
      items: [{ item_kind: 'COIN', coin_type_id: lira.id, quantity: 3, unit_cost_usd: '20.00' }, { item_kind: 'PURE_GOLD', weight_grams: '12.5', karat: 'K21', unit_cost_usd: '40.00' }],
    });
    expect(res.statusCode).toBe(201);
    expect(await rawJson(out(res).id)).toEqual({ due: '{"K21":"12.500"}', paid: '{"K21":"2.250"}' });
    expect([await balance(s.id, 'CASH', ''), await balance(s.id, 'GOLD', 'K21'), await coinQty(lira.id)]).toEqual(['60.000', '10.250', 3]);
    expect((await supplierDrifts(h.db)).filter((d) => d.supplier_id === s.id)).toEqual([]);
    expect((await unitDrifts(h.db)).filter((d) => d.id === lira.id)).toEqual([]);
  });
});

describe('a gold purchase', () => {
  it("a PURE_GOLD line's lot_label names its lot (Node only)", async () => {
    const s = await addSupplier(h.db);
    const res = await buy(s.id, {
      payment_mode: 'CASH', total_cash_due: '40.00',
      items: [{ item_kind: 'PURE_GOLD', weight_grams: '12.5', karat: 'K21', unit_cost_usd: '40.00', lot_label: 'Bar from Sami' }],
    });
    expect(res.statusCode).toBe(201);
    expect((await lotRow(out(res).items[0]!.lot_id!)).label).toBe('Bar from Sami');
  });

  it('a gold purchase: a 50.000 g K21 pure-gold item, due {K21: 50}, 20.000 g drawn from an existing K21 lot → JSON {"K21": "50.000"} and {"K21": "20.000"}; GOLD K21 balance 30.000; the drawn lot −20.000 with a supplier_purchase consumption; rows LOT_CONSUMED, LOT_CREATED, SUPPLIER_BALANCE_CHANGED, SUPPLIER_PURCHASE', async () => {
    const s = await addSupplier(h.db);
    const drawn = await addLot(h.db, { karat: 'K21', weightGrams: '30.000', weightRemainingGrams: '30.000', costBasisUsd: '300.00' });
    const before = await ledgerCount();
    const res = await buy(s.id, {
      payment_mode: 'GOLD', total_grams_due_by_karat: { K21: 50 }, gold_payments_at_creation: [{ lot_id: drawn.id, grams: '20', karat: 'K21' }],
      items: [{ item_kind: 'PURE_GOLD', weight_grams: '50', karat: 'K21', unit_cost_usd: '0' }],
    });
    expect(res.statusCode).toBe(201);
    const o = out(res);
    expect([o.total_grams_due_by_karat, o.grams_paid_at_creation_by_karat]).toEqual([{ K21: '50.000' }, { K21: '20.000' }]);
    expect(await rawJson(o.id)).toEqual({ due: '{"K21":"50.000"}', paid: '{"K21":"20.000"}' });
    expect([await balance(s.id, 'GOLD', 'K21'), await balance(s.id, 'CASH', '')]).toEqual(['30.000', undefined]);
    expect(await lotRow(drawn.id)).toMatchObject({ weightRemainingGrams: '10.000', isDepleted: false });
    const cons = await h.db.select().from(goldLotConsumptions).where(eq(goldLotConsumptions.lotId, drawn.id));
    expect(cons).toMatchObject([{ grams: '20.000', costBasisConsumedUsd: '200.00', refType: 'supplier_purchase', refId: o.id }]);
    const rows = (await ledgerRows(h.db)).slice(before);
    const newLot = o.items[0]!.lot_id!;
    expect(rows.map((r) => [r.eventType, r.refId])).toEqual([
      [INVENTORY_EVENT.LOT_CONSUMED, drawn.id],
      [INVENTORY_EVENT.LOT_CREATED, newLot],
      [INVENTORY_EVENT.SUPPLIER_BALANCE_CHANGED, `${s.id}:GOLD:K21`],
      [INVENTORY_EVENT.SUPPLIER_PURCHASE, o.id],
    ]);
    expect(rows[2]!.payload).toEqual({ supplier_id: s.id, unit: 'GOLD', karat: 'K21', delta: '30.000', before: '0.000', after: '30.000', reason: 'purchase', purchase_id: o.id });
    expect(rows[3]!.payload).toMatchObject({ payment_mode: 'GOLD', total_cash_due: '0.00', total_grams_due_by_karat: { K21: '50.000' }, cash_paid_at_creation: '0.00', grams_paid_at_creation_by_karat: { K21: '20.000' }, items: 1 });
    await chainOk();
  });

  it("a pure-gold item's lot_id is always the SUPPLIER lot made by this purchase", async () => {
    const s = await addSupplier(h.db);
    const drawn = await addLot(h.db, { karat: 'K21', weightGrams: '5.000', weightRemainingGrams: '5.000' });
    const before = await ledgerCount();
    const res = await buy(s.id, {
      payment_mode: 'MIXED', total_cash_due: '500.00', total_grams_due_by_karat: { K21: '5' }, gold_payments_at_creation: [{ lot_id: drawn.id, grams: '5', karat: 'K21' }],
      items: [{ item_kind: 'PURE_GOLD', weight_grams: '12.345', karat: 'K21', unit_cost_usd: '500.00', notes: 'bar', quantity: 4 }],
    });
    const o = out(res);
    const item = o.items[0]!;
    expect(item).toMatchObject({ lot_id: expect.any(String), quantity: null, weight_grams: '12.345', karat: 'K21' });
    expect(item.lot_id).not.toBe(drawn.id);
    expect(await lotRow(item.lot_id!)).toMatchObject({
      source: 'SUPPLIER', sourceRefType: 'supplier_purchase', sourceRefId: o.id, karat: 'K21', weightGrams: '12.345', weightRemainingGrams: '12.345',
      costBasisUsd: '500.00', notes: `From supplier purchase ${o.id}`, isDepleted: false,
    });
    expect(await lotRow(drawn.id)).toMatchObject({ weightRemainingGrams: '0.000', isDepleted: true });
    const created = (await ledgerRows(h.db)).slice(before).find((r) => r.eventType === INVENTORY_EVENT.LOT_CREATED)!;
    expect(created.payload).toEqual({ karat: 'K21', weight_grams: '12.345', source: 'SUPPLIER', cost_basis_usd: '500.00', from_purchase_id: o.id });
    const { rows } = await h.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM supplier_purchase_items i JOIN gold_lots l ON l.id = i.lot_id
       WHERE l.source <> 'SUPPLIER' OR l.source_ref_type <> 'supplier_purchase' OR l.source_ref_id <> i.purchase_id`);
    expect(rows[0]!.n).toBe(0);
  });
});

type Fixtures = { s: string; inactive: string; l18: string; l21: string; depleted: string; coin: string; bar: string; full: string };
type Refusal = { name: string; body: (f: Fixtures) => unknown; detail: (f: Fixtures) => string; status?: number; supplier?: (f: Fixtures) => string };
const draw = (lot: string, grams: string, karat = 'K21') => ({ lot_id: lot, grams, karat });
const gold = (due: Record<string, string>, draws: unknown[], items: unknown[] = []) => ({ payment_mode: 'GOLD', total_grams_due_by_karat: due, gold_payments_at_creation: draws, items });
type CostLine = { unit_cost_usd?: string; quantity?: number };
/** A CASH purchase; its due defaults to what the items cost (audit #9: CASH refuses a due that does not match the items). */
const cashItems = (items: unknown[], due?: string) => ({
  payment_mode: 'CASH',
  total_cash_due: due ?? (items as CostLine[]).reduce((s, i) => s + Number(i.unit_cost_usd ?? 0) * (i.quantity ?? 1), 0).toFixed(2),
  items,
});
const product = (spec: unknown, cost = '100.00') => ({ item_kind: 'PRODUCT', unit_cost_usd: cost, product: spec });
const SPEC_KEYS = ['name_en', 'category', 'karat', 'weight_grams', 'margin_percent', 'making_charge'];
/** The ring without SPEC_KEYS[i] and every key after it: the first missing key in Python's order is SPEC_KEYS[i]. */
const withoutFrom = (i: number) => Object.fromEntries(Object.entries(ring({ name_ar: 'x' })).filter(([k]) => !SPEC_KEYS.slice(i).includes(k)));
const fixed = (text: string) => () => text;

const REFUSALS: Refusal[] = [
  { name: 'an unknown supplier → 404', supplier: () => 'nope', body: () => ({ payment_mode: 'CASH' }), status: 404, detail: fixed('Supplier not found or inactive') },
  { name: 'an inactive supplier → 404', supplier: (f) => f.inactive, body: () => ({ payment_mode: 'CASH' }), status: 404, detail: fixed('Supplier not found or inactive') },
  { name: "payment_mode 'cash'", body: () => ({ payment_mode: 'cash' }), detail: fixed("Invalid payment_mode 'cash'") },
  { name: 'cash paid above the due (printed at 2)', body: () => ({ payment_mode: 'CASH', total_cash_due: '100', cash_paid_at_creation: '500' }), detail: fixed('cash_paid_at_creation (500.00) exceeds total_cash_due (100.00)') },
  { name: "CASH with a gold due of '0' (Python's truthiness)", body: () => ({ payment_mode: 'CASH', total_grams_due_by_karat: { K21: '0' } }), detail: fixed('CASH payment_mode rejects any gold payments or gold dues') },
  { name: 'CASH with a gold payment', body: (f) => ({ payment_mode: 'CASH', gold_payments_at_creation: [draw(f.l21, '1')] }), detail: fixed('CASH payment_mode rejects any gold payments or gold dues') },
  { name: 'GOLD with a cash due', body: () => ({ payment_mode: 'GOLD', total_cash_due: '10' }), detail: fixed('GOLD payment_mode rejects any cash dues or cash payments') },
  { name: "a due key 'K99'", body: () => gold({ K21: '1', K99: '1' }, []), detail: fixed("Invalid karat 'K99'") },
  { name: "a gold payment's karat 'k21'", body: (f) => gold({ K21: '5' }, [draw(f.l21, '1', 'k21')]), detail: fixed("Invalid karat 'k21'") },
  { name: 'an unknown lot → 404', body: () => gold({ K21: '5' }, [draw('nope', '1')]), status: 404, detail: fixed('Lot nope not found') },
  { name: 'a K18 lot claimed as K21', body: (f) => gold({ K21: '5' }, [draw(f.l18, '1')]), detail: (f) => `Lot ${f.l18} is K18, payment claims K21` },
  { name: 'a depleted lot', body: (f) => gold({ K21: '5' }, [draw(f.depleted, '1')]), detail: (f) => `Lot ${f.depleted} is depleted` },
  { name: 'more grams than the lot holds', body: (f) => gold({ K21: '40' }, [draw(f.l21, '31')]), detail: (f) => `Insufficient grams in lot ${f.l21}: requested 31.000, remaining 30.000` },
  // due 30: without the in-memory planning both draws pass the plan and the overpay text (40 > 30) comes first
  { name: 'a lot drawn twice sees its first draw', body: (f) => gold({ K21: '30' }, [draw(f.l21, '20'), draw(f.l21, '20')]), detail: (f) => `Insufficient grams in lot ${f.l21}: requested 20.000, remaining 10.000` },
  { name: 'a lot drained by its first draw is depleted for the second', body: (f) => gold({ K21: '31' }, [draw(f.l21, '30'), draw(f.l21, '1')]), detail: (f) => `Lot ${f.l21} is depleted` },
  {
    name: "the overpay text prints the karat once: 'Gold paid 25.000 K21 exceeds total due 20.000 K21 on this purchase'",
    body: (f) => gold({ K21: '20' }, [draw(f.l21, '10'), draw(f.l21, '15')]),
    detail: fixed('Gold paid 25.000 K21 exceeds total due 20.000 K21 on this purchase'),
  },
  { name: 'gold paid in a karat with no due', body: (f) => gold({ K21: '1' }, [draw(f.l18, '1', 'K18')]), detail: fixed('Gold paid 1.000 K18 exceeds total due 0.000 K18 on this purchase') },
  { name: "item_kind 'RING'", body: () => cashItems([{ item_kind: 'RING', unit_cost_usd: '1' }]), detail: fixed("Invalid item_kind 'RING'") },
  { name: 'PURE_GOLD without a karat', body: () => cashItems([{ item_kind: 'PURE_GOLD', weight_grams: '1', unit_cost_usd: '1' }]), detail: fixed('PURE_GOLD item requires weight_grams and karat') },
  { name: "PURE_GOLD with karat ''", body: () => cashItems([{ item_kind: 'PURE_GOLD', weight_grams: '1', karat: '', unit_cost_usd: '1' }]), detail: fixed('PURE_GOLD item requires weight_grams and karat') },
  { name: "PURE_GOLD with karat '21K'", body: () => cashItems([{ item_kind: 'PURE_GOLD', weight_grams: '1', karat: '21K', unit_cost_usd: '1' }]), detail: fixed("Invalid karat '21K'") },
  { name: 'COIN without a quantity', body: (f) => cashItems([{ item_kind: 'COIN', coin_type_id: f.coin, unit_cost_usd: '1' }]), detail: fixed('COIN item requires coin_type_id and quantity') },
  { name: 'OUNCE without a type', body: () => cashItems([{ item_kind: 'OUNCE', quantity: 1, unit_cost_usd: '1' }]), detail: fixed('OUNCE item requires ounce_type_id and quantity') },
  { name: 'an unknown coin type → 404', body: () => cashItems([{ item_kind: 'COIN', coin_type_id: 'nope', quantity: 1, unit_cost_usd: '1' }]), status: 404, detail: fixed('Coin type nope not found') },
  { name: 'an unknown ounce type → 404', body: () => cashItems([{ item_kind: 'OUNCE', ounce_type_id: 'nope', quantity: 1, unit_cost_usd: '1' }]), status: 404, detail: fixed('Ounce type nope not found') },
  { name: "{} → 'PRODUCT item requires `product` spec'", body: () => cashItems([product({})]), detail: fixed('PRODUCT item requires `product` spec') },
  { name: 'a PRODUCT with no spec', body: () => cashItems([{ item_kind: 'PRODUCT', unit_cost_usd: '1' }]), detail: fixed('PRODUCT item requires `product` spec') },
  { name: "a spec of unknown keys only is not empty (Python's truthiness) → missing 'name_en'", body: () => cashItems([product({ on_hand_qty: 5 })]), detail: fixed("PRODUCT item `product` missing 'name_en'") },
  ...SPEC_KEYS.map((k, i): Refusal => ({
    name: `without ${k}${i < 5 ? ' and the keys after it' : ''} → 'PRODUCT item \`product\` missing '${k}''`,
    body: () => cashItems([product(withoutFrom(i))]),
    detail: fixed(`PRODUCT item \`product\` missing '${k}'`),
  })),
  { name: "a spec karat 'K99'", body: () => cashItems([product(ring({ karat: 'K99' }))]), detail: fixed("Invalid karat 'K99'") },
  {
    name: "GOLD mode, a 10.000 g K21 ring at 1000.00 with stone 200.00 → 422 'Stone cost 200.00 is above the purchase's cash due 0.00.'; nothing written",
    body: () => gold({}, [], [product(ring({ stone_cost_usd: '200' }), '1000.00')]),
    detail: fixed("Stone cost 200.00 is above the purchase's cash due 0.00."),
  },
  { name: "CASH, due 150.00, the same ring → 422 '… cash due 150.00.'", body: () => cashItems([product(ring({ stone_cost_usd: '200' }), '1000.00')], '150'), detail: fixed("Stone cost 200.00 is above the purchase's cash due 150.00.") },
  { name: 'two rings whose stones together pass the due', body: () => cashItems([product(ring({ stone_cost_usd: '100' })), product(ring({ stone_cost_usd: '60.5' }))], '160'), detail: fixed("Stone cost 160.50 is above the purchase's cash due 160.00.") },
  { name: "stone 1000.01 on a 1000.00 piece → 'Stone cost 1000.01 is above the item's cost 1000.00.'", body: () => cashItems([product(ring({ stone_cost_usd: '1000.01' }), '1000')], '2000'), detail: fixed("Stone cost 1000.01 is above the item's cost 1000.00.") },
  {
    name: "2,000,000 Liras of 8.000 g → 422 'Purchase is too large: weight_grams 16000000.000 is above 9999999.999.', nothing written",
    body: (f) => cashItems([{ item_kind: 'COIN', coin_type_id: f.coin, quantity: 2_000_000, unit_cost_usd: '1' }]),
    detail: fixed('Purchase is too large: weight_grams 16000000.000 is above 9999999.999.'),
  },
  {
    name: 'two lines on one coin type that together pass int4 → on_hand_qty',
    body: (f) => cashItems([{ item_kind: 'COIN', coin_type_id: f.full, quantity: 600, unit_cost_usd: '1' }, { item_kind: 'COIN', coin_type_id: f.full, quantity: 48, unit_cost_usd: '1' }]),
    detail: fixed('Purchase is too large: on_hand_qty 2147483648 is above 2147483647.'),
  },
  { name: "an unknown category_id → 422 'Category not found', nothing written", body: () => cashItems([product(ring({ category_id: 'nope' }))]), detail: fixed('Category not found') },
];

describe('refusals', () => {
  let f: Fixtures;
  beforeAll(async () => {
    f = {
      s: (await addSupplier(h.db)).id,
      inactive: (await addSupplier(h.db, { isActive: false })).id,
      l18: (await addLot(h.db, { karat: 'K18' })).id,
      l21: (await addLot(h.db, { karat: 'K21', weightGrams: '30.000', weightRemainingGrams: '30.000' })).id,
      depleted: (await addLot(h.db, { karat: 'K21', weightRemainingGrams: '0.000', isDepleted: true })).id,
      coin: (await addUnitType(h.db, 'COIN', { weightGrams: '8.000' })).id,
      bar: (await addUnitType(h.db, 'OUNCE')).id,
      full: (await addUnitType(h.db, 'COIN', { onHandQty: 2_147_483_000 })).id,
    };
  });

  it.each(REFUSALS)('$name', async (c) => {
    const before = await state();
    const res = await buy(c.supplier ? c.supplier(f) : f.s, c.body(f));
    expect(res.statusCode).toBe(c.status ?? 422);
    expect(detail(res)).toBe(c.detail(f));
    expect(await state()).toEqual(before);
  });

  it('two lines on one coin type that together reach exactly int4 → 201, on hand 2147483647', async () => {
    const coin = (await addUnitType(h.db, 'COIN', { onHandQty: 2_147_483_000 })).id;
    const res = await buy(f.s, cashItems([{ item_kind: 'COIN', coin_type_id: coin, quantity: 600, unit_cost_usd: '1' }, { item_kind: 'COIN', coin_type_id: coin, quantity: 47, unit_cost_usd: '1' }]));
    expect(res.statusCode).toBe(201);
    expect(await coinQty(coin)).toBe(2_147_483_647);
  });

  it('a line on a nearly full coin type and one on another type count their stock apart → 201', async () => {
    const full = (await addUnitType(h.db, 'COIN', { onHandQty: 2_147_483_000 })).id;
    const other = (await addUnitType(h.db, 'COIN', { onHandQty: 0 })).id;
    const res = await buy(f.s, cashItems([{ item_kind: 'COIN', coin_type_id: full, quantity: 600, unit_cost_usd: '1' }, { item_kind: 'COIN', coin_type_id: other, quantity: 48, unit_cost_usd: '1' }]));
    expect(res.statusCode).toBe(201);
    expect([await coinQty(full), await coinQty(other)]).toEqual([2_147_483_600, 48]);
  });

  it('two faults: an inactive supplier with payment_mode BOGUS → the 404', async () => {
    const res = await buy(f.inactive, { payment_mode: 'BOGUS' });
    expect([res.statusCode, detail(res)]).toEqual([404, 'Supplier not found or inactive']);
  });

  it('a bad item_kind after an over-paid karat → the overpay text', async () => {
    const res = await buy(f.s, gold({ K21: '1' }, [draw(f.l21, '2')], [{ item_kind: 'BAD', unit_cost_usd: '1' }]));
    expect(detail(res)).toBe('Gold paid 2.000 K21 exceeds total due 1.000 K21 on this purchase');
  });
});

describe('the line quantity', () => {
  it.each([
    [0, 'greater_than'],
    [2_147_483_648, 'less_than_equal'],
  ])('%i → 422 %s at the line quantity', async (quantity, type) => {
    const res = await buy((await addSupplier(h.db)).id, cashItems([{ item_kind: 'COIN', coin_type_id: 'x', quantity, unit_cost_usd: '1' }], '1.00')); // the schema refuses first
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toMatchObject([{ type, loc: ['body', 'items', 0, 'quantity'] }]);
  });
});

describe('the PRODUCT spec', () => {
  it("weight_grams -1 → 422 at ['body','items',0,'product','weight_grams']", async () => {
    const res = await buy((await addSupplier(h.db)).id, cashItems([product(ring({ weight_grams: '-1' }))]));
    expect(res.statusCode).toBe(422);
    expect(issues(res)).toMatchObject([{ type: 'greater_than', loc: ['body', 'items', 0, 'product', 'weight_grams'] }]);
  });

  it('a non-http photo → 422 before anything runs', async () => {
    const res = await buy((await addSupplier(h.db)).id, cashItems([product(ring({ photos: [{ url: 'ftp://x/y.jpg' }] }))]));
    expect(issues(res)).toMatchObject([{ type: 'url_scheme', loc: ['body', 'items', 0, 'product', 'photos', 0, 'url'] }]);
  });

  it('on_hand_qty 5 and cost_basis_usd in the spec are ignored: 1 on hand, cost = unit cost', async () => {
    const c = await addCategory(h.db);
    const spec = ring({ on_hand_qty: 5, cost_basis_usd: '1.00', status: 'SOLD', name_ar: 'خاتم', category_id: c.id, photos: [{ url: 'https://x.test/r.jpg', isHero: true }] });
    const res = await buy((await addSupplier(h.db)).id, cashItems([product(spec, '600.00')]));
    expect(res.statusCode).toBe(201);
    const [p] = await h.db.select().from(products).where(eq(products.id, out(res).items[0]!.product_id!));
    expect(p).toMatchObject({ onHandQty: 1, costBasisUsd: '600.00', status: 'AVAILABLE', nameAr: 'خاتم', categoryId: c.id, photos: [{ url: 'https://x.test/r.jpg', isHero: true }] });
  });

  it("stone 200.00 on a 1000.00 piece, due 1000.00 → 201; the piece costs 800.00 with stone 200.00 (the STONE_INVENTORY and METAL_INVENTORY lines are Task 5's)", async () => {
    const res = await buy((await addSupplier(h.db)).id, cashItems([product(ring({ stone_cost_usd: '200' }), '1000.00')]));
    expect(res.statusCode).toBe(201);
    const [p] = await h.db.select().from(products).where(eq(products.id, out(res).items[0]!.product_id!));
    expect([p!.costBasisUsd, p!.stoneCostUsd]).toEqual(['800.00', '200.00']);
  });
});

describe('CASH: the item costs are the cash due (audit #9)', () => {
  it('a due that does not match the items → 422 naming both; nothing written', async () => {
    const s = await addSupplier(h.db);
    const before = (await h.db.select().from(products)).length;
    const res = await buy(s.id, cashItems([product(ring(), '1000.00')], '1200.00'));
    expect([res.statusCode, detail(res)]).toEqual([422, 'The item costs add up to 1000.00, but total_cash_due is 1200.00. They must match.']);
    expect((await h.db.select().from(products)).length).toBe(before);
  });

  it('coins count unit cost × quantity; a CASH bill with no items is still free to carry any due', async () => {
    const s = await addSupplier(h.db);
    const coin = (await addUnitType(h.db, 'COIN')).id;
    expect((await buy(s.id, cashItems([{ item_kind: 'COIN', coin_type_id: coin, quantity: 3, unit_cost_usd: '60.00' }], '180.00'))).statusCode).toBe(201);
    expect((await buy(s.id, { payment_mode: 'CASH', total_cash_due: '250.00', items: [] })).statusCode).toBe(201);
  });
});

describe('at most 500 lines (re-audit)', () => {
  it('501 items → 422 before any lock or write', async () => {
    const s = await addSupplier(h.db);
    const coin = (await addUnitType(h.db, 'COIN')).id;
    const line = { item_kind: 'COIN', coin_type_id: coin, quantity: 1, unit_cost_usd: '1.00' };
    const res = await buy(s.id, cashItems(Array.from({ length: 501 }, () => line), '501.00'));
    expect(res.statusCode).toBe(422);
    expect(await purchasesOf(s.id)).toHaveLength(0);
  });
});

describe('the purchase row', () => {
  it('trade_markup_per_gram 0 → the payload holds null', async () => {
    const s = await addSupplier(h.db);
    const payloads: unknown[] = [];
    for (const markup of ['0', '1.25']) {
      const res = await buy(s.id, { payment_mode: 'CASH', trade_markup_per_gram: markup });
      expect((res.json() as { trade_markup_per_gram: string }).trade_markup_per_gram).toBe(markup === '0' ? '0.0000' : '1.2500');
      payloads.push((await ledgerRows(h.db, INVENTORY_EVENT.SUPPLIER_PURCHASE)).find((r) => r.refId === out(res).id)!.payload);
    }
    expect(payloads.map((p) => (p as { trade_markup_per_gram: unknown }).trade_markup_per_gram)).toEqual([null, '1.2500']);
  });

  it('occurred_at sent is stored; absent → now', async () => {
    const s = await addSupplier(h.db);
    const sent = await buy(s.id, { payment_mode: 'CASH', occurred_at: '2026-03-31T22:30:00Z' });
    expect(new Date(out(sent).occurred_at).toISOString()).toBe('2026-03-31T22:30:00.000Z');
    const absent = await buy(s.id, { payment_mode: 'CASH' });
    expect(Math.abs(new Date(out(absent).occurred_at).getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('occurred_at null → stored as now; the entry is dated today (Beirut)', async () => {
    const s = await addSupplier(h.db);
    const { purchase, doc } = await h.db.transaction(async (tx) => createPurchase(tx, s.id, purchaseBody.parse({ payment_mode: 'CASH', occurred_at: null }), await firstUserId(h.db)));
    expect(purchase.occurredAt).not.toBeNull();
    expect(doc.occurredAt).toBe(purchase.occurredAt);
    const { rows } = await h.db.execute<{ today: string; age: number }>(
      sql`SELECT (now() AT TIME ZONE 'Asia/Beirut')::date::text AS today, extract(epoch FROM now() - ${purchase.occurredAt}::timestamptz)::float AS age`,
    );
    expect(Math.abs(rows[0]!.age)).toBeLessThan(60);
    expect(beirutDate(doc.occurredAt)).toBe(rows[0]!.today);
  });

  it('the doc Task 5 posts: cash at 2, grams at 3 in first-seen order, one entry per line with cost = unit cost × (quantity ?? 1) and its stone', async () => {
    const s = await addSupplier(h.db);
    const lot = await addLot(h.db, { karat: 'K18', weightGrams: '9.000', weightRemainingGrams: '9.000' });
    const lira = await addUnitType(h.db, 'COIN', { karat: 'K22', weightGrams: '4.000' });
    const body = purchaseBody.parse({
      payment_mode: 'MIXED', total_cash_due: '1000', cash_paid_at_creation: '250.5', total_grams_due_by_karat: { K21: '3', K18: '2' },
      gold_payments_at_creation: [draw(lot.id, '1.5', 'K18')],
      items: [{ item_kind: 'COIN', coin_type_id: lira.id, quantity: 3, unit_cost_usd: '20.10' }, product(ring({ stone_cost_usd: '15' }), '300'), { item_kind: 'PURE_GOLD', weight_grams: '2', karat: 'K18', unit_cost_usd: '0' }],
    });
    const { doc, purchase } = await h.db.transaction(async (tx) => createPurchase(tx, s.id, body, await firstUserId(h.db)));
    expect(doc).toEqual({
      id: purchase.id, occurredAt: purchase.occurredAt, totalCashDue: '1000.00', cashPaid: '250.50', gramsDue: { K21: '3.000', K18: '2.000' }, gramsPaid: { K18: '1.500' },
      items: [
        { karat: 'K22', grams: '12.000', cost: '60.30', stone: '0.00' },
        { karat: 'K21', grams: '10.000', cost: '300.00', stone: '15.00' },
        { karat: 'K18', grams: '2.000', cost: '0.00', stone: '0.00' },
      ],
    });
    expect(Object.keys(doc.gramsDue)).toEqual(['K21', 'K18']);
  });
});

/** R11: a request waiting on its lot holds no supplier yet, because lots come first in the lock order. */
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
  it("two purchases drawing 6.000 g each on one 10.000 g lot (two suppliers) → one 201, one 422 'Insufficient grams … remaining 4.000'", async () => {
    const [a, b] = [await addSupplier(h.db), await addSupplier(h.db)];
    const lot = await addLot(h.db, { karat: 'K21', weightGrams: '10.000', weightRemainingGrams: '10.000' });
    const body = gold({ K21: '6' }, [draw(lot.id, '6')]);
    const hold = await holdRowLock(h.url, 'gold_lots', lot.id);
    let sent: Array<Promise<Res>>;
    try {
      sent = [buy(a.id, body), buy(b.id, body)];
      await waitForLockWaiters(h.url, 2, 'gold_lots');
      for (const s of [a, b]) await supplierFree(s.id);
    } finally {
      await hold.release();
    }
    const res = await Promise.all(sent);
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(detail(res.find((r) => r.statusCode === 422)!)).toBe(`Insufficient grams in lot ${lot.id}: requested 6.000, remaining 4.000`);
    expect(await lotRow(lot.id)).toMatchObject({ weightRemainingGrams: '4.000', isDepleted: false });
    expect(await h.db.$count(goldLotConsumptions, eq(goldLotConsumptions.lotId, lot.id))).toBe(1);
    expect((await purchasesOf(a.id)).length + (await purchasesOf(b.id)).length).toBe(1);
    await chainOk();
  });

  it('two purchases naming coin types [A, B] and [B, A] → both 201, no 40P01', async () => {
    const [s1, s2] = [await addSupplier(h.db), await addSupplier(h.db)];
    // B goes in first, so heap order differs from id order (R12)
    const b = await addUnitType(h.db, 'COIN', { id: `zb-${newId()}`, onHandQty: 0 });
    const a = await addUnitType(h.db, 'COIN', { id: `za-${newId()}`, onHandQty: 0 });
    const body = (ids: string[]) => cashItems(ids.map((id) => ({ item_kind: 'COIN', coin_type_id: id, quantity: 1, unit_cost_usd: '1.00' })), '2.00');
    const res = await race(h, 'coin_types', a.id, () => [buy(s1.id, body([a.id, b.id])), buy(s2.id, body([b.id, a.id]))]);
    expect(res.map((r) => r.statusCode)).toEqual([201, 201]);
    expect([await coinQty(a.id), await coinQty(b.id)]).toEqual([2, 2]);
    await chainOk();
  });

  const deactivate = (id: string) => h.app.inject({ method: 'PATCH', url: `/api/suppliers/${id}`, headers: { cookie: admin }, payload: { is_active: false } });

  it('a purchase and a deactivation of the same supplier, purchase first → 201, then 409 naming 1 balance', async () => {
    const s = await addSupplier(h.db);
    const [p, d] = await queued(h, 'suppliers', s.id, () => buy(s.id, { payment_mode: 'CASH', total_cash_due: '100.00' }), () => deactivate(s.id));
    expect(p.statusCode).toBe(201);
    expect([d.statusCode, detail(d)]).toEqual([409, 'Cannot deactivate supplier with 1 non-zero balance(s). Settle outstanding debt first.']);
    expect(await balance(s.id, 'CASH', '')).toBe('100.000');
    await chainOk();
  });

  it('a purchase and a deactivation of the same supplier, deactivation first → 200, then 404', async () => {
    const s = await addSupplier(h.db);
    const [d, p] = await queued(h, 'suppliers', s.id, () => deactivate(s.id), () => buy(s.id, { payment_mode: 'CASH', total_cash_due: '100.00' }));
    expect(d.statusCode).toBe(200);
    expect([p.statusCode, detail(p)]).toEqual([404, 'Supplier not found or inactive']);
    expect(await purchasesOf(s.id)).toEqual([]);
    expect(await balance(s.id, 'CASH', '')).toBeUndefined();
    await chainOk();
  });

  it("two growBalance calls on a new (supplier, CASH, '') key from two transactions → 5.000 + 3.000 = 8.000, no 23505", async () => {
    const s = await addSupplier(h.db);
    const key = { supplierId: s.id, unit: 'CASH' as const, karat: '' };
    let inserted!: () => void;
    let release!: () => void;
    const firstIn = new Promise<void>((r) => (inserted = r));
    const gate = new Promise<void>((r) => (release = r));
    const first = h.db.transaction(async (tx) => {
      const r = await growBalance(tx, key, '5.000');
      inserted();
      await gate;
      return r;
    });
    await firstIn;
    const second = h.db.transaction((tx) => growBalance(tx, key, '3.000'));
    try {
      await waitForLockWaiters(h.url, 1, 'supplier_balances');
    } finally {
      release();
    }
    expect(await first).toEqual({ before: '0.000', after: '5.000' });
    expect(await second).toEqual({ before: '5.000', after: '8.000' });
    expect(await balance(s.id, 'CASH', '')).toBe('8.000');
  });

  it('a purchase that draws 1.000 g and buys a ring in category C does not hold the inventory head while it waits for C', async () => {
    const s = await addSupplier(h.db);
    const c = await addCategory(h.db);
    const lot = await addLot(h.db, { karat: 'K21' });
    // hardDelete's lock on C; at release, the head must be free: lock_timeout turns a held head into 55P03
    const hold = await holdRowLock(h.url, 'categories', c.id, async (pc) => {
      await pc.query("SET LOCAL lock_timeout = '1s'");
      await pc.query("SELECT 1 FROM inventory_ledger_chain_head WHERE id = '1' FOR UPDATE");
    });
    let res: Promise<Res>;
    try {
      res = buy(s.id, {
        payment_mode: 'MIXED', total_cash_due: '100.00', cash_paid_at_creation: '100.00', total_grams_due_by_karat: { K21: '1' },
        gold_payments_at_creation: [draw(lot.id, '1')], items: [product(ring({ category_id: c.id }))],
      });
      await waitForLockWaiters(h.url, 1, 'products');
    } finally {
      await hold.release();
    }
    expect((await res).statusCode).toBe(201);
    await chainOk();
  });

  it('with a purchase held up on the inventory head: heldNoKeyUpdate on its supplier, its drawn lot and its coin type', async () => {
    const s = await addSupplier(h.db);
    const lot = await addLot(h.db, { karat: 'K21' });
    const coin = await addUnitType(h.db, 'COIN', { onHandQty: 0 });
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: Promise<Res>;
    try {
      res = buy(s.id, {
        payment_mode: 'MIXED', total_cash_due: '10.00', total_grams_due_by_karat: { K21: '1' }, gold_payments_at_creation: [draw(lot.id, '1')],
        items: [{ item_kind: 'COIN', coin_type_id: coin.id, quantity: 1, unit_cost_usd: '10.00' }],
      });
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'suppliers', s.id);
      await heldNoKeyUpdate(h.url, 'gold_lots', lot.id);
      await heldNoKeyUpdate(h.url, 'coin_types', coin.id);
    } finally {
      await hold.release();
    }
    expect((await res).statusCode).toBe(201);
  });

  it('a PRODUCT line carrying a stray coin_type_id locks no coin type', async () => {
    const s = await addSupplier(h.db);
    const coin = await addUnitType(h.db, 'COIN');
    const hold = await holdRowLock(h.url, 'inventory_ledger_chain_head', '1');
    let res: Promise<Res>;
    try {
      res = buy(s.id, cashItems([{ ...product(ring()), coin_type_id: coin.id }]));
      await waitForLockWaiters(h.url, 1, 'inventory_ledger_chain_head');
      await heldNoKeyUpdate(h.url, 'suppliers', s.id);
      const c = new pg.Client({ connectionString: h.url });
      await c.connect();
      try {
        expect((await c.query('SELECT 1 FROM coin_types WHERE id = $1 FOR UPDATE NOWAIT', [coin.id])).rowCount).toBe(1);
      } finally {
        await c.end();
      }
    } finally {
      await hold.release();
    }
    expect((await res).statusCode).toBe(201);
  });
});
