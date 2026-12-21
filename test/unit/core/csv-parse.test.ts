import { describe, expect, it } from 'vitest';
import { readStatementCsv } from '../../../src/core/bank-statements.js';
import { CsvError, parseCsv } from '../../../src/core/csv.js';

// Every expected parse below is Python 3.12's csv.reader output for the same text (empty rows dropped, as DictReader does);
// the oracle script and its output are in the task 6 report. Planned differences are named where they apply.

const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected a throw');
};
const csv = (text: string) => Buffer.from(text, 'utf8');
const refusal = (text: string) => thrown(() => readStatementCsv(csv(text)));

describe('parseCsv', () => {
  it('quoted commas, doubled quotes, CRLF, LF and CR rows', () => {
    // Python's csv module gives the same rows with newline=''; the route's StringIO answered 500 on the bare CR (R16, planned)
    expect(parseCsv('a,b\r\n"x,y","he said ""hi"""\n1,2\r3,4\r\n')).toEqual([['a', 'b'], ['x,y', 'he said "hi"'], ['1', '2'], ['3', '4']]);
  });

  it('a quote inside an unquoted field is literal', () => {
    expect(parseCsv('a,b\nab"c,d\n')).toEqual([['a', 'b'], ['ab"c', 'd']]);
    expect(parseCsv(' "x,y",2\n')).toEqual([[' "x', 'y"', '2']]);
  });

  it('text after a closing quote is kept: "caf"e → cafe', () => {
    expect(parseCsv('"caf"e,2\n')).toEqual([['cafe', '2']]);
    expect(parseCsv('"a"b"c\n')).toEqual([['ab"c']]);
  });

  it('an unclosed quote throws with its row', () => {
    // Python's non-strict reader kept the rest of the file as the cell; strict=True raises "unexpected end of data" (planned)
    const e = thrown(() => parseCsv('a,b\n1,2\n\n"abc,d\n'));
    expect(e).toBeInstanceOf(CsvError);
    expect(e).toMatchObject({ row: 3, message: 'a quoted field is not closed' });
    expect(thrown(() => parseCsv('"a""'))).toMatchObject({ row: 1 });
  });

  it('blank lines are skipped and not counted', () => {
    expect(parseCsv('a,b\n\n1,2\r\n\r\n\n3,4\n')).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
    expect(parseCsv('a,b\r\r\n1,2\n')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('\n\r\n\r')).toEqual([]);
  });

  it('stops after maxRows rows: the rest is not read, so a later unclosed quote does not throw', () => {
    expect(parseCsv('a\n\nb\nc\nd\n', 2)).toEqual([['a'], ['b']]);
    expect(parseCsv('a\nb\n"oops', 2)).toEqual([['a'], ['b']]);
  });

  it.each([
    ['quoted LF', '"x\ny",2\n', [['x\ny', '2']]],
    ['quoted CRLF', '"x\r\ny",2\n', [['x\r\ny', '2']]],
    ['quoted CR', '"x\ry",2\n', [['x\ry', '2']]],
    ['an empty quoted cell is a row', '""\n1\n', [[''], ['1']]],
    ['a trailing comma', '1,2,\n', [['1', '2', '']]],
    ['only a comma', ',\n', [['', '']]],
    ['no final newline', 'a,b\n1,2', [['a', 'b'], ['1', '2']]],
    ['a doubled quote at the end of a quoted cell', '"a""",2\n', [['a"', '2']]],
    ['a NUL is kept (refused later)', '1\u00002,3\n', [['1\u00002', '3']]],
  ])("matches Python's csv: %s", (_, text, rows) => {
    expect(parseCsv(text)).toEqual(rows);
  });
});

