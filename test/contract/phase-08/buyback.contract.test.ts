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

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099) after reset-ref.sql, seed-catalog.sql and seed-buyback.sql on
// a fresh start of the reference. Node gets the same users and the same two seed files, loaded with runSqlFile; auto-posting is
// off on both sides (the settings column: reset-ref.sql, seedDatabase), so the postings are pinned below, not here. The created
// buyback's id is captured from each side's own answer (requests.json `capture`). Receipts are recorded for seeded buybacks only,
// because a receipt's reference is the buyback's id. Section H, from melt-bangle-two on, holds the steps where Python and Node
// change state differently, so it comes last.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

type Obj = Record<string, unknown>;
const json = (status: number, body: unknown) => (): RecordedResponse => ({ status, contentType: 'application/json', body });
const detail = (status: number, text: string) => json(status, { detail: text });
const withBody = (r: RecordedResponse, f: (b: Obj) => unknown): RecordedResponse => ({ ...r, body: f(r.body as Obj) });

const REDACTION = '422 redaction: a missing field echoes its container in FastAPI, null in Node';
const RATE_TEXT = "the rate prints at 2 places ('100.00'; Python printed its float text '100.0')";
const I3 = 'I3: a product melt takes `quantity` pieces (default 1), the lot weighs and costs the batch, the count drops and MELTED is read only at 0 (Python ignored the key: one piece melted, the status MELTED, the count kept)';

const rate2 = (b: Obj) => ({ ...b, rate_24k: '100.00' });
/** The bangle's lot as Node makes it for 2 of 4 pieces: 2 × 7.500 g and 2 × 600.00. */
const bangleBatch = (lot: Obj) => ({ ...lot, weight_grams: '15.000', weight_remaining_grams: '15.000', cost_basis_usd: '1200.00' });
const meltBangleTwo = (r: RecordedResponse) => withBody(r, (b) => ({ ...b, lot: bangleBatch(b.lot as Obj) }));
// audit #8: a product with no cost melts at market, as a sale costs it (Python made a $0 lot): rate 100 × 1.200 g × 0.75
const NO_COST = 'a product with no tracked cost melts at market value (rate × grams × purity), as a sale costs it; Python made a $0.00 lot';
const spareLot = (lot: Obj) => ({ ...lot, cost_basis_usd: '90.00' });

const NO_MARGIN = 'the margin is confidential: a cashier reads a quote or a buyback without it';
const quoteNoMargin = (r: RecordedResponse) => withBody(r, (b) => ({ ...rate2(b), margin_mode: null, margin_value: null }));
const hidden = (b: Obj): Obj => ({ ...b, buyback_margin_mode: null, buyback_margin_value: null });
const buybackNoMargin = { why: NO_MARGIN, expect: (r: RecordedResponse) => withBody(r, hidden) };
const listNoMargin = { why: NO_MARGIN, expect: (r: RecordedResponse) => withBody(r, (b) => ({ ...b, items: (b.items as Obj[]).map(hidden) })) };

