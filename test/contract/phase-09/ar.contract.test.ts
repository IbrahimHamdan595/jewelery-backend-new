import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { testConfig } from '../../helpers/app.js';
import {
  expectPinned,
  node422,
  nullInputs,
  replayRecording,
  runSqlFile,
  seedReferenceUsers,
  type PlannedDifferences,
  type RecordedResponse,
  type Recording,
} from '../../helpers/contract.js';
import { createTestDatabase, templateName, urlFor, withAdmin } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099) after reset-ref.sql, seed-accounting.sql and seed-ar.sql on a
// fresh start of the reference. Node gets the same users and the same two seed files, loaded with runSqlFile; auto-posting is off on
// both sides until the recorded PATCH. Every created document belongs to a seeded customer, so aging's by_customer keys (dict keys
// are not masked) match. Section H, from customer-bad-currency on, holds the steps where Python and Node change state differently
// (Python saved what Node refuses), so it comes last.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

type Obj = Record<string, unknown>;
const json = (status: number, body: unknown) => (): RecordedResponse => ({ status, contentType: 'application/json', body });
const detail = (status: number, text: string) => json(status, { detail: text });
const withBody = (r: RecordedResponse, f: (b: Obj) => unknown): RecordedResponse => ({ ...r, body: f(r.body as Obj) });

const REDACTION = '422 redaction: a missing field or an empty list echoes its container in FastAPI, null in Node (Phase 2)';
const S1 = 'S1: hand-picked allocations are checked (Python checked nothing)';
const S3 = 'S3: the statement starts from the opening balance, in its own currency (Python started from zero)';
const S8 = 'S8: aging counts what was owed on as_of, in USD (Python read today\'s balances and added LBP to USD)';
const STRICT = 'strict input (Python took it)';
const USD_IN_LBP = 'a USD receipt paid into LBP cash counts at its USD amount (Python divided it by the cash rate)';
const P500 = 'Python answered 500';
const BUCKETS = ['0_30', '31_60', '61_90', '90_plus'];
const zeros = () => Object.fromEntries(BUCKETS.map((k) => [k, '0.00']));
const bucket = (o: Record<string, string>) => ({ ...zeros(), ...o });
const aging = (r: RecordedResponse, totals: Record<string, string>, by: Record<string, Record<string, string>>, grand: string) =>
  withBody(r, (b) => ({ ...b, totals: bucket(totals), by_customer: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, bucket(v)])), grand_total: grand }));
const statement = (r: RecordedResponse, currency: string, opening: string, balances: string[], closing: string) =>
  withBody(r, (b) => ({
    ...b,
    currency,
    opening_balance: opening,
    events: (b.events as Obj[]).map((e, i) => ({ ...e, balance: balances[i] })),
    closing_balance: closing,
  }));
const customerCBalance = (r: RecordedResponse) =>
  withBody(r, (b) => ({ ...b, items: (b.items as Obj[]).map((c) => (c.id === 'ref_cust_c' ? { ...c, open_balance: '-15.00' } : c)) }));
const invoicesWithCurrency = (r: RecordedResponse) =>
  withBody(r, (b) => ({
    ...b,
    items: (b.items as Obj[]).map((i) => ({ ...i, currency: i.customer_id === 'ref_cust_b' ? 'LBP' : 'USD' })), // customer b's invoices are the LBP ones
  }));
const verify = (r: RecordedResponse) => withBody(r, (b) => ({ ...b, subledger_balance: '247.00' }));
const refusedKey = (k: string) => detail(422, `Invalid payment_system_key '${k}'`);

