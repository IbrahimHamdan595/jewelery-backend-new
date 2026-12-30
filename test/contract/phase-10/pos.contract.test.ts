import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

type Answer = Awaited<ReturnType<FastifyInstance['inject']>>;
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { Dec, money } from '../../../src/core/money.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { testConfig } from '../../helpers/app.js';
import {
  expectPinned,
  node422,
  nullInputs,
  replayRecording,
  runSqlFile,
  seedReferenceUsers,
  type ContractRequest,
  type PlannedDifferences,
  type RecordedResponse,
  type Recording,
} from '../../helpers/contract.js';
import { createTestDatabase, templateName, urlFor, withAdmin } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099) after reset-ref.sql, seed-catalog.sql and seed-pos.sql on a
// fresh start of the reference. Node gets the same users and the same two seed files, loaded with runSqlFile; auto-posting is off on
// both sides (the settings default). Section H, from void-credit-open on, holds the steps where Python and Node change state
// differently (P5: Python voids and refunds credit sales without touching their invoices; Node refuses or voids the invoice), so
// it comes last. An order number's day is the recording's day in Python (UTC) and Beirut's in Node: both sides mask it.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

type Obj = Record<string, unknown>;
const json = (status: number, body: unknown) => (): RecordedResponse => ({ status, contentType: 'application/json', body });
const detail = (status: number, text: string) => json(status, { detail: text });
const withBody = (r: RecordedResponse, f: (b: Obj) => unknown): RecordedResponse => ({ ...r, body: f(r.body as Obj) });

// every string, at any depth, loses the day in its order numbers; the sequence digits stay compared
const maskOrderDay = (v: unknown): unknown =>
  typeof v === 'string'
    ? v.replace(/ORD-\d{8}-/g, 'ORD-00000000-')
    : Array.isArray(v)
      ? v.map(maskOrderDay)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskOrderDay(x)]))
        : v;

// P7: an order is created PENDING and the cashier pays it (POST /orders/:id/pay). The recording predates that flow, so a recorded
// sale is replayed as create-then-pay and answered by the pay; the pay's added keys are masked. Three recorded checkouts fail only at
// payment in the new flow and would leave a PENDING order holding stock and an ORD number; they are left out here and covered by
// orders-pending.test.ts.
const P7_LEFT_OUT = new Set(['checkout-missing-payment', 'checkout-credit-no-customer', 'checkout-credit-over-limit']);
// P8: a checkout sends the total the screen showed (expected_total_usd), which Python never knew: each recorded checkout gets the
// total Python answered, or 0.00 where Python refused the sale (Node refuses those before it looks at the total). Two that Python
// refused are priced by Node first: their totals are written out.
const SHOWN: Record<string, string> = { 'checkout-credit-unknown-customer': '128.28', 'checkout-bad-payment': '580.67' };
const withShownTotal = (s: Recording['steps'][number]): Recording['steps'][number] =>
  s.request.method === 'POST' && /^\/api\/orders\/?$/.test(s.request.path)
    ? { ...s, request: { ...s.request, body: { ...(s.request.body as Obj), expected_total_usd: SHOWN[s.name] ?? (s.response.body as Obj).total_usd ?? '0.00' } } }
    : s;
const replayed: Recording = { ...rec, steps: rec.steps.filter((s) => !P7_LEFT_OUT.has(s.name)).map(withShownTotal) };
const P7_KEYS = new Set(['paid_at', 'paid_by', 'paid_by_user', 'customer_id', 'customer']);
const maskPending = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(maskPending)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).filter(([k]) => !('order_number' in v && P7_KEYS.has(k))).map(([k, x]) => [k, maskPending(x)]))
      : v;