const planned: PlannedDifferences = {
  'quote-usd': { why: `${RATE_TEXT}; ${NO_MARGIN}`, expect: quoteNoMargin },
  'quote-percent': { why: `${RATE_TEXT}; ${NO_MARGIN}`, expect: quoteNoMargin },
  'buyback-pure': buybackNoMargin,
  'buyback-get': buybackNoMargin,
  'buyback-coin-formula': buybackNoMargin,
  'buyback-percent': buybackNoMargin,
  'buyback-drift-ok': buybackNoMargin,
  'buybacks-list': listNoMargin,
  'buybacks-list-coin': listNoMargin,
  'quote-margin-too-big': {
    why: 'the non-positive text prints purity and effective through money() (Python printed the unrounded 4-place digits)',
    expect: detail(422, 'Buyback margin produces a non-positive rate (purity_rate=75.00, effective=-5.00). Refusing to compute.'),
  },
  'buyback-drift': {
    why: RATE_TEXT,
    expect: detail(409, 'Gold rate drifted 3.09% since quote (quoted 97.00, current 100.00, max 2.00%). Re-quote and confirm with seller.'),
  },
  'buyback-missing-kind': { why: REDACTION, expect: nullInputs },
  'receipt-coin-manual': {
    why: "the receipt's unit_price is money(price / quantity) ('33.33'; Python printed the 28-digit quotient)",
    expect: (r) => withBody(r, (b) => ({ ...b, lines: (b.lines as Obj[]).map((l) => ({ ...l, unit_price: '33.33' })) })),
  },
  'ledger-buybacks': {
    why: `${RATE_TEXT}, in every BUYBACK_* payload`,
    expect: (r) =>
      withBody(r, (b) => ({
        ...b,
        items: (b.items as Obj[]).map((i) => (String(i.event_type).startsWith('BUYBACK_') ? { ...i, payload: rate2(i.payload as Obj) } : i)),
      })),
  },
  'polish-unknown-category': { why: "an unknown category_id is a 422 (Python's FK error was a 500)", expect: detail(422, 'Category not found') },

  // section H
  'melt-bangle-two': { why: I3, expect: meltBangleTwo },
  'product-bangle': { why: `${I3}: 2 of 4 left`, expect: (r) => withBody(r, (b) => ({ ...b, status: 'AVAILABLE', on_hand_qty: 2 })) },
  'melt-bangle-rest': { why: `${I3}: the last 2 melt as the first 2 did (Python: 409, MELTED already)`, expect: () => meltBangleTwo(step('melt-bangle-two')) },
  'melt-chain-over': { why: `${I3}: 9 of 5 is refused`, expect: detail(409, 'Cannot melt 9 of REF-CHAIN-0001: only 5 on hand.') },
  'melt-buyback-qty': { why: `${I3}: a used piece is one piece`, expect: detail(422, 'Only a product melt takes a quantity.') },
  'buyback-qty-string': {
    why: "strict integers: quantity takes only a JSON integer (Python's lax int took '2')",
    expect: node422('quantity', 'int_type', 'Input should be a valid integer', '2'),
  },
  'melt-spare': { why: NO_COST, expect: (r) => withBody(r, (b) => ({ ...b, lot: spareLot(b.lot as Obj) })) },
  'product-spare': { why: `${I3}: the last piece leaves 0 on hand`, expect: (r) => withBody(r, (b) => ({ ...b, on_hand_qty: 0 })) },
  'lots-melt-after': {
    why: `${I3}: two bangle lots of 15.000 g costing 1200.00; no lot for the refused chain and used-piece melts; ${NO_COST}`,
    expect: (r) =>
      withBody(r, (b) => {
        const items = (b.items as Obj[])
          .filter((l) => l.source_ref_id !== 'ref_prod_chain' && l.source_ref_id !== 'ref_bb_used_3')
          .flatMap((l) => (l.source_ref_id === 'ref_prod_bangle' ? [bangleBatch(l), bangleBatch(l)] : l.source_ref_id === 'ref_prod_spare' ? [spareLot(l)] : [l]));
        return { ...b, items, total: items.length };
      }),
  },
  'ledger-verify-end': {
    why: 'section H: Python wrote LOT_CREATED and MELT for the chain and the used piece, and BUYBACK_COIN for the string quantity (5 rows); Node wrote LOT_CREATED and MELT for the bangle\'s rest (2)',
    expect: (r) => withBody(r, (b) => ({ ...b, total_rows: (b.total_rows as number) - 3, head_row_count: (b.head_row_count as number) - 3 })),
  },
};

const ROUTES = (f: string) => `test/integration/routes/${f}.test.ts`;
const BUY = ROUTES('buybacks');
const READS = ROUTES('buyback-reads');
const MELTS = ROUTES('melts');
const POLISH = ROUTES('polish');
const UNDO = ROUTES('melt-undo');
const GL = ROUTES('transitions-gl');
const GUARD = 'test/unit/core/gold-guard.test.ts';
const PRICE = 'test/unit/core/buyback-price.test.ts';