const planned: PlannedDifferences = {
  'customer-create-missing-name': { why: REDACTION, expect: nullInputs },
  'invoice-no-lines': { why: REDACTION, expect: nullInputs },
  'invoice-missing-date': { why: REDACTION, expect: nullInputs },
  'invoice-missing-price': { why: REDACTION, expect: nullInputs },
  'receipt-missing-date': { why: REDACTION, expect: nullInputs },
  'customer-create': { why: "echoed inputs print at column scale ('500.00'; Python echoed '500')", expect: (r) => withBody(r, (b) => ({ ...b, credit_limit: '500.00' })) },
  'receipt-sub-cent': {
    why: 'strict input: an amount takes 2 places (Python rounded it to zero and said "amount must be positive")',
    expect: node422('amount', 'decimal_max_places', 'Decimal input should have no more than 2 decimal places', '0.001', { decimal_places: 2 }),
  },
  'receipt-unknown-key': { why: 'open point 3: payment_system_key is one of the five tenders (Python: any account)', expect: refusedKey('NOPE') },
  'receipt-unknown-customer': { why: `a receipt for an unknown customer is a 404 (${P500})`, expect: detail(404, 'Customer not found') },
  'receipt-pick-missing-key': {
    why: `${S1}: a pick with no invoice_id or amount is a 422 (${P500})`,
    expect: () => ({
      status: 422,
      contentType: 'application/json',
      body: {
        detail: [
          { type: 'missing', loc: ['body', 'allocations', 0, 'invoice_id'], msg: 'Field required', input: null },
          { type: 'missing', loc: ['body', 'allocations', 0, 'amount'], msg: 'Field required', input: null },
        ],
      },
    }),
  },
  'receipt-pick-unknown-invoice': { why: `${S1}: an unknown invoice is a 422 (${P500})`, expect: detail(422, 'Invoice not found for allocation 1.') },
  ...Object.fromEntries(
    ['invoices-list', 'invoices-list-customer', 'invoices-list-empty-filter'].map((n) => [
      n,
      { why: "the invoice list carries each invoice's currency (Python left it out; the invoice panel needs it)", expect: invoicesWithCurrency },
    ]),
  ),
  'customers-list-reads': { why: USD_IN_LBP, expect: customerCBalance },
  'aging-end-of-year': {
    why: S8,
    expect: (r) => aging(r, { '0_30': '252.00', '31_60': '10.00' }, { ref_cust_a: { '0_30': '222.00' }, ref_cust_b: { '0_30': '30.00', '31_60': '10.00' } }, '262.00'),
  },
  'aging-before-payment': {
    why: S8,
    expect: (r) => aging(r, { '0_30': '200.00', '90_plus': '300.00' }, { ref_cust_a: { '0_30': '200.00', '90_plus': '300.00' } }, '500.00'),
  },
  'aging-customer-b': { why: S8, expect: (r) => aging(r, { '0_30': '30.00', '31_60': '10.00' }, { ref_cust_b: { '0_30': '30.00', '31_60': '10.00' } }, '40.00') },
  'statement-a': { why: S3, expect: (r) => statement(r, 'USD', '300.00', ['500.00', '450.00', '672.00', '272.00', '222.00'], '222.00') },
  'statement-b': {
    why: `${S3}; LBP customer`,
    expect: (r) => statement(r, 'LBP', '10740000.00', ['11635000.00', '13425000.00', '4475000.00', '3580000.00'], '3580000.00'),
  },
  'statement-unknown': { why: `${S3}: an unknown customer's empty statement carries the new keys`, expect: (r) => withBody(r, (b) => ({ ...b, currency: 'USD', opening_balance: '0.00' })) },
  'journal-list': {
    why: 'source ids: an AR entry carries its document id (Python null)',
    expect: (r) =>
      withBody(r, (b) => ({
        ...b,
        items: (b.items as Obj[]).map((e) => (e.source_type === 'AR_INVOICE' || e.source_type === 'AR_RECEIPT' ? { ...e, source_id: '<masked>' } : e)),
      })),
  },
  'ar-verify': { why: USD_IN_LBP, expect: verify },

  // section H: Node refuses what Python saved, so these steps and the two reads that follow differ
  'customer-bad-currency': { why: `${STRICT}: currency is USD or LBP (Python saved EUR)`, expect: detail(422, "Invalid currency 'EUR'") },
  'customer-negative-limit': {
    why: `${STRICT}: credit_limit ≥ 0 (Python saved -5)`,
    expect: node422('credit_limit', 'greater_than_equal', 'Input should be greater than or equal to 0', '-5', { ge: 0 }),
  },
  'invoice-zero-qty': {
    why: `open point 5: quantity ≥ 1 (Python saved a 0.00 invoice)`,
    expect: node422(['body', 'lines', 0, 'quantity'], 'greater_than_equal', 'Input should be greater than or equal to 1', 0, { ge: 1 }),
  },
  'receipt-into-revenue': { why: 'open point 3: SALES_REVENUE is not a tender (Python took any seeded account)', expect: refusedKey('SALES_REVENUE') },
  'receipt-pick-over': {
    why: `${S1}, open point 2: no more than the invoice still owes (Python applied 2,000,000 to 895,000 owed)`,
    expect: detail(409, 'Cannot apply 2000000.00 to invoice AR-20261120-001: only 895000.00 is owed.'),
  },
  'receipt-pick-other-customer': { why: `${S1}: another customer's invoice is not found`, expect: detail(422, 'Invoice not found for allocation 1.') },
  'receipt-pick-negative': {
    why: `${S1}: each amount > 0 (Python lowered amount_paid)`,
    expect: node422(['body', 'allocations', 0, 'amount'], 'greater_than', 'Input should be greater than 0', '-5.00', { gt: 0 }),
  },
  'receipt-pick-twice': { why: `${S1}: no invoice twice`, expect: detail(422, 'Allocation 2 repeats an earlier invoice.') },
  'customers-list-end': { why: 'section H is all refusals in Node: the list is as it was at customers-list-reads', expect: () => customerCBalance(step('customers-list-reads')) },
  'ar-verify-end': { why: 'section H is all refusals in Node: verify is as it was at ar-verify', expect: () => verify(step('ar-verify')) },
};

