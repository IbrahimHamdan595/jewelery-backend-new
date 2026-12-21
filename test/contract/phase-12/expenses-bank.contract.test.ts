import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app.js';
import { compareCodePoints } from '../../../src/core/canonical.js';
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
import { createTestDatabase } from '../../helpers/db.js';

// The recording comes from tools/ref/run-ref.sh (feed stub on :8099) after reset-ref.sql and seed-accounting.sql on a fresh start of
// the reference. Node gets the same users and seed file, loaded with runSqlFile; auto-posting is off on both sides until the recorded
// PATCH. Created ids are captured from each side's own answers and fill later paths and bodies. Section H, from rec-complete-again on,
// holds the steps where Python and Node change state differently (Python saved or moved what Node refuses), so it comes last.
const rec = JSON.parse(readFileSync(new URL('./recording.json', import.meta.url), 'utf8')) as Recording;
const step = (name: string): RecordedResponse => rec.steps.find((s) => s.name === name)!.response;

type Obj = Record<string, unknown>;
const json = (status: number, body: unknown) => (): RecordedResponse => ({ status, contentType: 'application/json', body });
const detail = (status: number, text: string) => json(status, { detail: text });
const withBody = (r: RecordedResponse, f: (b: Obj) => unknown): RecordedResponse => ({ ...r, body: f(r.body as Obj) });

const REDACTION = '422 redaction: an empty list echoes its container in FastAPI, null in Node (Phase 2)';
const P500 = 'Python answered 500';
const S1 = 'S1: hand-picked allocations are checked (Python applied any bill id)';
const S2 = 'S2: only the five cash and bank accounts pay (Python credited any account)';
const S4 = 'S4: one statement line per GL line, on its own account';
const S6 = 'S6, owner decision 2: a signed-off reconciliation stays signed off';
const S7 = 'S7, open point 1: safe statement import';
const S10 = 'S10: positive received amounts, USD and LBP accounts only';
const STABLE = 'stable order: the cash position is by name (Python answered in insertion order)';
const BILL_CURRENCY = "the bill list says each bill's currency (Python's list has none, so an LBP bill read as dollars)";
const OPEN_POINT_1 = `${S7}: the answer gains skipped`;

const byName = (r: RecordedResponse) =>
  withBody(r, (b) => ({ ...b, accounts: [...(b.accounts as Obj[])].sort((x, y) => compareCodePoints(String(x.name), String(y.name))) }));
// the recording's one LBP bill is LBP Landlord's; the key sits after total
const billCurrency = (r: RecordedResponse) =>
  withBody(r, (b) => ({
    items: (b.items as Obj[]).flatMap(({ total, amount_paid, status, ...head }) => [{ ...head, total, currency: head.vendor_name === 'LBP Landlord' ? 'LBP' : 'USD', amount_paid, status }]),
  }));
const skipped = (n: number) => (r: RecordedResponse) => withBody(r, (b) => ({ ...b, skipped: n }));
const refusedKey = detail(422, "Invalid payment_system_key 'SALES_REVENUE'");
const VAT_PAYMENT = 'JE-20261220-001'; // journal-vat-payment's entry

