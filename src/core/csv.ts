/** One CSV row as Python's csv.writer writes it (QUOTE_MINIMAL, \r\n), plus a leading ' on a cell a spreadsheet would run as a formula. */
export function csvRow(cells: (string | number)[]): string {
  const out = cells.map((c) => {
    const s = typeof c === 'number' ? String(c) : /^[=+\-@]/.test(c) ? `'${c}` : c;
    return /[,"\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  });
  return `${out.join(',')}\r\n`;
}