const ROUTES = (f: string) => `test/integration/routes/${f}.test.ts`;
const CUSTOMERS = ROUTES('ar-customers');
const INVOICES = ROUTES('ar-invoices');
const RECEIPTS = ROUTES('ar-receipts');
const READS = ROUTES('ar-reads');
const GL = ROUTES('ar-gl');
const CORE = 'test/unit/core/ar.test.ts';
const ALLOC = 'test/unit/core/allocations.test.ts';
const FX = 'test/unit/core/gl-fx.test.ts';
const DOCNO = 'test/integration/core/gl-doc-no.test.ts';
const SALE = 'test/integration/core/ar-sale-invoice.test.ts';

// Differences the recording cannot show (races, lock modes, edges no step sends, internal callers), each with the file and the
// tests that pin it: a test's title, or for an it.each case the table line that holds it. Both are checked below.
const NOT_IN_THE_RECORDING: { why: string; pinnedBy: string; tests: string[] }[] = [
  {
    why: 'the credit-limit race: two invoices against one limit → one 200, one 422; the customer is held FOR NO KEY UPDATE while the request waits on the number sequence; invoice numbers of one day at once stay distinct',
    pinnedBy: INVOICES,
    tests: [
      "two invoices of 60 against a limit of 100 at once → one 200, one 422 'balance 60.00 + 60.00 > limit 100.00'",
      'holds the customer FOR NO KEY UPDATE while it waits on the number sequence',
      "two customers' invoices on one day at once → AR-…-001 and -002",
    ],
  },
  {
    why: 'the invoice numbering race and the 1000th number (AR-…-1000); a malformed day throws',
    pinnedBy: DOCNO,
    tests: ['two numbers taken at once on one day are distinct', 'the 1000th is AR-20260701-1000', 'a malformed day %j throws RangeError'],
  },
  {
    why: 'the customer lock of a credit check (FOR NO KEY UPDATE), the limit edges, and an unknown customer → 404',
    pinnedBy: CUSTOMERS,
    tests: ['holds the customer FOR NO KEY UPDATE', 'exactly at the limit passes', 'an unknown customer → 404 Customer not found'],
  },
  {
    why: "'too large' and fx_rate rules: an invoice past its columns → 422 'Invoice is too large: line_total …'; fx_rate must be 1 for a USD invoice; the screen's 1.000000 passes",
    pinnedBy: INVOICES,
    tests: [
      'unit_price 9999999999999999.99 × 2 → 422 Invoice is too large: line_total …',
      'a USD customer with fx_rate 89500 → 422; with the screen',
      'an LBP customer with no fx_rate gets the settings rate (89,500) on the invoice',
    ],
  },
  {
    why: 'strict invoice fields: vat_percent above 100 → less_than_equal; quantity as a string → int_type; unit_price below 0 → greater_than_equal (Python took any)',
    pinnedBy: INVOICES,
    tests: ["quantity 0 → greater_than_equal; '2' → int_type; unit_price -5 → greater_than_equal; vat_percent 101 → less_than_equal"],
  },
  {
    why: 'VAT rounding (half-even, q2 on the VAT, base amounts rounded separately)',
    pinnedBy: CORE,
    tests: [
      'VAT rounds half-even: 0.05 × 10% → 0.00 vat on 0.05, 0.15 × 10% → 0.02',
      'base_vat and base_subtotal round separately, base_total is their sum',
      'LBP 1,790,000 at 89,500 → base 20.00',
    ],
  },
  {
    why: 'S1 beyond the recording: picks above the payment → 422 Allocations total; a VOID invoice → 409; a USD receipt picking an LBP invoice → the settlement text',
    pinnedBy: RECEIPTS,
    tests: [
      "picks of 150 on a payment of 100 → 422 'Allocations total 150.00 is more than the payment of 100.00.'",
      "a VOID invoice → 409 'Invoice AR-… is void.'",
      "a USD receipt picking an LBP invoice → 422 Python's settlement text; a VOID pick and an LBP pick → that text, not 409 (R2)",
    ],
  },
  {
    why: 'S1 checks in the core: each rule alone, and the order they run in',
    pinnedBy: ALLOC,
    tests: [
      'picks totalling the payment pass; one cent more → 422',
      'a pick equal to what is owed passes; one cent more → 409',
      'a VOID document → 409 "Invoice INV-v is void."',
      'between runs after the lookup and currency checks, before repeat, void, owed and sum',
    ],
  },
  {
    why: 'receipt currency refusal with auto-posting off (LBP receipt into USD cash and an LBP pick above what is owed: 409 off, 422 on); an unseeded cash account → 422 in both modes',
    pinnedBy: RECEIPTS,
    tests: [
      'auto-posting on: an LBP receipt into CASH with a pick above what is owed → 422 cannot settle; off → 409 (R2)',
      "CASH_LBP with no account seeded → 422 'GL account CASH_LBP not seeded', also with auto-posting off",
    ],
  },
  {
    why: 'payment races: two oldest-first payments and two hand-picked payments on one invoice end in the serial result; the customer and each invoice are held FOR NO KEY UPDATE; another customer\'s invoice is not locked',
    pinnedBy: RECEIPTS,
    tests: [
      'two oldest-first payments of 60 on one invoice of 100 at once → PAID, allocations 60 and 40, unapplied 0.00 and 20.00',
      "two hand-picked payments of 60 on one invoice of 100 at once → one 200, one 409 'only 40.00 is owed'",
      'holds the customer and each allocated invoice FOR NO KEY UPDATE while it waits on the RC sequence',
      'a hand-picked id of another customer is not locked: while the request waits on its own invoice, NOWAIT on that one succeeds (R4)',
    ],
  },
  {
    why: 'settlement legs and FX values: the leg amounts, the FX_LOSS or FX_GAIN plug, awkward rates, two allocations at two rates',
    pinnedBy: FX,
    tests: [
      'LBP invoice 89,500,000 at 89,500 paid at 92,000 → AR CR 1000.00, CASH_LBP DR money 89500000.00 base 972.83, FX_LOSS DR 27.17',
      'paid at 87,000 → FX_GAIN CR 28.74',
      'awkward rates 89,537 → 91,123 → one FX_LOSS leg of 17.40',
      'two allocations at different rates → two control legs, each at its own rate',
    ],
  },
  {
    why: 'posting dates, missing and closed periods, the posting text for a missing system account (GL system account … not seeded; Python GL account …), one AR line per posted flow',
    pinnedBy: GL,
    tests: [
      'invoice 200 + 11% VAT → AR DR 222.00, SALES_REVENUE CR 200.00, VAT_PAYABLE CR 22.00; source AR_INVOICE with the invoice id; entry_date = invoice date',
      "a month with no period → 422 'No accounting period for 2026-10. Open it first.', no entry, no sequence row",
      "a closed period → 'Accounting period 2026-12 is CLOSED.'",
      "SALES_REVENUE missing → 422 'GL system account SALES_REVENUE not seeded'",
      'an overpayment of 5.00 adds an AR CR of 5.00',
      'a cash leg above the column → 422 Receipt is too large, nothing written (R15)',
      'an LBP receipt at rate 0.5 whose base (USD) leg is above the column while its money fits → 422 Receipt is too large, nothing written (I-1)',
    ],
  },
  {
    why: 'S8 edges: an invoice dated after as_of or a payment dated after it, VOID never counts, bucket edges, rounding of the buckets and the grand total',
    pinnedBy: READS,
    tests: [
      'an invoice dated after as_of is not counted',
      'a payment dated after as_of is not deducted: invoice 200 on 11-01, 50 paid on 11-05 → as of 11-03 owed 200.00, as of 11-05 150.00',
      'VOID never counts',
      '30 → 0_30, 31 → 31_60, 90 → 61_90, 91 → 90_plus',
      'three buckets with half cents round each bucket and the grand total from the unrounded sums',
    ],
  },
  {
    why: 'S3 ordering and VOID: same-day invoice before receipt, same-day invoices by number, VOID left out, the currency query, format=pdf → a PDF and any other format JSON',
    pinnedBy: READS,
    tests: [
      'same-day invoice and receipt: invoice first; same-day invoices by number',
      'VOID invoices are left out',
      'statement is in LBP by default and ?currency=USD shows its USD invoices only',
      'format=pdf → a PDF download, format=xlsx → JSON',
    ],
  },
  {
    why: 'query counts (aging 1, verify 2, customer list 2) and verify with no AR account → gl_ar_balance 0.00',
    pinnedBy: READS,
    tests: ['aging runs 1 query', 'verify runs 2 queries', 'no AR account → gl_ar_balance \'0.00\''],
  },
  {
    why: 'the customer list is 2 queries',
    pinnedBy: CUSTOMERS,
    tests: ['a list of three customers runs 2 queries'],
  },
  {
    why: "the Phase 10 functions: the credit-sale invoice (G9 day, one AR line from the ORDER entry), lockSaleInvoice, voidSaleInvoice, and the P5 races of a payment against a void or a credit checkout",
    pinnedBy: SALE,
    tests: [
      'nothing posts twice: one AR line for the credit sale, from the ORDER entry; gl_entry_id is that entry',
      'G9: created 2026-06-02T22:30:00Z → invoice_date 2026-06-03, AR-20260603-001',
      'lock mode: the invoice row is held FOR NO KEY UPDATE by lockSaleInvoice while the transaction is open',
      'void first, payment second → the invoice is VOID with 0.00 paid; the payment skips it and is all unapplied',
      "payment first, void second → the void's lockSaleInvoice sees paymentApplied true",
      'a payment and a credit checkout for one customer at once: checkout first → refused with balance 100.00 + 50.00',
    ],
  },
  {
    why: 'a NUL in a customer text field, an invoice or receipt text field (customer_id, memo, a description, an allocation invoice_id) or a query (invoices and aging customer_id, statement lang) → 422 (Python 500); vat_percent takes 2 places at most (Python any)',
    pinnedBy: CUSTOMERS,
    tests: ['a NUL in name → 422'],
  },
  {
    why: 'NUL in an invoice body or query, and vat_percent past 2 places',
    pinnedBy: INVOICES,
    tests: ['a NUL in customer_id, memo or a line description → 422 value_error; vat_percent 11.005 → decimal_max_places; nothing written'],
  },
  {
    why: 'NUL in a receipt body',
    pinnedBy: RECEIPTS,
    tests: ['a NUL in customer_id, memo or an allocation invoice_id → 422 value_error; nothing written'],
  },
  {
    why: 'NUL in an aging or statement query, or in the path parameter → 422; a path parameter of 101 characters → 414 (Python 404)',
    pinnedBy: READS,
    tests: ['a NUL in the aging customer_id or the statement lang → 422 value_error', 'a NUL in :customer_id → 422; 101 characters → 414'],
  },
  {
    why: 'no session → 401 and a cashier → 403 on every one of the eight routes',
    pinnedBy: CUSTOMERS,
    tests: ['no session → 401 "Not authenticated"', 'a cashier → 403 "Accounting access required"'],
  },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings (auto-post off)
  await runSqlFile(t.url, 'tools/ref/seed-accounting.sql');
  await runSqlFile(t.url, 'tools/ref/seed-ar.sql');
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 09 contract', () => {
  it('every planned difference names a recorded step, and changes what Python answered', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists, holding the named tests', () => {
    expectPinned(NOT_IN_THE_RECORDING);
  });

  it.each(['jewelry_guardcheck', 'jewelryxtestx'])('seed-ar.sql refuses a database named %s_<pid> and writes nothing', async (prefix) => {
    const name = `${prefix}_${process.pid}`;
    await withAdmin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${templateName()}`));
    try {
      await expect(runSqlFile(urlFor(name), 'tools/ref/seed-ar.sql')).rejects.toThrow(/refusing: seed-ar.sql is for jewelry_ref/);
      const c = new pg.Client({ connectionString: urlFor(name) });
      await c.connect();
      try {
        const counts = [];
        for (const t of ['customers', 'ar_invoices', 'ar_receipts']) counts.push((await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]);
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
    expect(body('invoice-create')).toMatchObject({ invoice_no: 'AR-20261203-001', total: '222.00' });
    expect(body('invoice-lbp')).toMatchObject({ invoice_no: 'AR-20261203-003' });
    expect(body('invoice-over-limit').detail).toBe('Credit limit exceeded for Contract Customer A: balance 672.00 + 400.00 > limit 1000.00');
    expect(body('invoice-no-period').detail).toBe('No accounting period for 2026-10. Open it first.');
    expect(body('receipt-overpay')).toMatchObject({ unapplied_amount: '5.00' });
    expect(body('receipt-lbp-into-usd-cash').detail).toBe('cannot settle a LBP document with USD cash; use a LBP cash account');
    expect((body('customers-list-reads').items as Obj[]).find((c) => c.id === 'ref_cust_c')).toMatchObject({ open_balance: '-5.00' });
    expect((body('aging-before-payment').totals as Obj)['0_30']).toBe('3580222.00'); // S8: LBP added to USD
    expect(body('statement-a').closing_balance).toBe('-78.00'); // S3
    for (const n of ['receipt-unknown-customer', 'receipt-pick-missing-key', 'receipt-pick-unknown-invoice']) expect(step(n).status, n).toBe(500);
    // section H really changed Python's state: it saved what Node refuses
    for (const n of ['customer-bad-currency', 'customer-negative-limit', 'invoice-zero-qty', 'receipt-into-revenue', 'receipt-pick-over']) expect(step(n).status, n).toBe(200);
  });

  it('Node matches the FastAPI recording for phase 09, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBe(66);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
