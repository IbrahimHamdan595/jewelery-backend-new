import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { Dec } from '../../../src/core/money.js';
import { seedDatabase } from '../../../src/db/seed.js';
import { testConfig } from '../../helpers/app.js';
import {
  expectPinned,
  node422,
  noContentType,
  replayRecording,
  runSqlFile,
  seedReferenceUsers,
  type PlannedDifferences,
  type RecordedResponse,
  type Recording,
} from '../../helpers/contract.js';
import { createTestDatabase, templateName, urlFor, withAdmin } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099) after reset-ref.sql, seed-catalog.sql and seed-supplier.sql on
// a fresh start of the reference. Node gets the same users and the same two seed files, loaded with runSqlFile; auto-posting is
// off on both sides (reset-ref.sql, seedDatabase), so the postings are pinned below, not here. Created ids are captured from each
// side's own answers (requests.json `capture`). No supplier is created before section G: the aging's by_supplier is keyed by
// supplier id, which the replay cannot mask. Section H holds the steps where Python and Node change state differently, so it
// comes last.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

type Obj = Record<string, unknown>;
const json = (status: number, body: unknown) => (): RecordedResponse => ({ status, contentType: 'application/json', body });
const detail = (status: number, text: string) => json(status, { detail: text });
const withBody = (r: RecordedResponse, f: (b: Obj) => unknown): RecordedResponse => ({ ...r, body: f(r.body as Obj) });

const KARAT_ONCE = "the karat prints once and an echoed number at its column scale (Python: 'KK21', 'KK18', and the typed digits '0')";
const S8 = "S8: aging as of a past day ignores what was paid after it; the December payments (dated at recording time) are not applied";
const S3 = 'S3: the statement opens at the balance before `from` (opening_cash_balance) and every running balance starts from it (Python started at 0)';
const NUL = 'a NUL in a text is a 422 (Python answers 500 at Postgres)';
const S9 = 'S9: an amount with more places than its column holds is a 422 (Python rounds it into the column and stores the typed digits in the JSON)';

const text = (b: Obj) => (b as { detail: string }).detail;
const unKK = (r: RecordedResponse): RecordedResponse => withBody(r, (b) => ({ detail: text(b).replace(/KK(\d\d)/g, 'K$1') }));
const unKKScale = (r: RecordedResponse): RecordedResponse => withBody(r, (b) => ({ detail: text(b).replace(/KK(\d\d)/g, 'K$1').replace('total due 0 ', 'total due 0.000 ') }));
const plus = (v: unknown, n: string, dp: number) => new Dec(v as string).plus(n).toFixed(dp);

type Buckets = Record<string, string>;
type Aging = { cash_buckets: Buckets; cash_total: string; metal_owed_by_karat: Obj; by_supplier: Record<string, { cash_buckets: Buckets; metal_by_karat: Obj }> };
const agingWithDecember = (r: RecordedResponse): RecordedResponse =>
  withBody(r, (b) => {
    const a = b as unknown as Aging;
    const cash = { ...a.cash_buckets, '0_30': plus(a.cash_buckets['0_30'], '100.00', 2) };
    const cashSup = a.by_supplier['ref_sup_cash']!;
    const metalSup = a.by_supplier['ref_sup_metal']!;
    return {
      ...b,
      cash_buckets: cash,
      cash_total: plus(a.cash_total, '100.00', 2),
      metal_owed_by_karat: { ...a.metal_owed_by_karat, K21: plus(a.metal_owed_by_karat['K21'], '5.000', 3) },
      by_supplier: {
        ...a.by_supplier,
        ref_sup_cash: { ...cashSup, cash_buckets: { ...cashSup.cash_buckets, '0_30': plus(cashSup.cash_buckets['0_30'], '100.00', 2) } },
        ref_sup_metal: { ...metalSup, metal_by_karat: { ...metalSup.metal_by_karat, K21: plus(metalSup.metal_by_karat['K21'], '5.000', 3) } },
      },
    };
  });

const statementFromOpening = (r: RecordedResponse): RecordedResponse =>
  withBody(r, (b) => {
    const events = (b.events as { balance: string }[]).map((e) => ({ ...e, balance: plus(e.balance, '700.00', 2) }));
    return { ...b, opening_cash_balance: '700.00', events, closing_cash_balance: plus(b.closing_cash_balance, '700.00', 2) };
  });

