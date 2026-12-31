import { describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/core/http-errors.js';
import { assertCustomerInput, fillIn, phoneKey } from '../../../src/core/customers.js';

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
    ['1 961 3 123 999', '19613123999'], // the code counts at the start only
    ['1 961 71 555 001', '196171555001'],
    ['961 123', '961123'], // too short to be a country code and a number
    ['', null],
    [null, null],
  ])('%s → %s', (phone, key) => expect(phoneKey(phone)).toBe(key));
});

describe('assertCustomerInput', () => {
  const given = (name: string, phone: string) => ({ customer_id: null, customer: { name, phone, email: null, notes: null } });
  const refusal = (b: Parameters<typeof assertCustomerInput>[0], role: string) => {
    try {
      assertCustomerInput(b, role);
      return null;
    } catch (e) {
      return e instanceof HttpError ? [e.status, e.message] : e;
    }
  };
  it.each([
    ['   ', '03 123 456', 'Customer name is required'],
    ['Rana', '12-345', 'Customer phone must have at least 6 digits'],
    ['Rana', 'none', 'Customer phone must have at least 6 digits'],
  ])('name %j, phone %j → 422 %s', (name, phone, why) => expect(refusal(given(name, phone), 'CASHIER')).toEqual([422, why]));
  it('six digits are enough', () => expect(refusal(given('Rana', '123-456'), 'SALES')).toBeNull());
  it('showroom staff must say who the customer is; a cashier need not', () => {
    const nobody = { customer_id: null, customer: null };
    expect(refusal(nobody, 'SALES')).toEqual([422, 'Customer name and phone are required']);
    expect(refusal({ ...nobody, customer_id: 'c1' }, 'SALES')).toBeNull();
    expect(refusal(nobody, 'CASHIER')).toBeNull();
  });
});

describe('fillIn', () => {
  it('adds a missing email and appends notes on a line of their own; overwrites nothing', () => {
    expect(fillIn({ email: null, notes: null }, 'a@b.test', 'first')).toEqual({ email: 'a@b.test', notes: 'first' });
    expect(fillIn({ email: 'old@b.test', notes: 'first' }, 'a@b.test', 'second')).toEqual({ notes: 'first\nsecond' });
    expect(fillIn({ email: null, notes: 'first' }, null, null)).toEqual({});
  });
});
