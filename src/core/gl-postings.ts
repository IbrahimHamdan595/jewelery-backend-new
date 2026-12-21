import type { Tx } from '../db/client.js';
import type { SystemKey } from './coa.js';
import { beirutDate } from './daterange.js';
import { SOURCE, findLiveEntry, findReversal, lockGlChain, postEntry, reverseEntry, systemAccountIds, type PostedEntry } from './gl.js';
import { settlementLegs, type Leg, type SettleAllocation, type TenderKey } from './gl-fx.js';
import { total, type GlLineIn } from './gl-lines.js';
import { HttpError } from './http-errors.js';
import type { Karat } from './karat.js';
import { Dec, fixedHalfEven, roundHalfEven, type DecInput } from './money.js';
import { getSettings } from './settings.js';

// Python's gl_postings.py mappers. Amounts are strings; instants are timestamptz text. Each entry is dated on the
// Beirut day of its document's instant (G9). Every rounding is half-even, where Python quantizes (P10).

export type PaymentMethod = 'CASH' | 'CARD' | 'MIXED' | 'CREDIT';
/** One order line. `costBasisUsd` is the metal cost of its whole quantity (order_items.cost_basis_usd). */
export type SaleItem = { karat: Karat; weightGrams: string; quantity: number; makingCharge: string; costBasisUsd: string; stoneCostAtSale: string | null };
export type SaleDoc = {
  id: string;
  orderNumber: string;
  createdAt: string;
  paymentMethod: PaymentMethod;
  subtotal: string;
  discountAmount: string;
  vatAmount: string;
  totalUsd: string;
  items: SaleItem[];
};
/**
 * One refund event on one line (P3). `seq` is the line's cumulative refunded quantity after it. `value`, `discount`,
 * `vat` and `cash` are the handler's drops in subtotal, discount, VAT and total, so the cash line equals the drawer.
 */
export type ItemRefundDoc = {
  order: { id: string; orderNumber: string; paymentMethod: PaymentMethod };
  item: SaleItem & { id: string };
  qty: number;
  seq: number;
  value: string;
  discount: string;
  vat: string;
  cash: string;
  at: string;
};
export type SaleVoidDoc = { order: { id: string; orderNumber: string }; at: string };
export type BuybackDoc = { id: string; occurredAt: string; karat: Karat | null; weightGrams: string | null; buyPriceUsd: string };
export type MeltDoc = { id: string; occurredAt: string; fromKarat: Karat; fromGrams: string; toKarat: Karat; toGrams: string; costUsd: string };
export type AdjustmentDoc = { id: string; occurredAt: string; karat: Karat | null; grams: string | null; costUsd: string };
export type SupplierPaymentDoc = { id: string; paidAt: string; unit: 'CASH' | 'GOLD'; karat: Karat | null; amount: string };
/** Built by createPurchase (Phase 11 Task 3): cash at 2 places, grams at 3; one item per purchase line, cost = unit cost × (quantity ?? 1). */
export type SupplierPurchaseDoc = {
  id: string;
  occurredAt: string;
  totalCashDue: string;
  cashPaid: string;
  gramsDue: Partial<Record<Karat, string>>;
  gramsPaid: Partial<Record<Karat, string>>;
  items: { karat: Karat; grams: string; cost: string; stone: string }[];
};

type Ids<K extends SystemKey> = Record<K, string>;

// R16, Python's column split: a MONEY line sets base and money alike; a DUAL line sets base and grams, money stays 0.
const moneyDr = (accountId: string, x: DecInput, memo: string): GlLineIn => ({ accountId, baseDebit: x, moneyDebit: x, memo });
const moneyCr = (accountId: string, x: DecInput, memo: string): GlLineIn => ({ accountId, baseCredit: x, moneyCredit: x, memo });
const dualDr = (accountId: string, base: DecInput, grams: DecInput, karat: Karat | null, memo: string): GlLineIn => ({
  accountId,
  baseDebit: base,
  metalDebitGrams: grams,
  karat,
  memo,
});
const dualCr = (accountId: string, base: DecInput, grams: DecInput, karat: Karat | null, memo: string): GlLineIn => ({
  accountId,
  baseCredit: base,
  metalCreditGrams: grams,
  karat,
  memo,
});

const positive = (x: DecInput): boolean => new Dec(x).gt(0);
const q2 = (x: DecInput): string => fixedHalfEven(x, 2);

