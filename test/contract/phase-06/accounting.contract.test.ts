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

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099) after reset-ref.sql and seed-accounting.sql on a fresh
// start of the reference. Node gets the same users and the same seed file, loaded with runSqlFile; neither side has a chart
// until the seed-coa step. Steps from opening-again on are where Python saves what Node refuses, so they come last.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

const json = (status: number, body: unknown) => (): RecordedResponse => ({ status, contentType: 'application/json', body });
const detail = (status: number, text: string) => json(status, { detail: text });
const line = (n: number, field: string) => ['body', 'lines', n, field];
const ge0 = (n: number, field: string, input: string) => ({
  type: 'greater_than_equal',
  loc: line(n, field),
  msg: 'Input should be greater than or equal to 0',
  input,
  ctx: { ge: 0 },
});
const KARATS = "'K18', 'K21', 'K22' or 'K24'";
const badKarat = (n: number) => ({ type: 'enum', loc: line(n, 'karat'), msg: `Input should be ${KARATS}`, input: 'K99', ctx: { expected: KARATS } });
const TYPES = "'ASSET', 'LIABILITY', 'EQUITY', 'INCOME' or 'EXPENSE'";

const REDACTION = '422 redaction: a missing field or a list echoes null in Node; FastAPI echoes the value or its container';
const P500 = 'Python answers 500';
const G10 = 'G10: a closed fiscal year stays closed (Python reopens and opens months in it)';
const H = "after section H Python's chain also holds the 6 entries Node refused, and breaks at its -0.00 entry; Node's holds the 6 of sections A-G";

const planned: PlannedDifferences = {
  'je-empty-lines': { why: REDACTION, expect: nullInputs },
  'je-missing-date': { why: REDACTION, expect: nullInputs },
  'account-create-duplicate-code': { why: `a duplicate account code is a 409 (${P500})`, expect: detail(409, 'Account code 900010 already exists') },
  'account-create-bad-type': { why: `an unknown account type is a 422 (${P500})`, expect: node422('type', 'enum', `Input should be ${TYPES}`, 'ASSETS', { expected: TYPES }) },
  'close-readiness-month-13': {
    why: `period_no is 1-12 in the query (${P500} in monthrange)`,
    expect: node422(['query', 'period_no'], 'less_than_equal', 'Input should be less than or equal to 12', '13', { le: 12 }),
  },
  'gl-unknown-account': { why: `the general ledger of an unknown account is a 404 (${P500})`, expect: detail(404, 'Account not found') },
  'close-year-missing-year': { why: `a close-year body without year is a 422 (${P500} on the KeyError)`, expect: node422('year', 'missing', 'Field required', null) },
  'opening-unknown-key': { why: `an unknown cash system_key is a 422 (${P500} in scalar_one)`, expect: detail(422, 'GL system account NOPE not seeded') },
  'tax-create-duplicate': { why: `a duplicate tax code is a 409 (${P500})`, expect: detail(409, 'Tax code CUSTOM5 already exists') },
  'tax-create-bad-rate': { why: `a rate that is no decimal is a 422 (${P500})`, expect: node422('rate', 'decimal_parsing', 'Input should be a valid decimal', 'abc') },
  'tax-create-missing-code': { why: `a tax code without code is a 422 (${P500} on the KeyError)`, expect: node422('code', 'missing', 'Field required', null) },
  'opening-again': {
    why: 'G4: opening balances post once while they stand (Python posts a second OPENING)',
    expect: detail(409, 'Opening balances have already been posted (JE-20261101-001).'),
  },
  'period-reopen-closed-year': { why: G10, expect: detail(409, 'Fiscal year 2025 is closed.') },
  'period-open-in-closed-year': { why: G10, expect: detail(409, 'Fiscal year 2025 is closed.') },
  'je-into-closed-year-month': {
    why: `${G10}: Node never opened 2025-06, so the entry has no period`,
    expect: detail(422, 'No accounting period for 2025-06. Open it first.'),
  },
  'je-negative': { why: 'negative amounts are refused (Python stores them)', expect: json(422, { detail: [ge0(0, 'money_debit', '-5'), ge0(0, 'base_debit', '-5')] }) },
  'je-minus-zero': {
    why: "-0.00 is refused (Python stores it, and its own verify then breaks at that entry: see ledger-verify-end's recording)",
    expect: json(422, { detail: [ge0(0, 'base_debit', '-0.00')] }),
  },
  'je-three-places': {
    why: 'strict decimals: more places than the column holds is a 422 (Python rounds)',
    expect: node422(line(0, 'money_debit'), 'decimal_max_places', 'Decimal input should have no more than 2 decimal places', '10.005', { decimal_places: 2 }),
  },
  'je-bad-karat': { why: 'strict karat: K18, K21, K22 or K24 (Python stores any text)', expect: json(422, { detail: [badKarat(0), badKarat(1)] }) },
  'tax-update-active-string': {
    why: 'strict boolean: "false" is a 422 (Python\'s bool("false") is true)',
    expect: node422('is_active', 'bool_type', 'Input should be a valid boolean', 'false'),
  },
  'ledger-verify-end': {
    why: H,
    expect: json(200, {
      status: 'intact',
      total_rows: 6,
      first_break: null,
      head_row_count: 6,
      head_latest_hash: '<masked>',
      computed_latest_hash: '<masked>',
      head_matches: true,
    }),
  },
};

