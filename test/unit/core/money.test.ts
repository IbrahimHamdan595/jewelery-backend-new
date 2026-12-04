import { Decimal } from 'decimal.js';
import { expect, test } from 'vitest';
import { Dec, fixedHalfEven, money, roundHalfEven, roundHalfUp, toScale } from '../../../src/core/money.js';

test('half-up vs half-even', () => {
  expect(roundHalfUp('2.345', 2).toFixed(2)).toBe('2.35');
  expect(roundHalfEven('2.345', 2).toFixed(2)).toBe('2.34');
  expect(roundHalfEven('12.385', 2).toFixed(2)).toBe('12.38');
  const p = new Dec('75.42').mul('0.750');
  expect(roundHalfEven(p, 2).toFixed(2)).toBe('56.56');
  expect(roundHalfUp(p, 2).toFixed(2)).toBe('56.57');
});

test('negative halves', () => {
  expect(roundHalfUp('-2.345', 2).toFixed(2)).toBe('-2.35');
  expect(roundHalfEven('-2.345', 2).toFixed(2)).toBe('-2.34');
});

test('28 significant digits', () => {
  expect(Dec(1).div(3).toString().split('.')[1]).toHaveLength(28);
});

test('toScale keeps trailing zeros and refuses extra digits', () => {
  expect(toScale('10', 3)).toBe('10.000');
  expect(() => toScale('1.2345', 3)).toThrow(RangeError);
});

test('money never prints -0.00', () => {
  expect(money('-0.001')).toBe('0.00');
  expect(money('1235.505')).toBe('1235.51');
});

test('money("-0") is 0.00', () => {
  expect(money('-0')).toBe('0.00');
});

test('toScale pads and keeps exact scales', () => {
  expect(toScale('1.50', 1)).toBe('1.5');
  expect(toScale('1.250', 3)).toBe('1.250');
});

test('Dec is isolated: the global Decimal keeps precision 20 and Dec keeps 28', () => {
  expect(Decimal.precision).toBe(20);
  expect(Dec.precision).toBe(28);
  const third = new Dec(1).div(3);
  expect(third.precision(true)).toBe(28);
  expect(new Decimal(1).div(3).precision(true)).toBe(20);
});

test('errors say what was refused', () => {
  expect(() => toScale('1.2345', 3)).toThrow('1.2345 has more than 3 decimal places');
  expect(() => money('NaN')).toThrow('not a finite decimal: NaN');
});

test('NaN and Infinity are rejected everywhere', () => {
  for (const bad of ['NaN', 'Infinity', '-Infinity']) {
    expect(() => toScale(bad, 2)).toThrow(RangeError);
    expect(() => money(bad)).toThrow(RangeError);
    expect(() => roundHalfUp(bad, 2)).toThrow(RangeError);
    expect(() => roundHalfEven(bad, 2)).toThrow(RangeError);
  }
});

test('a JS number is a compile error', () => {
  const misuse = () => {
    // @ts-expect-error numbers lose digits before they reach decimal code
    money(1.1);
    // @ts-expect-error same rule for every helper
    toScale(1, 2);
    // @ts-expect-error same rule for every helper
    roundHalfUp(1, 2);
    // @ts-expect-error same rule for every helper
    roundHalfEven(1, 2);
  };
  expect(misuse).toBeTypeOf('function');
});

test('an intermediate division ties to even at the 28th digit, like Python', () => {
  // exact quotient 1.0000000000000000000000000005 has 29 significant digits: half-even gives 1, half-up would not
  expect(new Dec('2.000000000000000000000000001').div(2).toString()).toBe('1');
  expect(new Dec('3.000000000000000000000000001').div(2).toString()).toBe('1.5');
  expect(new Dec('2.000000000000000000000000003').div(2).toString()).toBe('1.000000000000000000000000002');
});

test.each([
  ['2.345', 2, '2.34'],
  ['2.355', 2, '2.36'],
  ['-0.001', 2, '0.00'],
  ['10', 3, '10.000'],
  ['-1.0005', 3, '-1.000'],
])('fixedHalfEven(%s, %i) is %s', (x, scale, want) => {
  expect(fixedHalfEven(x, scale)).toBe(want);
});