const CASH_KEY = { CASH: 'CASH', CARD: 'CREDIT_CARD_CLEARING', MIXED: 'CASH', CREDIT: 'AR' } as const satisfies Record<PaymentMethod, SystemKey>;
type CashKey = (typeof CASH_KEY)[PaymentMethod];
const STONE_KEYS = ['STONE_COGS', 'STONE_INVENTORY'] as const;
// Python resolves these in this order, so the first missing one names the 422; the stone pair only when a stone posts.
const SALE_KEYS = ['SALES_REVENUE', 'MAKING_CHARGE_REVENUE', 'VAT_PAYABLE', 'SALES_DISCOUNTS', 'METAL_COGS', 'METAL_INVENTORY'] as const;
const REFUND_KEYS = ['SALES_REVENUE', 'MAKING_CHARGE_REVENUE', 'VAT_PAYABLE', 'METAL_COGS', 'METAL_INVENTORY', 'SALES_DISCOUNTS'] as const;
type SaleKey = CashKey | (typeof SALE_KEYS)[number] | (typeof STONE_KEYS)[number];
type RefundKey = CashKey | (typeof REFUND_KEYS)[number] | (typeof STONE_KEYS)[number];

const saleStone = (items: SaleItem[]): string => q2(total(items.map((it) => new Dec(it.stoneCostAtSale ?? 0).times(it.quantity))));
// Python checks the refund's stone before rounding it (the sale's after); equal for scale-2 columns.
const refundStone = (d: ItemRefundDoc): Dec => new Dec(d.item.stoneCostAtSale ?? 0).times(d.qty);

function saleMoneyLines(d: SaleDoc, ids: Ids<SaleKey>): GlLineIn[] {
  const making = q2(total(d.items.map((it) => new Dec(it.makingCharge).times(it.quantity))));
  const discount = q2(d.discountAmount);
  return [
    moneyDr(ids[CASH_KEY[d.paymentMethod]], d.totalUsd, 'sale cash'),
    moneyCr(ids.SALES_REVENUE, q2(new Dec(d.subtotal).minus(making)), 'sale revenue'),
    ...(positive(making) ? [moneyCr(ids.MAKING_CHARGE_REVENUE, making, 'making charge')] : []),
    ...(positive(d.vatAmount) ? [moneyCr(ids.VAT_PAYABLE, d.vatAmount, 'output VAT')] : []),
    ...(positive(discount) ? [moneyDr(ids.SALES_DISCOUNTS, discount, 'discount allowed')] : []),
  ];
}

/** One COGS pair per karat, in first-seen order (a Map keeps insertion order, as Python's dict does). */
function cogsLines(items: SaleItem[], ids: Ids<SaleKey>): GlLineIn[] {
  const byKarat = new Map<Karat, { cost: Dec; grams: Dec }>();
  for (const it of items) {
    const agg = byKarat.get(it.karat) ?? { cost: new Dec(0), grams: new Dec(0) };
    byKarat.set(it.karat, { cost: agg.cost.plus(it.costBasisUsd), grams: agg.grams.plus(new Dec(it.weightGrams).times(it.quantity)) });
  }
  return [...byKarat].flatMap(([k, v]) => [dualDr(ids.METAL_COGS, v.cost, v.grams, k, 'metal COGS'), dualCr(ids.METAL_INVENTORY, v.cost, v.grams, k, 'metal out')]);
}

function stoneLines(items: SaleItem[], ids: Ids<SaleKey>): GlLineIn[] {
  const stone = saleStone(items);
  return positive(stone) ? [moneyDr(ids.STONE_COGS, stone, 'stone COGS'), moneyCr(ids.STONE_INVENTORY, stone, 'stone out')] : [];
}

/** Python's post_sale lines. */
export function saleLines(d: SaleDoc, ids: Ids<SaleKey>): GlLineIn[] {
  return [...saleMoneyLines(d, ids), ...cogsLines(d.items, ids), ...stoneLines(d.items, ids)];
}

function saleKeys(d: SaleDoc): SaleKey[] {
  return [CASH_KEY[d.paymentMethod], ...SALE_KEYS, ...(positive(saleStone(d.items)) ? STONE_KEYS : [])];
}

// R18: a wrong seq would silently over- or under-relieve COGS.
function assertRefundSpan(qty: number, seq: number, quantity: number): void {
  const ints = [qty, seq, quantity].every(Number.isInteger);
  if (!ints || qty < 1 || qty > seq || seq > quantity) throw new RangeError(`refund of ${qty} at seq ${seq} on a line of ${quantity}`);
}

/** The cost of units (seq − qty, seq]: cumulative, so the slices of a fully refunded line add up to its sale cost. */
function costSlice(cost: string, qty: number, seq: number, quantity: number): string {
  const upTo = (n: number) => roundHalfEven(new Dec(cost).times(n).div(quantity), 2);
  return upTo(seq).minus(upTo(seq - qty)).toFixed(2);
}

/**
 * Python's post_order_refund per-item lines, in its order, with the handler's amounts (P3). The refund leaves through
 * the sale's own cash account (R19; Python always credited CASH).
 */
