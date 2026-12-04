import { describe, expect, it } from 'vitest';
import { pgError } from '../../../src/core/pg-error.js';

const pg = (code: string, constraint?: string) => Object.assign(new Error('x'), { code, constraint });

describe('pgError', () => {
  it('reads a bare pg error', () => {
    expect(pgError(pg('23505', 'products_code_key'))).toEqual({ code: '23505', constraint: 'products_code_key' });
  });
  it("reads through a wrapper's cause", () => {
    expect(pgError(new Error('wrapped', { cause: pg('23503') }))).toEqual({ code: '23503', constraint: undefined });
  });
  it.each([new Error('plain'), null, 'text', Object.assign(new Error('x'), { code: 'ENOENT' })])('null for %j', (e) => {
    expect(pgError(e)).toBeNull();
  });
});
