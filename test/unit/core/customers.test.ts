import { describe, expect, it } from 'vitest';
import { phoneKey } from '../../../src/core/customers.js';

describe('phoneKey', () => {
  it.each([
    ['+961 3 123 999', '03123999'],
    ['00961 3 123 999', '03123999'],
    ['03 123 999', '03123999'],
    ['+33 6 12 34 56 78', '33612345678'], // another country stays as typed
    ['961 123', '961123'], // too short to be a country code and a number
    ['', null],
    [null, null],
  ])('%s → %s', (phone, key) => expect(phoneKey(phone)).toBe(key));
});