export function itemRefundLines(d: ItemRefundDoc, ids: Ids<RefundKey>): GlLineIn[] {
  const { item, qty, seq } = d;
  assertRefundSpan(qty, seq, item.quantity);
  const making = q2(new Dec(item.makingCharge).times(qty));
  const discount = q2(d.discount);
  const cost = costSlice(item.costBasisUsd, qty, seq, item.quantity);
  const grams = new Dec(item.weightGrams).times(qty);
  const stone = refundStone(d);
  return [
    moneyDr(ids.SALES_REVENUE, q2(new Dec(d.value).minus(making)), 'refund revenue'),
    moneyDr(ids.VAT_PAYABLE, d.vat, 'refund VAT'),
    ...(positive(making) ? [moneyDr(ids.MAKING_CHARGE_REVENUE, making, 'refund making')] : []),
    moneyCr(ids[CASH_KEY[d.order.paymentMethod]], d.cash, 'refund cash out'),
    dualDr(ids.METAL_INVENTORY, cost, grams, item.karat, 'metal back'),
    dualCr(ids.METAL_COGS, cost, grams, item.karat, 'reverse COGS'),
    ...(positive(discount) ? [moneyCr(ids.SALES_DISCOUNTS, discount, 'reverse discount')] : []),
    ...(stone.gt(0) ? [moneyDr(ids.STONE_INVENTORY, q2(stone), 'stone back'), moneyCr(ids.STONE_COGS, q2(stone), 'reverse stone COGS')] : []),
  ];
}

const BUYBACK_KEYS = ['METAL_INVENTORY', 'CASH', 'METAL_CLEARING'] as const;
/** Gold bought for cash; the grams cross to money through METAL_CLEARING. The row's grams and price are already totals. */
export function buybackLines(d: { karat: Karat; weightGrams: string; buyPriceUsd: string }, ids: Ids<(typeof BUYBACK_KEYS)[number]>): GlLineIn[] {
  const cost = q2(d.buyPriceUsd);
  return [
    dualDr(ids.METAL_INVENTORY, cost, d.weightGrams, d.karat, 'buyback in'),
    moneyCr(ids.CASH, cost, 'buyback cash out'),
    dualCr(ids.METAL_CLEARING, '0', d.weightGrams, d.karat, 'metal acquired (clearing)'),
  ];
}

const MELT_KEYS = ['METAL_INVENTORY', 'METAL_CLEARING'] as const;
/** A karat or weight change: cost stays in METAL_INVENTORY, each karat's grams balance through METAL_CLEARING. */
export function meltLines(d: MeltDoc, ids: Ids<(typeof MELT_KEYS)[number]>): GlLineIn[] {
  const cost = q2(d.costUsd);
  return [
    dualCr(ids.METAL_INVENTORY, cost, d.fromGrams, d.fromKarat, 'melt consume'),
    dualDr(ids.METAL_CLEARING, '0', d.fromGrams, d.fromKarat, 'melt clearing A'),
    dualDr(ids.METAL_INVENTORY, cost, d.toGrams, d.toKarat, 'melt result'),
    dualCr(ids.METAL_CLEARING, '0', d.toGrams, d.toKarat, 'melt clearing B'),
  ];
}

const ADJUSTMENT_KEYS = ['ADJUSTMENT_EXPENSE', 'METAL_INVENTORY', 'METAL_CLEARING'] as const;
/** Metal lost, stolen or given away. */
export function adjustmentLines(d: { karat: Karat; grams: string; costUsd: string }, ids: Ids<(typeof ADJUSTMENT_KEYS)[number]>): GlLineIn[] {
  const cost = q2(d.costUsd);
  return [
    moneyDr(ids.ADJUSTMENT_EXPENSE, cost, 'inventory loss'),
    dualCr(ids.METAL_INVENTORY, cost, d.grams, d.karat, 'metal written off'),
    dualDr(ids.METAL_CLEARING, '0', d.grams, d.karat, 'metal loss (clearing)'),
  ];
}

const PAYMENT_KEYS = { CASH: ['AP', 'CASH'], GOLD: ['METAL_AP', 'METAL_INVENTORY'] } as const;
type PaymentKey = (typeof PAYMENT_KEYS)[keyof typeof PAYMENT_KEYS][number];
/** Cash pays AP; gold pays metal AP with inventory grams (cost-neutral). A GOLD payment without a karat is refused by the engine. */
export function supplierPaymentLines(d: SupplierPaymentDoc, ids: Ids<PaymentKey>): GlLineIn[] {
  if (d.unit === 'CASH') {
    const amount = q2(d.amount);
    return [moneyDr(ids.AP, amount, 'pay AP'), moneyCr(ids.CASH, amount, 'cash out')];
  }
  return [dualDr(ids.METAL_AP, '0', d.amount, d.karat, 'pay metal AP'), dualCr(ids.METAL_INVENTORY, '0', d.amount, d.karat, 'metal out')];
}

