import { PassThrough } from 'node:stream';

import ExcelJS from 'exceljs';
import { describe, expect, it, vi } from 'vitest';

import { columnWidths, type Cell, decimalCell, writeXlsx, type Sheet } from '../../../src/core/xlsx.js';
import { readXlsx } from '../../../tools/record/contract-types.js';

async function collect(pass: PassThrough): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of pass) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function roundTrip(sheets: Sheet[]) {
  const pass = new PassThrough();
  const [, bytes] = await Promise.all([writeXlsx(sheets, pass), collect(pass)]);
  return readXlsx(bytes);
}

describe('writeXlsx', () => {
  it('title in row 1, bold headers in row 2, data from row 3; 1000.00 reads back as the number 1000', async () => {
    const out = await roundTrip([{ name: 'Report', title: 'My Title', headers: ['Name', 'Amount'], rows: [['a', decimalCell('1000.00')]] }]);
    expect(out.sheets[0]).toEqual({ name: 'Report', rows: [['My Title', null], ['Name', 'Amount'], ['a', 1000]], bold: [1, 2] });
  });

  it("text stays text, null and '' read back empty, the sheets keep their order and names", async () => {
    const out = await roundTrip([
      { name: 'Second', headers: ['x', 'y', 'z'], rows: [['t', null, ''], [null, 'u', 5]] },
      { name: 'A/B', headers: ['h'], rows: [] },
    ]);
    expect(out.sheets.map((s) => s.name)).toEqual(['Second', 'A-B']);
    expect(out.sheets[0]?.rows).toEqual([['x', 'y', 'z'], ['t', null, null], [null, 'u', 5]]);
    expect(out.sheets[0]?.bold).toEqual([1]);
  });

  it("Arabic text ('الذهب عيار ٢١') reads back unchanged", async () => {
    const out = await roundTrip([{ name: 'ع', headers: ['الذهب عيار ٢١'], rows: [['الذهب عيار ٢١']] }]);
    expect(out.sheets[0]?.rows).toEqual([['الذهب عيار ٢١'], ['الذهب عيار ٢١']]);
  });

  it('50,000 rows stream and all arrive', async () => {
    const rows = Array.from({ length: 50_000 }, (_, i): (string | number)[] => [i, `row ${i}`]);
    const pass = new PassThrough();
    const [, bytes] = await Promise.all([writeXlsx([{ name: 'Big', headers: ['n', 't'], rows }], pass), collect(pass)]);
    console.log(`heapUsed after 50,000 rows: ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`);
    const sheet = (await readXlsx(bytes)).sheets[0];
    expect(sheet?.rows).toHaveLength(50_001);
    expect(sheet?.rows.at(-1)).toEqual([49_999, 'row 49999']);
  }, 60_000);

  it('a leading empty cell keeps its column', async () => {
    const out = await roundTrip([{ name: 'T', headers: ['a', 'b'], rows: [[null, 'Total']] }]);
    expect(out.sheets[0]?.rows[1]).toEqual([null, 'Total']);
  });

  it('a cell \'=HYPERLINK("http://x","y")\' reads back as that string, never a formula', async () => {
    const f = '=HYPERLINK("http://x","y")';
    const out = await roundTrip([{ name: 'F', headers: ['h'], rows: [[f]] }]);
    expect(out.sheets[0]?.rows[1]).toEqual([f]);
  });

  it('a memo with \\u0001 gives a file that loads; the character is dropped', async () => {
    const out = await roundTrip([{ name: 'C', headers: ['h'], rows: [['a\u0001b']] }]);
    expect(out.sheets[0]?.rows[1]).toEqual(['ab']);
  });
});

