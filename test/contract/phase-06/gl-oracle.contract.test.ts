import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedAccounting } from '../../../src/core/coa.js';
import { SOURCE, type PostedEntry } from '../../../src/core/gl.js';
import {
  postAdjustment,
  postBuyback,
  postItemRefund,
  postMelt,
  postSale,
  postSaleVoid,
  postSupplierPayment,
  type ItemRefundDoc,
  type PaymentMethod,
  type SaleDoc,
  type SaleItem,
} from '../../../src/core/gl-postings.js';
import { trialBalance, type TrialBalance } from '../../../src/core/gl-reports.js';
import type { Karat } from '../../../src/core/karat.js';
import type { Tx } from '../../../src/db/client.js';
import { glAccounts, settings } from '../../../src/db/schema.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { ADMIN } from '../../helpers/app.js';
import { createTestDatabase } from '../../helpers/db.js';
import { adminId } from '../../helpers/gl.js';

// The recording comes from tools/ref/gl-oracle.sh: Python's gl_postings mappers and tests/gl_replay_oracle.py's
// line-by-line trial balance over the same fixture. Node posts each document with Task 8's functions, one transaction
// each, on a fresh database. Actors are not compared.

type Item = {
  id: string;
  item_kind: string;
  karat: Karat;
  weight_grams: string;
  quantity: number;
  making_charge: string;
  gold_rate_at_sale: string;
  stone_cost_at_sale: string | null;
  cost_basis_usd: string;
};
type Order = {
  id: string;
  order_number: string;
  created_at: string;
  payment_method: PaymentMethod;
  subtotal: string;
  discount_amount: string;
  vat_amount: string;
  total_usd: string;
  items: Item[];
};
type Refund = { order_id: string; item_id: string; qty: number; seq: number; at: string; node: { value: string; discount: string; vat: string; cash: string } };
type Step =
  | { name: string; kind: 'sale'; doc: Order }
  | { name: string; kind: 'void'; doc: { order_id: string; at: string } }
  | { name: string; kind: 'item_refund'; doc: Refund }
  | { name: string; kind: 'buyback'; doc: { id: string; occurred_at: string; karat: Karat | null; weight_grams: string | null; buy_price_usd: string } }
  | { name: string; kind: 'melt'; doc: { id: string; occurred_at: string; from_karat: Karat; from_grams: string; to_karat: Karat; to_grams: string; cost_usd: string } }
  | { name: string; kind: 'adjustment'; doc: { id: string; occurred_at: string; karat: Karat | null; grams: string | null; cost_usd: string } }
  | { name: string; kind: 'supplier_payment'; doc: { id: string; paid_at: string; unit: 'CASH' | 'GOLD'; karat: Karat | null; amount: string } };
type Line = {
  system_key: string | null;
  money_debit: string;
  money_credit: string;
  currency: string;
  fx_rate: string;
  base_debit: string;
  base_credit: string;
  metal_debit_grams: string;
  metal_credit_grams: string;
  karat: string | null;
  memo: string;
};
type Entry = { id: string; entry_no: string; entry_date: string; memo: string; source_type: string; source_id: string | null; reverses_source_id: string | null; lines: Line[] };
type Oracle = { recordedAt: string; costs: Record<string, string>; steps: { name: string; entry: Entry | null }[]; trial_balances: Record<string, TrialBalance> };

const fixture = JSON.parse(readFileSync(new URL('../../fixtures/gl-oracle-documents.json', import.meta.url), 'utf8')) as { as_of: string[]; steps: Step[] };
const oracle = JSON.parse(readFileSync(new URL('./gl-oracle.json', import.meta.url), 'utf8')) as Oracle;
const python = (name: string): Entry | null => oracle.steps.find((s) => s.name === name)!.entry;
const orders = new Map(fixture.steps.flatMap((s) => (s.kind === 'sale' ? [[s.doc.id, s.doc] as const] : [])));

