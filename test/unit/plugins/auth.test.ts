import { describe, expect, it } from 'vitest';
import { bearerToken, seesCost, signedIn } from '../../../src/plugins/auth.js';

describe("bearerToken (FastAPI's HTTPBearer with auto_error=False)", () => {
  it.each([
    [undefined, null],
    ['', null],
    ['Bearer abc', 'abc'],
    ['bearer abc', 'abc'],
    ['BEARER abc', 'abc'],
    ['Bearer', null],
    ['Bearer ', null],
    ['Basic abc', null],
    [' abc', null],
    ['Bearer  abc', 'abc'],
    ['bearerX', null],
  ])('%j → %j', (header, token) => {
    expect(bearerToken(header)).toBe(token);
  });
});

describe('signedIn', () => {
  it('names the missing guard when no user was put on the request', () => {
    expect(() => signedIn({ user: null } as never)).toThrow('requireUser must run before this handler');
  });
});

describe('seesCost', () => {
  it('the back office sees costs and margins; the counter does not', () => {
    expect(['ADMIN', 'ACCOUNTANT', 'MANAGER', 'CASHIER', 'SALES', ''].filter(seesCost)).toEqual(['ADMIN', 'ACCOUNTANT', 'MANAGER']);
  });
});
