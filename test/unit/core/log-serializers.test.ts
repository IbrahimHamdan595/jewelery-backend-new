import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { errSerializer } from '../../../src/core/log-serializers.js';

type Out = { type: string; message: string; stack: string; name: string; query?: string };

describe('errSerializer', () => {
  it('a Drizzle query error keeps the query, the cause and the frames, and drops params and bound values', () => {
    const err = new DrizzleQueryError('select 1 where h = $1', ['$2b$secret-hash'], new Error('pg went away'));
    const out = errSerializer(err) as unknown as Out;
    expect(out.type).toBe('Error');
    expect(out.name).toBe('Error');
    expect(out.message).toBe('Failed query: select 1 where h = $1: pg went away');
    expect(out.query).toBe('select 1 where h = $1');
    const [own] = out.stack.split('\ncaused by: ');
    const lines = own!.split('\n');
    expect(lines[0]).toBe('Error: Failed query: select 1 where h = $1');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.slice(1).every((l) => /^ {4}at /.test(l))).toBe(true);
    expect(out.stack).toContain('caused by: Error: pg went away');
    expect(JSON.stringify(out)).not.toContain('secret-hash');
    expect(out).not.toHaveProperty('params');
  });

  it('only the stack lines that are frames survive (not a line that merely mentions "at")', () => {
    const err = new DrizzleQueryError('select 2', [], new Error('x'));
    err.stack = 'DrizzleQueryError: Failed query: select 2\nparams: SECRET at the end\n    at f (a.js:1:1)\nat g (b.js)\n  at h (c.js)';
    const [own] = (errSerializer(err) as unknown as Out).stack.split('\ncaused by: ');
    expect(own).toBe('Error: Failed query: select 2\n    at f (a.js:1:1)\n  at h (c.js)');
  });

  it('a missing stack leaves only the first line', () => {
    const err = new DrizzleQueryError('select 3', [], new Error('x'));
    err.stack = undefined;
    const [own] = (errSerializer(err) as unknown as Out).stack.split('\ncaused by: ');
    expect(own).toBe('Error: Failed query: select 3');
  });

  it('any other error goes through pino unchanged', () => {
    expect(errSerializer(new TypeError('boom'))).toMatchObject({ type: 'TypeError', message: 'boom' });
  });
});
