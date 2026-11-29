import { expect, test } from 'vitest';
import { newId } from '../../../src/core/ids.js';

test('newId is 32 lowercase hex and unique', () => {
  const ids = Array.from({ length: 1000 }, newId);
  expect(ids.every((i) => /^[0-9a-f]{32}$/.test(i))).toBe(true);
  expect(new Set(ids).size).toBe(1000);
});
