/** One CSV row as Python's csv.writer writes it (QUOTE_MINIMAL, \r\n), plus a leading ' on a cell a spreadsheet would run as a formula. */
export function csvRow(cells: (string | number)[]): string {
  const out = cells.map((c) => {
    const s = typeof c === 'number' ? String(c) : /^[=+\-@\t\r]/.test(c) ? `'${c}` : c;
    return /[,"\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  });
  return `${out.join(',')}\r\n`;
}

/** A CSV the reader cannot read; `row` counts non-blank rows from 1, as Python's DictReader numbers them. */
export class CsvError extends Error {
  constructor(
    readonly row: number,
    message: string,
  ) {
    super(message);
  }
}

const isEol = (c: string | undefined): boolean => c === '\r' || c === '\n';

/** An unquoted cell from `i`; a quote inside is literal (Python's non-strict mode). */
function readPlain(text: string, i: number): [string, number] {
  let end = i;
  while (end < text.length && text[end] !== ',' && !isEol(text[end])) end++;
  return [text.slice(i, end), end];
}

/** A quoted cell whose opening quote is at `i - 1`; `""` is a quote, and text after the closing quote is kept (Python). */
function readQuoted(text: string, i: number, row: number): [string, number] {
  let cell = '';
  for (;;) {
    const q = text.indexOf('"', i);
    if (q < 0) throw new CsvError(row, 'a quoted field is not closed');
    cell += text.slice(i, q);
    if (text[q + 1] !== '"') {
      const [rest, end] = readPlain(text, q + 1);
      return [cell + rest, end];
    }
    cell += '"';
    i = q + 2;
  }
}

/** The index after the row end at `i`: \r\n, \r or \n (or the end of the text). */
const afterEol = (text: string, i: number): number => (text.startsWith('\r\n', i) ? i + 2 : Math.min(i + 1, text.length));

/** One row from `i`, or null for an empty line; and where the next row starts. */
function readRow(text: string, i: number, row: number): [string[] | null, number] {
  if (isEol(text[i])) return [null, afterEol(text, i)];
  const cells: string[] = [];
  for (;;) {
    const [cell, end] = text[i] === '"' ? readQuoted(text, i + 1, row) : readPlain(text, i);
    cells.push(cell);
    if (text[end] !== ',') return [cells, afterEol(text, end)];
    i = end + 1;
  }
}

/**
 * Python's csv default dialect (comma, `"` with `""`, non-strict), minus DictReader's empty rows. Planned differences: a lone
 * \r ends a row (Python's StringIO reader raised), and an unclosed quote throws (Python kept the rest of the file as the cell).
 * Stops after `maxRows` rows, so a caller's row limit also bounds the memory the parse takes.
 */
export function parseCsv(text: string, maxRows = Infinity): string[][] {
  const rows: string[][] = [];
  let i = 0;
  while (i < text.length && rows.length < maxRows) {
    const [cells, next] = readRow(text, i, rows.length + 1);
    if (cells) rows.push(cells);
    i = next;
  }
  return rows;
}
