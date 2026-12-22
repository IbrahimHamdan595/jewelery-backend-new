import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { seedDatabase } from '../../../src/db/seed.js';
import type { XlsxBody } from '../../../tools/record/contract-types.js';
import { testConfig } from '../../helpers/app.js';
import { expectPinned, replayRecording, runSqlFile, seedReferenceUsers, type PlannedDifferences, type RecordedResponse, type Recording } from '../../helpers/contract.js';
import { createTestDatabase } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099) after reset-ref.sql, seed-accounting.sql and seed-reports.sql on a
// fresh start of the reference. Node gets the same users and seed files, loaded with runSqlFile; auto-posting is off on both sides. The
// seven journal entries are Review Focus 1's Q1 on the ref_sys_* accounts. Excel answers are recorded and replayed as cells (readXlsx),
// with their Content-Disposition. The dashboard's own figures depend on the recording day: Task 9's oracle covers them.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

type Obj = Record<string, unknown>;
type Row = XlsxBody['sheets'][number]['rows'][number];
const withBody = (r: RecordedResponse, f: (b: Obj) => unknown): RecordedResponse => ({ ...r, body: f(structuredClone(r.body) as Obj) });
/** The recorded sheet with its rows passed through f; the other sheets, the bold rows and the filename stay Python's. */
const withRows = (r: RecordedResponse, sheet: number, f: (rows: Row[]) => Row[]): RecordedResponse =>
  withBody(r, (b) => {
    const x = b as XlsxBody;
    x.sheets[sheet]!.rows = f(x.sheets[sheet]!.rows);
    return x;
  });
/** Replaces the value (column 2 of a summary row, `[label, null, value]` or `[label, value, …]`) of the rows whose label is given. */
const setByLabel = (col: number, values: Record<string, Row>) => (rows: Row[]) =>
  rows.map((row, i) => (i > 1 && String(row[0]) in values && (col === 1 || row[col] !== null) ? (values[String(row[0])] ?? row) : row));

const G7_STONE = 'G7: STONE_COGS is cost of goods (Python counted it as an operating expense)';
const G7_METAL = "G7: METAL_CLEARING's grams stay out of the metal position (Python netted them in)";
const G7_CASH = 'G7: each cash line counts at its base (USD) amount (Python added LBP as dollars); open point 2: a stone payment is a purchase (Python: other)';
const G7_KPI = 'G7 and open point 2: the KPIs read COGS with STONE_COGS and count STONE_INVENTORY as inventory';

const stoneLine = { code: '611703', name: 'Stone COGS', system_key: 'STONE_COGS', amount: '150.00' };
const income = (r: RecordedResponse) =>
  withBody(r, (b) => ({
    ...b,
    cogs_lines: [...(b.cogs_lines as Obj[]), stoneLine],
    opex_lines: (b.opex_lines as Obj[]).filter((l) => l.system_key !== 'STONE_COGS'),
    cogs: '750.00', gross_profit: '500.00', operating_expenses: '300.00',
  }));
// the Stone COGS row moves from the operating-expense section to the end of the COGS section; the summary follows
const incomeXlsx = (r: RecordedResponse) =>
  withRows(r, 0, (rows) => {
    const stone = rows.find((x) => x[1] === '611703')!;
    const rest = rows.filter((x) => x !== stone);
    rest.splice(rest.findIndex((x) => x[1] === '611701') + 1, 0, stone);
    return setByLabel(2, { COGS: ['COGS', null, 750], 'Gross profit': ['Gross profit', null, 500], 'Operating expenses': ['Operating expenses', null, 300] })(rest);
  });

const cashCategories = [
  { key: 'sales', label: 'Sales & receipts', amount: '1382.00' },
  { key: 'purchases', label: 'Supplier & purchase payments', amount: '-1250.00' },
  { key: 'expenses', label: 'Operating expenses paid', amount: '-300.00' },
  { key: 'owner', label: 'Owner / equity', amount: '7100.00' },
];
const cashXlsx = (r: RecordedResponse) =>
  withRows(r, 0, (rows) => [
    ...rows.slice(0, 3),
    ...cashCategories.map((c): Row => [c.label, Number(c.amount)]),
    ['Net change', 6932],
    ['Closing cash', 6932],
  ]);