const PURCHASE_KEYS = ['METAL_INVENTORY', 'METAL_AP', 'PRODUCT_INVENTORY', 'AP', 'CASH', 'STONE_INVENTORY', 'METAL_CLEARING'] as const;
type PurchaseKey = (typeof PURCHASE_KEYS)[number];
const q3 = (x: DecInput): string => fixedHalfEven(x, 3);

type KaratSum = Map<Karat, Dec>;
const addTo = (m: KaratSum, k: Karat, x: DecInput): void => void m.set(k, (m.get(k) ?? new Dec(0)).plus(x));

/**
 * G2: `value` spread over the karats, each in proportion to its weight (cost net of stone, or grams when every cost is 0).
 * Cumulative slices, as costSlice: the shares add up to `value` and none is negative.
 */
function spread(value: Dec, weights: KaratSum): Map<Karat, string> {
  const sum = total([...weights.values()]);
  const out = new Map<Karat, string>();
  let before = new Dec(0);
  let paidOut = new Dec(0);
  for (const [k, w] of weights) {
    before = before.plus(w);
    const upTo = roundHalfEven(sum.isZero() ? '0' : value.times(before).div(sum), 2);
    out.set(k, upTo.minus(paidOut).toFixed(2));
    paidOut = upTo;
  }
  return out;
}

function purchaseGoods(d: SupplierPurchaseDoc): { grams: KaratSum; weights: KaratSum; stone: Dec } {
  const grams: KaratSum = new Map();
  const weights: KaratSum = new Map();
  for (const it of d.items) {
    addTo(grams, it.karat, it.grams);
    addTo(weights, it.karat, new Dec(it.cost).minus(it.stone));
  }
  const stone = total(d.items.map((it) => it.stone));
  return { grams, weights, stone };
}

function purchaseCashLines(d: SupplierPurchaseDoc, ids: Ids<PurchaseKey>, shares: Map<Karat, string>, stone: Dec): GlLineIn[] {
  const due = new Dec(d.totalCashDue);
  const owed = due.minus(d.cashPaid);
  return [
    ...(shares.size === 0 ? [moneyDr(ids.PRODUCT_INVENTORY, q2(due.minus(stone)), 'product purchase')] : []),
    ...(stone.gt(0) ? [moneyDr(ids.STONE_INVENTORY, q2(stone), 'stone inventory in')] : []),
    ...(owed.gt(0) ? [moneyCr(ids.AP, q2(owed), 'AP (net owed)')] : []),
    ...(positive(d.cashPaid) ? [moneyCr(ids.CASH, q2(d.cashPaid), 'paid at creation')] : []),
  ];
}

/** The gold owed per karat, in key order: the unpaid grams to METAL_AP, the grams paid now out of METAL_INVENTORY (cost-neutral). */
function purchaseGoldLines(d: SupplierPurchaseDoc, ids: Ids<PurchaseKey>): GlLineIn[] {
  return (Object.entries(d.gramsDue) as [Karat, string][]).flatMap(([k, due]) => {
    const paid = d.gramsPaid[k] ?? '0';
    const net = new Dec(due).minus(paid);
    return [
      ...(net.gt(0) ? [dualCr(ids.METAL_AP, '0', q3(net), k, 'metal AP (net owed)')] : []),
      ...(positive(paid) ? [dualCr(ids.METAL_INVENTORY, '0', q3(paid), k, 'metal out (paid at creation)')] : []),
    ];
  });
}

/** Per karat the goods' grams less the grams due; the difference crosses through METAL_CLEARING, as the buyback does. */
function purchaseClearing(d: SupplierPurchaseDoc, ids: Ids<PurchaseKey>, goods: KaratSum): GlLineIn[] {
  const net: KaratSum = new Map(goods);
  for (const [k, due] of Object.entries(d.gramsDue) as [Karat, string][]) addTo(net, k, new Dec(due).neg());
  return [...net].flatMap(([k, n]) => {
    if (n.isZero()) return [];
    const g = q3(n.abs());
    return [n.gt(0) ? dualCr(ids.METAL_CLEARING, '0', g, k, 'metal clearing') : dualDr(ids.METAL_CLEARING, '0', g, k, 'metal clearing')];
  });
}

/**
 * G2 (owner's rule): the goods enter METAL_INVENTORY with their karat and grams, carrying the cash price less the stone;
 * unpaid gold goes to METAL_AP by weight, and METAL_CLEARING balances the weights per karat. Cash with no items keeps Python's PRODUCT_INVENTORY line.
 * A stone above the cash due throws (R1: Task 3 refuses it first; Python clamped it to 0).
 */