const M = (key: string, debit: string, credit: string, memo: string): Line => ({
  system_key: key,
  money_debit: debit,
  money_credit: credit,
  currency: 'USD',
  fx_rate: '1.000000',
  base_debit: debit,
  base_credit: credit,
  metal_debit_grams: '0.000',
  metal_credit_grams: '0.000',
  karat: null,
  memo,
});
const DUAL = (key: string, [baseDebit, baseCredit]: [string, string], [gramsDebit, gramsCredit]: [string, string], karat: string, memo: string): Line => ({
  ...M(key, '0.00', '0.00', memo),
  base_debit: baseDebit,
  base_credit: baseCredit,
  metal_debit_grams: gramsDebit,
  metal_credit_grams: gramsCredit,
  karat,
});

/** Node's item-refund lines, written out: the handler's drops for VAT (31.35) and cash (316.35), every other line Python's. */
const P3_LINES: Line[] = [
  M('SALES_REVENUE', '290.00', '0.00', 'refund revenue'),
  M('VAT_PAYABLE', '31.35', '0.00', 'refund VAT'),
  M('MAKING_CHARGE_REVENUE', '10.00', '0.00', 'refund making'),
  M('CASH', '0.00', '316.35', 'refund cash out'),
  DUAL('METAL_INVENTORY', ['180.00', '0.00'], ['4.000', '0.000'], 'K18', 'metal back'),
  DUAL('METAL_COGS', ['0.00', '180.00'], ['0.000', '4.000'], 'K18', 'reverse COGS'),
  M('SALES_DISCOUNTS', '0.00', '15.00', 'reverse discount'),
  M('STONE_INVENTORY', '25.00', '0.00', 'stone back'),
  M('STONE_COGS', '0.00', '25.00', 'reverse stone COGS'),
];

/** Node's lines for one unit of I6 back from the CARD sale O5: out through CREDIT_CARD_CLEARING (R19), at the cost slice `cost`. */
const cardRefundLines = (cost: string): Line[] => [
  M('SALES_REVENUE', '70.00', '0.00', 'refund revenue'),
  M('VAT_PAYABLE', '7.70', '0.00', 'refund VAT'),
  M('CREDIT_CARD_CLEARING', '0.00', '77.70', 'refund cash out'),
  DUAL('METAL_INVENTORY', [cost, '0.00'], ['1.001', '0.000'], 'K21', 'metal back'),
  DUAL('METAL_COGS', ['0.00', cost], ['0.000', '1.001'], 'K21', 'reverse COGS'),
];

type Planned = { why: string; expect: (py: Entry) => Entry; pythonBefore?: Line[] };
/** A difference in the lines only: Node's lines written out, and Python's lines where they differ (the "before"). */
const linesDiffer = (why: string, lines: Line[], pythonBefore: Line[]): Planned => ({ why, expect: (py) => ({ ...py, lines }), pythonBefore });

/** Every way Node's entry differs from Python's, by step. Nothing else is ignored. */
const PLANNED: Record<string, Planned> = {
  'buyback-late': {
    why: 'G9: 2026-11-14T22:30Z is 00:30 on the 15th in Beirut, so the entry is dated and numbered on the 15th (Python: the UTC day); the lines are equal',
    expect: (py) => ({ ...py, entry_date: '2026-11-15', entry_no: 'JE-20261115-001' }),
  },
  'sale-late': {
    why: 'G9: 2026-11-18T22:30Z is 00:30 on the 19th in Beirut, so the sale is dated and numbered on the 19th (Python: created_at.date(), the UTC day); the lines are equal',
    expect: (py) => ({ ...py, entry_date: '2026-11-19', entry_no: 'JE-20261119-001' }),
  },
  'item-refund': linesDiffer(
    "P3: the refund's VAT and cash are the handler's drops, so the cash line equals the drawer (Python charged 11% on the undiscounted 300.00)",
    P3_LINES,
    [M('VAT_PAYABLE', '33.00', '0.00', 'refund VAT'), M('CASH', '0.00', '318.00', 'refund cash out')],
  ),
  'refund-card-1': linesDiffer(
    "R19: a refund on a CARD sale leaves through CREDIT_CARD_CLEARING, the sale's own cash account (Python always credited CASH)",
    cardRefundLines('52.55'),
    [M('CASH', '0.00', '77.70', 'refund cash out')],
  ),
  'refund-card-2': linesDiffer(
    "R19 as above, and the cost is the cumulative slice of the sale's 157.66 (105.11 − 52.55 = 52.56), so the line's three units return exactly 157.66 (Python re-prices each unit at 52.55)",
    cardRefundLines('52.56'),
    [
      M('CASH', '0.00', '77.70', 'refund cash out'),
      DUAL('METAL_INVENTORY', ['52.55', '0.00'], ['1.001', '0.000'], 'K21', 'metal back'),
      DUAL('METAL_COGS', ['0.00', '52.55'], ['0.000', '1.001'], 'K21', 'reverse COGS'),
    ],
  ),
};