const ROUTES = (f: string) => `test/integration/routes/${f}.test.ts`;
const ACCOUNTS = ROUTES('accounting-accounts');
const JOURNAL = ROUTES('accounting-journal');
const PERIODS = ROUTES('accounting-periods');
const REPORTS = ROUTES('accounting-reports');
const OPENING = ROUTES('accounting-opening');
const TAX = ROUTES('tax-codes');
const GL = 'test/integration/core/gl.test.ts';
const CHAIN = 'test/integration/core/gl-chain.test.ts';
const CLOSE = 'test/integration/core/period-close.test.ts';
const OPENING_CORE = 'test/integration/core/opening-balances.test.ts';
const OPENING_UNIT = 'test/unit/core/opening-balances.test.ts';
const POSTINGS = 'test/integration/core/gl-postings.test.ts';
const POSTINGS_UNIT = 'test/unit/core/gl-postings.test.ts';

// Differences the recording cannot show (generated ids, races, internal callers, inputs no step sends). Each names the file and
// the tests that pin it: a test's title, or for an it.each case the line that holds the case. Both are checked by expectPinned:
// the line must be an it/test/describe (or it.each) call or a case row, and not skipped; a comment does not count.
const NOT_IN_THE_RECORDING: { why: string; pinnedBy: string; tests: string[] }[] = [
  // accounts
  { why: 'an accountant deactivating a system account → 403 (as Python; system ids are generated, so no step can name one)', pinnedBy: ACCOUNTS, tests: ['an accountant deactivating CASH → 403'] },
  { why: 'the chart seed refuses a code another account holds → 409 naming the key and code (Python 500)', pinnedBy: ACCOUNTS, tests: ['a custom account on a system code → 409 naming the key'] },
  { why: 'two chart seeds at once sum to 67, never a 500', pinnedBy: 'test/integration/core/coa.test.ts', tests: ['race: two seeds at once'] },
  { why: 'a trailing slash (/api/accounting/accounts/) → 404 where FastAPI redirects; every accounting route file pins it', pinnedBy: ACCOUNTS, tests: ['a trailing slash → 404 on every route'] },
  { why: 'account PATCH is_active takes only a JSON boolean: "false" → 422 bool_type (Python\'s lax bool reads it as false)', pinnedBy: ACCOUNTS, tests: ['is_active takes only a JSON boolean'] },
  {
    why: 'a bad denomination or normal_balance → 422 enum (Python 500); a non-string type, normal_balance or denomination → enum (Python string_type)',
    pinnedBy: ACCOUNTS,
    tests: ['a bad denomination and normal_balance → 422 enum', 'a non-string type, normal_balance or denomination (null, 5) → 422 enum'],
  },
  { why: "an unknown parent_id, '' included, → 422 'Unknown parent account {id}' on create and PATCH (Python 500 on the FK)", pinnedBy: ACCOUNTS, tests: ['unknown parent → 422 and nothing written', "parent_id '' → 422 'Unknown parent account '", 'an unknown parent → 422 and nothing changes'] },
  { why: 'GL_ACCOUNT_UPDATED carries {code, diff} and is written only on a change (open point 9; Python wrote {code} on every PATCH)', pinnedBy: ACCOUNTS, tests: ['rename → diff {name}', 'an empty body and a same-value body change nothing and write no row'] },
  { why: 'R3: account code takes 255 characters (Python has no limit and 500s past the 2704-byte index row)', pinnedBy: ACCOUNTS, tests: ['code: 256 characters → 422 string_too_long'] },
  { why: 'a NUL in a body field or :id → 422 value_error (Python 500 at Postgres)', pinnedBy: ACCOUNTS, tests: ['NUL in name, code, parent_id and currency'] },
  { why: 'PATCH /accounts/:id with an id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth (Python 404)', pinnedBy: ACCOUNTS, tests: ['a :id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth'] },

  // journal entries (ids are generated, so reverse and get-by-id cannot be recorded)
  {
    why: 'reverse: success swaps every line; G9: the reversal is dated Beirut today (Python: the server clock\'s date.today()); twice → 409 with the sequential text; a reversal of a reversal → 409',
    pinnedBy: JOURNAL,
    tests: ['accountant reverses: dated Beirut today', 'DST edges at the route', 'twice → 409 with the sequential text', 'a reversal cannot itself be reversed → 409'],
  },
  { why: 'reversing a YEAR_CLOSE entry → 409 naming its year; so a YEAR_CLOSE always closes its year (Python ignores a reversed one: reachable only from migrated data)', pinnedBy: GL, tests: ['reversing YEAR_CLOSE → 409 naming its year'] },
  { why: 'get an entry by id: JournalEntryOut, lines in line_no order', pinnedBy: JOURNAL, tests: ['by id → JournalEntryOut with every key'] },
  { why: 'G4 reverse: lock first, then check; the race loser gets the sequential 409 text, one REVERSAL row', pinnedBy: JOURNAL, tests: ['lock first, then check: a reversal that posts while the request waits', 'two reversals at once → one 200, one 409'] },
  {
    why: 'strict lines beyond the recorded ones: fx_rate > 0, negative grams, 16 whole digits, 3 places on grams, currency ^[A-Z]{3}$, NUL in memo or account_id (Python accepts, rounds or 500s)',
    pinnedBy: JOURNAL,
    tests: ['refusals in the body: Pydantic-shaped 422s at the line field'],
  },
  { why: "lines: ['x'] → model_attributes_type where Pydantic says model_type", pinnedBy: JOURNAL, tests: ['a line that is not an object → 422'] },
  { why: "R4/R5: entry_date year 0 → Pydantic's date_parsing body (not a Postgres 500); '2026-11-15T00:00:00' is refused (Python accepts it)", pinnedBy: JOURNAL, tests: ['dates: year 0 answers Pydantic'] },
  {
    why: "R5: strict YYYY-MM-DD in every date field: a midnight datetime and a numeric string → 'invalid date format', an int or float timestamp → date_type (Pydantic accepts all three)",
    pinnedBy: 'test/unit/core/fields.test.ts',
    tests: ["['2026-11-15T00:00:00', date('invalid date format')]", "['1699920000', date('invalid date format')]", 'a non-string %j is date_type (integer timestamps refused, R5)'],
  },
  { why: 'R3: source_type and source_id take 255 characters (Python has no limit and 500s past the index row)', pinnedBy: JOURNAL, tests: ['source_type and source_id take 255 characters'] },
  { why: 'GET and reverse /journal-entries/:id over 100 characters → 414 before auth', pinnedBy: JOURNAL, tests: ['a :id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth (get and reverse)'] },
  { why: 'the journal list breaks occurred_at ties by id DESC (Python had no tie-break)', pinnedBy: JOURNAL, tests: ['three entries with one occurred_at come back in id DESC order'] },

  // the posting engine and the chain
  {
    why: "the engine refuses a negative amount or fx_rate from any caller, the sign read before rounding ('-0.004'): 422 'Amounts cannot be negative (line n: field value).' (Python posts it)",
    pinnedBy: GL,
    tests: ['negative line from a caller → 422'],
  },
  { why: 'the same refusal covers fx_rate and every amount column, first in column order', pinnedBy: 'test/unit/core/gl-lines.test.ts', tests: ['checks every amount column and fx, first in column order'] },
  { why: 'G4 posting: the period is checked under the chain lock, so a month closed while a posting waits refuses it', pinnedBy: GL, tests: ['lock first, then the period check'] },
  { why: "G10: auto-opening a month in a closed fiscal year → 409 'Fiscal year {Y} is closed.' (Python created it)", pinnedBy: GL, tests: ['openPeriod creates the month OPEN; in a closed fiscal year it answers 409'] },
  { why: "Python's IntegrityError → 409 fallback is not ported: the checked 409 under the lock decides (R20 backstop)", pinnedBy: GL, tests: ['refuseDuplicate backstop'] },
  { why: 'occurred_at comes from the database clock in the locking statement, so numbers and chain order agree (Python: the app clock or a caller value)', pinnedBy: GL, tests: ['20 postings at once on one day'] },
  { why: "the hash is Node's canonical JSON over Python's field set, not byte-equal to Python's (hashes are masked in the recording)", pinnedBy: 'test/unit/core/gl-chain.test.ts', tests: ['equals the hash-vectors GL vector and its sha256'] },
  { why: 'every hashed column breaks the chain when edited; period_id and line ids are not hashed (as in Python)', pinnedBy: CHAIN, tests: ['every hashed column is covered'] },
  { why: 'R34: a truncated tail is not intact; verify and readiness need the head to match (Python checked rows only)', pinnedBy: CHAIN, tests: ['a deleted newest entry'] },
  { why: 'G6: verify reads entries, lines and head in one snapshot, 5 statements for any size (Python: a query per entry)', pinnedBy: CHAIN, tests: ['G6: verify makes the same number of queries for 5 and for 60 entries'] },

  // reports
  { why: "format=xlsx → 501 'Excel export is not available yet.' until Phase 13 (open point 7)", pinnedBy: REPORTS, tests: ['format=xlsx → 501 and any other format is plain JSON', 'format=xlsx → 501 on the ledger too'] },
  { why: 'general-ledger rows add a line_no tie-break inside an entry (Python: heap order)', pinnedBy: 'test/integration/core/gl-reports.test.ts', tests: ['rows run in date order, then entry_no by code point, then line_no'] },
  {
    why: 'digit-only currency keys from legacy rows sort first, in numeric order (JS object order), where Python sorts by code point; unreachable through the API (currency ^[A-Z]{3}$)',
    pinnedBy: 'test/integration/core/gl-reports.test.ts',
    tests: ['digit-only currency keys from a legacy row come first'],
  },

  // periods, readiness, year close
  {
    why: "period open: year 1-9999 and period_no 1-12, JSON integers only (Python's lax int took '2026' and stored year 0 or 10000)",
    pinnedBy: PERIODS,
    tests: ["period_no 13 → 422 less_than_equal {le: 12}; year '2026' (a string) → 422 int_type"],
  },
  { why: "close-year body: year is a JSON integer 1-9999 (Python's int(body['year']) took '2025')", pinnedBy: PERIODS, tests: ["the body: '2025' (a string) → int_type"] },
  { why: "readiness and preview query bounds: year 0 or 10000 → 422 (Python 500 in date())", pinnedBy: PERIODS, tests: ['readiness: missing period_no → 422 missing', 'preview: the contract shape'] },
  {
    why: 'open months are listed in calendar order in readiness, close and close-year (Python had no ORDER BY; the recording happened to come in calendar order)',
    pinnedBy: CLOSE,
    tests: ['earlier months listed in calendar order (inserted out of it)', "an open month → 422 'Cannot close year — open period(s): 2026-06, 2026-10' in calendar order"],
  },
  { why: "G10: opening a month that exists in a closed year → 409 'Fiscal year {Y} is closed.' (Python: 'Period already exists')", pinnedBy: PERIODS, tests: ['G10 after close-year 2025'] },
  {
    why: "owner decision: a year close sweeps only that year's entries (Python: the cumulative balance), so years close in any order; G10: closing Y while Y+1 is closed opens no Y+1 month",
    pinnedBy: CLOSE,
    tests: ['out-of-order closes (owner, 2026-12-03: each year its own)'],
  },
  { why: 'R1: a contra P&L balance (a discount on INCOME, a refund on EXPENSE) is cleared from the other side, both amounts positive (Python posted a negative, which the engine refuses)', pinnedBy: CLOSE, tests: ['R1: contra balances are cleared from the other side'] },
  { why: "preview or close without RETAINED_EARNINGS → 422 'GL system account RETAINED_EARNINGS not seeded' (Python 500)", pinnedBy: CLOSE, tests: ['without RETAINED_EARNINGS → 422'] },
  { why: "Node-only soft readiness item for an earlier unclosed year with P&L (owner's per-year sweep)", pinnedBy: CLOSE, tests: ['unclosed earlier year with P&L → soft unclosed_earlier_years'] },
  { why: "R34 in readiness: a truncated tail reads 'ledger hash chain BROKEN'", pinnedBy: CLOSE, tests: ['a truncated tail (the newest entry deleted)'] },
  { why: 'G4: open, close, reopen and close-year lock the chain first; a state change while a request waits decides its answer', pinnedBy: PERIODS, tests: ['lock first, then check (G4, Review Focus 4)'] },
  { why: 'G4 races: a double-clicked close-year posts once; two opens of one month → one 200, one 409, never a 500', pinnedBy: PERIODS, tests: ['double-click close-year', 'two opens of 2026-10'] },
  { why: 'R22: closed_at is the database clock_timestamp(), after any posting the close waited behind', pinnedBy: PERIODS, tests: ['R22: closed_at is clock_timestamp()'] },
  { why: 'close and reopen: an id over 100 characters → 414 before auth; a NUL id → 422 (Python 500)', pinnedBy: PERIODS, tests: ['a :id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth (close and reopen)', "a NUL id → 422; nothing written"] },

  // opening balances
  { why: 'G3: a lot is valued at the cost of the grams left; coins, ounces and untracked products at gold_rate_24k × weight × purity × qty (Python: whole cost, and $0)', pinnedBy: OPENING_UNIT, tests: ['G3: a 100 g lot costing 5000 with 60 g left', 'G3: 5 coins of 8 g K21 at rate 60'] },
  { why: 'G3: stock without a tracked cost and no gold_rate_24k → 422 naming up to 5 codes; null means not given', pinnedBy: OPENING_CORE, tests: ['coins on hand and no rate → 422 listing their codes'] },
  { why: "gold_rate_24k: > 0, 2 places; null means not given", pinnedBy: OPENING, tests: ["gold_rate_24k '0' and '-0' → 422 greater_than {gt: 0}", 'gold_rate_24k null means "not given"'] },
  {
    why: 'G4 opening: lock first, a race posts one OPENING; open point 5: allowed again once the live one is reversed',
    pinnedBy: OPENING_CORE,
    tests: ['race: two at once → one OPENING, one 409', 'lock, then check (R21)', 'after reversing the opening, a new one posts'],
  },
  { why: 'R2: a supplier credit (negative balance) is booked on the debit side (Python posted a negative credit, which the engine refuses)', pinnedBy: OPENING_UNIT, tests: ['(supplier credits) are debits, balanced in both dimensions'] },
  { why: 'each opening amount is rounded half-even to its column before the equity plug is summed, so the entry always balances (Python summed raw amounts)', pinnedBy: OPENING_UNIT, tests: ['a supplier balance of 100.005 is booked 100.00'] },
  { why: 'R40: negative opening cash is refused (Python accepted it); an overdrawn bank is posted as a manual entry after the OPENING', pinnedBy: OPENING, tests: ["amount '-1' and '-0.00' → 422 greater_than_equal {ge: 0} (R40"] },
  { why: 'R3: an opening system_key takes 255 characters (Python looked it up and 500d)', pinnedBy: OPENING, tests: ['system_key: 256 characters → 422 string_too_long (R3)'] },
  { why: 'opening lines come in a fixed order: lots by acquired_at and id; products, coins, ounces by code; balances by supplier, unit, karat (Python: heap order)', pinnedBy: OPENING_CORE, tests: ['reads only what is on hand, in a fixed order'] },

  // tax codes
  { why: "tax create and PATCH answer the rate at column scale ('5' → '5.00'; Python echoed the input text)", pinnedBy: TAX, tests: ["→ {id, code, rate: '5.00'}; name defaults to code", 'update rate and is_active → {id, code, rate, is_active}'] },
  { why: "tax rate: 0-100, 2 places, minus zero refused (Python stored 150 and -5, and echoed 5.555)", pinnedBy: TAX, tests: ["rate 'abc' → 422 decimal_parsing; '150' → less_than_equal {le: 100}"] },
  { why: 'tax PATCH reads the body before the row: an unknown id with a bad rate → 422 (Python 404)', pinnedBy: TAX, tests: ['an unknown id with a bad rate → 422, not 404'] },
  { why: 'tax create name null → 422 string_type (Python stores None and 500s on NOT NULL)', pinnedBy: TAX, tests: ['name null → 422 string_type'] },
  { why: 'tax PATCH null keeps the column (Python 500d on rate or name null, and set is_active false on null)', pinnedBy: TAX, tests: ['null fields change nothing, from non-default values'] },
  { why: 'R3: tax code takes 255 characters (Python 500s past the index row)', pinnedBy: TAX, tests: ['code: 256 characters → 422 string_too_long and nothing is written; 255 four-byte characters are accepted (R3)'] },
  { why: 'PATCH /tax/codes/:id over 100 characters → 414 before auth', pinnedBy: TAX, tests: ['a :id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH, before auth'] },

  // posting functions for later phases (no HTTP route yet)
  { why: "R19: a refund leaves through the sale's own cash account (card → CREDIT_CARD_CLEARING, credit → AR; Python always credits CASH)", pinnedBy: POSTINGS_UNIT, tests: ["R19: the refund leaves through the sale's own cash account"] },
  { why: "P3: refund VAT and cash are the handler's amounts, so the cash line equals the drawer (Python: VAT on the undiscounted value)", pinnedBy: POSTINGS_UNIT, tests: ["making and stone: the oracle's item-refund"] },
  { why: 'P3: refund cost is a cumulative slice of the sale-time cost; a fully refunded line returns exactly its sale cost (Python: current cost per event)', pinnedBy: POSTINGS_UNIT, tests: ['cumulative cost slices'] },
  { why: 'R18: a refund span outside 1 ≤ qty ≤ seq ≤ quantity is a RangeError (internal; Python unbounded)', pinnedBy: POSTINGS_UNIT, tests: ['R18: 1 ≤ qty ≤ seq ≤ quantity'] },
  { why: 'G9: auto-posted entries are dated by the Beirut day, across both DST nights and the month and year ends (Python: the UTC day)', pinnedBy: POSTINGS, tests: ['a sale at 2026-11-30T22:30:00Z is dated 2026-12-01', 'the DST nights', 'a sale at 2026-12-31T22:30:00Z opens 2027-01'] },
  { why: "G10: an auto-posting into a missing month of a closed year → 409 'Fiscal year {Y} is closed.' (Python opened the month)", pinnedBy: POSTINGS, tests: ['G10: a back-dated posting into a missing month of a closed year'] },
  { why: 'R17: skip rules are judged after the chain lock, so a race loser returns null, never a 409', pinnedBy: POSTINGS, tests: ['two voids at once → one REVERSAL, the other returns null (not 409)', 'the same refund twice at once'] },
  { why: 'a GOLD supplier payment without a karat → 422 (Python: an AttributeError 500)', pinnedBy: POSTINGS, tests: ['a GOLD supplier payment without a karat'] },
  { why: 'a skipped buyback or adjustment (no karat, zero grams) opens no period (Python opened the month first)', pinnedBy: POSTINGS, tests: ['no karat, zero grams, an unchanged melt'] },
  { why: "a missing system account in a posting → 422 'GL system account {key} not seeded' (Python 500 in scalar_one)", pinnedBy: POSTINGS, tests: ["a missing system account → 422 'GL system account STONE_COGS not seeded'"] },
  { why: "the GL oracle's planned list: G9 (buyback-late, sale-late), P3 (item-refund), R19 (refund-card-1), the cumulative slice (refund-card-2)", pinnedBy: 'test/contract/phase-06/gl-oracle.contract.test.ts', tests: ["differs from Python's lines only where planned"] },

  // the seed
  { why: 'npm run db:seed loads the 67-account chart and 3 tax codes (seedAccounting; owner decision 3), and prints a chart line', pinnedBy: 'test/tools/seed.test.ts', tests: ['db:seed loads 67 accounts and 3 tax codes'] },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings; no chart, as in the reference
  await runSqlFile(t.url, 'tools/ref/seed-accounting.sql');
  app = await buildApp({
    config: testConfig({ DATABASE_URL: t.url, TRUST_PROXY: 'true', COOKIE_SECURE: 'false', COOKIE_SAMESITE: 'lax', JWT_EXPIRES_MINUTES: '480' }),
  });
  close = async () => {
    await app.close();
    await t.close();
  };
});
afterAll(() => close());