const supplierUpdatedClean = (r: RecordedResponse): RecordedResponse =>
  withBody(r, (b) => ({
    ...b,
    items: (b.items as { payload: { changed?: Obj } }[]).map((i) =>
      i.payload.changed?.['is_active'] === 'True' ? { ...i, payload: { ...i.payload, changed: { ...i.payload.changed, is_active: true } } } : i,
    ),
  }));

// each refused purchase (purchase-cash-100005, purchase-qty-string) is two chain rows in Python: SUPPLIER_BALANCE_CHANGED and SUPPLIER_PURCHASE
const REFUSED_PURCHASE_ROWS = 4;

// shortcut: ap-aging-2030 stops matching after 2030-01-01 (rows the replay creates are dated at replay time); re-record with a far as_of before then
const planned: PlannedDifferences = {
  'supplier-delete-idle': { why: 'a 204 has no content type in Node; Starlette labels it application/json', expect: noContentType },
  'ap-verify': {
    why: "R20: with no AP or METAL_AP account Node answers 422 'GL system account AP not seeded' (Python: 500, NoResultFound); the recording has no chart of accounts",
    expect: detail(422, 'GL system account AP not seeded'),
  },
  'purchase-gold-no-due': { why: KARAT_ONCE, expect: unKKScale },
  'purchase-gold-overpay': { why: KARAT_ONCE, expect: unKK },
  'payment-gold-none-owed': { why: KARAT_ONCE, expect: unKK },
  'ap-aging-march': { why: S8, expect: agingWithDecember },
  'ap-statement-march': { why: S3, expect: statementFromOpening },
  'purchase-nul-notes': { why: NUL, expect: node422('notes', 'value_error', 'Value error, text must not contain NUL characters', 'a\u0000b') },
  'purchase-unknown-category': { why: "Phase 5's mapping: an unknown category_id is a 422 (Python's FK error was a 500)", expect: detail(422, 'Category not found') },
  'ledger-supplier-updated': { why: 'clean payloads: changed.is_active is a JSON boolean (Python stored the string "True")', expect: supplierUpdatedClean },
  'purchase-cash-100005': {
    why: S9,
    expect: node422('total_cash_due', 'decimal_max_places', 'Decimal input should have no more than 2 decimal places', '100.005', { decimal_places: 2 }),
  },
  'purchase-qty-string': { why: "strict input: quantity takes only a JSON integer (Python's lax int took '2')", expect: node422(['body', 'items', 0, 'quantity'], 'int_type', 'Input should be a valid integer', '2') },
  'reconcile-end': {
    why: "S9: no supplier drift (Python: ref_sup_cash stored 1300.005 against 1300.010, from 100.005 kept in the balance and 100.01 in total_cash_due)",
    expect: (r) => withBody(r, (b) => ({ ...b, supplier_balance_drifts: [], drift_count: 0 })),
  },
  'ledger-verify-end': {
    why: 'section H: Node writes none of the two refused purchases, so its chain is shorter by their rows',
    expect: (r) =>
      withBody(r, (b) => ({ ...b, total_rows: (b.total_rows as number) - REFUSED_PURCHASE_ROWS, head_row_count: (b.head_row_count as number) - REFUSED_PURCHASE_ROWS })),
  },
};

const ROUTES = (f: string) => `test/integration/routes/${f}.test.ts`;
const LOTS = 'test/integration/core/lots-consume.test.ts';
const SUPPLIERS = ROUTES('suppliers');
const PURCHASES = ROUTES('supplier-purchases');
const PAYMENTS = ROUTES('supplier-payments');
const GL_UNIT = 'test/unit/core/supplier-gl.test.ts';
const GL_INT = ROUTES('supplier-gl');
const RECEIPT_UNIT = 'test/unit/core/receipt.test.ts';
const READS = ROUTES('supplier-reads');
const AP = ROUTES('ap-reports');
const AP_ORACLE = 'test/contract/phase-11/ap-oracle.contract.test.ts';
const RECONCILE_CORE = 'test/integration/core/reconcile.test.ts';

