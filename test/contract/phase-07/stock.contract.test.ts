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
  noContentType,
  nullInputs,
  replayRecording,
  runSqlFile,
  seedReferenceUsers,
  type Answer,
  type ContractRequest,
  type PlannedDifferences,
  type RecordedResponse,
  type Recording,
} from '../../helpers/contract.js';
import { createTestDatabase, templateName, urlFor, withAdmin } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099) after reset-ref.sql, seed-catalog.sql and seed-stock.sql on
// a fresh start of the reference. Node gets the same users and the same two seed files, loaded with runSqlFile; auto-posting is
// off on both sides (reset-ref.sql, seedDatabase), so a lot loss posts nothing here (its posting is pinned below). Generated ids
// are captured from each side's own answers (requests.json `capture`). Section H, from adjust-product-remove on, holds the steps
// where Python and Node change state differently, so it comes last; no unfiltered list follows section F, because an approval's
// notes carry generated ids that the replay cannot mask.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

type Obj = Record<string, unknown>;
const json = (status: number, body: unknown) => (): RecordedResponse => ({ status, contentType: 'application/json', body });
const detail = (status: number, text: string) => json(status, { detail: text });
const withBody = (r: RecordedResponse, f: (b: Obj) => unknown): RecordedResponse => ({ ...r, body: f(r.body as Obj) });

const REDACTION = '422 redaction: a missing field echoes its container in FastAPI, null in Node';
const NO_204_CT = 'a 204 has no content type in Node; Starlette labels it application/json';
const I7_RATE = "I7: gold_rate_24k prints at 2 places ('100.00'; Python printed its float text '100.0')";
const I7_OK = "I7: the fingerprint is hashed from the stored column-scale values, so read and write agree (Python: false at a rate ending in 0)";
const R22A = "R22(a), owner decision 2026-12-04: a pending used piece counts, so every karat gets a fifth source 'used' ('0.000' in this recording; Python has four)";
const I5 = "I5: an order's quantity less refunded_qty counts unless VOIDED, so Python's false drifts on REF-COIN-HALF (partly refunded) and REF-OZ-HALF (refunded) are gone";
const SUPPLIER_ORDER = "stable order: supplier drifts sorted by (supplier_id, unit, karat) (Python's came out of a set); amounts at the balance scale ('0.000', Python '0')";
const I2 = 'I2: a product adjustment moves on_hand_qty by any whole number; 0 reads SOLD, above 0 AVAILABLE, MELTED is refused';

const integrityOk = (b: Obj) => ({ ...b, integrity_ok: true });
const unitDriftsWithoutI5 = (r: RecordedResponse) =>
  withBody(r, (b) => {
    const drifts = (b.unit_drifts as { code: string }[]).filter((d) => d.code !== 'REF-COIN-HALF' && d.code !== 'REF-OZ-HALF');
    return { ...b, unit_drifts: drifts, drift_count: drifts.length };
  });
type SupplierDrift = { supplier_id: string; unit: string; karat: string | null; computed: string };
const key = (d: SupplierDrift) => [d.supplier_id, d.unit, d.karat ?? ''].join('\u0000');
const supplierDriftsSorted = (r: RecordedResponse) =>
  withBody(r, (b) => ({
    ...b,
    supplier_balance_drifts: [...(b.supplier_balance_drifts as SupplierDrift[])]
      .sort((x, y) => (key(x) < key(y) ? -1 : 1))
      .map((d) => ({ ...d, computed: d.computed === '0' ? '0.000' : d.computed })),
  }));
const withUsedKey = (e: Obj): Obj => {
  const { total_weight_grams, au_grams, ...sources } = e;
  const src = (e.grams_by_source ?? sources) as Obj;
  return e.grams_by_source ? { ...e, grams_by_source: { ...src, used: '0.000' } } : { ...sources, used: '0.000', total_weight_grams, au_grams };
};
const liveUsed = (r: RecordedResponse) =>
  withBody(r, (b) => ({ ...b, holdings: { ...(b.holdings as Obj), by_karat: ((b.holdings as { by_karat: Obj[] }).by_karat).map(withUsedKey) } }));