describe('phase 06 contract', () => {
  it('every planned difference names a recorded step, and changes what Python answered', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists, holding the named tests', () => {
    expectPinned(NOT_IN_THE_RECORDING);
  });

  // jewelryxtestx_ matches LIKE 'jewelry_test_%' with _ as a wildcard: only the guard's \_ escapes refuse it
  it.each([`jewelry_guardcheck_${process.pid}`, `jewelryxtestx_${process.pid}`])('seed-accounting.sql refuses the database %s and writes nothing', async (name) => {
    await withAdmin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${templateName()}`));
    try {
      await expect(runSqlFile(urlFor(name), 'tools/ref/seed-accounting.sql')).rejects.toThrow(/refusing: seed-accounting.sql is for jewelry_ref/);
      const c = new pg.Client({ connectionString: urlFor(name) });
      await c.connect();
      try {
        const n = async (table: string) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0];
        expect([await n('users'), await n('gl_accounts'), await n('gl_periods'), await n('tax_codes')]).toEqual([{ n: 0 }, { n: 0 }, { n: 0 }, { n: 0 }]);
      } finally {
        await c.end();
      }
    } finally {
      await withAdmin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`));
    }
  });

  it('the recording holds what the plan expects of the reference', () => {
    expect(step('seed-coa').body).toEqual({ created: 67 });
    expect(step('tax-seed-as-accountant').body).toEqual({ created: 3 });
    expect(step('close-readiness').body).toMatchObject({
      can_close: false,
      hard: [{ key: 'prior_periods_closed', ok: false, detail: 'earlier period(s) still open: 2025-12, 2026-10' }, { ok: true }],
    });
    expect(step('period-close-blocked').body).toEqual({ detail: 'Cannot close: earlier period(s) still open: 2025-12, 2026-10' });
    const months = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`);
    expect(step('close-year-2025').body).toMatchObject({ entry_no: 'JE-20251231-001', opened_periods: months });
    const preview = step('year-close-preview-2025').body as { lines: { debit: string; credit: string }[]; net_income: string };
    expect(preview.lines.map((l) => [l.debit, l.credit])).toEqual([['1000.00', '0'], ['0', '300.00'], ['0', '700.00']]);
    expect(preview.net_income).toBe('700.00');
    // section H really changed Python's state: each of these saved
    for (const n of ['opening-again', 'period-reopen-closed-year', 'period-open-in-closed-year', 'je-into-closed-year-month', 'je-negative', 'je-minus-zero', 'je-three-places', 'je-bad-karat', 'tax-update-active-string']) {
      expect(step(n).status, n).toBe(200);
    }
    expect(step('ledger-verify-end').body).toMatchObject({ status: 'broken' });
  });

  it('Node matches the FastAPI recording for phase 06, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBe(96);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
