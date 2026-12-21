import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { systemAccountIds } from './gl.js';
import { TENDER_KEYS } from './gl-fx.js';
import { total } from './gl-lines.js';
import { Dec, fixedHalfEven } from './money.js';

export type VatReturnOut = {
  year: number;
  quarter: number;
  from: string;
  until: string;
  output_vat: string;
  input_vat: string;
  net_payable: string;
  direction: 'PAYABLE' | 'REFUNDABLE' | 'NIL';
  transactions: { entry_no: string; date: string; source_type: string; kind: 'output' | 'input'; vat: string }[];
  cash_split: { cash_75: string; transfer_25: string; bdl_account: '700361115'; note: string } | null;
};

type Transaction = VatReturnOut['transactions'][number];
type VatLine = { entry_no: string; entry_date: string; source_type: string; account_id: string; base_debit: string; base_credit: string };

const STARTS = ['01-01', '04-01', '07-01', '10-01'];
// a quarter never ends in February, so a leap year moves no end date
const ENDS = ['03-31', '06-30', '09-30', '12-31'];
const NOTE = 'Crisis-era 75/25 cash split — verify current MoF instructions; not enforced in GL.';
// G8, open point 2 (a): an entry made only of these accounts settles VAT (a payment, an offset, a refund) rather than charging it
const SETTLEMENT = sql`SELECT id FROM gl_accounts WHERE system_key IN ${['VAT_PAYABLE', 'VAT_RECEIVABLE', 'FX_GAIN', 'FX_LOSS', ...TENDER_KEYS]}
  UNION ALL SELECT gl_account_id FROM bank_accounts`;

const q2 = (x: Dec | string): string => fixedHalfEven(x, 2);

/** The quarter's calendar days (G9: no Beirut conversion); Python's date isoformat pads the year to 4 digits. */
export function quarterRange(year: number, quarter: 1 | 2 | 3 | 4): { from: string; until: string } {
  if (![1, 2, 3, 4].includes(quarter)) throw new RangeError(`quarter must be 1–4, not ${quarter}`);
  const y = String(year).padStart(4, '0');
  return { from: `${y}-${STARTS[quarter - 1]}`, until: `${y}-${ENDS[quarter - 1]}` };
}

/** Net = output − input; a payable net gets the crisis-era 75/25 split, each part rounded on its own (Python's quantize). */
export function vatNet(output: string, input: string): Pick<VatReturnOut, 'net_payable' | 'direction' | 'cash_split'> {
  const net = new Dec(output).minus(input);
  const direction = net.gt(0) ? 'PAYABLE' : net.lt(0) ? 'REFUNDABLE' : 'NIL';
  const cash_split = net.gt(0) ? { cash_75: q2(net.times('0.75')), transfer_25: q2(net.times('0.25')), bdl_account: '700361115' as const, note: NOTE } : null;
  return { net_payable: q2(net), direction, cash_split };
}

function transaction(l: VatLine, outputId: string): Transaction {
  const output = l.account_id === outputId;
  const vat = output ? new Dec(l.base_credit).minus(l.base_debit) : new Dec(l.base_debit).minus(l.base_credit);
  return { entry_no: l.entry_no, date: l.entry_date, source_type: l.source_type, kind: output ? 'output' : 'input', vat: q2(vat) };
}

/** The quarterly VAT return (G8 applied); 422 when a VAT account is not seeded. Callers run it in one snapshot. */
export async function vatReturn(q: DbOrTx, year: number, quarter: number): Promise<VatReturnOut> {
  const { from, until } = quarterRange(year, quarter as 1 | 2 | 3 | 4);
  const ids = await systemAccountIds(q, ['VAT_PAYABLE', 'VAT_RECEIVABLE']);
  // [SCALE] 7: one query; a line counts when its entry has a line outside the settlement set (NOT EXISTS, never NOT IN: R9)
  const { rows } = await q.execute<VatLine>(sql`SELECT e.entry_no, e.entry_date, e.source_type, l.account_id, l.base_debit, l.base_credit
    FROM gl_journal_lines l
    JOIN gl_journal_entries e ON e.id = l.entry_id
    WHERE l.account_id IN (${ids.VAT_PAYABLE}, ${ids.VAT_RECEIVABLE}) AND e.entry_date BETWEEN ${from} AND ${until}
      AND EXISTS (SELECT 1 FROM gl_journal_lines o WHERE o.entry_id = l.entry_id
        AND NOT EXISTS (SELECT 1 FROM (${SETTLEMENT}) s WHERE s.id = o.account_id))
    ORDER BY e.entry_date, e.entry_no COLLATE "C", l.line_no`);
  const transactions = rows.map((l) => transaction(l, ids.VAT_PAYABLE));
  const sum = (kind: Transaction['kind']) => q2(total(transactions.filter((t) => t.kind === kind).map((t) => t.vat)));
  const output_vat = sum('output');
  const input_vat = sum('input');
  const { net_payable, direction, cash_split } = vatNet(output_vat, input_vat);
  return { year, quarter, from, until, output_vat, input_vat, net_payable, direction, transactions, cash_split };
}