const kpis = (r: RecordedResponse) =>
  withBody(r, (b) => ({
    ...b,
    dsi: { value: '30.00', avg_inventory: '250.00', cogs: '750.00' },
    inventory_turnover: { value: '3.00', avg_inventory: '250.00', cogs: '750.00' },
    dpo: { ...(b.dpo as Obj), cogs: '750.00' },
    gross_margin: { ...(b.gross_margin as Obj), value: '40.00', gross_profit: '500.00' },
    ccc: { ...(b.ccc as Obj), dsi: '30.00' },
    quick_ratio: { ...(b.quick_ratio as Obj), value: '52.52', inventory: '500.00' },
  }));
const kpisXlsx = (r: RecordedResponse) =>
  withRows(r, 0, setByLabel(1, {
    'DSI (days)': ['DSI (days)', 30, 'avg inv 250.00 / COGS 750.00'],
    'Inventory turnover': ['Inventory turnover', 3, 'COGS 750.00 / avg inv 250.00'],
    'DPO (days)': ['DPO (days)', 0, 'avg AP 0.00 / COGS 750.00'],
    'Gross margin (%)': ['Gross margin (%)', 40, 'gross 500.00 / rev 1250.00'],
    'Cash Conversion Cycle (days)': ['Cash Conversion Cycle (days)', 'n/a', 'DSO None + DSI 30.00 − DPO 0.00'],
    'Quick ratio': ['Quick ratio', 52.52, '(assets 7432.00 − inv 500.00) / liab 132.00'],
  }));

const planned: PlannedDifferences = {
  'income-q1': { why: G7_STONE, expect: income },
  'income-xlsx': { why: G7_STONE, expect: incomeXlsx },
  'balance-mar': { why: G7_METAL, expect: (r) => withBody(r, (b) => ({ ...b, metal_position: [{ karat: 'K21', net_grams: '4.000' }] })) },
  'balance-xlsx': { why: G7_METAL, expect: (r) => withRows(r, 1, (rows) => [...rows.slice(0, 2), ['K21', 4]]) },
  'cashflow-q1': { why: G7_CASH, expect: (r) => withBody(r, (b) => ({ ...b, categories: cashCategories, net_change: '6932.00', reconciles: true })) },
  'cashflow-xlsx': { why: G7_CASH, expect: cashXlsx },
  'kpis-q1': { why: G7_KPI, expect: kpis },
  'kpis-xlsx': { why: G7_KPI, expect: kpisXlsx },
  'account-unknown': {
    why: "an unknown account is a 404 'Account not found' (Python answered 500, scalar_one)",
    expect: () => ({ status: 404, contentType: 'application/json', body: { detail: 'Account not found' } }),
  },
};

const ORACLE = 'test/contract/phase-13/dashboard-oracle.contract.test.ts';
const DASH_CORE = 'test/integration/core/dashboard.test.ts';
const DASH_ROUTE = 'test/integration/routes/dashboard.test.ts';
const STATEMENTS = 'test/integration/routes/statements.test.ts';
const STATEMENTS_CORE = 'test/integration/core/statements.test.ts';
const GL_ROUTES = 'test/integration/routes/accounting-reports.test.ts';
const XLSX = 'test/unit/core/xlsx.test.ts';

