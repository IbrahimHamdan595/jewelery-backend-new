import { describe, expect, it } from 'vitest';
import { phoneKey } from '../../../src/core/customers.js';

describe('phoneKey', () => {
  it.each([
    ['+961 3 123 999', '03123999'],
    ['00961 3 123 999', '03123999'],
    ['03 123 999', '03123999'],
    ['+961 71 555 001', '71555001'],
    ['00961 71 555 001', '71555001'],
    ['71 555 001', '71555001'],
    ['+961 03 222 002', '03222002'], // the 0 typed after the code
    ['961 123 456 789', '961123456789'], // 9 digits after the code: not a Lebanese number
    ['+33 6 12 34 56 78', '33612345678'], // another country stays as typed
    ['961 123', '961123'], // too short to be a country code and a number
    ['', null],
    [null, null],
  ])('%s → %s', (phone, key) => expect(phoneKey(phone)).toBe(key));
});