const payAfterCheckout = async (r: ContractRequest, res: Answer, send: (r: ContractRequest) => Promise<Answer>) => {
  const body = r.body as { payment_method?: string; customer_id?: string | null } | undefined;
  if (r.method !== 'POST' || !/^\/api\/orders\/?$/.test(r.path) || res.statusCode !== 201 || !body?.payment_method) return;
  const { id } = res.json<{ id: string }>();
  const paid = await send({ name: `${r.name}-pay`, method: 'POST', path: `/api/orders/${id}/pay`, body: { payment_method: body.payment_method, customer_id: body.customer_id ?? null } });
  return Object.assign(paid, { statusCode: paid.statusCode === 200 ? 201 : paid.statusCode });
};

const P4 = 'P4: no whole-order refund route (Python had one)';
const P5 = 'P5: a credit sale is voided or refunded with its invoice in step (Python left the invoice open)';
const P6 = 'P6: the receipt says what became of the sale, and gives each item its Arabic name';
const STRICT = 'strict input (Python took it)';
const P500 = 'Python answered 500';

const receipt = (r: RecordedResponse): RecordedResponse =>
  withBody(r, (b) => ({
    ...b,
    status: 'COMPLETED',
    // the ring has no Arabic name in the seed, the coin has one
    lines: (b.lines as Obj[]).map((l) => ({ ...l, description_ar: l.code === 'REF-COIN-LIRA' ? 'ليرة ذهب' : null, refunded_qty: 0 })),
  }));
const receiptPartial = (r: RecordedResponse): RecordedResponse =>
  withBody(r, (b) => ({
    ...b,
    status: 'PARTIALLY_REFUNDED',
    lines: (b.lines as Obj[]).map((l) => ({ ...l, refunded_qty: 1 })),
  }));

const REDACTION = '422 redaction: a missing field echoes its container in FastAPI, null in Node (Phase 2)';
// the end-of-run ledger count: Python wrote 4 rows Node did not (void-credit-paid 2: the umbrella and the coin; refund-credit 1;
// checkout-qty-string 1). whole-order-refund wrote none in Python, and void-credit-open writes the same rows in both.
const K = 4;
const PAID = 5; // P7: the five recorded sales each also write ORDER_PAID when they are paid
const verifyEnd = (r: RecordedResponse): RecordedResponse =>
  withBody(r, (b) => ({ ...b, total_rows: (b.total_rows as number) - K + PAID, head_row_count: (b.head_row_count as number) - K + PAID }));

/** Re-audit: a partly refunded sale counts in the list's revenue with what was kept (its total_usd is already net), as the dashboard does. */
const KEPT_REVENUE = 'revenue: PARTIALLY_REFUNDED counts with its net total, as on the dashboard (Python counted COMPLETED only)';
// Python's figures plus the partly refunded orders (all on the recorded page); its count of COMPLETED is revenue / average.
const keptRevenue = (r: RecordedResponse) =>
  withBody(r, (b) => {
    const partial = (b.items as Obj[]).filter((i) => i.status === 'PARTIALLY_REFUNDED');
    const rev = new Dec(b.total_revenue as string);
    const completed = rev.isZero() ? 0 : rev.div(b.avg_order_value as string).round().toNumber();
    const sum = partial.reduce((acc, i) => acc.plus(i.total_usd as string), rev);
    const n = completed + partial.length;
    return { ...b, total_revenue: money(sum), avg_order_value: n ? money(sum.div(n)) : '0.00' };
  });

const P9 = 'P9: the margin is confidential, so a cashier reads margin_percent null (Python showed it)';
const noMargin = (r: RecordedResponse): RecordedResponse =>
  withBody(r, (b) => ({ ...b, items: (b.items as Obj[]).map((i) => ({ ...i, margin_percent: null })) }));