/**
 * Entry ids are random on each side, so they are never compared across sides. R30: neither is a reversal's source_id,
 * the reversed entry's id; a reversal is compared by reverses_source_id, and its source_id is checked on each side alone.
 */
const comparable = (e: Entry | null | undefined) => e && { ...e, id: undefined, ...(e.source_type === SOURCE.REVERSAL ? { source_id: undefined } : {}) };

const saleItem = (i: Item): SaleItem => ({
  karat: i.karat,
  weightGrams: i.weight_grams,
  quantity: i.quantity,
  makingCharge: i.making_charge,
  costBasisUsd: i.cost_basis_usd,
  stoneCostAtSale: i.stone_cost_at_sale,
});
const saleDoc = (o: Order): SaleDoc => ({
  id: o.id,
  orderNumber: o.order_number,
  createdAt: o.created_at,
  paymentMethod: o.payment_method,
  subtotal: o.subtotal,
  discountAmount: o.discount_amount,
  vatAmount: o.vat_amount,
  totalUsd: o.total_usd,
  items: o.items.map(saleItem),
});
function refundDoc(d: Refund): ItemRefundDoc {
  const o = orders.get(d.order_id)!;
  const item = o.items.find((i) => i.id === d.item_id)!;
  return { order: { id: o.id, orderNumber: o.order_number, paymentMethod: o.payment_method }, item: { ...saleItem(item), id: item.id }, qty: d.qty, seq: d.seq, ...d.node, at: d.at };
}

function post(tx: Tx, s: Step, actor: string): Promise<PostedEntry | null> {
  switch (s.kind) {
    case 'sale':
      return postSale(tx, saleDoc(s.doc), actor);
    case 'void': {
      const o = orders.get(s.doc.order_id)!;
      return postSaleVoid(tx, { order: { id: o.id, orderNumber: o.order_number }, at: s.doc.at }, actor);
    }
    case 'item_refund':
      return postItemRefund(tx, refundDoc(s.doc), actor);
    case 'buyback':
      return postBuyback(tx, { id: s.doc.id, occurredAt: s.doc.occurred_at, karat: s.doc.karat, weightGrams: s.doc.weight_grams, buyPriceUsd: s.doc.buy_price_usd }, actor);
    case 'melt': {
      const d = s.doc;
      return postMelt(tx, { id: d.id, occurredAt: d.occurred_at, fromKarat: d.from_karat, fromGrams: d.from_grams, toKarat: d.to_karat, toGrams: d.to_grams, costUsd: d.cost_usd }, actor);
    }
    case 'adjustment':
      return postAdjustment(tx, { id: s.doc.id, occurredAt: s.doc.occurred_at, karat: s.doc.karat, grams: s.doc.grams, costUsd: s.doc.cost_usd }, actor);
    case 'supplier_payment':
      return postSupplierPayment(tx, { id: s.doc.id, paidAt: s.doc.paid_at, unit: s.doc.unit, karat: s.doc.karat, amount: s.doc.amount }, actor);
  }
}

/** Node's entry in the recording's shape: lines by line_no, accounts named by system_key, a reversal by what it reverses. */
function recorded(p: PostedEntry | null, keys: Map<string, string | null>, sources: Map<string, string>): Entry | null {
  if (!p) return null;
  const e = p.entry;
  return {
    id: e.id,
    entry_no: e.entryNo,
    entry_date: e.entryDate,
    memo: e.memo,
    source_type: e.sourceType,
    source_id: e.sourceId,
    reverses_source_id: e.reversesEntryId === null ? null : (sources.get(e.reversesEntryId) ?? `unknown entry ${e.reversesEntryId}`),
    lines: [...p.lines]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((l) => ({
        system_key: keys.get(l.accountId) ?? null,
        money_debit: l.moneyDebit,
        money_credit: l.moneyCredit,
        currency: l.currency,
        fx_rate: l.fxRate,
        base_debit: l.baseDebit,
        base_credit: l.baseCredit,
        metal_debit_grams: l.metalDebitGrams,
        metal_credit_grams: l.metalCreditGrams,
        karat: l.karat,
        memo: l.memo,
      })),
  };
}