export function supplierPurchaseLines(d: SupplierPurchaseDoc, ids: Ids<PurchaseKey>): GlLineIn[] {
  const { grams, weights, stone } = purchaseGoods(d);
  const cash = positive(d.totalCashDue);
  if (stone.gt(d.totalCashDue)) throw new RangeError(`stone ${q2(stone)} is above the cash due ${q2(d.totalCashDue)}`);
  const allZero = total([...weights.values()]).isZero();
  const value = cash ? new Dec(d.totalCashDue).minus(stone) : new Dec(0);
  const shares = spread(value, allZero ? grams : weights);
  const goods = [...grams].map(([k, g]) => dualDr(ids.METAL_INVENTORY, shares.get(k)!, q3(g), k, 'goods in'));
  return [...goods, ...(cash ? purchaseCashLines(d, ids, shares, stone) : []), ...purchaseGoldLines(d, ids), ...purchaseClearing(d, ids, grams)];
}

const IDENTITY = Object.fromEntries(PURCHASE_KEYS.map((k) => [k, k])) as Ids<PurchaseKey>;
/** Only the keys the lines use, in Python's resolve order (R21), so the first missing one names the 422. */
const purchaseKeys = (d: SupplierPurchaseDoc): PurchaseKey[] => {
  const used = new Set(supplierPurchaseLines(d, IDENTITY).map((l) => l.accountId));
  return PURCHASE_KEYS.filter((k) => used.has(k));
};

type AutoPost<K extends SystemKey> = {
  sourceType: string;
  sourceId: string;
  at: string;
  memo: string;
  keys: readonly K[];
  build: (ids: Ids<K>) => GlLineIn[];
  actorId: string;
  /** R17: a skip rule that reads the journal, judged under the lock. */
  skip?: (tx: Tx) => Promise<boolean>;
};

const autoPostEnabled = async (tx: Tx): Promise<boolean> => (await getSettings(tx))?.accountingAutoPostEnabled === true;

/** Flag, then the GL lock, then every check (G4): a concurrent duplicate waits here and then finds the first one. */
async function autoPost<K extends SystemKey>(tx: Tx, p: AutoPost<K>): Promise<PostedEntry | null> {
  if (!(await autoPostEnabled(tx))) return null;
  await lockGlChain(tx);
  if (await findLiveEntry(tx, p.sourceType, p.sourceId)) return null;
  if (p.skip && (await p.skip(tx))) return null;
  const lines = p.build(await systemAccountIds(tx, p.keys));
  return postEntry(tx, { entryDate: beirutDate(p.at), memo: p.memo, sourceType: p.sourceType, sourceId: p.sourceId, lines, actorId: p.actorId, openPeriod: true });
}

/** The sale's ORDER entry while it stands: none when it was never posted or is already reversed (by a void or by hand). */
async function standingSale(tx: Tx, orderId: string) {
  const sale = await findLiveEntry(tx, SOURCE.ORDER, orderId);
  return sale && !(await findReversal(tx, sale.id)) ? sale : undefined;
}

export function postSale(tx: Tx, d: SaleDoc, actorId: string): Promise<PostedEntry | null> {
  return autoPost(tx, { sourceType: SOURCE.ORDER, sourceId: d.id, at: d.createdAt, memo: `Sale ${d.orderNumber}`, keys: saleKeys(d), build: (ids) => saleLines(d, ids), actorId });
}

export function postItemRefund(tx: Tx, d: ItemRefundDoc, actorId: string): Promise<PostedEntry | null> {
  const keys: RefundKey[] = [CASH_KEY[d.order.paymentMethod], ...REFUND_KEYS, ...(refundStone(d).gt(0) ? STONE_KEYS : [])];
  return autoPost(tx, {
    sourceType: SOURCE.ORDER_REFUND,
    sourceId: `${d.item.id}:${d.seq}`,
    at: d.at,
    memo: `Refund ${d.order.orderNumber} line`,
    keys,
    build: (ids) => itemRefundLines(d, ids),
    actorId,
    skip: async (t) => !(await standingSale(t, d.order.id)),
  });
}

/**
 * Reverses the whole sale. R37: the engine cannot see item refunds by order id, so Phase 10's void handler must keep
 * Python's 400 for a PARTIALLY_REFUNDED or REFUNDED order (orders.py l. 546), or the refunded slice is reversed twice.
 */
export async function postSaleVoid(tx: Tx, d: SaleVoidDoc, actorId: string): Promise<PostedEntry | null> {
  if (!(await autoPostEnabled(tx))) return null;
  await lockGlChain(tx);
  const sale = await standingSale(tx, d.order.id);
  if (!sale) return null;
  return reverseEntry(tx, { originalId: sale.id, actorId, entryDate: beirutDate(d.at), memo: `Void ${d.order.orderNumber}`, openPeriod: true });
}