const planned: PlannedDifferences = {
  'bank-create-bad-type': { why: `an unknown account_type is a 422 (${P500})`, expect: detail(422, "Invalid account_type 'SAFE'") },
  'cash-position-start': { why: STABLE, expect: byName },
  'cash-position-after-transfers': { why: STABLE, expect: byName },
  'bill-no-lines': { why: REDACTION, expect: nullInputs },
  'bill-supplier-unknown': { why: `an unknown supplier_id is a 422 (${P500})`, expect: detail(422, 'Supplier not found') },
  'vat-return-q4': {
    why: 'G8, open point 2: a VAT payment (only VAT and bank lines) is left out of the return (Python took it off output VAT)',
    expect: (r) =>
      withBody(r, (b) => ({
        ...b,
        output_vat: '110.00',
        net_payable: '55.00',
        transactions: (b.transactions as Obj[]).filter((t) => t.entry_no !== VAT_PAYMENT),
        cash_split: { ...(b.cash_split as Obj), cash_75: '41.25', transfer_25: '13.75' },
      })),
  },
  'bills-list': { why: BILL_CURRENCY, expect: billCurrency },
  'bills-landlord': { why: BILL_CURRENCY, expect: billCurrency },
  'expenses-vendor-spend': {
    why: "C3: vendor spend is in USD, each bill at its own rate (Python added LBP Landlord's 89,500,000 to dollars)",
    expect: (r) =>
      withBody(r, (b) => ({
        ...b,
        vendors: (b.vendors as Obj[]).map((v) => (v.vendor_name === 'LBP Landlord' ? { ...v, total: '1000.00' } : v)),
        total: '3145.00',
      })),
  },
  'stmt-import': { why: OPEN_POINT_1, expect: skipped(0) },
  'stmt-import-vault': { why: `${OPEN_POINT_1}; two identical lines in one file are both kept`, expect: skipped(0) },
  'stmt-import-bad-date': { why: "Node's own row reasons (Python's were its exception texts)", expect: detail(422, "Bad CSV row 2: invalid date '2026-13-01'") },
  'stmt-import-latin1': { why: `${S7}: a non-UTF-8 file is a 422 (${P500})`, expect: detail(422, 'The statement file must be UTF-8 text.') },
  'stmt-import-unknown-account': { why: `${S7}: an unknown account is a 404 (${P500})`, expect: detail(404, 'Account not found') },
  'rec-unknown': { why: `an unknown reconciliation is a 404 (${P500})`, expect: detail(404, 'Reconciliation not found') },
  'rec-match-unknown-line': { why: `an unknown statement line is a 404 (${P500})`, expect: detail(404, 'Statement line not found') },
  'rec1-unmatch': {
    why: `${S4}: the new unmatch route (Python: 404 Not Found, no route); ${S6}`,
    expect: detail(409, 'Reconciliation is completed and cannot change.'),
  },

  // section H: Python saved or moved what Node refuses
  'rec-complete-again': { why: `${S6}: no second completion (Python completed it again)`, expect: detail(409, 'Reconciliation is already completed.') },
  'rec2-start': {
    why: `${S6}: a new reconciliation takes no line of a completed one (Python took rec1's five lines)`,
    expect: (r) => withBody(r, (b) => ({ ...b, cleared_amount: '0.00', matched_count: 0, unmatched_count: 0 })),
  },
  'rec1-get-after': {
    why: `${S6}: a completed reconciliation answers its stored figures, as rec-get-zero read them (Python recomputed: 0 lines)`,
    expect: () => step('rec-get-zero'),
  },
  'rec3-match-twin': { why: `${S4}: the vault's deposit is already matched to the first twin`, expect: detail(409, 'GL line is already matched to another statement line.') },
  'rec3-match-wrong-account': { why: `${S4}: a GL line of another account`, expect: detail(422, 'GL line is not on this bank account.') },
  'stmt-import-again': { why: `${S7}: lines already imported are skipped (Python doubled them)`, expect: json(200, { imported: 0, skipped: 5 }) },
  'stmt-import-nan': { why: `${S7}: NaN is no amount (Python stored it)`, expect: detail(422, "Bad CSV row 2: invalid amount 'NaN'") },
  'stmt-import-zero': { why: `${S7}: a 0.00 line is skipped (Python stored it)`, expect: json(200, { imported: 0, skipped: 1 }) },
  'transfer-negative-dest': {
    why: `${S10} (Python booked -5)`,
    expect: node422('dest_amount', 'greater_than', 'Input should be greater than 0', '-5', { gt: 0 }),
  },
  'transfer-cross-no-dest': {
    why: 'C5: a transfer between currencies needs the amount received (Python booked 100 LBP for 100 USD)',
    expect: detail(422, "dest_amount is required when the accounts' currencies differ."),
  },
  'bank-create-eur': { why: `${S10} (Python saved EUR)`, expect: detail(422, "Invalid currency 'EUR'") },
  'bill-lbp-paid-cash': {
    why: 'S2, open point 4: an LBP bill is paid from LBP cash (Python credited USD cash with 8,950,000)',
    expect: detail(422, 'cannot settle a LBP document with USD cash; use a LBP cash account'),
  },
  'bill-lbp-three-lines': {
    why: 'G5: the largest line takes the rounding cent, so a multi-line LBP bill posts (Python: money dimension unbalanced)',
    expect: json(200, { id: 'node', bill_no: 'BILL-20261216-001', total: '30000.00', status: 'OPEN' }),
  },
  'bill-usd-rate-2': { why: 'rates: a USD bill is at rate 1 (Python divided by any rate)', expect: detail(422, 'fx_rate must be 1 for a USD bill.') },
  'bill-eur': { why: 'strict input: a bill is in USD or LBP (Python took any text)', expect: detail(422, "Invalid currency 'EUR'") },
  'bill-paid-from-revenue': { why: S2, expect: refusedKey },
  'payment-other-vendor-bill': { why: `${S1}: another vendor's bill is not found`, expect: detail(422, 'Bill not found for allocation 1.') },
  'payment-over-owed': {
    why: `${S1}: no more than the bill still owes (Python applied 0.00 and left 60.00 unapplied)`,
    expect: detail(409, 'Cannot apply 60.00 to bill BILL-20261201-001: only 0.00 is owed.'),
  },
  'payment-key-revenue': { why: S2, expect: refusedKey },
};