const planned: PlannedDifferences = {
  'checkout-cash': { why: P9, expect: noMargin },
  'checkout-card': { why: P9, expect: noMargin },
  'checkout-bar-string-discount': { why: P9, expect: noMargin },
  'checkout-credit': { why: P9, expect: noMargin },
  'order-get': { why: P9, expect: noMargin },
  list: { why: KEPT_REVENUE, expect: keptRevenue },
  'list-cashier': { why: KEPT_REVENUE, expect: keptRevenue },
  'list-partial': { why: KEPT_REVENUE, expect: keptRevenue },
  'list-range': { why: KEPT_REVENUE, expect: keptRevenue },
  'list-screen-day': { why: KEPT_REVENUE, expect: keptRevenue },
  'void-missing-reason': { why: REDACTION, expect: nullInputs },
  'receipt-new': { why: P6, expect: receipt },
  'receipt-partial': { why: P6, expect: receiptPartial },
  'list-bad-status': { why: `${P500}: an unknown status is a 422`, expect: detail(422, "Invalid status 'BOGUS'") },
  'ledger-sales': {
    why: 'payload scale: gold_rate_at_sale at column scale (Python printed 100.0)',
    expect: (r) =>
      withBody(r, (b) => ({
        ...b,
        items: (b.items as Obj[]).map((e) => ({ ...e, payload: { ...(e.payload as Obj), gold_rate_at_sale: '100.00' } })),
      })),
  },
  'void-credit-paid': { why: P5, expect: detail(409, 'Cannot void a credit sale after a payment has been applied to its invoice') },
  'refund-credit': { why: P5, expect: detail(409, 'Credit sales cannot be refunded by item; void the sale instead') },
  'checkout-qty-string': {
    why: `${STRICT}: a quantity is an integer, not "1"`,
    expect: node422(['body', 'items', 0, 'quantity'], 'int_type', 'Input should be a valid integer', '1'),
  },
  'checkout-bad-payment': {
    why: `${P500}: payment_method is one of the four`,
    expect: node422('payment_method', 'enum', "Input should be 'CASH', 'CARD', 'MIXED' or 'CREDIT'", 'CHEQUE', {
      expected: "'CASH', 'CARD', 'MIXED' or 'CREDIT'",
    }),
  },
  'whole-order-refund': { why: P4, expect: detail(404, 'Not Found') },
  'ledger-verify-end': { why: `P5 (3 rows), strict input (1 row), ${P4}: Python's chain is ${K} rows longer; P7: Node's has ${PAID} ORDER_PAID rows`, expect: verifyEnd },
};

const ROUTES = (f: string) => `test/integration/routes/${f}.test.ts`;
const RACES = ROUTES('orders-races');
const CHECKOUT = ROUTES('orders-checkout');
const GL = ROUTES('orders-gl');
const CREDIT = ROUTES('orders-credit');
const VOID = ROUTES('orders-void');
const REFUND = ROUTES('orders-refund');
const READS = ROUTES('orders-reads');
const CSV = 'test/unit/core/csv.test.ts';