/** Nothing to post without a karat or grams (Python's `not weight_grams`). */
export function postBuyback(tx: Tx, d: BuybackDoc, actorId: string): Promise<PostedEntry | null> {
  const { karat, weightGrams } = d;
  if (karat === null || weightGrams === null || new Dec(weightGrams).isZero()) return Promise.resolve(null);
  return autoPost(tx, {
    sourceType: SOURCE.BUYBACK,
    sourceId: d.id,
    at: d.occurredAt,
    memo: 'Walk-in buyback',
    keys: BUYBACK_KEYS,
    build: (ids) => buybackLines({ karat, weightGrams, buyPriceUsd: d.buyPriceUsd }, ids),
    actorId,
  });
}

/** Nothing to post when the karat and the grams are both unchanged (compared as numbers: '5.000' is '5'). */
export function postMelt(tx: Tx, d: MeltDoc, actorId: string): Promise<PostedEntry | null> {
  if (d.fromKarat === d.toKarat && new Dec(d.fromGrams).eq(d.toGrams)) return Promise.resolve(null);
  return autoPost(tx, { sourceType: SOURCE.MELT, sourceId: d.id, at: d.occurredAt, memo: 'Melt / refining', keys: MELT_KEYS, build: (ids) => meltLines(d, ids), actorId });
}

export function postAdjustment(tx: Tx, d: AdjustmentDoc, actorId: string): Promise<PostedEntry | null> {
  const { karat, grams } = d;
  if (karat === null || grams === null || new Dec(grams).isZero()) return Promise.resolve(null);
  return autoPost(tx, {
    sourceType: SOURCE.ADJUSTMENT,
    sourceId: d.id,
    at: d.occurredAt,
    memo: 'Inventory adjustment',
    keys: ADJUSTMENT_KEYS,
    build: (ids) => adjustmentLines({ karat, grams, costUsd: d.costUsd }, ids),
    actorId,
  });
}

export function postSupplierPayment(tx: Tx, d: SupplierPaymentDoc, actorId: string): Promise<PostedEntry | null> {
  return autoPost(tx, {
    sourceType: SOURCE.SUPPLIER_PAYMENT,
    sourceId: d.id,
    at: d.paidAt,
    memo: 'Supplier payment',
    keys: PAYMENT_KEYS[d.unit],
    build: (ids) => supplierPaymentLines(d, ids),
    actorId,
  });
}

// AR documents are dated by the user, so they post on their own date and open no period (a missing or closed one is
// Phase 6's 422, as Python's). Flag, then plan (pure, its 422s), then the GL lock, then the accounts.
type DocPosting = { sourceType: string; sourceId: string; entryDate: string; memo: string; actorId: string; plan: () => { keys: readonly string[]; build: (ids: Record<string, string>) => GlLineIn[] } };

async function postOnDocumentDate(tx: Tx, p: DocPosting): Promise<PostedEntry | null> {
  if (!(await autoPostEnabled(tx))) return null;
  const { keys, build } = p.plan();
  await lockGlChain(tx);
  const lines = build(await systemAccountIds(tx, [...new Set(keys)]));
  return postEntry(tx, { entryDate: p.entryDate, memo: p.memo, sourceType: p.sourceType, sourceId: p.sourceId, lines, actorId: p.actorId });
}

export type ArInvoiceDoc = {
  id: string;
  invoiceDate: string;
  memo: string;
  currency: string;
  fxRate: string;
  subtotal: string;
  vatAmount: string;
  total: string;
  baseSubtotal: string;
  baseVat: string;
  baseTotal: string;
};

/** Python's order, every line in the invoice's currency and rate; VAT only when there is some. */
export function arInvoiceLines(d: ArInvoiceDoc, ids: Record<'AR' | 'SALES_REVENUE' | 'VAT_PAYABLE', string>): GlLineIn[] {
  const { currency, fxRate } = d;
  return [
    { accountId: ids.AR, baseDebit: d.baseTotal, moneyDebit: d.total, currency, fxRate, memo: 'AR invoice' },
    { accountId: ids.SALES_REVENUE, baseCredit: d.baseSubtotal, moneyCredit: d.subtotal, currency, fxRate, memo: 'revenue' },
    ...(positive(d.vatAmount) ? [{ accountId: ids.VAT_PAYABLE, baseCredit: d.baseVat, moneyCredit: d.vatAmount, currency, fxRate, memo: 'VAT' }] : []),
  ];
}

export function postArInvoice(tx: Tx, d: ArInvoiceDoc, actorId: string): Promise<PostedEntry | null> {
  const keys = ['AR', 'SALES_REVENUE', 'VAT_PAYABLE'] as const;
  return postOnDocumentDate(tx, {
    sourceType: SOURCE.AR_INVOICE,
    sourceId: d.id,
    entryDate: d.invoiceDate,
    memo: `AR invoice ${d.memo}`,
    actorId,
    plan: () => ({ keys, build: (ids) => arInvoiceLines(d, ids as Ids<(typeof keys)[number]>) }),
  });
}

