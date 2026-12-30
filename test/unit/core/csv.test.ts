import { describe, expect, it } from 'vitest';
import { csvRow } from '../../../src/core/csv.js';

describe('csvRow', () => {
  it("writes Python's bytes for cells the guard leaves alone", () => {
    expect(csvRow(['Ali, "Jr"', 'a\nb', ' sp ', '', 'x\ry', 5])).toBe('"Ali, ""Jr""","a\nb", sp ,,"x\ry",5\r\n');
  });

  it('plain cells and numbers are unquoted, the row ends \\r\\n', () => {
    expect(csvRow(['ORD-1', 3, '12.50'])).toBe('ORD-1,3,12.50\r\n');
  });

  it.each([
    ['=1+1', "'=1+1"],
    ['+1', "'+1"],
    ['-1', "'-1"],
    ['@x', "'@x"],
    ["'=1", "'=1"],
    ['a=1', 'a=1'],
    ['=A1,B1', `"'=A1,B1"`],
    ['\t=1', "'\t=1"], // OWASP: a leading TAB or CR also starts a formula in some spreadsheets
    ['\r=1', `"'\r=1"`],
  ])('formula guard: %s -> %s', (cell, out) => {
    expect(csvRow([cell])).toBe(`${out}\r\n`);
  });
});
