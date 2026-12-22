import type { Writable } from 'node:stream';

import ExcelJS from 'exceljs';

/** Python's app/core/xlsx.py layout: an optional title row, a bold header row, then the data rows. */
export type Cell = string | number | null;
export type Sheet = { name: string; headers: string[]; rows: Cell[][]; title?: string };

export const XLSX_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const MAX_WIDTH = 48;
const EMPTY_WIDTH = 10;
const YIELD_EVERY = 1000;

/** Python's float(Decimal): the same double. */
export function decimalCell(x: string | null): number | null {
  return x === null ? null : Number(x);
}

const isEmpty = (v: Cell): v is null | '' => v === null || v === '';

/** Per column: the longest text over title, headers and rows, plus 2, at most 48; 10 for a column with no text. */
export function columnWidths(sheet: Sheet): number[] {
  const lines: Cell[][] = [...(sheet.title === undefined ? [] : [[sheet.title]]), sheet.headers, ...sheet.rows];
  const widths: number[] = [];
  let count = 0;
  for (const line of lines) {
    count = Math.max(count, line.length);
    line.forEach((v, i) => {
      if (isEmpty(v)) return;
      widths[i] = Math.max(widths[i] ?? 0, String(v).length);
    });
  }
  return Array.from({ length: count }, (_, i) => (widths[i] ? Math.min(widths[i] + 2, MAX_WIDTH) : EMPTY_WIDTH));
}

// Excel sheet names: at most 31 characters, none of : \ / ? * [ ]
const sheetName = (name: string): string => name.replace(/[:\\/?*[\]]/gu, '-').slice(0, 31) || 'Sheet';

// Cells are written by position (never a filtered array) so a leading empty cell keeps its column.
function writeLine(ws: ExcelJS.Worksheet, values: Cell[], bold: boolean): void {
  const row = ws.addRow([]);
  values.forEach((v, i) => {
    if (isEmpty(v)) return;
    const cell = row.getCell(i + 1);
    cell.value = v;
    if (bold) cell.font = { bold: true };
  });
  row.commit();
}

/** Streams the sheets as an .xlsx into `out`; the caller reads `out` while this runs. */
export async function writeXlsx(sheets: Sheet[], out: Writable): Promise<void> {
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: true, useSharedStrings: false });
  for (const sheet of sheets) {
    const ws = workbook.addWorksheet(sheetName(sheet.name));
    ws.columns = columnWidths(sheet).map((width) => ({ width }));
    if (sheet.title !== undefined) writeLine(ws, [sheet.title], true);
    writeLine(ws, sheet.headers, true);
    for (const [n, row] of sheet.rows.entries()) {
      writeLine(ws, row, false);
      // Let the zip output drain: the writer buffers committed rows synchronously.
      if ((n + 1) % YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    await ws.commit();
  }
  await workbook.commit();
}