/** The largest value a numeric(18,2) column holds. */
export const COLUMN_MAX = '9999999999999999.99';

/** A figure past the GL column (numeric 18,2) would fail the insert with a 500; Python had no check. */
export function assertFits(doc: 'Bill' | 'Receipt' | 'Payment' | 'Transfer', field: string, value: string): void {
  if (new Dec(value).gt(COLUMN_MAX)) throw new HttpError(422, `${doc} is too large: ${field} ${value} is above ${COLUMN_MAX}.`);
}

export type ArReceiptDoc = {
  id: string;
  receiptDate: string;
  memo: string;
  currency: string;
  /** The tender's rate (the receipt's fx_rate). */
  fxRate: string;
  cashKey: TenderKey;
  tenderCurrency: string;
  applied: readonly SettleAllocation[];
  unapplied: string;
};

type Settled = Pick<ArReceiptDoc, 'currency' | 'fxRate' | 'cashKey' | 'tenderCurrency' | 'applied' | 'unapplied'>;

/** Money left over after the allocations relieves the control account too (Python's overpayment rule): at 1 for USD, else the document's rate. */
function settledLegs(kind: 'receipt' | 'payment', controlKey: 'AR' | 'VENDOR_AP', d: Settled): Leg[] {
  const rest: SettleAllocation[] = positive(d.unapplied) ? [{ currency: d.currency, fxRate: d.currency === 'USD' ? '1' : d.fxRate, amount: d.unapplied }] : [];
  return settlementLegs({
    kind,
    recordedCurrency: d.currency,
    allocations: [...d.applied, ...rest],
    controlKey,
    cashKey: d.cashKey,
    tenderCurrency: d.tenderCurrency,
    tenderFxRate: d.fxRate,
  });
}

export function arReceiptLegs(d: ArReceiptDoc): Leg[] {
  const legs = settledLegs('receipt', 'AR', d);
  for (const l of legs) {
    const over = [l.money, l.base].find((v) => new Dec(v).gt(COLUMN_MAX));
    if (over) throw new HttpError(422, `Receipt is too large: ${l.key === d.cashKey ? 'cash' : l.key} ${over} is above ${COLUMN_MAX}.`);
  }
  return legs;
}

export function arReceiptLines(legs: readonly Leg[], ids: Record<string, string>): GlLineIn[] {
  return legs.map((l) => ({
    accountId: ids[l.key]!,
    ...(l.debit ? { baseDebit: l.base, moneyDebit: l.money } : { baseCredit: l.base, moneyCredit: l.money }),
    currency: l.currency,
    fxRate: l.fxRate,
    memo: l.memo,
  }));
}

export function postArReceipt(tx: Tx, d: ArReceiptDoc, actorId: string): Promise<PostedEntry | null> {
  return postOnDocumentDate(tx, {
    sourceType: SOURCE.AR_RECEIPT,
    sourceId: d.id,
    entryDate: d.receiptDate,
    memo: `AR receipt ${d.memo}`,
    actorId,
    plan: () => {
      const legs = arReceiptLegs(d);
      return { keys: legs.map((l) => l.key), build: (ids) => arReceiptLines(legs, ids) };
    },
  });
}

/** Built by createBill: amounts at 2 places, rates at 6; `paidFrom` null means on credit (then the tender fields are unused). */
export type VendorBillDoc = {
  id: string;
  billDate: string;
  vendorName: string;
  memo: string;
  currency: string;
  fxRate: string;
  lines: { accountId: string; amount: string; description: string }[];
  vatAmount: string;
  total: string;
  baseTotal: string;
  paidFrom: TenderKey | null;
  tenderCurrency: string;
  tenderFxRate: string;
};

/**
 * S2: on credit, VENDOR_AP takes the whole bill. Paid now, the tender is credited in its own currency by Phase 9's
 * settlement helper (its assertTender refuses an LBP bill from USD cash); its VENDOR_AP leg is dropped, since it
 * debits exactly what the on-credit line would credit. The FX leg, if any, stays.
 */
function billCreditLegs(d: VendorBillDoc): Leg[] {
  const { currency, fxRate, total: money } = d;
  if (d.paidFrom === null) return [{ key: 'VENDOR_AP', debit: false, money, base: d.baseTotal, currency, fxRate, memo: 'vendor AP' }];
  const cashKey = d.paidFrom;
  const legs = settlementLegs({
    kind: 'payment',
    recordedCurrency: currency,
    allocations: [{ currency, fxRate, amount: money }],
    controlKey: 'VENDOR_AP',
    cashKey,
    tenderCurrency: d.tenderCurrency,
    tenderFxRate: d.tenderFxRate,
  });
  // as Phase 9's receipt: a USD bill paid in LBP can pass the GL column (a 500 otherwise)
  const cash = legs.find((l) => l.key === cashKey);
  if (cash) assertFits('Bill', 'cash', cash.money);
  return legs.filter((l) => l.key !== 'VENDOR_AP').map((l) => (l.key === cashKey ? { ...l, memo: 'paid' } : l));
}