// Differences the recording cannot show (generated ids, races, postings, internal callers, inputs no step sends), each with the
// file and the tests that pin it: a test's title, or for an it.each case the table line that holds it. Both are checked below.
const NOT_IN_THE_RECORDING: { why: string; pinnedBy: string; tests: string[] }[] = [
  // buybacks: create and quote
  {
    why: "parity the replay cannot show (the override rate is never stale): the stale-rate guard 409s before the drift and the kind's checks; an ack row chains right after the buyback's own row and rolls back with it; an unneeded ack writes no row; a mismatched ack → 409",
    pinnedBy: BUY,
    tests: [
      'stale buyback without ack is rejected and writes nothing',
      'the guard runs before the drift (Python)',
      'stale buyback with ack completes and records one chained row',
      "['USED_PRODUCT', 'BUYBACK_USED_PRODUCT']",
      'a mismatched ack → 409 STALE_RATE_ACK_MISMATCH, nothing written',
      'an unnecessary ack on a fresh buyback writes no row',
      'ack row rolls back with the buyback',
    ],
  },
  {
    why: "the ack timestamp takes Pydantic's calendar checks (the Phase 0–1 carry): a 25:00 hour or a +25:00 offset → 422 with nothing written, as Python (Node accepted them before); the bad day and year 0 are recorded",
    pinnedBy: BUY,
    tests: ["the ack's timestamp goes through the shared parser: T25:00 and +25:00 → 422, nothing written"],
  },
  {
    why: "the ack parser's order and years 1–99, as Pydantic: the time is judged before year 0; an ack in year 99 is a true year-99 instant, so against a real rate it is a MISMATCH (Node read it as 1999 before)",
    pinnedBy: GUARD,
    tests: [
      "['0000-06-01T25:00:00Z', EXTRA]",
      "['2025-02-29', DAY]",
      'an ack of 0099-06-01T00:00:00Z on a 1999 market-closed rate → 409 STALE_RATE_ACK_MISMATCH; 1999 passes',
    ],
  },
  {
    why: 'epochMicros reads years 1–99 as themselves (internal; no wire change for years ≥ 100)',
    pinnedBy: 'test/unit/core/datetime-out.test.ts',
    tests: ["epochMicros('0099-06-01 00:00:00+00') is the true year-99 instant; 2026 unchanged"],
  },
  {
    why: "the ack parser where it still differs from Pydantic (none lets a stale rate through): an hours-only offset '+05' passes (Pydantic: extra characters); trailing text gets the plain 'valid datetime' wording; no seconds, lowercase t/z, a '_' separator, 7 fraction digits and epoch seconds are refused (Pydantic accepts them)",
    pinnedBy: GUARD,
    tests: [
      "an hours-only offset passes, after a T or a space ('+05'); Pydantic refuses it (extra characters)",
      "['2025-06-01T10:00:00Zjunk', PARSE]",
      "['2025-06-01T10:00Z', PARSE]",
      "['2025-06-01t10:00:00z', PARSE]",
      "['2025-06-01_10:00:00Z', PARSE]",
      "['2025-06-01T10:00:00.1234567Z', PARSE]",
      "['1748772000', PARSE]",
    ],
  },
  {
    why: "drift parity at the edges: 98.50 quoted against 100.00 passes (1.52%: Python divides by the quote); exactly 2.00 % passes; 2.125 prints 2.12 (half-even); a MANUAL price is checked too; the limit is the settings'",
    pinnedBy: BUY,
    tests: [
      "'98.50' → 201 (1.52%); exactly 2.00% → 201 (102.00 against 100.00); no expected_rate or null → no check",
      '2.125 prints 2.12 (half-even): current 81.70, quoted 80.00',
      'a MANUAL price is checked too (Python)',
      "the limit is the settings': max 5.00 lets 97.00 through",
    ],
  },
  {
    why: 'the drift formula at the edges (1.50 % passes, 2.00 % passes, just over → 409, half-even text); a quote of zero or less is skipped in the core, as Python (the route refuses it first)',
    pinnedBy: PRICE,
    tests: ['98.50 against 100.00 → passes (1.50%)', 'exactly 2.00% → passes; just over → 409', '2.125 prints 2.12 (half-even, as Python)', 'a quote of zero or less is not checked (Python)'],
  },
  {
    why: "strict body fields (Python took them): manual_price '-0' → 422 (Decimal('-0') >= 0 passed); margin_value −1 → 422 (owner 5a); expected_rate 0 → 422 (Python skipped the check); more places than the column → 422 (Python rounded); quantity '2', 1.5 or above INT4_MAX → 422",
    pinnedBy: BUY,
    tests: ['field errors are Pydantic-shaped: seller_name, quantity, manual_price -0, margin_value -1, expected_rate 0; nothing written'],
  },
  { why: 'intField: quantity 0 and −0 are both greater_than', pinnedBy: 'test/unit/core/fields.test.ts', tests: ['intField({gt: 0}): 0 and -0 → greater_than; 1 → 1'] },
  {
    why: "the quote: a negative margin_value → 422 greater_than_equal (owner 5a; Python quoted it); a weight past 3 places → 422; weight_grams and margin_value echo at column scale ('5' → '5.000', '5.0000'; Python echoed them as sent); so do the texts, where Python printed the digits as sent: the drift's quoted rate at 2 places ('97' → 'quoted 97.00') and the PERCENT refusal's value at 4 ('105' → 'got 105.0000')",
    pinnedBy: BUY,
    tests: [
      'input errors are Pydantic-shaped 422s',
      "weight_grams and margin_value echo at column scale: '5' → '5.000' and '5.0000' (Python echoed '5' as sent)",
      "a MANUAL price is checked too (Python): manual 500.00, expected_rate '97' → 409 'drifted 3.09%'; nothing written",
      "the price's own 422s: unknown mode, PERCENT 105, a margin above the metal value (exact texts)",
    ],
  },
  {
    why: 'no rate at all → 503 NO_RATE_DETAIL on the quote and the create (Python 500)',
    pinnedBy: BUY,
    tests: ['no rate at all → 503 NO_RATE_DETAIL', 'the checks run in order: a bad kind before the rate, the rate (503)'],
  },
  {
    why: "a buyback past its columns → 422 'Buyback is too large: weight_grams|buy_price_usd|on_hand_qty …' with nothing written (Python wrote past the column and answered 500); the limits are inclusive",
    pinnedBy: BUY,
    tests: [
      'quantity 2000000 of an 8.000 g coin → 422',
      'a formula price above 9999999999.99 → 422',
      "on_hand 2147483646 + 2 → 422 'Buyback is too large: on_hand_qty 2147483648 is above 2147483647.'",
      'the limits are inclusive: weight 9999999.999 g and price 9999999999.99 exactly → 201',
    ],
  },
  {
    why: "ledger payload decimals at the column scale (weight_grams '10' → '10.000'; Python wrote str() of the input); rate_24k '100.00' is recorded",
    pinnedBy: BUY,
    tests: ["ledger LOT_CREATED then BUYBACK_PURE_GOLD with Python's keys at column scale; rate_24k '100.00'"],
  },
  {
    why: 'the coin or bar row is locked FOR NO KEY UPDATE (Python: FOR UPDATE), so an order line can still reference it; the order is the type row, then the chain head; two buybacks of one coin at once both land (owner 4a)',
    pinnedBy: BUY,
    tests: [
      'buyUnit holds the %s FOR NO KEY UPDATE: an order_items line for it inserts meanwhile',
      'the order is the business row, then the chain head: a coin buyback waiting on the head already holds the coin',
      '3 and 2 on a coin at 4 → both 201; on_hand 9',
    ],
  },
  { why: "carry (b): a coin or bar buyback is the history row Phase 7's unitDrifts reads, so it shows no drift", pinnedBy: BUY, tests: ['3 on a type with no history → on_hand 3, one walkin_buybacks row'] },
  {
    why: 'buybacks and the quote: a NUL in any text field or query → 422 value_error (Python 500); /api/buybacks/ and /api/buybacks/quote/ → 404 (FastAPI redirects)',
    pinnedBy: BUY,
    tests: [
      'a NUL in any text field → 422 value_error; nothing written',
      'a NUL in karat or margin_mode → 422 value_error; a trailing slash → 404',
      "a cashier and an accountant → 201; /api/buybacks/ → 404",
    ],
  },

  // buybacks: reads
  {
    why: "the list breaks occurred_at ties by id DESC (Python had no tie-break); the day filter is the Beirut day at the midnight edge, winter and summer (parity)",
    pinnedBy: READS,
    tests: [
      'newest occurred_at first; two rows at one instant order by id DESC; total counts all matches',
      'granularity=day&date=2026-02-03 is the Beirut day',
      'summer (UTC+3): date=2026-07-15 includes 2026-07-14T21:00Z',
    ],
  },
  { why: '[SCALE] the receipt is two queries (Python: three or four)', pinnedBy: READS, tests: ['the receipt is two queries (the row with its names, then the settings)'] },
  {
    why: '[SCALE] the list walks ix_walkin_buybacks_occurred_at backward, with and without the day range (the route\'s own statement)',
    pinnedBy: 'test/integration/db/buyback-scale.test.ts',
    tests: ['the buyback page, as the route builds it, walks ix_walkin_buybacks_occurred_at backward', 'the page with a Beirut day range still walks the same index'],
  },
  {
    why: "the receipt's unit_price is money() of the quotient (recorded); a quantity of 0 gives the price (Python's `if qty`), no quantity gives '1' and the full price (parity)",
    pinnedBy: 'test/unit/core/receipt.test.ts',
    tests: ["unit_price: 100.00 over 3 → '33.33'; 90.00 over 3 → '30.00'; no quantity → '1' and the full price; 0 → the price"],
  },
  {
    why: 'buyback reads: a NUL in a query or the id → 422 (Python 500); a 101-character id → 414 (Python 404); a trailing slash → 404',
    pinnedBy: READS,
    tests: ['a NUL in any text query → 422', "a 101-character id → 414; a NUL in the id → 422", 'no session → 401 on all three; a cashier → 200; a trailing slash → 404'],
  },

  // melts
  {
    why: 'I3 in full: cost × quantity, the override as the batch\'s scale reading, MELTED only at 0, INACTIVE kept while pieces are left, the payload\'s quantity, qty_before and qty_after, zakat\'s grams conserved; RESERVED refused as Python',
    pinnedBy: MELTS,
    tests: [
      "melt 2 → 201 MeltOut keys only; the lot K21 9.600/9.600 g, cost '240.00'",
      'then melt 3 → MELTED at 0 (a 14.400 g lot)',
      "override 9.400 g on 2 → the lot is 9.400 g (the batch's scale reading)",
      'INACTIVE → 201 and stays INACTIVE while pieces are left',
      'MELT payload {product_code, quantity 2, qty_before 5, qty_after 3',
      "zakat's holdingRows: the 3 chains left stay as products",
      "['SOLD', 'MELTED', 'RESERVED']",
    ],
  },
  {
    why: "I3's caps, Node only: weight × quantity above 9999999.999 and cost × quantity above 9999999999.99 → 422 with nothing written (ruling 14; Python never multiplied)",
    pinnedBy: MELTS,
    tests: ["weight × quantity above 9999999.999 → 422 'Melted weight 10000000.000 is above 9999999.999.'", "cost × quantity above 9999999999.99 → 422 'Melted cost 19999999999.98 is above 9999999999.99.' (ruling 14)"],
  },
  {
    why: "the melt's quantity field (ruling 13): absent or null means 1, as Python's ignored key; only a JSON integer (int_type, int_from_float, greater_than, less_than_equal); the override takes 3 places at most (Python rounded into the column or answered 500); a used piece takes quantity 1 or null only",
    pinnedBy: MELTS,
    tests: [
      'quantity %s → 1 piece: a 4.800 g lot costing 120.00, 4 left',
      "field errors are Pydantic-shaped: override 0 and quantity 0 → greater_than, '2' → int_type",
      "quantity 2 → 422 'Only a product melt takes a quantity.' before any lookup",
    ],
  },
  {
    why: "MeltOut.occurred_at is the stored MELT row's instant (Python printed datetime.now() after the commit); payload decimals at the column scale ('9.4' → '9.400'; a product with no cost melts at market, Python '0')",
    pinnedBy: MELTS,
    tests: ["id and occurred_at are the lot's and the MELT row's", "override 9.400 g on 2 → the lot is 9.400 g", "a product with no cost is valued as a sale would cost it"],
  },
  {
    why: 'melt races (owner 4a) end in the serial result, the product or buyback held FOR NO KEY UPDATE (Python: FOR UPDATE) before the chain head; a −1 adjustment queued either side of a melt of the last piece',
    pinnedBy: MELTS,
    tests: [
      'two melts of the last piece → one 201, one 409 status=MELTED',
      "melts of 3 and 3 on 5 → one 201, one 409 'only 2 on hand.'",
      'a −1 adjustment queued first, then a melt, on the last piece',
      'a melt queued first, then a −1 adjustment, on the last piece',
      'two melts of one used buyback → one 201, one 409',
      'meltProduct holds the product FOR NO KEY UPDATE',
      'the order is the business row, then the chain head: a melt waiting on the head already holds the product',
    ],
  },
  {
    why: 'melts: a NUL in any text field → 422 (Python 500); POST /api/melts/ → 404; no path parameter, so no 414: a 3000-character id → 404 naming it',
    pinnedBy: MELTS,
    tests: ['a NUL in any text field → 422 value_error; nothing written', 'POST /api/melts/ → 404', 'no path parameter, so no 414: a 3000-character product_id or walkin_buyback_id → 404 naming it'],
  },

  // polish
  { why: "ruling 12: category_id '' → null (Python stored '' and answered 500 on the FK)", pinnedBy: POLISH, tests: ["category_id '' → null (ruling 12); a real category's id is stored"] },
  {
    why: "polish fields as Phase 5's product create: photos take http(s) URLs only; name_en, name_ar, category and category_id at most 255 characters; margin_percent and the override within their columns (Python took any photo objects, any length, and rounded or answered 500)",
    pinnedBy: POLISH,
    tests: [
      "photos [{url: 'javascript:…'}]",
      'a 256-character category',
      'a 256-character name_en',
      'a 256-character name_ar',
      'a 256-character category_id',
      'margin_percent 1000.00 (numeric(5,2))',
      "override_weight_grams '1.0005'",
    ],
  },
  {
    why: "the POLISH payload's weight_grams prints at the column scale ('5.8' → '5.800'; Python printed the input as sent)",
    pinnedBy: POLISH,
    tests: ['the buyback gains only product_id; one POLISH row'],
  },
  {
    why: 'polish races (owner 4a) queue on the buyback row, held FOR NO KEY UPDATE (Python: FOR UPDATE) before the chain head: a melt and a polish of one piece, either order, and two polishes',
    pinnedBy: POLISH,
    tests: [
      'a melt queued first, then a polish',
      'a polish queued first, then a melt',
      'two polishes of one piece → one 201, one 409',
      'the order is the business row, then the chain head: a polish waiting on the head already holds the buyback, in NO KEY UPDATE',
    ],
  },
  {
    why: 'polish: a NUL in any text field → 422 (Python 500); POST /api/polish/ → 404; no path parameter, so no 414: a 3000-character id → 404',
    pinnedBy: POLISH,
    tests: ['a NUL in any text field → 422 value_error at that key; nothing written', 'POST /api/polish/ → 404; nothing written', 'no path parameter, so no 414: a 3000-character walkin_buyback_id'],
  },

  // the undo (Node only)
  {
    why: 'owner 2a, Node only: POST /api/melts/:lotId/undo puts the pieces back (or makes the used piece pending again), empties the lot and writes MELT_UNDONE; a melted last piece returns to sale (carry c)',
    pinnedBy: UNDO,
    tests: [
      "melt 2 of 5, then undo → 200 {lot, source_type 'product', source_id, quantity_restored 2}",
      "MELT_UNDONE (ref gold_lot, by the admin), the chain's last row",
      '→ 200 quantity_restored null; result_lot_id null, nothing else changed; MELT_UNDONE with null quantities; the piece can then be polished',
      'carry (c): undo the melt of the last piece → the product back to AVAILABLE 1',
    ],
  },
  {
    why: "ruling 8: 'untouched' also means no lot adjustment and no consumption, even when the weights are equal again → 409 used since the melt",
    pinnedBy: UNDO,
    tests: ['ruling 8: adjusted −1.000 then +1.000 (the weights equal again) → 409 used since the melt', 'ruling 8: a consumption row for the lot (the weights still equal) → 409 used since the melt'],
  },
  {
    why: "ruling 9: a Python-era product melt (a MELT row with no positive integer quantity) cannot be undone → 409 no melt record, nothing written; a Python-era buyback melt can be (its MELT payload is Node's, recorded in ledger-buybacks, and the buyback undo reads no quantity)",
    pinnedBy: UNDO,
    tests: ["['no quantity (Python)', {}]", "['quantity 0', { quantity: 0 }]", `["quantity '1'", { quantity: '1' }]`, '→ 200 quantity_restored null; result_lot_id null'],
  },
  {
    why: 'the undo and a lot loss queue on the lot in either order to the serial result (carry a, ruling 7); the lot, then the source, then the chain head, each FOR NO KEY UPDATE (ruling 10); imported data whose buyback points at another lot → 500 with the link kept',
    pinnedBy: UNDO,
    tests: [
      'the loss queued first → the loss 201; the undo 409',
      'the undo queued first → the undo 200; the loss 422',
      'undoMelt holds the lot and the product FOR NO KEY UPDATE',
      "the order is the lot, then the source: an undo waiting on the held %s row already holds the lot, in NO KEY UPDATE",
      'a buyback melt whose buyback points at another lot (imported data) → 500; that link is kept, nothing written',
    ],
  },
  {
    why: 'the undo: a NUL in the lot id or the reason → 422; a trailing slash → 404; a 101-character lot id → 414 before auth',
    pinnedBy: UNDO,
    tests: ['a NUL in the lot id or the reason → 422 value_error at that place; nothing written', 'a trailing slash → 404; nothing written', 'a 101-character lot id → 414 FST_ERR_MAX_PARAM_LENGTH, before auth'],
  },

  // the books
  {
    why: "buyback and melt postings equal Python's lines (every column), the melt's with I3's batch grams and cost (equal to Python's for one piece); G9: each is dated by beirutDate of the stored instant (the buyback row, the MELT row; Python: the UTC day), spied on with the head stamped ahead",
    pinnedBy: GL,
    tests: [
      "pure gold K21 10.000 g by formula → one BUYBACK entry 'Walk-in buyback' for the buyback, lines equal Python's (every column); postBuyback got the stored row",
      "2 × %s (K22 8.000 g) → the row's totals 1435.20 and 16.000 K22, not × quantity again",
      'a used piece posts too (K22 4.500 g at 320.00), as Python',
      'melt 2 of a K21 4.800 g product costing 120.00, no override → no entry; postMelt got the batch',
      "with the batch weighed at 9.400 → one MELT entry 'Melt / refining' for the lot, lines equal Python's for 9.600 → 9.400 at 240.00; dated beirutDate(MELT row)",
      "one piece weighed at 4.500 → the lines Python's own route posts",
    ],
  },
  {
    why: 'G9 at the boundary: a posting at 22:30Z is dated on the next Beirut day and opens its month (Phase 6)',
    pinnedBy: 'test/integration/core/gl-postings.test.ts',
    tests: ['a sale at 2026-11-30T22:30:00Z is dated 2026-12-01', 'a sale at 2026-12-31T22:30:00Z opens 2027-01'],
  },
  {
    why: "I8, owner 3a: a polish that changes weight or karat posts one MELT entry 'Melt / refining' for the product, Python's post_melt lines, dated by the POLISH row (Python's polish posted nothing); an unchanged one posts nothing",
    pinnedBy: GL,
    tests: [
      "K21 10.000 g bought at 800.00, polished to 9.500 → one MELT entry 'Melt / refining' for the product",
      'K18 5.000 g polished as K21 at the same weight → an entry',
      "['no override', {}]",
    ],
  },
  {
    why: "owner 2a: the undo reverses the melt's entry, dated beirutDate(MELT_UNDONE), whatever the flag says now; one already reversed by hand gets no second reversal",
    pinnedBy: GL,
    tests: [
      'a melt that posted → 200; one REVERSAL entry of it, every line swapped (all columns); dated beirutDate(MELT_UNDONE row)',
      'a buyback melt that posted (K21 10.000 → K22 9.500) → the undo reverses it too',
      'posted with auto-posting on, undone with it off → still reversed',
      'a melt entry already reversed by hand → the undo 200 with no second reversal',
    ],
  },
  {
    why: "a closed Beirut month → 422 'Accounting period … is CLOSED.' and the buyback or melt rolls back whole, no entry number burned; an inactive account rolls a buyback back too",
    pinnedBy: GL,
    tests: [
      "the Beirut month's period CLOSED → 422 'Accounting period … is CLOSED.'; no buyback, coin unchanged",
      "the Beirut month's period CLOSED → 422 'Accounting period … is CLOSED.'; no lot, product and buyback unchanged",
      "an inactive CASH account → 422 'GL account … is inactive'",
    ],
  },
  {
    why: "a polish in a closed Beirut month → 422 with nothing written, where Python's polish (which posted nothing) was never refused",
    pinnedBy: GL,
    tests: ["the Beirut month's period CLOSED → 422 'Accounting period … is CLOSED.'; no product, the buyback unchanged"],
  },
  {
    why: "ruling 18: an undo whose Beirut month is CLOSED, with a posted melt → 422; product, lot, ledger, entries and entry numbers unchanged",
    pinnedBy: GL,
    tests: ["ruling 18: the undo's Beirut month CLOSED, with a posted melt → 422"],
  },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings (auto-post off)
  await runSqlFile(t.url, 'tools/ref/seed-catalog.sql');
  await runSqlFile(t.url, 'tools/ref/seed-buyback.sql');
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 08 contract', () => {
  it('every planned difference names a recorded step, and changes what Python answered', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists, holding the named tests', () => {
    expectPinned(NOT_IN_THE_RECORDING);
  });

  it.each(['jewelry_guardcheck', 'jewelryxtestx'])('seed-buyback.sql refuses a database named %s_<pid> and writes nothing', async (prefix) => {
    const name = `${prefix}_${process.pid}`;
    await withAdmin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${templateName()}`));
    try {
      await expect(runSqlFile(urlFor(name), 'tools/ref/seed-buyback.sql')).rejects.toThrow(/refusing: seed-buyback.sql is for jewelry_ref/);
      const c = new pg.Client({ connectionString: urlFor(name) });
      await c.connect();
      try {
        const counts = [];
        for (const t of ['products', 'gold_lots', 'walkin_buybacks']) counts.push((await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]);
        expect(counts).toEqual([{ n: 0 }, { n: 0 }, { n: 0 }]);
      } finally {
        await c.end();
      }
    } finally {
      await withAdmin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`));
    }
  });

  it('the recording holds what the plan expects of the reference', () => {
    expect(step('quote-usd').body).toMatchObject({ purity_rate: '87.50', effective_rate_per_gram: '85.50', buy_price: '855.00', rate_24k: '100.0' });
    expect(step('buyback-coin-formula').body).toMatchObject({ buy_price_usd: '1435.20', weight_grams: '16.000' });
    expect((step('buyback-drift').body as { detail: string }).detail).toContain('drifted 3.09%');
    expect(step('buyback-ack-bad-day').body).toMatchObject({ detail: [{ type: 'datetime_from_date_parsing' }] });
    expect(step('receipt-coin-manual').body).toMatchObject({ lines: [{ unit_price: '33.33333333333333333333333333' }] });
    expect(step('polish-used-2').body).toMatchObject({ product: { code: 'FN-18K-0001' } });
    // section H really changed Python's state differently: one piece melted, the count kept; refused steps saved
    expect(step('melt-bangle-two').body).toMatchObject({ lot: { weight_grams: '7.500', cost_basis_usd: '600.00' } });
    expect(step('product-bangle').body).toMatchObject({ status: 'MELTED', on_hand_qty: 4 });
    for (const n of ['melt-chain-over', 'melt-buyback-qty', 'buyback-qty-string']) expect(step(n).status, n).toBe(201);
    expect(step('melt-bangle-rest').status).toBe(409);
    expect(step('polish-unknown-category').status).toBe(500);
  });

  it('Node matches the FastAPI recording for phase 08, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBe(81);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