const ROUTES = (f: string) => `test/integration/routes/${f}.test.ts`;
const ACCOUNTS = ROUTES('bank-accounts');
const TRANSFERS = ROUTES('bank-transfers');
const BILLS = ROUTES('bills');
const PAYMENTS = ROUTES('vendor-payments');
const REPORTS = ROUTES('expense-reports');
const STATEMENTS = ROUTES('bank-statements');
const RECS = ROUTES('reconciliations');
const VAT = ROUTES('vat-return');
const BANK_CORE = 'test/unit/core/bank.test.ts';
const EXPENSE_GL = 'test/unit/core/expense-gl.test.ts';
const CSV = 'test/unit/core/csv-parse.test.ts';
const VAT_CORE = 'test/unit/core/vat.test.ts';
const SLASH = 'a trailing slash → 404 on every route';

// Differences the recording cannot show (races, lock modes, edges no step sends), each with the file and the tests that pin it:
// a test's title, or for an it.each case the table line that holds it. Both are checked below.
const NOT_IN_THE_RECORDING: { why: string; pinnedBy: string; tests: string[] }[] = [
  {
    why: 'bank codes under a race, a manual code, a full band; adopt twice at once; the cash position is one query; last_reconciled_at prints +00:00 there and Z in the list',
    pinnedBy: ACCOUNTS,
    tests: [
      'two creates at once take 530003 and 530004',
      'a code taken by a manual account is skipped: 530003 manual → Vault gets 530004',
      "a full BANK band → 422 'No free BANK code in 512200-512999', nothing written",
      'two adopts at once, both held on the CASH row → 5 rows, created 5 and 0, no 23505',
      'the bank code key differs from the gold override key',
      'cash position is one query whatever the number of accounts',
      'last_reconciled_at prints +00:00 in the cash position and Z in the list',
    ],
  },
  {
    why: 'transfer lines and FX: the LBP leg stores the rate its base used (Python 1.000000), FX_GAIN or FX_LOSS for the residual, none between one currency',
    pinnedBy: BANK_CORE,
    tests: [
      '100.00 USD → 9,000,000 LBP: DR LBP 100.56 / 9000000.00 fx 89500.000000; CR USD 100.00; CR FX_GAIN 0.56',
      '9,000,000 LBP → 100.00 USD: CR LBP 100.56; DR FX_LOSS 0.56',
      'same currency: two lines, no FX',
    ],
  },
  {
    why: "transfers: the stored lines, posting with auto-posting off, G10 and missing periods, a legacy EUR account, the settings rate; R1 (S10): a same-currency dest_amount other than amount → 422 'dest_amount must equal amount when both accounts are in {currency}.' (Python booked the difference as FX); a USD base past the column at an LBP rate below 1 → 422 'Transfer is too large: …' (Python 500)",
    pinnedBy: TRANSFERS,
    tests: [
      '100.00 USD → 9,000,000 LBP: the LBP leg stores 100.56 at 89500.000000; CR FX_GAIN 0.56',
      'auto-posting off: the transfer still posts',
      "describe('after the 2025 year close'",
      'a legacy EUR account (inserted directly) → 422 naming it',
      "a missing FX_GAIN account → 422 'GL system account FX_GAIN not seeded' only when there is a residual",
      "the rate is the settings' lbp_exchange_rate, and 89500 when there is no settings row (Python)",
      "USD → USD 100.00 with dest_amount 9000000 → 422 'dest_amount must equal amount when both accounts are in USD.', no entry",
      'USD → USD with dest_amount equal to amount → 200, two lines, no FX',
      "an LBP rate below 1 that pushes a USD base past the column → 422 'Transfer is too large: …', no entry",
    ],
  },
  {
    why: "G5 plug rules (the largest line takes the cent; VAT keeps its own rounding; R15's negative plug lands on line 0) and S2 conversions (a USD bill from LBP cash, the tender's rounding residual)",
    pinnedBy: EXPENSE_GL,
    tests: [
      'G5: the largest line takes the cent: 10,000 and 20,000 and 10,000 → the second',
      'G5: VAT keeps its own rounding: 100,000 + 200,000 LBP at 11% → VAT base 0.37',
      'R15: a 4 × 448 LBP bill at 89500: line bases 0.01, total 0.02, the plug −0.01 lands on line 0 (negativeField: base_debit -0.01)',
      'S2: a USD 100.00 bill paid from CASH_LBP at 89500 → CR CASH_LBP money 8950000.00 base 100.00, no FX',
      "S2: the tender's rounding residual is kept: USD 0.05 from CASH_LBP at 0.30 → CR CASH_LBP 0.02 / base 0.07; DR FX_LOSS 0.02",
    ],
  },
  {
    why: "bills: the tender rule with auto-posting off (R5) and the paying account read even with posting off (a missing key → 422; Python skipped the read); R15's engine 422 'Amounts cannot be negative (line 0: base_debit -0.01).'; the bill's one-query accounts; column limits, a paid-now cash leg too large → 422 'Bill is too large: cash {m} is above 9999999999999999.99.' (Python 500); tax_code_id '' and supplier_id '' → 422 (Python 500)",
    pinnedBy: BILLS,
    tests: [
      "R5: the same with auto-posting off → 422 'cannot settle a LBP document with USD cash; use a LBP cash account', nothing written",
      'R5: auto-posting off: a USD bill paid from CASH_LBP → 200 PAID',
      "a paying account that is not seeded → 422 'GL account CASH_PETTY not seeded', even with auto-posting off",
      "R15: a 4 × 448 LBP bill → the engine's 422 'Amounts cannot be negative (line 0: base_debit -0.01).', nothing written",
      'lines resolve in one query whatever their number',
      "a USD 9,999,999,999,999,999.99 bill paid from CASH_LBP → 422 'Bill is too large: cash 894999999999999999105.00 is above …', nothing written",
      "['a subtotal above the column'",
      "['a total above the column (VAT)'",
      "['a base_total above the column'",
      "['501 lines'",
      `['tax_code_id ""'`,
      `['supplier_id ""'`,
    ],
  },
  {
    why: "vendor payments: S1's texts (repeat, void, more than owed, more than the payment, another currency); the tender check also with auto-posting off, hand-picked and oldest first (owner decision 4, as R5); 501 allocations",
    pinnedBy: PAYMENTS,
    tests: [
      "['a repeat'",
      "['a VOID bill'",
      "['60.00 on 50.00 owed'",
      "['150.00 of allocations on a 100.00 payment'",
      "['an LBP bill under a USD payment'",
      "['hand-picked', () => ({ allocations: [pick(lbp, '895000.00')] })]",
      "['oldest first', () => ({})]",
      'auto-posting off: a USD payment from CASH_LBP → 200, the bill PAID, no entry',
      "['501 allocations'",
    ],
  },
  {
    why: "vendor payments: FX gain 27.17; the AP check's USD-as-is rule; the AP check's cent per LBP document (kept as Python; an exact tie is designed for AR and AP after launch with the accountant); payment races and the bills' lock mode",
    pinnedBy: PAYMENTS,
    tests: [
      "the FX port end to end: FX_GAIN 27.17, no FX_LOSS line, verify gl '0.00' matches",
      'verify: a USD payment from CASH_LBP leaves 20.00 unapplied → subledger −20.00, not −0.00 (Python divided by 89500)',
      "the AP check keeps Python's rounding: three open 10,000 LBP bills at 89500 → gl 0.33, subledger 0.34, matches false (parity; see the accountant list)",
      "two FIFO payments of 80.00 on Landlord's 100.00 + 50.00 at once → serial result: b1 PAID, b2 PAID, 10.00 unapplied in all",
      'a FIFO payment and a hand-picked payment on bills [A, B] whose FIFO order is B, A → both 200, no 40P01',
      'a payment holds its bills FOR NO KEY UPDATE',
    ],
  },
  {
    why: "R8 on the payment legs: 'Payment is too large: cash {m} is above 9999999999999999.99.', and a base names its leg, 'Payment is too large: {cash|KEY} base {v} is above …' (Python 500); figures at the column pass",
    pinnedBy: EXPENSE_GL,
    tests: [
      "R8: a cash leg above the column → 422 'Payment is too large: cash 19999999999999999.98 is above 9999999999999999.99.'",
      "R8: a base above the column → 422 naming the leg: 10,000,000,000 LBP at 0.000001 → 'VENDOR_AP base 10000000000000000.00'",
      'R8: figures at the column pass: 9,999,999,999,999,999.99 USD from CASH',
    ],
  },
  {
    why: 'C4: by category skips the year-close entry; an expense netted to 0 is hidden; each report is one query',
    pinnedBy: REPORTS,
    tests: [
      'after a year close dated 2025-12-31, a range holding that day still shows RENT',
      'an expense netted to 0 is hidden',
      'inactive expense accounts still report',
      'each report is one query',
    ],
  },
  {
    why: "CSV quoting and refusals (Node's row reasons); R16: text after a closing quote is kept, a blank first line is skipped (Python: 422 columns), CR-only rows read (Python 500), the line limit before the row checks; stricter than Python on cells it never read or took loosely: a row missing only an unused column, a NUL in an unused or extra column, '1.' (Python 1.00), a header with a trailing comma over rows without one, 1_000 and Arabic-Indic digits (Python 1000.00 and 12.00) → 422",
    pinnedBy: CSV,
    tests: [
      'quoted commas, doubled quotes, CRLF, LF and CR rows',
      'text after a closing quote is kept: "caf"e → cafe',
      'a blank first line is skipped and the header found',
      '5001 rows with a bad row 5001 → the line-limit 422',
      '5001 rows → 422',
      "'Bad CSV row 2: 2 cells where the header has 3'",
      "['date,amount,memo",
      "['date,amount,memo\\n2026-06-05,1\\n'",
      "invalid amount '1.'",
      "invalid amount 'Infinity'",
      "invalid amount '1e3'",
      "invalid amount '1.005'",
      "'Bad CSV row 2: 3 cells where the header has 4'",
      "invalid amount '1_000'",
      "invalid amount '\\u0661\\u0662'",
      "['date,amount\\n2026-06-05,1,\\u0000\\n'",
    ],
  },
  {
    why: 'S7 at the route: 413 past 2 MiB, the duplicate race, overlapping exports, twins kept, 250 and 250.00 as one line, a bad row stores nothing, the part limits',
    pinnedBy: STATEMENTS,
    tests: [
      'a file without a Reference column, then the same lines with an empty Reference column → the second import skips them',
      "2 MiB + 1 byte → 413 'Statement file is larger than 2 MiB.', nothing written",
      'the same file uploaded twice at once → one {imported: 5}, one {imported: 0, skipped: 5}',
      'an overlapping export (days 1-15, then 1-31) imports only the new days',
      'two identical 500.00 lines in one file → both imported; uploading it again skips both',
      'a file writing 250 and the same lines written 250.00 → the second import skips them all',
      'a different reference, description or day is a new line',
      "a bad row 3 → 422 'Bad CSV row 3: …', no line of the file stored",
      '11 text fields before the file → 413, nothing written',
    ],
  },
  {
    why: "S4 and S6 beyond the recording: the index, the side and amount check, a 0.00 line, unmatch; completing with a difference (owner decision 2); a line of a completed reconciliation; match races, complete/match and start/complete queues; GET writes nothing; lock modes; R8: 'Statement balance is too large: {field} {value} is above 9999999999999999.99 in absolute value.' (Python 500)",
    pinnedBy: RECS,
    tests: [
      'the index: setting one matched_gl_line_id on two lines → 23505 uq_bank_stmt_lines_matched_gl_line; NULLs are not counted',
      "a 250.00 deposit line against a 250.00 credit → 422 'GL line does not match: the statement line needs a debit of 250.00.'",
      'a 0.00 line (inserted directly) → 422',
      'unmatch then match line 2 → 200, cleared stays 500.00',
      "completing with −5.00 left → 422 'Cannot complete: the difference is -5.00. It must be 0.00.', still OPEN, last_reconciled_at null",
      "a line of a completed reconciliation, matched through an open one → 409 'Statement line belongs to a completed reconciliation.'",
      'match, unmatch and auto-match on a completed reconciliation → 409, nothing written',
      'suggestions leave out unmatched lines of a completed reconciliation',
      'suggestions: within ±5 days only; one GL line is never suggested twice; ordered by statement date',
      'two matches of one GL line to two lines at once → one 200, one 409',
      'the index answers when a writer skips the account lock: an uncommitted match of the GL line elsewhere → 409, not 500',
      'complete first → the match answers 409',
      'match first → complete sees its figures',
      'complete first → the new one takes none of its lines',
      'start first → the new one takes the open one',
      'GET writes nothing',
      'lock modes: with the statement line held, a match waits after its locks; its bank account and its reconciliation are held FOR NO KEY UPDATE',
      "start on an unknown account → 404 'Account not found'",
      'statement_balance -9999999999999999.99 → 422, not 500',
    ],
  },
  {
    why: 'G8 beyond the recording: offsets, refunds, reversals, a custom bank account and FX lines are left out; a sale with a cash line counts; year 0 → 422',
    pinnedBy: VAT,
    tests: [
      'an offset entry DR VAT_PAYABLE 55 / CR VAT_RECEIVABLE 55 is left out',
      'a refund received DR BANK / CR VAT_RECEIVABLE is left out',
      'reversing the VAT payment changes nothing',
      'a VAT payment from a bank account created in Task 1 (no system key) is left out',
      'a VAT payment with an FX line is left out',
      "a sale's VAT counts even though the sale has a cash line",
      'year 0 → 422',
    ],
  },
  {
    why: 'quarter edges and the cash split rounding',
    pinnedBy: VAT_CORE,
    tests: ['quarterRange(2026, 1..4) and (2024, 1) ends 2024-03-31', 'net 0.02 → 0.02 / 0.00, each rounded on its own', 'net −5.00 → REFUNDABLE, cash_split null'],
  },
  {
    why: "format=xlsx → 501 'Excel export is not available yet.' until Phase 13 (Python's file is recorded by Phase 13's vat-xlsx; Phase 13's Task 6 replaces this row and its test)",
    pinnedBy: VAT,
    tests: ['format=xlsx → 501'],
  },
  { why: 'a trailing slash → 404 on the bank router, the import route included', pinnedBy: ACCOUNTS, tests: [SLASH, 'a NUL in name → 422'] },
  { why: 'a trailing slash → 404 on the expenses router', pinnedBy: BILLS, tests: [SLASH, 'a NUL in ?vendor_name → 422'] },
  { why: 'a trailing slash → 404 on the VAT return', pinnedBy: VAT, tests: [SLASH] },
  { why: 'a NUL in a transfer body → 422', pinnedBy: TRANSFERS, tests: ['a NUL in memo → 422; a trailing slash → 404'] },
  {
    why: 'a NUL in :account_id → 422 and 101 characters → 414 (Python 404)',
    pinnedBy: STATEMENTS,
    tests: ['a NUL in :account_id → 422 at path.account_id on both routes, nothing written', 'an :account_id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH on both routes'],
  },
  {
    why: 'a NUL in :rec_id → 422 and 101 characters → 414 (Python 404)',
    pinnedBy: RECS,
    tests: [
      'a NUL in :rec_id → 422 at path.rec_id on the six routes that take it, nothing written',
      'a :rec_id over 100 characters → 414 FST_ERR_MAX_PARAM_LENGTH on the six routes that take it',
    ],
  },
];

let app: FastifyInstance;
let close: () => Promise<void>;
beforeAll(async () => {
  const t = await createTestDatabase();
  await seedReferenceUsers(t.db);
  await seedDatabase(t.db, { email: 'owner@example.com', password: 'Reference-Pass-2026' }); // chain heads and settings (auto-post off)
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

describe('phase 12 contract', () => {
  it('every planned difference names a recorded step', () => {
    const names = new Set(rec.steps.map((s) => s.name));
    expect(Object.keys(planned).filter((n) => !names.has(n))).toEqual([]);
    for (const [n, p] of Object.entries(planned)) expect(p.expect(step(n)), n).not.toEqual(step(n));
  });

  it('every NOT_IN_THE_RECORDING entry is pinned by a file that exists', () => {
    expectPinned(NOT_IN_THE_RECORDING);
  });

  it('Node matches the FastAPI recording for phase 12, apart from the planned fixes', async () => {
    const results = await replayRecording(app, rec, planned);
    expect(results.length).toBe(100);
    for (const r of results) expect.soft(r, r.diff).toMatchObject({ ok: true });
  }, 60_000);
});