// Differences the recording cannot show (generated ids, races, postings, internal callers, inputs no step sends), each with the
// file and the tests that pin it: a test's title, or for an it.each case the table line that holds it. Both are checked below.
const NOT_IN_THE_RECORDING: { why: string; pinnedBy: string; tests: string[] }[] = [
  {
    why: 'the lot helper: the lot is locked before the consumption is written (NO KEY UPDATE), the cost share is half-even, depletion writes LOT_DEPLETED right after LOT_CONSUMED (Python read a stale copy)',
    pinnedBy: LOTS,
    tests: [
      'the lot is locked before the consumption is written',
      'the lock is FOR NO KEY UPDATE',
      'the cost share is half-even: 5.000 g of 10.000 g costing 1.25 → 0.62',
      'the last 2.000 g: remaining 0.000, is_depleted, LOT_DEPLETED right after LOT_CONSUMED',
    ],
  },
  {
    why: "carry (b): an undo-melt and a consumption queue on one melted lot, whichever comes first",
    pinnedBy: LOTS,
    tests: ["the consumption first → it writes; the undo 409 'used since the melt'; the chain verifies", "the undo first → it writes; the consumption 422 'is depleted'; the chain verifies"],
  },
  {
    why: 'supplier edits under their lock: the lock mode is NO KEY UPDATE, two deactivations queue, an empty edit writes one SUPPLIER_UPDATED row with updated_at unchanged, a null name is ignored (Python 500)',
    pinnedBy: SUPPLIERS,
    tests: [
      'PATCH holds the supplier FOR NO KEY UPDATE',
      'two deactivations of one supplier queue',
      'an empty body → 200, a SUPPLIER_UPDATED {changed: {}} row, updated_at unchanged',
      'contact_name null clears it; name null is ignored',
    ],
  },
  {
    why: 'the deactivate guard under a race: a purchase and a deactivation of one supplier queue on its lock, in both orders (Python had no guard)',
    pinnedBy: PURCHASES,
    tests: [
      'a purchase and a deactivation of the same supplier, purchase first → 201, then 409 naming 1 balance',
      'a purchase and a deactivation of the same supplier, deactivation first → 200, then 404',
    ],
  },
  {
    why: "S11 on purchases: coin types locked in id order whatever the order sent; the first balance row of a (supplier, CASH, '') key from two transactions (R13: a plain insert gives 23505); the purchase lot race",
    pinnedBy: PURCHASES,
    tests: [
      'two purchases naming coin types [A, B] and [B, A] → both 201, no 40P01',
      "two growBalance calls on a new (supplier, CASH, '') key from two transactions → 5.000 + 3.000 = 8.000, no 23505",
      'two purchases drawing 6.000 g each on one 10.000 g lot (two suppliers)',
      "two purchases on one supplier's CASH row, one after the other (R13: the supplier lock serialises them at the route)",
    ],
  },
  {
    why: "carry d (a pure-gold item's lot_id is the lot this purchase made) and carry e (a purchase leaves no unit or supplier drift)",
    pinnedBy: PURCHASES,
    tests: ["a pure-gold item's lot_id is always the SUPPLIER lot made by this purchase", 'after it, unitDrifts and supplierDrifts are both empty'],
  },
  {
    why: "the PRODUCT spec follows Phase 5's create rules (a negative weight and a non-http photo are 422s; on_hand_qty and cost_basis_usd in the spec are ignored; Python stored whatever came or answered 500)",
    pinnedBy: PURCHASES,
    tests: [
      "weight_grams -1 → 422 at ['body','items',0,'product','weight_grams']",
      'a non-http photo → 422 before anything runs',
      'on_hand_qty 5 and cost_basis_usd in the spec are ignored: 1 on hand, cost = unit cost',
    ],
  },
  {
    why: "R1: a stone needs cash to sit against: above the piece's cost, or above the purchase's cash due (GOLD mode: due 0) → 422, nothing written (Python clamped it); a stone equal to the due is accepted. Also the too-large 422s (a coin line past weight_grams or on_hand_qty; Python 500). The refusals are table rows of the it.each below",
    pinnedBy: PURCHASES,
    tests: [
      "it.each(REFUSALS)('$name'",
      "stone 200.00 on a 1000.00 piece, due 1000.00 → 201; the piece costs 800.00 with stone 200.00",
    ],
  },
  {
    why: 'S9 and strict input beyond the recorded steps: grams due at 3 places, a negative due, a -0 cash paid, a NUL in a text or :id',
    pinnedBy: PURCHASES,
    tests: [
      "{K21: '1.0005'} → 422 at ['body','total_grams_due_by_karat','K21']",
      "{K21: '-1'} → 422 greater_than_equal",
      "cash_paid '-0' → 422",
      'a NUL in notes, a spec name or :id → 422',
    ],
  },
  {
    why: 'order of refusals: an inactive supplier answers before a bad payment_mode, and an over-paid karat before a bad item_kind (Python order)',
    pinnedBy: PURCHASES,
    tests: ['two faults: an inactive supplier with payment_mode BOGUS → the 404', 'a bad item_kind after an over-paid karat → the overpay text'],
  },
  {
    why: 'two consumers on one lot: two gold payments, to two suppliers, on one lot (I1, carry a); a purchase and a gold payment on one lot in both orders (S11, no deadlock); two cash payments queue on the supplier',
    pinnedBy: PAYMENTS,
    tests: [
      'two 8.000 g K21 gold payments, to two suppliers each owed 20.000 g, on one 10.000 g lot',
      "it.each([['purchase first', true], ['payment first', false]])(",
      'two cash payments of 300.00 on 500.000 owed queue on the supplier',
    ],
  },
  {
    why: "unit-dependent decimals: a CASH amount takes 2 places, a GOLD amount 3 (Python rounded into the column)",
    pinnedBy: PAYMENTS,
    tests: ["a CASH amount of 10.005 → 422 decimal_max_places (2) at ['body','amount']", "a GOLD amount of 10.0005 → 422 decimal_max_places (3) at ['body','amount']"],
  },
  {
    why: 'G2: the purchase entry (METAL_INVENTORY with the items\' grams, STONE_INVENTORY, AP and METAL_AP, clearing), ports of Python\'s test_ap_posting and test_gl_supplier_stone',
    pinnedBy: GL_UNIT,
    tests: [
      "the port of test_ap_posting (cash 1000 paid 300): METAL_INVENTORY 1000.00 with the coins' grams, not PRODUCT_INVENTORY",
      'the port of the gold case: 50.000 g K21 due, 20.000 paid',
      'the port of test_gl_supplier_stone: 500.00 due, stone 200.00',
    ],
  },
  {
    why: 'G9 dates (the Beirut day of occurred_at, Python the server day), G10 refusals (a closed year or month rolls the purchase back whole), the posting rollback',
    pinnedBy: GL_INT,
    tests: [
      'occurred_at 2026-03-31T22:30:00Z is dated 2026-04-01',
      "G10: occurred_at in a closed fiscal year → 409 'Fiscal year 2025 is closed.'",
      "a closed month → 422 'Accounting period 2024-05 is CLOSED.'",
      "with AP and CASH both missing → 422 'GL system account AP not seeded'; nothing written",
    ],
  },
  {
    why: "the payment postings: cash DR AP / CR CASH dated on the Beirut day of paid_at; gold DR METAL_AP / CR METAL_INVENTORY, grams only",
    pinnedBy: PAYMENTS,
    tests: ['cash 2000.00 → DR AP 2000.00 / CR CASH 2000.00, dated on the Beirut day of paid_at', 'gold 30.000 g K21 → DR METAL_AP 30.000 g / CR METAL_INVENTORY 30.000 g, no money'],
  },
  {
    why: "the receipt's shape (lines, totals, party, payment_method MIXED, pure-gold wording)",
    pinnedBy: RECEIPT_UNIT,
    tests: [
      'a 3000.00 piece and 5 coins at 600.00 → lines 3000.00 and 3000.00, subtotal = total_usd 6000.00, party supplier, payment_method MIXED',
      "no items → subtotal '0'",
      "a pure-gold line reads 'Pure Gold', karat '21K'",
    ],
  },
  {
    why: 'the day filter at the Beirut midnight, the receipt and list query counts, the payables totals',
    pinnedBy: READS,
    tests: [
      'day 2026-04-01 lists a purchase at 2026-03-31T22:30:00Z (Beirut) and not one at 2026-04-01T21:30:00Z',
      'three queries: one begin, three selects in the snapshot, one commit, nothing else',
      'two queries: one begin, two selects in the snapshot, one commit, whatever the number of purchases',
      'CASH 500.000 and GOLD K21 25.000 at one supplier, CASH 12.500 at another',
    ],
  },
  {
    why: "S8 gold roll-back (as of a past day the gold paid since is owed again), Beirut days in aging (G9), the 8-supplier figures, a fixed statement count",
    pinnedBy: AP,
    tests: [
      'GOLD K21 30.000 today, 10.000 of it bought 2026-06-10 and 5.000 paid 2026-06-08 → as of 2026-06-05 the metal owed is 25.000',
      'a purchase at 2026-04-30T22:30:00Z ages from 2026-05-01 (G9)',
      'the 8-supplier port: 0_30 162.00',
      'aging runs the same number of statements for 1 supplier and for 8',
    ],
  },
  {
    why: "R8: the statement's gold_owed_by_karat is the gold owed as of `until` (Python printed today's); the recording's statement supplier has no gold",
    pinnedBy: AP,
    tests: ['GOLD K21 30.000 today, 10.000 g of it bought 2026-06-10 → the statement until 2026-06-05 shows K21 20.000, until 2026-06-30 shows 30.000'],
  },
  {
    why: "S3 and S8 figures against Python's own oracle on a fixed fixture (aging and statements, apart from S3, S8 and G9)",
    pinnedBy: AP_ORACLE,
    tests: ["Node's AP aging and statements match Python's oracle, apart from S3, S8 and G9"],
  },
  {
    why: 'accountant access to the AP reports; the trailing slash, a 101-character id and a NUL in a path or query',
    pinnedBy: AP,
    tests: ["401; a cashier → 403 'Accounting access required'; an accountant and an admin → 200", 'a NUL in supplierId → 422; 101 characters → 414'],
  },
  {
    why: "the balance karat CHECK (carry f): a GOLD balance on karat '' is refused (Python stored any text)",
    pinnedBy: RECONCILE_CORE,
    tests: ["a GOLD payment with no karat lands on key \\'\\' and drifts by -amount; a GOLD balance on \\'\\' is refused"],
  },
  {
    why: 'trailing slash → 404, 414 and a NUL in a path or query on the supplier routes (FastAPI redirects; Python 404s or 500s)',
    pinnedBy: SUPPLIERS,
    tests: ['NUL in a body text, in search and in :id → 422', ':id of 101 characters → 414; a trailing slash → 404'],
  },
  {
    why: 'the same on the purchase and payment routes, and on the reads',
    pinnedBy: READS,
    tests: ['401 without a session; 403 for a cashier and an accountant; NUL → 422; 414; trailing slash → 404'],
  },
  {
    why: 'the same on the payment route',
    pinnedBy: PAYMENTS,
    tests: ['a NUL in notes, in the unit or in :id → 422'],
  },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings (auto-post off)
  await runSqlFile(t.url, 'tools/ref/seed-catalog.sql');
  await runSqlFile(t.url, 'tools/ref/seed-supplier.sql');
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 11 contract', () => {
  it('every planned difference names a recorded step', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists', () => {
    expectPinned(NOT_IN_THE_RECORDING);
  });

  it.each(['jewelry_guardcheck', 'jewelryxtestx'])('seed-supplier.sql refuses a database named %s_<pid> and writes nothing', async (prefix) => {
    const name = `${prefix}_${process.pid}`;
    await withAdmin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${templateName()}`));
    try {
      await expect(runSqlFile(urlFor(name), 'tools/ref/seed-supplier.sql')).rejects.toThrow(/refusing: seed-supplier.sql is for jewelry_ref/);
      const c = new pg.Client({ connectionString: urlFor(name) });
      await c.connect();
      try {
        const counts = [];
        for (const t of ['suppliers', 'gold_lots', 'supplier_purchases', 'supplier_balances']) counts.push((await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]);
        expect(counts).toEqual([{ n: 0 }, { n: 0 }, { n: 0 }, { n: 0 }]);
      } finally {
        await c.end();
      }
    } finally {
      await withAdmin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`));
    }
  });

  it('the recording holds what the plan expects of the reference', () => {
    expect(text(step('purchase-gold-overpay').body as Obj)).toBe('Gold paid 9.000 KK21 exceeds total due 8.000 KK21 on this purchase');
    expect(text(step('payment-gold-none-owed').body as Obj)).toBe('Cannot repay 5.000 of GOLD KK18 — no outstanding balance');
    expect((step('ap-statement-march').body as { events: { balance: string }[] }).events[0]!.balance).toBe('-100.00');
    expect(step('purchase-cash-100005').status).toBe(201);
    expect(step('purchase-qty-string').status).toBe(201);
    expect(step('reconcile-end').body).toMatchObject({ supplier_balance_drifts: [{ supplier_id: 'ref_sup_cash', drift: '-0.005' }] });
    expect(step('purchase-unknown-category').status).toBe(500);
    expect(step('purchase-nul-notes').status).toBe(500);
  });

  it('Node matches the FastAPI recording for phase 11, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBe(rec.steps.length);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
