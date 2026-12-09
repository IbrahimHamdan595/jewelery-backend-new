import { describe, expect, it } from 'vitest';
import { epochMicros, isoformat, pydanticJson, pydanticJsonOrNull } from '../../../src/core/datetime-out.js';
import { dateTexts, ZONED } from '../../helpers/date-texts.js';

describe('timestamptz text out, as FastAPI writes it', () => {
  it.each([
    ['2026-12-01 10:00:00.123+00', '2026-12-01T10:00:00.123000'],
    ['2026-12-01 12:00:00.123+02', '2026-12-01T10:00:00.123000'],
    ['2026-12-01 15:45:00+05:45', '2026-12-01T10:00:00'],
    ['2026-12-01 10:00:00.000001-03:30', '2026-12-01T13:30:00.000001'],
    ['2026-12-01T10:00:00.5Z', '2026-12-01T10:00:00.500000'],
    ['2026-12-01 10:00:00.000+00', '2026-12-01T10:00:00'],
    ['2027-01-01 01:00:00+02', '2026-12-31T23:00:00'],
    ['2026-12-01 10:00:00.123456+0530', '2026-12-01T04:30:00.123456'],
  ])('%s → %s', (pg, utc) => {
    expect(isoformat(pg)).toBe(`${utc}+00:00`);
    expect(pydanticJson(pg)).toBe(`${utc}Z`);
  });

  it.each(['x2026-12-01 10:00:00+00', '2026-12-01 10:00:00+00x', '2026-12-01 10:00:00+00 '])('refuses a stray character around %j', (text) => {
    expect(() => isoformat(text)).toThrow(RangeError);
  });

  it('says which text it could not read', () => {
    expect(() => isoformat('yesterday')).toThrow('not a timestamptz: yesterday');
  });

  it('always tells Date the zone, so the server zone never shifts a stamp', () => {
    const texts = dateTexts(() => ['2026-12-01T10:00:00.5Z', '2026-12-01 12:00:00+02'].map((t) => isoformat(t)));
    expect(texts).toHaveLength(2);
    for (const t of texts) expect(t).toMatch(ZONED);
  });

  it.each(['yesterday', '2026-12-01', '2026-12-01 10:00:00.1234567+00', ''])('refuses %j', (text) => {
    expect(() => isoformat(text)).toThrow(RangeError);
    expect(() => pydanticJson(text)).toThrow(RangeError);
  });
});

describe('epochMicros years 1-99', () => {
  it("epochMicros('0099-06-01 00:00:00+00') is the true year-99 instant; 2026 unchanged", () => {
    expect(epochMicros('0099-06-01 00:00:00+00')).toBe(Date.parse('0099-06-01T00:00:00Z') * 1000);
    expect(epochMicros('0001-01-01 00:00:00+00')).toBe(Date.parse('0001-01-01T00:00:00Z') * 1000);
    expect(epochMicros('2026-12-01 10:00:00.5+00')).toBe(Date.UTC(2026, 11, 1, 10) * 1000 + 500000);
  });
});

describe('epochMicros', () => {
  it('reads Postgres text and ISO forms alike', () => {
    const forms = ['2026-12-01 12:00:00.123456+02', '2026-12-01T10:00:00.123456Z', '2026-12-01T10:00:00.123456+00:00'];
    const [a, b, c] = forms.map(epochMicros);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toBe(Date.UTC(2026, 11, 1, 10) * 1000 + 123456);
  });
  it('applies a negative and a half-hour offset, and pads a short fraction', () => {
    expect(epochMicros('2026-12-01 06:30:00.5-03:30')).toBe(Date.UTC(2026, 11, 1, 10) * 1000 + 500000);
    expect(epochMicros('2026-12-01 15:45:00+05:45')).toBe(Date.UTC(2026, 11, 1, 10) * 1000);
  });
  it('says which text it could not read', () => {
    expect(() => epochMicros('nonsense')).toThrow('not a timestamptz: nonsense');
  });
  it.each(['2026-12-01 10:00:00', '2026-12-01T10:00:00.1234567Z', 'nonsense'])('refuses %j (no zone, 7 digits, not a timestamp)', (text) => {
    expect(() => epochMicros(text)).toThrow(RangeError);
  });
});

describe('pydanticJsonOrNull', () => {
  it('null stays null; a stamp is pydanticJson', () => {
    expect(pydanticJsonOrNull(null)).toBeNull();
    expect(pydanticJsonOrNull('2026-12-01 12:00:00+00')).toBe(pydanticJson('2026-12-01 12:00:00+00'));
  });
});