/** G5: each expense base at 2 places, except the largest line's (the first among equals), which takes what the total leaves. */
function expenseBases(d: VendorBillDoc, vatBase: Dec): string[] {
  const bases = d.lines.map((l) => roundHalfEven(new Dec(l.amount).div(d.fxRate), 2));
  const big = d.lines.reduce((top, l, i) => (new Dec(l.amount).gt(d.lines[top]!.amount) ? i : top), 0);
  bases[big] = new Dec(d.baseTotal).minus(total(bases.filter((_, i) => i !== big))).minus(vatBase);
  return bases.map((b) => b.toFixed(2));
}

/** Python's post_vendor_bill lines in its order: the expenses and the VAT in the bill's currency and rate, then the credit. */
export function vendorBillLines(d: VendorBillDoc, ids: Record<string, string>): GlLineIn[] {
  const { currency, fxRate } = d;
  const vat = positive(d.vatAmount);
  // the VAT keeps its own rounding: the VAT return reads it
  const vatBase = vat ? roundHalfEven(new Dec(d.vatAmount).div(fxRate), 2) : new Dec(0);
  const bases = expenseBases(d, vatBase);
  return [
    ...d.lines.map((l, i) => ({ accountId: l.accountId, baseDebit: bases[i]!, moneyDebit: l.amount, currency, fxRate, memo: l.description || 'expense' })),
    ...(vat ? [{ accountId: ids.VAT_RECEIVABLE!, baseDebit: vatBase.toFixed(2), moneyDebit: d.vatAmount, currency, fxRate, memo: 'input VAT' }] : []),
    ...arReceiptLines(billCreditLegs(d), ids),
  ];
}

export function postVendorBill(tx: Tx, d: VendorBillDoc, actorId: string): Promise<PostedEntry | null> {
  return postOnDocumentDate(tx, {
    sourceType: SOURCE.VENDOR_BILL,
    sourceId: d.id,
    entryDate: d.billDate,
    memo: `Vendor bill ${d.vendorName} ${d.memo}`,
    actorId,
    // Python resolves the credit account before VAT_RECEIVABLE, so the first missing one names the 422; expense lines carry ids
    plan: () => ({ keys: [...billCreditLegs(d).map((l) => l.key), ...(positive(d.vatAmount) ? ['VAT_RECEIVABLE'] : [])], build: (ids) => vendorBillLines(d, ids) }),
  });
}

/** Built by createVendorPayment: `fxRate` is the payment's (its cash leg's) rate; `applied` carries each bill's own currency and rate. */
export type VendorPaymentDoc = {
  id: string;
  paymentDate: string;
  vendorName: string;
  memo: string;
  currency: string;
  fxRate: string;
  cashKey: TenderKey;
  tenderCurrency: string;
  applied: readonly SettleAllocation[];
  unapplied: string;
};

/** Python's payment legs: each bill relieved at its own rate, the rest at the payment's, the tender, the FX plug. R8: every figure must fit the GL column. */
export function vendorPaymentLegs(d: VendorPaymentDoc): Leg[] {
  const legs = settledLegs('payment', 'VENDOR_AP', d);
  for (const l of legs) {
    const name = l.key === d.cashKey ? 'cash' : l.key;
    assertFits('Payment', name, l.money);
    assertFits('Payment', `${name} base`, l.base);
  }
  return legs;
}

export function postVendorPayment(tx: Tx, d: VendorPaymentDoc, actorId: string): Promise<PostedEntry | null> {
  return postOnDocumentDate(tx, {
    sourceType: SOURCE.VENDOR_PAYMENT,
    sourceId: d.id,
    entryDate: d.paymentDate,
    memo: `Vendor payment ${d.vendorName} ${d.memo}`,
    actorId,
    plan: () => {
      const legs = vendorPaymentLegs(d);
      return { keys: legs.map((l) => l.key), build: (ids) => arReceiptLines(legs, ids) };
    },
  });
}

/** Nothing is posted when there are no lines. The lines are built once to name the keys and once to post (a pure function). */
export function postSupplierPurchase(tx: Tx, d: SupplierPurchaseDoc, actorId: string): Promise<PostedEntry | null> {
  const keys = purchaseKeys(d);
  if (keys.length === 0) return Promise.resolve(null);
  return autoPost(tx, {
    sourceType: SOURCE.SUPPLIER_PURCHASE,
    sourceId: d.id,
    at: d.occurredAt,
    memo: 'Supplier purchase',
    keys,
    build: (ids) => supplierPurchaseLines(d, ids),
    actorId,
  });
}