describe('what the file holds beyond the cell values', () => {
  async function write(sheets: Sheet[]): Promise<Buffer> {
    const pass = new PassThrough();
    const [, bytes] = await Promise.all([writeXlsx(sheets, pass), collect(pass)]);
    return bytes;
  }

  it("an '' cell is not written (an empty header cell carries no bold style); the columns carry columnWidths", async () => {
    const sheet: Sheet = { name: 'W', title: 'Title', headers: ['Name', '', 'Amount'], rows: [['abcdef', '', 1000]] };
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await write([sheet])) as unknown as Parameters<typeof wb.xlsx.load>[0]);
    const ws = wb.worksheets[0]!;
    expect([ws.getCell('B2').type, ws.getCell('B3').type]).toEqual([ExcelJS.ValueType.Null, ExcelJS.ValueType.Null]);
    // a written '' would carry the header row's bold style
    expect(ws.getCell('B2').font?.bold).toBeUndefined();
    expect([1, 2, 3].map((c) => ws.getColumn(c).width)).toEqual(columnWidths(sheet));
  });

  it('strings are written inline: the zip holds no shared-strings part', async () => {
    const bytes = await write([{ name: 'S', headers: ['h'], rows: [['a'], ['a']] }]);
    expect(bytes.includes('xl/sharedStrings.xml')).toBe(false);
  });

  it('rows are committed as written, and the writer yields to the event loop after every 1000th row only', async () => {
    let ws: ExcelJS.Worksheet | undefined;
    const add = ExcelJS.stream.xlsx.WorkbookWriter.prototype.addWorksheet;
    const spy = vi.spyOn(ExcelJS.stream.xlsx.WorkbookWriter.prototype, 'addWorksheet').mockImplementation(function (this: ExcelJS.stream.xlsx.WorkbookWriter, ...args) {
      ws = add.apply(this, args);
      return ws;
    });
    // columnWidths reads every row once before the first is written: count the second pass only
    let calls = 0;
    const written = () => Math.max(calls - 2500, 0);
    const counted = (i: number): Cell[] => Object.assign([i], { forEach: (f: (v: Cell, i: number) => void) => { calls++; f(i, 0); } });
    const rows = Array.from({ length: 2500 }, (_, i) => counted(i));
    const seen: [number, boolean][] = [];
    let done = false;
    const tick = () => {
      // after the last row the sheet itself is committed and lastRow is gone
      if (written() > 0 && written() < 2500) seen.push([written(), ws?.lastRow === undefined]);
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    const pass = new PassThrough();
    await Promise.all([writeXlsx([{ name: 'Y', headers: ['n'], rows }], pass).finally(() => (done = true)), collect(pass)]);
    spy.mockRestore();
    expect([...new Set(seen.map(([n]) => n))]).toEqual([1000, 2000]);
    expect(seen.every(([, committed]) => committed)).toBe(true);
  });
});

describe('columnWidths', () => {
  it("min(longest + 2, 48); a 60-character title caps column A at 48; a column of 'Amount' and 1000 is 8", () => {
    const sheet: Sheet = { name: 's', title: 'x'.repeat(60), headers: ['Name', 'Amount', ''], rows: [['ab', 1000, null]] };
    expect(columnWidths(sheet)).toEqual([48, 8, 10]);
  });

  it('200,000 rows do not overflow the call stack', () => {
    const rows = Array.from({ length: 200_000 }, (): Cell[] => ['a', 1]);
    expect(columnWidths({ name: 's', headers: ['h', 'h'], rows })).toEqual([3, 3]);
  });
});

describe('sheet names', () => {
  it("cut at 31 characters; an empty name becomes 'Sheet'", async () => {
    const out = await roundTrip([
      { name: 'n'.repeat(40), headers: ['h'], rows: [] },
      { name: '', headers: ['h'], rows: [] },
    ]);
    expect(out.sheets.map((s) => s.name)).toEqual(['n'.repeat(31), 'Sheet']);
  });
});

describe('decimalCell', () => {
  it("'1234.56' → 1234.56, '-0.10' → -0.1, null → null", () => {
    expect(decimalCell('1234.56')).toBe(1234.56);
    expect(decimalCell('-0.10')).toBe(-0.1);
    expect(decimalCell(null)).toBeNull();
  });
});