// Differences the recording cannot show (races, lock modes, edges no step sends, internal callers), each with the file and the
// tests that pin it: a test's title, or for an it.each case the table line that holds it. Both are checked below.
const NOT_IN_THE_RECORDING: { why: string; pinnedBy: string; tests: string[] }[] = [
  {
    why: 'two tills at once, the last piece, opposite carts, the same product twice in one cart, and the checkout lock mode',
    pinnedBy: RACES,
    tests: [
      'different items, one day counter',
      'the last ring → one 201, one 409 on hand 0',
      'opposite carts (ring + chain, chain + ring)',
      'on hand 1 → 409, nothing written, the day counter unchanged',
      'on hand 2 → 201, two lines',
      'a checkout paused at the chain head holds its product FOR NO KEY UPDATE',
    ],
  },
  {
    why: 'lock mode of the stock rows (FOR NO KEY UPDATE), the strict-input edges of a cart line and the payment method',
    pinnedBy: CHECKOUT,
    tests: [
      'the lock is NO KEY UPDATE: an order line pointing at each held row still inserts',
      'a quantity past the integer column',
      'payment_method CHEQUE at payment → 422 enum, the order still PENDING; a missing items → 422',
    ],
  },
  {
    why: 'the Beirut day in the number; the uncached rate; stale-rate 409s and the ack row; unknown customer on CASH → 404',
    pinnedBy: CHECKOUT,
    tests: [
      'the number carries the Beirut day of created_at',
      'reads the rate uncached',
      'no ack → 409 STALE_RATE_ACK_REQUIRED and nothing written',
      'a mismatched ack → 409 STALE_RATE_ACK_MISMATCH',
      'a matching ack → 201 and one ack row',
      'an unknown customer on a cash sale → 404',
    ],
  },
  {
    why: 'P3 entries (cash = drop, card clearing, sums), sale and void postings, a sale entry reversed by hand, R37; a refused checkout burns no number',
    pinnedBy: GL,
    tests: [
      'flag on → one ORDER entry, memo Sale <number>',
      'a card sale debits card clearing, not cash',
      'a missing GL account → Phase 6 422 at payment, the payment rolled back: the order stays PENDING, no entry, no ledger row',
      'flag on → one reversal, memo Void <number>',
      'the sale entry was already reversed by hand → 200, stock back, no new entry',
      'the 1010.00 sale refunded as 1 + 1',
      'R37: an item refund then a void → 400',
    ],
  },
  {
    why: 'P5: the invoice goes VOID with the sale, the payment-versus-void and the credit-limit races, the AR control ties',
    pinnedBy: CREDIT,
    tests: [
      'before any payment: VOIDED, the invoice VOID, the stock back; the AR control check ties after the sale and after the void',
      'after a payment: 409; the order, the invoice, the stock and the books unchanged',
      'two credit payments racing one limit',
      'R1: the void locks the stock rows before the invoice',
      'a payment racing the void, payment first',
      'a payment racing the void, void first',
    ],
  },
  {
    why: 'a melted design\'s piece comes back on a void (open point 2); void races',
    pinnedBy: VOID,
    tests: [
      'open point 2: sell 1 of 2, melt the other',
      'two voids at once → one 200, one 400',
      'a void and a checkout of the same coin both complete with the serial count',
    ],
  },
  {
    why: 'a melted design\'s piece comes back on a refund (open point 2); refund races; unitDrifts clean after refunds',
    pinnedBy: REFUND,
    tests: [
      'a MELTED product comes back on the count and reads AVAILABLE',
      '1.5: one ORDER_ITEM_REFUND row per refund',
      'two refunds of the last unit at once → 200 and 400',
      '2 + 2 of 3 left at once → 200 and 409',
      'a void racing an item refund: the stock comes back exactly once',
    ],
  },
  {
    why: 'lines in cart order (line_no); CSV headers and download headers; the id DESC tie-break; statement counts',
    pinnedBy: READS,
    tests: [
      'every key in order, exact strings; lines in line_no order',
      'writes exact amounts, newest first, with the header and download headers',
      'id DESC breaks a tie',
      'is three statements in one snapshot',
      'is one statement, however many orders, lines and cashiers',
      'reads three statements in one snapshot, however many lines',
    ],
  },
  {
    why: 'checkout writes its lines in cart order (line_no 1…n)',
    pinnedBy: CHECKOUT,
    tests: ['line_no runs 1…n in cart order and the response lists the lines in that order'],
  },
  {
    why: 'CSV quoting and the formula guard (open point 4)',
    pinnedBy: CSV,
    tests: ["writes Python's bytes for cells the guard leaves alone", `['=1+1', "'=1+1"]`, `['@x', "'@x"]`],
  },
  {
    why: 'checkout: no session → 401, a trailing slash → 404, a NUL in customer_name → 422',
    pinnedBy: CHECKOUT,
    tests: ['a cashier and an admin get in; no session → 401; a trailing slash → 404', 'a NUL in customer_name → 422'],
  },
  {
    why: 'detail, list, export and receipt: 401, 403 (export), a NUL in the id → 422, 101 characters → 414, a trailing slash → 404',
    pinnedBy: READS,
    tests: [
      '401 without a session; a cashier and an admin get in; unknown → 404 Order not found',
      'a NUL in the id → 422; a 101-character id → 414',
      '401 without a session; a cashier gets in; a trailing slash → 404',
      '401 without a session, 403 for a cashier, 200 for an admin',
      '401 without a session; unknown → 404 Order not found',
    ],
  },
  {
    why: 'void: 401, 403, a NUL in the reason → 422, 101 characters → 414',
    pinnedBy: VOID,
    tests: ['no session → 401; a cashier → 403; an unknown id → 404', 'a missing reason → 422 missing; "" is accepted; a NUL → 422; a 101-character id → 414'],
  },
  {
    why: 'item refund: 401, 403, unknown order or line → 404, 101-character :itemId → 414',
    pinnedBy: REFUND,
    tests: ['no session → 401; a cashier → 403; unknown order or line → 404; a 101-character :itemId → 414'],
  },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings (auto-post off)
  await runSqlFile(t.url, 'tools/ref/seed-catalog.sql');
  await runSqlFile(t.url, 'tools/ref/seed-pos.sql');
  // Units are priced at their karat now (phase 05 pins that); at the recorded 100.00 these markups give back Python's 24K
  // rates, 101.50 for the K22 lira (91.70 + 9.80) and 100.00 for the K24 bar (99.90 + 0.10), so the POS flows still compare
  await t.db.execute(sql`UPDATE coin_types SET markup_per_gram = 9.8 WHERE id = 'ref_coin_lira'`);
  await t.db.execute(sql`UPDATE ounce_types SET markup_per_gram = 0.1 WHERE id = 'ref_oz_bar'`);
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 10 contract', () => {
  it('every planned difference names a recorded step, and changes what Python answered', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists, holding the named tests', () => {
    expectPinned(NOT_IN_THE_RECORDING);
  });

  it.each(['jewelry_guardcheck', 'jewelryxtestx'])('seed-pos.sql refuses a database named %s_<pid> and writes nothing', async (prefix) => {
    const name = `${prefix}_${process.pid}`;
    await withAdmin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${templateName()}`));
    try {
      await expect(runSqlFile(urlFor(name), 'tools/ref/seed-pos.sql')).rejects.toThrow(/refusing: seed-pos.sql is for jewelry_ref/);
      const c = new pg.Client({ connectionString: urlFor(name) });
      await c.connect();
      try {
        const counts = [];
        for (const t of ['orders', 'order_items', 'customers']) counts.push((await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]);
        expect(counts).toEqual([{ n: 0 }, { n: 0 }, { n: 0 }]);
      } finally {
        await c.end();
      }
    } finally {
      await withAdmin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`));
    }
  });

  it('the recording holds what the plan expects of the reference', () => {
    const body = (n: string) => step(n).body as Obj;
    expect(body('checkout-cash')).toMatchObject({ discount_percent: '10.00', status: 'COMPLETED' });
    expect(body('checkout-twice-in-cart').detail).toBe('Insufficient stock for REF-SPARE-0001: requested 1, on hand 0');
    expect(step('checkout-twice-in-cart').status).toBe(409);
    expect(body('checkout-second-line-fails').detail).toMatch(/^Insufficient stock for REF-COIN-LIRA: requested 50/);
    expect(body('checkout-discount-over-cap').detail).toBe('Discount 15% exceeds the maximum allowed 10.00%');
    expect(body('refund-one-coin')).toMatchObject({ total_usd: '505.00' });
    for (const n of ['void-credit-paid', 'refund-credit', 'whole-order-refund', 'void-credit-open']) expect(step(n).status, n).toBe(200); // the P5 bug and P4's route
    expect(step('list-bad-status').status).toBe(500);
  });

  it('Node matches the FastAPI recording for phase 10, apart from the planned fixes', async () => {
    const results = await replayRecording(app, replayed, planned, { mask: (b) => maskPending(maskOrderDay(b)), afterStep: payAfterCheckout });
    expect(results.length).toBe(63);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