let t: Awaited<ReturnType<typeof createTestDatabase>>;
const node = new Map<string, Entry | null>();

beforeAll(async () => {
  t = await createTestDatabase();
  await seedDatabase(t.db, ADMIN);
  await seedAccounting(t.db);
  await t.db.update(settings).set({ accountingAutoPostEnabled: true }).where(eq(settings.id, 'singleton'));
  const actor = await adminId(t.db);
  const keys = new Map((await t.db.select({ id: glAccounts.id, key: glAccounts.systemKey }).from(glAccounts)).map((a) => [a.id, a.key]));
  const sources = new Map<string, string>();
  for (const s of fixture.steps) {
    const p = await t.db.transaction((tx) => post(tx, s, actor));
    node.set(s.name, recorded(p, keys, sources));
    if (p) sources.set(p.entry.id, `${p.entry.sourceType}:${p.entry.sourceId}`);
  }
}, 30_000);
afterAll(() => t?.close());

const postedSteps = oracle.steps.filter((s) => s.entry !== null).map((s) => s.name);

describe('GL oracle: Python mappers vs Node postings', () => {
  it("the fixture's costs equal Python's _cogs_cost_for_item", () => {
    const items = [...orders.values()].flatMap((o) => o.items);
    expect(oracle.costs).toEqual(Object.fromEntries(items.map((i) => [i.id, i.cost_basis_usd])));
  });

  it('every planned difference names a recorded step', () => {
    expect(oracle.steps.map((s) => s.name)).toEqual(fixture.steps.map((s) => s.name));
    for (const [name, p] of Object.entries(PLANNED)) {
      const py = python(name);
      expect(py, name).not.toBeNull();
      expect(p.expect(py!), `${name} must still differ: ${p.why}`).not.toEqual(py);
    }
  });

  it.each(Object.keys(PLANNED).filter((name) => PLANNED[name]!.pythonBefore))("%s differs from Python's lines only where planned (Python's lines there are the before)", (name) => {
    const py = python(name)!;
    const lines = PLANNED[name]!.expect(py).lines;
    expect(lines).toHaveLength(py.lines.length);
    expect(py.lines.filter((l, i) => !isDeepStrictEqual(l, lines[i]))).toEqual(PLANNED[name]!.pythonBefore);
  });

  it("each reversal's source_id is the id of the entry it reverses, checked on each side alone", () => {
    const sides: [string, (Entry | null | undefined)[]][] = [
      ['python', oracle.steps.map((s) => s.entry)],
      ['node', [...node.values()]],
    ];
    for (const [side, all] of sides) {
      const entries = all.filter((e): e is Entry => !!e);
      const reversals = entries.filter((e) => e.source_type === SOURCE.REVERSAL);
      expect(reversals.map((r) => r.reverses_source_id), side).toEqual(['ORDER:O2']);
      for (const r of reversals) {
        const original = entries.find((e) => e.source_type !== SOURCE.REVERSAL && `${e.source_type}:${e.source_id}` === r.reverses_source_id);
        expect(r.source_id, side).toBe(original!.id);
      }
    }
  });

  describe("each other step's entry (entry_no, entry_date, memo, source, lines in order) equals Python's", () => {
    it.each(postedSteps)('%s', (name) => {
      const py = python(name)!;
      expect(comparable(node.get(name))).toEqual(comparable(PLANNED[name]?.expect(py) ?? py));
    });
  });

  it('null steps are null on both sides', () => {
    const nulls = oracle.steps.filter((s) => s.entry === null).map((s) => s.name);
    expect(nulls).toEqual(['buyback-no-karat', 'melt-noop']);
    for (const name of nulls) expect(node.get(name), name).toBeNull();
  });

  it.each(fixture.as_of)("Node's SQL trial balance at %s equals Python's line-by-line oracle", async (asOf) => {
    const tb = await trialBalance(t.db, asOf);
    expect({ ...tb, accounts: tb.accounts.map((a) => ({ ...a, account_id: a.system_key })) }).toEqual(oracle.trial_balances[asOf]);
  });
});