const snapshotUsed = (b: Obj): Obj => ({
  ...b,
  breakdown_by_karat: Object.fromEntries(Object.entries(b.breakdown_by_karat as Record<string, Obj>).map(([k, e]) => [k, withUsedKey(e)])),
});
const adjustmentOut = (delta: string, notes: string) => () => withBody(step('adjust-product-restore'), (b) => ({ ...b, delta, notes }));

/** The recorded PRODUCT line now adds a line (201): delete it at once and answer with that delete, so take1 keeps the recording's lines. */
const dropProductLine = async (r: ContractRequest, res: Answer, send: (r: ContractRequest) => Promise<Answer>): Promise<Answer | void> => {
  if (r.name !== 'line-add-bad-ref-type' || res.statusCode !== 201) return;
  const { id } = res.json<{ id: string }>();
  return send({ name: `${r.name}-undo`, method: 'DELETE', path: `${r.path}/${id}` } as ContractRequest);
};

const planned: PlannedDifferences = {
  'ledger-bad-since': {
    why: "Node's one datetime wording (Phase 5's register, R1); Pydantic says 'input is too short' for a 9-character value",
    expect: json(422, {
      detail: [
        {
          type: 'datetime_from_date_parsing',
          loc: ['query', 'since'],
          msg: 'Input should be a valid datetime or date, invalid datetime',
          input: 'yesterday',
          ctx: { error: 'invalid datetime' },
        },
      ],
    }),
  },
  'zakat-live': { why: `${I7_RATE}; ${R22A}`, expect: (r) => liveUsed(withBody(r, (b) => ({ ...b, gold_rate_24k: '100.00' }))) },
  'zakat-live-after': { why: `${I7_RATE}; ${R22A}`, expect: (r) => liveUsed(withBody(r, (b) => ({ ...b, gold_rate_24k: '100.00' }))) },
  'zakat-snapshot': { why: `${I7_OK}; ${R22A}`, expect: (r) => withBody(r, (b) => snapshotUsed(integrityOk(b))) },
  'zakat-snapshot-get': { why: `${I7_OK}; ${R22A}`, expect: (r) => withBody(r, (b) => snapshotUsed(integrityOk(b))) },
  'zakat-snapshots': { why: `${I7_OK}; ${R22A}`, expect: (r) => withBody(r, (b) => ({ ...b, items: (b.items as Obj[]).map((i) => snapshotUsed(integrityOk(i))) })) },
  'ledger-list': {
    why: `${I7_RATE}, in the ZAKAT_SNAPSHOT_CREATED payload`,
    expect: (r) =>
      withBody(r, (b) => ({
        ...b,
        items: (b.items as Obj[]).map((i) =>
          i.event_type === 'ZAKAT_SNAPSHOT_CREATED' ? { ...i, payload: { ...(i.payload as Obj), gold_rate_24k: '100.00' } } : i,
        ),
      })),
  },
  'zakat-snapshot-missing-date': { why: REDACTION, expect: nullInputs },
  'adjust-missing-delta': { why: REDACTION, expect: nullInputs },
  reconcile: { why: SUPPLIER_ORDER, expect: supplierDriftsSorted },
  'reconcile-alert': { why: SUPPLIER_ORDER, expect: supplierDriftsSorted },
  'reconcile-units': { why: I5, expect: unitDriftsWithoutI5 },
  'reconcile-units-after': { why: I5, expect: unitDriftsWithoutI5 },
  'line-delete': { why: NO_204_CT, expect: noContentType },
  'line-add-bad-ref-type': {
    why: 'PRODUCT is a stock-take ref type now (products are counted); the hook deletes the new line so take1 goes on as recorded',
    expect: () => noContentType(step('line-delete')),
  },

  // section H
  'adjust-product-two': { why: `${I2} (Python: only -1 or +1)`, expect: adjustmentOut('2.000', 'Restock') },
  'adjust-product-half': { why: I2, expect: detail(422, 'delta must be an integer for PRODUCT adjustments') },
  'adjust-product-sold-remove': {
    why: `${I2}: a SOLD item has 0 on hand (Python: SOLD is immutable)`,
    expect: detail(422, 'Adjustment would push on_hand_qty below zero: current 0, delta -1'),
  },
  'adjust-product-sold-restock': {
    why: `${I2}: +1 brings a SOLD item back to the till (Python: only INACTIVE restores)`,
    expect: () => withBody(adjustmentOut('1.000', 'Returned to stock')(), (b) => ({ ...b, target_id: 'ref_prod_sold' })),
  },
  'adjust-product-melted': { why: `${I2} (owner 1a)`, expect: detail(409, 'Cannot adjust REF-MELT-0001: it was melted.') },
  'adjust-lot-four-places': {
    why: 'I4: more places than the column holds is a 422 (Python rounds -0.0005 into the column and saves -0.001)',
    expect: node422('delta', 'decimal_max_places', 'Decimal input should have no more than 3 decimal places', '-0.0005', { decimal_places: 3 }),
  },
  'adjust-lot-huge': {
    why: 'I4: more whole digits than the column holds is a 422 (Python answers 500)',
    expect: node422('delta', 'decimal_whole_digits', 'Decimal input should have no more than 9 digits before the decimal point', '99999999999', {
      whole_digits: 9,
    }),
  },
  'adjust-lot-above-column': {
    why: 'I4: a result past the column is a 422 (Python answers 500)',
    expect: detail(422, 'Adjustment would push lot remaining above 9999999.999: current 78.750, delta 9999999.000'),
  },
  'line-add-string-qty': {
    why: "strict integers: counted_qty takes only a JSON integer (Python's lax int took '5')",
    expect: node422('counted_qty', 'int_type', 'Input should be a valid integer', '5'),
  },
  'take4-submit': {
    why: 'I6: the expected quantity is the one noted when the line was counted (8), so a sale before submit is no false +1; the take closes',
    expect: (r) =>
      withBody(r, (b) => ({
        ...b,
        status: 'CLOSED',
        closed_at: b.submitted_at,
        lines: (b.lines as Obj[]).map((l) => ({
          ...l,
          expected_qty_at_submit: 8,
          variance: 0,
          resolution: 'NO_VARIANCE',
          resolved_at: b.submitted_at,
          resolved_by_user_id: b.started_by_user_id,
        })),
      })),
  },
  'ledger-verify-end': {
    why: 'section H: Node writes PRODUCT_STOCK_ADJUSTED for product-two and sold-restock and STOCK_TAKE_CLOSED for take4, and nothing for four-places (Python: its MANUAL_ADJUSTMENT)',
    expect: (r) => withBody(r, (b) => ({ ...b, total_rows: (b.total_rows as number) + 2, head_row_count: (b.head_row_count as number) + 2 })),
  },
};

