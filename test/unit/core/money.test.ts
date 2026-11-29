import { expect, test } from 'vitest';
import { Dec, money, roundHalfEven, roundHalfUp, toScale } from '../../../src/core/money.js';

test('half-up vs half-even', () => {
  expect(roundHalfUp('2.345', 2).toFixed(2)).toBe('2.35');
  expect(roundHalfEven('2.345', 2).toFixed(2)).toBe('2.34');
  expect(roundHalfEven('12.385', 2).toFixed(2)).toBe('12.38');
  const p = Dec('75.42').mul('0.750');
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