/** Differences the recording cannot show, each pinned by a live test. */
const NOT_IN_THE_RECORDING = [
  {
    why: 'dashboard figures (P8 units and voids, P9 profit, open point 1 partly refunded sales) against the updated oracle',
    pinnedBy: ORACLE,
    tests: ["Node's dashboard equals the updated oracle on every case", 'P9 on the live case', 'P8 on the live case'],
  },
  {
    why: 'dashboard P8, P9, open point 1, stable orders, occurred_at null, the override rate',
    pinnedBy: DASH_CORE,
    tests: [
      'a 3-line order voided through POST /api/orders/{id}/void writes 4 ORDER_VOID rows and counts 1 (Python 4)',
      'two chains on one line count 2 units (Python 1)',
      "the audit ring: 855.00 with a 300.00 stone costing 180.00",
      '3 coins at 100.00 (line cost basis 240.00',
      'recent orders newest first',
      'an override sets inventory_value.rate_24k (81.17) but not gold_rate_24k (78.43)',
    ],
  },
  {
    why: 'Beirut windows, a fixed statement count, 503 with no rate',
    pinnedBy: DASH_CORE,
    tests: ['windows: seven Beirut days ending today', 'the same number of statements for a small shop and for one with 200 more orders', "no rate at all → 503 with Phase 4's text"],
  },
  {
    why: "the dashboard route: 503 with no rate, Python's key order, money leaves as strings",
    pinnedBy: DASH_ROUTE,
    tests: ["no rate → 503 with Phase 4's text", "the payload's keys are Python's _PAYLOAD_KEYS, in order", 'every money leaf is a string'],
  },
  {
    why: "R6, R-4: GL live with VAT_RECEIVABLE missing → 422 on the dashboard (Python 500)",
    pinnedBy: DASH_ROUTE,
    tests: ["GL live with VAT_RECEIVABLE missing → 422 'GL system account VAT_RECEIVABLE not seeded' (R-4; Python 500)"],
  },
  {
    // Phase 14 recorded the three statement PDFs against Python (test/contract/phase-14)
    why: 'format=pdf → a PDF download on the three statements, as Python; JSON on the account statement, as Python',
    pinnedBy: STATEMENTS,
    tests: ['format=pdf → a PDF download on the three statements; on the account statement → JSON'],
  },
  {
    why: 'never -0.00, FX lines under other, the year close left out, a tie → the lowest line_no, code-point order',
    pinnedBy: STATEMENTS_CORE,
    tests: ['an FX line netting to zero prints 0.00, never -0.00', 'a YEAR_CLOSE entry stays out of the income statement', 'two counterparts of equal size: the lower line_no decides', "codes sort in code-point order: '10' before '9'"],
  },
  {
    why: 'Excel column widths (measured on Node\'s printed number), Arabic text, streaming',
    pinnedBy: XLSX,
    tests: ['min(longest + 2, 48)', "Arabic text ('الذهب عيار ٢١') reads back unchanged", '50,000 rows stream and all arrive'],
  },
  {
    why: 'R12: Excel text is never a formula (openpyxl wrote a leading = as a formula)',
    pinnedBy: XLSX,
    tests: ['reads back as that string, never a formula'],
  },
  { why: 'safe Excel filenames (Python put the code in raw)', pinnedBy: 'test/unit/routes/download.test.ts', tests: ['safeFilename keeps letters, digits, dot, dash and underscore'] },
  {
    why: 'Excel through the routes: an Arabic account name, a 20,000-line statement streams',
    pinnedBy: STATEMENTS,
    tests: ['an account named in Arabic keeps its name in the Excel file', 'a 20,000-line account statement streams to the end'],
  },
  {
    why: '[SCALE] statement counts: the statements and the KPIs',
    pinnedBy: STATEMENTS_CORE,
    tests: ['income statement 1 statement, balance sheet 1, cash flow 2, for 5 entries and for 60'],
  },
  { why: '[SCALE] statement counts: the KPIs', pinnedBy: 'test/integration/core/kpis.test.ts', tests: ['4 statements for 5 entries and for 60'] },
  {
    why: '[SCALE] statement counts: the trial balance and the ledger',
    pinnedBy: 'test/integration/core/gl-reports.test.ts',
    tests: ['one select (the GROUP BY), nothing else', 'three selects: the account, the opening sum, the window'],
  },
  {
    why: "the statements: a trailing slash → 404, NUL → 422, a 10,000-character account_id → 404 'Account not found' (R7)",
    pinnedBy: STATEMENTS,
    tests: ['a trailing slash → 404 on all five routes', 'NUL in account_id → 422', "a 10,000-character account_id → 404 'Account not found'"],
  },
  {
    why: "trial balance and general ledger: a trailing slash → 404, NUL → 422, a 10,000-character account_id → 404 (R7)",
    pinnedBy: GL_ROUTES,
    tests: ['a trailing slash → 404 on both', 'NUL in account_id → 422', "a 10,000-character account_id → 404 'Account not found'"],
  },
  { why: 'a trailing slash → 404 on the dashboard', pinnedBy: DASH_ROUTE, tests: ['a trailing slash → 404'] },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings (auto-post off)
  await runSqlFile(t.url, 'tools/ref/seed-accounting.sql');
  await runSqlFile(t.url, 'tools/ref/seed-reports.sql');
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 13 contract', () => {
  it('every planned difference names a recorded step', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists', () => {
    expectPinned(NOT_IN_THE_RECORDING);
  });

  it('Node matches the FastAPI recording for phase 13, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBe(38);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