const ROUTES = (f: string) => `test/integration/routes/${f}.test.ts`;
const ADJ = ROUTES('adjustments');
const ADJ_GL = ROUTES('adjustments-gl');
const TAKES = ROUTES('stock-takes');
const ZAKAT = ROUTES('zakat');
const LEDGER = ROUTES('ledger');
const RECONCILE = ROUTES('inventory-reconcile');
const RECONCILE_CORE = 'test/integration/core/reconcile.test.ts';
const ZAKAT_CORE = 'test/integration/core/zakat.test.ts';

// Differences the recording cannot show (generated ids, races, internal callers, inputs no step sends), each with the file and
// the tests that pin it: a test's title, or for an it.each case the table line that holds it. Both are checked below.
const NOT_IN_THE_RECORDING: { why: string; pinnedBy: string; tests: string[] }[] = [
  // adjustments
  {
    why: 'I1: each adjustment re-reads its row under FOR NO KEY UPDATE, so two staff on one lot, coin type or product never both pass the check; the business row is locked before the chain head',
    pinnedBy: ADJ,
    tests: [
      'two −8.000 on a 10.000 g lot → one 201, one 422 "current 2.000, delta -8.000"; lot 2.000; one adjustment; chain intact',
      'two −3 on 5 coins → one 201, one 422 "current 2, delta -3"; qty 2; one adjustment',
      'race: two −1 on 1 → one 201 (SOLD), one 422; one adjustment and one ledger row; chain intact',
      'the order is the business row, then the chain head: the head is held after the lot',
    ],
  },
  {
    why: 'I1 lock mode: NO KEY UPDATE, so a child row (a consumption, an order line) can still reference the held lot, coin, bar or product (Python: FOR UPDATE)',
    pinnedBy: ADJ,
    tests: [
      'adjustLot: a gold_lot_consumptions row for the lot inserts while the lot is held',
      "['COIN', 'COIN_STOCK', 'coin_type_id', 'COIN']",
      "['OUNCE', 'OUNCE_STOCK', 'ounce_type_id', 'OUNCE']",
      'adjustProductStock: an order_items product line inserts while the product is held',
    ],
  },
  {
    why: 'I2: -1 of 5 leaves 4 AVAILABLE; the last unit reads SOLD and +1 brings it back to the till; INACTIVE and RESERVED follow the count; is_active is never written; PRODUCT_STOCK_ADJUSTED carries counts and statuses (Python: PRODUCT_STATUS_CHANGED, statuses only, and the item hidden as INACTIVE)',
    pinnedBy: ADJ,
    tests: [
      '−1 of 5 → 4, AVAILABLE, is_active unchanged; PRODUCT_STOCK_ADJUSTED with counts and statuses',
      'the last unit → SOLD; then +1 → AVAILABLE and the lookup answers 200 again',
      '+3 on 2 → 5',
      'INACTIVE and RESERVED follow the count; an inactive item (is_active false) stays off the till',
    ],
  },
  {
    why: 'I4: a result past the column is a 422 for coins, bars and products too (above INT4_MAX; Python 500); a lot may reach 9999999.999 exactly',
    pinnedBy: ADJ,
    tests: [
      'above 9999999.999 → 422 above text, nothing written; reaching the limit exactly is allowed',
      'a coin at INT4_MAX − 1 plus 2 → 422 above text, nothing written; plus 1 reaches INT4_MAX',
      "below zero → 422 'current 0, delta -1'; above INT4_MAX → 422 above text; nothing written",
    ],
  },
  {
    why: "I4: the delta in the lot's below-zero text prints at 3 places ('-500' → 'delta -500.000'; Python echoed '-500'); the recording sends '-500.000', so both print alike there",
    pinnedBy: ADJ,
    tests: ['below zero → 422 with delta at scale 3; lot, adjustments and ledger unchanged'],
  },
  {
    why: "ledger payload decimals at the column scale ('-2.5' → delta_grams '-2.500'; Python echoed the input's digits); the recording sends 3 places",
    pinnedBy: ADJ,
    tests: ["a −2.500 loss on 80.000 g → 201 AdjustmentOut keys only; lot 77.500; MANUAL_ADJUSTMENT payload at scale 3"],
  },
  { why: 'a target_id over 255 characters → 422 string_too_long (Python 404)', pinnedBy: ADJ, tests: ['target_id of 256 characters → 422 string_too_long; 255 reaches the lookup (404)'] },
  {
    why: 'a NUL in any adjustment text, body or query → 422 value_error, nothing written (Python 500 at Postgres)',
    pinnedBy: ADJ,
    tests: ["notes '' → string_too_short; a NUL in any text → 422 value_error, nothing written", "target_type=SHELF → 422 Python's text; page_size 201, page 0 → 422; NUL in target_id → 422 value_error"],
  },
  { why: 'the adjustment list breaks occurred_at ties by id DESC (Python had no tie-break)', pinnedBy: ADJ, tests: ['a plain array, newest first; two rows in one transaction order by id DESC'] },
  { why: '/api/adjustments/ → 404 (FastAPI redirects)', pinnedBy: ADJ, tests: ['/api/adjustments/ → 404'] },

  // the lot-loss posting (auto-posting is off in the recording: an entry number carries the posting day)
  {
    why: "a lot loss with auto-posting on books one ADJUSTMENT entry whose lines equal Python's post_adjustment, cost half-even to 0.01; a refused posting rolls the adjustment back; owner 6a: gains, coins, bars and products post nothing",
    pinnedBy: ADJ_GL,
    tests: [
      "−2.000 on a 100.000 g K21 lot costing 5000.00 → one ADJUSTMENT entry, memo 'Inventory adjustment', lines equal Python's, all columns",
      'cost is half-even: 3 g at 10.00, −1 → 3.33; 2 g at 0.05 → 0.02 (0.025, tie to even); 2 g at 0.07 → 0.04 (0.035, tie to even digit 4)',
      'a lot gain, and coin, bar and product adjustments, post nothing; the stock still moves',
      "the Beirut month's period is CLOSED → 422 'Accounting period … is CLOSED.'; no adjustment, no ledger row, no entry, the lot unchanged",
    ],
  },
  {
    why: "the same posting against Python's post_adjustment run on the GL oracle's fixture (its 'adjustment' step: entry, memo, source and lines equal)",
    pinnedBy: 'test/contract/phase-06/gl-oracle.contract.test.ts',
    tests: ["each other step's entry (entry_no, entry_date, memo, source, lines in order) equals Python's"],
  },
  {
    why: "G9: a lot-loss entry is dated beirutDate(the adjustment's occurred_at) (Python: the server's date.today()); R8 wiring proof",
    pinnedBy: ADJ_GL,
    tests: ['postAdjustment gets the stored row’s occurred_at, the lot’s karat, the lost grams and the cost; the entry is dated beirutDate of it'],
  },
  {
    why: 'G9 at the day boundary: an instant at 22:30Z is dated the next Beirut day, across the DST nights (Phase 6, fixed instants)',
    pinnedBy: 'test/integration/core/gl-postings.test.ts',
    tests: ['a sale at 2026-11-30T22:30:00Z is dated 2026-12-01', 'the DST nights, from Postgres timestamptz text'],
  },

  // stock takes
  {
    why: 'I6: an edit re-reads the count-time number; a line with none (older than the migration) falls back to the quantity at submit; approval applies the frozen variance to today\'s quantity, so a sale after submit is kept',
    pinnedBy: TAKES,
    tests: [
      'after a coin adjustment, an edit re-reads expected_qty_at_count',
      'a line inserted with no expected_qty_at_count uses the quantity at submit',
      'counted 12 at 10, 3 sold before submit → variance +2; approve → 9',
    ],
  },
  {
    why: 'a take closes exactly once under its lock: double submit, double approve, the last two lines at once, approve against reject, submit against edit',
    pinnedBy: TAKES,
    tests: [
      'double submit → one 200, one 409; one STOCK_TAKE_SUBMITTED',
      'two approves of one line → one 200, one 409; one adjustment',
      'the last two lines approved at once → both 200, exactly one STOCK_TAKE_CLOSED',
      'an approve racing a reject of one line → one 200, one 409; the final state is the winner alone',
      'a submit racing an edit: whichever the lock admits first, the final line is that serial result',
    ],
  },
  {
    why: "line add, edit and delete wait for the take's lock and judge its status afterwards (Python read it unlocked); the lock is NO KEY UPDATE",
    pinnedBy: TAKES,
    tests: [
      'a line add waits for a take held the way a submit holds it (an open UPDATE, NO KEY UPDATE) and answers 409 once it commits',
      'a line edit and a line delete wait the same way and judge the status afterwards',
      'lock mode: a stock_take_lines row for the take inserts while lockTake holds it (FOR NO KEY UPDATE)',
    ],
  },
  {
    why: "counted_qty is a strict JSON integer 0..INT4_MAX: true → int_type (Python stores 1), 2147483648 → less_than_equal (Python 500); '5' is recorded",
    pinnedBy: TAKES,
    tests: ["counted_qty -1 → greater_than_equal; '5', true → int_type; 1.5 → int_from_float; 2147483648 → less_than_equal; missing → missing"],
  },
  { why: 'a line ref_id over 255 characters → 422 string_too_long (Python 404)', pinnedBy: TAKES, tests: ['ref_id of 256 characters → string_too_long; 255 reaches the lookup (404)'] },
  { why: 'a :takeId or :lineId over 100 characters → 414 before auth (Python 404)', pinnedBy: TAKES, tests: ['a 101-character take id or line id → 414, before auth'] },
  {
    why: 'a NUL in a path id, the status query or any body text (notes, ref_type, ref_id, reject reason) → 422 value_error, nothing written (Python 500)',
    pinnedBy: TAKES,
    tests: ['path ids, the query status and every body text', "'no' → string_too_short (3); 501 characters → string_too_long; a NUL → 422; missing → missing; 3 and 500 pass"],
  },
  { why: '/api/stock-takes/ → 404 (FastAPI redirects)', pinnedBy: TAKES, tests: ['/api/stock-takes/ → 404 on GET and POST'] },
  {
    why: 'stable order: takes break started_at ties by id DESC; lines are ordered by created_at, then id, in GET and in the submit reply (Python: created_at only, and submit unordered)',
    pinnedBy: TAKES,
    tests: [
      'newest first; two takes with one started_at order by id DESC',
      'lines in created_at then id order',
      'two lines inserted in one transaction (one now()), ids in reverse insert order: the submit reply lists them as GET does',
    ],
  },
  {
    why: 'a line whose type is gone: with no count-time number, submit 404s on the first by created_at and writes nothing (Python: the first it read); with one, submit uses it (Python 404s). Unreachable through the API: types have no hard delete',
    pinnedBy: TAKES,
    tests: [
      'an unreachable branch: a line whose type is gone and has no count-time number → submit 404, nothing written',
      'an unreachable branch: a line whose type is gone but has a count-time number submits from that number (Python 404s)',
    ],
  },
  {
    why: "parity the replay cannot show: an approval's adjustment notes 'Stock-take {take} approval (line {line})' and COIN_STOCK_ADJUSTED's stock_take_line_id carry generated ids (so no unfiltered list follows section F)",
    pinnedBy: TAKES,
    tests: [
      'happy path: approve adjusts qty and links the adjustment',
      'approving the last line writes COIN_STOCK_ADJUSTED (with stock_take_line_id), STOCK_TAKE_LINE_APPROVED, STOCK_TAKE_CLOSED in that order, and the chain verifies',
    ],
  },

  // zakat
  {
    why: "R22(a): a pending used piece counts under 'used' (live, snapshot, totals), melted and polished pieces count once, an undone melt returns it, a non-USED buyback never counts, and an old 4-key snapshot still verifies",
    pinnedBy: ZAKAT,
    tests: [
      'a pending piece counts under its karat in the live figures and in a new snapshot, in the total au and in the zakat figures',
      'a melted piece is counted once, in lots; an undone melt puts it back in used',
      'a polished piece is counted once, in products',
      'a buyback that is not a used piece never shows in used',
      'R22(a): a snapshot stored with the old 4-key breakdown still verifies and is returned as stored',
    ],
  },
  {
    why: 'I7 at a second rate: 2650.40 also reads integrity_ok true on create, get and list (100.00 is recorded)',
    pinnedBy: ZAKAT,
    tests: ["['2650.40', '359092.09', '8976.90']", "ZAKAT_SNAPSHOT_CREATED payload exact, gold_rate_24k '2650.40'"],
  },
  {
    why: 'I7: a tampered snapshot reads integrity_ok false on get and list, never a 500, a float in the breakdown included (R3; Python: false)',
    pinnedBy: ZAKAT,
    tests: [
      'a zakat_value_usd edited under app.ledger_maintenance → integrity_ok false on get and list; the other row stays true',
      'R3: a breakdown tampered to hold a float → 200 with integrity_ok false on get, and the list still answers 200',
    ],
  },
  {
    why: "integrity_hash is Node's canonical sha256 over Python's ten fields, not Python's json.dumps text (the replay masks hashes); frozen by a hand-written vector (R4)",
    pinnedBy: 'test/unit/core/zakat.test.ts',
    tests: ['the frozen vector: the canonical text and its sha256, both written outside the code (R4)'],
  },
  {
    why: "no rate → 503 with Python's text (an em dash), on GET and on POST, which writes nothing",
    pinnedBy: ZAKAT,
    tests: ["no rate → 503 'No gold rate available — run the poller or seed a rate' on GET and POST; POST writes nothing"],
  },
  {
    why: 'a :id over 100 characters → 414 before auth (Python 404); a NUL in :id or notes → 422 value_error, nothing written (Python 500)',
    pinnedBy: ZAKAT,
    tests: ['a 101-character snapshot id → 414, before auth; 100 characters reach the route', "the path id → ['path', 'id']", "the notes → ['body', 'notes'], no snapshot row and no ledger row"],
  },
  { why: '/api/zakat/ and /api/zakat/snapshots/ → 404 (FastAPI redirects)', pinnedBy: ZAKAT, tests: ['/api/zakat/ → 404; /api/zakat/snapshots/ → 404'] },
  { why: 'the snapshot list breaks taken_at ties by id DESC (Python had no tie-break)', pinnedBy: ZAKAT, tests: ['newest taken_at first, then id DESC on a tie; {items, total} paged by page and page_size'] },
  { why: 'parity the replay cannot show: two saves at once both answer 201 and the chain stays intact', pinnedBy: ZAKAT, tests: ['two saves at once: both wait on the chain head, both 201, two rows each side, the chain intact'] },
  {
    why: "parity, house-wide: a taken_at tampered outside years 1–9999 is a 500 on get and list (no timestamptz outside that range is printed; Python likely 500s too, from asyncpg's year limit (not run))",
    pinnedBy: ZAKAT,
    tests: ['a taken_at tampered past year 9999 → 500 on get and list'],
  },
  {
    why: "assessment_date, from_date and to_date are strict YYYY-MM-DD (Phase 6's dateField): a midnight datetime or a numeric string → 'invalid date format', a number → date_type (Pydantic accepts all three)",
    pinnedBy: 'test/unit/core/fields.test.ts',
    tests: ["['2026-11-15T00:00:00', date('invalid date format')]", "['1699920000', date('invalid date format')]", 'a non-string %j is date_type (integer timestamps refused, R5)'],
  },

  // reconcile
  {
    why: 'stable order: supplier drifts by (supplier_id, unit, karat), unit drifts by kind, then code (Python: set and heap order); the recording\'s rows happen to come in that order',
    pinnedBy: RECONCILE_CORE,
    tests: ['drifts sorted by supplier_id, unit, karat', 'orders by kind, then code'],
  },
  {
    why: "supplier amounts print at the balance scale, or in full past it ('0.000', a legacy '12.3456'; Python printed str(Decimal)); a stored JSON null or array in the gold dues is no gold, not a 500 (R13)",
    pinnedBy: RECONCILE_CORE,
    tests: [
      "a balance with no history → computed '0.000', supplier_name set",
      'a legacy gram figure with 4 places prints in full instead of failing; normal rows stay at 3',
      'a stored JSON null or array in the gold dues is read as no gold, not a 500 (R13)',
    ],
  },
  {
    why: "the Discord texts (Python's, first 10 rows) and one POST per alerting request; an alert still in flight at shutdown is delivered (R14)",
    pinnedBy: RECONCILE,
    tests: [
      "alert=true with drifts and a webhook stub → discord_alerted true and one POST carrying Python's text",
      'an alert still in flight when the app closes is delivered (R14: flush at shutdown)',
    ],
  },
  { why: 'the Discord line formats: the karat once, a plus sign on a positive unit drift, the first 10 rows', pinnedBy: 'test/unit/core/reconcile.test.ts', tests: ["the gold drift line names the karat once: 'Beirut Bullion (GOLD K21)', never 'KK21'", 'unit drift prints +2 and -3'] },
  {
    why: '[SCALE] each reconcile report is one statement (Python: four queries per unit type; every purchase and payment loaded)',
    pinnedBy: RECONCILE_CORE,
    tests: ['unitDrifts is one statement for %i unit types', 'supplierDrifts is one statement'],
  },
  { why: '[SCALE] zakat holdings in one statement (Python: four row loads)', pinnedBy: ZAKAT_CORE, tests: ['holdingRows is one statement'] },
  { why: '[SCALE] ledger verify in a fixed number of queries, walked by links (Python: one load, sorted by occurred_at)', pinnedBy: 'test/integration/core/inventory-ledger.test.ts', tests: ['verify makes the same number of queries for 3 rows and for 60'] },

  // the ledger
  {
    why: "a NUL in event_type, ref_type or ref_id → 422 (Python 500); since/until outside 0001-01-02..9999-12-30 → 422 (Phase 5's bounded instants)",
    pinnedBy: LEDGER,
    tests: ['a NUL in %s → 422', "since '0000-01-01' → 422"],
  },
  { why: '/api/ledger/ → 404 (FastAPI redirects)', pinnedBy: LEDGER, tests: ['/api/ledger/ → 404'] },
  // Notes, not differences: supplierDrifts' value::numeric on a non-numeric JSON gram string is a 500, as Python's Decimal('abc')
  // (R25: Phase 11 writes scale-3 decimals only); Python's {v!r} quotes a value holding ' with double quotes, Node always with single.
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings (auto-post off)
  await runSqlFile(t.url, 'tools/ref/seed-catalog.sql');
  await runSqlFile(t.url, 'tools/ref/seed-stock.sql');
  app = await buildApp({
    config: testConfig({
      DATABASE_URL: t.url,
      TRUST_PROXY: 'true',
      COOKIE_SECURE: 'false',
      COOKIE_SAMESITE: 'lax',
      JWT_EXPIRES_MINUTES: '480',
      DISCORD_WEBHOOK_URL: '', // as the reference: discord_alerted is true with a blank webhook on both sides
    }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 07 contract', () => {
  it('every planned difference names a recorded step, and changes what Python answered', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists, holding the named tests', () => expectPinned(NOT_IN_THE_RECORDING));

  it.each(['jewelry_guardcheck', 'jewelryxtestx'])('seed-stock.sql refuses a database named %s_<pid> and writes nothing', async (prefix) => {
    const name = `${prefix}_${process.pid}`;
    await withAdmin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${templateName()}`));
    try {
      await expect(runSqlFile(urlFor(name), 'tools/ref/seed-stock.sql')).rejects.toThrow(/refusing: seed-stock.sql is for jewelry_ref/);
      const c = new pg.Client({ connectionString: urlFor(name) });
      await c.connect();
      try {
        const n = async (table: string) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0];
        const tables = ['coin_types', 'ounce_types', 'suppliers', 'supplier_purchases', 'supplier_payments', 'supplier_balances', 'orders', 'order_items'];
        const counts = [];
        for (const t of tables) counts.push(await n(t)); // one client: one query at a time
        expect(counts).toEqual(tables.map(() => ({ n: 0 })));
      } finally {
        await c.end();
      }
    } finally {
      await withAdmin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`));
    }
  });

  it('the recording holds what the plan expects of the reference', () => {
    expect(step('zakat-snapshot').body).toMatchObject({ gold_rate_24k_usd_per_gram: '100.00', integrity_ok: false });
    expect(step('zakat-live').body).toMatchObject({ gold_rate_24k: '100.0' });
    const units = step('reconcile-units').body as { unit_drifts: { code: string; drift: number }[] };
    expect(Object.fromEntries(units.unit_drifts.map((d) => [d.code, d.drift]))).toEqual({
      'REF-COIN-LIRA': 3,
      'REF-COIN-HALF': -2,
      'REF-OZ-1': 1,
      'REF-OZ-HALF': 2,
    });
    const [line1, line2] = (step('take-submit').body as { lines: Obj[] }).lines;
    expect(line1).toMatchObject({ ref_id: 'ref_coin_lira', expected_qty_at_submit: 5, variance: 1, resolution: 'PENDING' });
    expect(line2).toMatchObject({ ref_id: 'ref_oz_bar', variance: 0, resolution: 'NO_VARIANCE' });
    expect(step('line-approve').body).toMatchObject({ resolution: 'APPROVED' });
    expect(step('take4-submit').body).toMatchObject({ status: 'SUBMITTED', lines: [{ expected_qty_at_submit: 7, variance: 1, resolution: 'PENDING' }] });
    // section H really changed Python's state differently: these saved where Node refuses, or refused where Node saves
    expect(step('adjust-lot-four-places')).toMatchObject({ status: 201, body: { delta: '-0.001' } });
    for (const n of ['adjust-lot-huge', 'adjust-lot-above-column']) expect(step(n).status, n).toBe(500);
    expect(step('line-add-string-qty').status).toBe(201);
    expect(step('adjust-product-two').status).toBe(422);
  });

  it('Node matches the FastAPI recording for phase 07, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned, { afterStep: dropProductLine });
    expect(results.length).toBe(103);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