describe('readStatementCsv', () => {
  it("a BOM is dropped and 'Date ', ' AMOUNT' are found", () => {
    expect(readStatementCsv(csv('\uFEFFDate , AMOUNT\n2026-06-05,250\n'))).toEqual({
      rows: [{ stmtDate: '2026-06-05', description: '', amount: '250.00', reference: null }],
      zero: 0,
    });
  });

  it("description and reference are trimmed; a reference column's empty cell is '', no column is null", () => {
    expect(readStatementCsv(csv('Date,Description,Amount,Reference\n2026-06-05, deposit ,250.00, X1 \n2026-06-06,,1,\n')).rows).toEqual([
      { stmtDate: '2026-06-05', description: 'deposit', amount: '250.00', reference: 'X1' },
      { stmtDate: '2026-06-06', description: '', amount: '1.00', reference: '' },
    ]);
    expect(readStatementCsv(csv('date,amount\n2026-06-05,1,extra,cells\n')).rows).toEqual([{ stmtDate: '2026-06-05', description: '', amount: '1.00', reference: null }]);
  });

  it("Python's whitespace is trimmed (\\x1c, \\x85), U+FEFF inside a cell is not", () => {
    expect(readStatementCsv(csv('date,amount,description\n\x1c2026-06-05\x85,\u00a01\u3000,\uFEFFx\n')).rows).toEqual([
      { stmtDate: '2026-06-05', description: '\uFEFFx', amount: '1.00', reference: null },
    ]);
  });

  it("amounts are stored as 2-place text: '+250' → '250.00', '.5' → '0.50'", () => {
    expect(readStatementCsv(csv('date,amount\n2026-06-05,+250\n2026-06-05,.5\n2026-06-05,-.5\n2026-06-05,250.0\n')).rows.map((r) => r.amount)).toEqual([
      '250.00',
      '0.50',
      '-0.50',
      '250.00',
    ]);
  });

  it('0.00 rows are counted in zero, not returned', () => {
    const read = readStatementCsv(csv('date,amount\n2026-06-05,0.00\n2026-06-05,-0\n2026-06-05,.00\n2026-06-05,1\n2026-06-05,+0\n'));
    expect(read).toEqual({ rows: [{ stmtDate: '2026-06-05', description: '', amount: '1.00', reference: null }], zero: 4 });
  });

  it('a blank first line is skipped and the header found', () => {
    // planned (R16): Python's DictReader took the blank line as an empty header and answered 422 "columns"
    expect(readStatementCsv(csv('\r\n\ndate,amount\n2026-06-05,1\n')).rows).toHaveLength(1);
  });

  it('blank lines are not counted in the row number', () => {
    // Python: "Bad CSV row 3: Invalid isoformat string: 'bad'"
    expect(refusal('date,amount\n\n2026-06-05,1\n\nbad,1\n')).toMatchObject({ status: 422, detail: "Bad CSV row 3: invalid date 'bad'" });
  });

  it.each([
    ['date,value\n2026-06-05,1\n', "CSV must have 'date' and 'amount' columns"],
    ['amount\n1\n', "CSV must have 'date' and 'amount' columns"],
    ['', "CSV must have 'date' and 'amount' columns"],
    ['date,amount,description\n2026-06-05,1\n', 'Bad CSV row 2: 2 cells where the header has 3'],
    ['date,amount,memo\n2026-06-05,1\n', 'Bad CSV row 2: 2 cells where the header has 3'],
    ['date,amount\n2026-13-01,1\n', "Bad CSV row 2: invalid date '2026-13-01'"],
    ['date,amount\n2026-02-30,1\n', "Bad CSV row 2: invalid date '2026-02-30'"],
    ['date,amount\n20260605,1\n', "Bad CSV row 2: invalid date '20260605'"],
    ['date,amount\n,1\n', "Bad CSV row 2: invalid date ''"],
    [`date,amount\n${'9'.repeat(50)},1\n`, `Bad CSV row 2: invalid date '${'9'.repeat(40)}'`],
    ['date,amount\n2026-06-05,NaN\n', "Bad CSV row 2: invalid amount 'NaN'"],
    ['date,amount\n2026-06-05,Infinity\n', "Bad CSV row 2: invalid amount 'Infinity'"],
    ['date,amount\n2026-06-05,1e3\n', "Bad CSV row 2: invalid amount '1e3'"],
    ['date,amount\n2026-06-05,1.005\n', "Bad CSV row 2: invalid amount '1.005'"],
    ['date,amount\n2026-06-05,10000000000000000.00\n', "Bad CSV row 2: invalid amount '10000000000000000.00'"],
    ['date,amount\n2026-06-05,-10000000000000000\n', "Bad CSV row 2: invalid amount '-10000000000000000'"],
    ['date,amount\n2026-06-05,"1,000"\n', "Bad CSV row 2: invalid amount '1,000'"],
    ['date,amount\n2026-06-05,1.\n', "Bad CSV row 2: invalid amount '1.'"],
    ['date,amount\n2026-06-05,\n', "Bad CSV row 2: invalid amount ''"],
    ['date,amount,description\n2026-06-05,1,a\u0000b\n', 'Bad CSV row 2: text must not contain NUL characters'],
    ['date,amount,memo\n2026-06-05,1,\u0000\n', 'Bad CSV row 2: text must not contain NUL characters'],
    ['date,amount,description\n2026-06-05,1,a\n2026-06-05,2,"oops\n', 'Bad CSV row 3: a quoted field is not closed'],
    // planned, stricter than Python, which stored each: the row as read, 1000.00, 12.00, and the row with its extra cell ignored
    ['Date,Description,Amount,\n2026-06-05,x,1\n', 'Bad CSV row 2: 3 cells where the header has 4'],
    ['date,amount\n2026-06-05,1_000\n', "Bad CSV row 2: invalid amount '1_000'"],
    ['date,amount\n2026-06-05,\u0661\u0662\n', "Bad CSV row 2: invalid amount '\u0661\u0662'"],
    ['date,amount\n2026-06-05,1,\u0000\n', 'Bad CSV row 2: text must not contain NUL characters'],
  ])('%j → 422 %s', (text, detail) => {
    expect(refusal(text)).toMatchObject({ status: 422, detail });
  });

  it('a 40-character cut counts characters, not UTF-16 units', () => {
    expect(refusal(`date,amount\n${'😀'.repeat(41)},1\n`)).toMatchObject({ detail: `Bad CSV row 2: invalid date '${'😀'.repeat(40)}'` });
  });

  it('9999999999999999.99 fits the column', () => {
    expect(readStatementCsv(csv('date,amount\n2026-06-05,-9999999999999999.99\n')).rows[0]?.amount).toBe('-9999999999999999.99');
  });

  it("Latin-1 bytes → 'The statement file must be UTF-8 text.'", () => {
    const e = thrown(() => readStatementCsv(Buffer.from('date,amount,description\n2026-06-05,1,caf\u00e9\n', 'latin1')));
    expect(e).toMatchObject({ status: 422, detail: 'The statement file must be UTF-8 text.' });
  });

  const lines = (n: number, last = '2026-06-05,1') => `date,amount\n${'2026-06-05,1\n'.repeat(n - 1)}${last}\n`;

  it('5001 rows → 422', () => {
    // 5000 is the last size read
    expect(readStatementCsv(csv(lines(5000))).rows).toHaveLength(5000);
    expect(refusal(lines(5001))).toMatchObject({ status: 422, detail: 'A statement file can hold at most 5000 lines.' });
  });

  it('5001 rows with a bad row 5001 → the line-limit 422', () => {
    expect(refusal(lines(5001, 'bad,1'))).toMatchObject({ status: 422, detail: 'A statement file can hold at most 5000 lines.' });
    expect(refusal(lines(5000, 'bad,1'))).toMatchObject({ status: 422, detail: "Bad CSV row 5001: invalid date 'bad'" });
  });

  it('a file past the limit is not parsed to its end: an unclosed quote on row 5003 → the line-limit 422', () => {
    // a 2 MiB file of one-character rows would otherwise build a million rows before the check
    expect(refusal(`${lines(5001)}2026-06-05,1\n"oops`)).toMatchObject({ status: 422, detail: 'A statement file can hold at most 5000 lines.' });
  });
});
