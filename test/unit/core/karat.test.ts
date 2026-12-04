import { describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import { KARATS, KARAT_LABEL, parseKarat } from '../../../src/core/karat.js';

describe('karat', () => {
  it("parseKarat('K21') → 'K21'", () => {
    expect(parseKarat('K21')).toBe('K21');
  });
  it.each(['k21', 'K99'])("parseKarat(%j) → 422 with the exact text", (raw) => {
    expect.assertions(2);
    try {
      parseKarat(raw);
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect(e).toMatchObject({ status: 422, detail: `Invalid karat '${raw}'` });
    }
  });
  it('KARAT_LABEL covers every karat', () => {
    expect(KARATS).toEqual(['K18', 'K21', 'K22', 'K24']);
    expect(KARATS.map((k) => KARAT_LABEL[k])).toEqual(['18K', '21K', '22K', '24K']);
  });
});
