import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { maskVolatile, replayRecording, type Recording } from '../../helpers/contract.js';

describe('maskVolatile', () => {
  it('maskVolatile masks id, *_id, *_at, *hash, access_token at any depth and leaves other keys', () => {
    const input = {
      id: 'a',
      user: { actor_user_id: 'b', created_at: '2026-01-02', name: 'n' },
      entry_hash: 'h',
      items: [{ id: 'x' }],
    };
    const copy = structuredClone(input);
    expect(maskVolatile(input)).toEqual({
      id: '<masked>',
      user: { actor_user_id: '<masked>', created_at: '0000-00-00', name: 'n' },
      entry_hash: '<masked>',
      items: [{ id: '<masked>' }],
    });
    expect(input).toEqual(copy);
  });
});

describe('maskVolatile details', () => {
  it('null stays null, also for volatile keys', () => {
    expect(maskVolatile({ id: null, closed_at: null, entry_hash: 'h' })).toEqual({ id: null, closed_at: null, entry_hash: '<masked>' });
  });

  it('*_at keeps the timestamp shape, only digits are zeroed', () => {
    expect(maskVolatile({ created_at: '2026-11-29T10:20:30.123Z', n_at: 5 })).toEqual({
      created_at: '0000-00-00T00:00:00.000Z',
      n_at: '<masked>',
    });
  });
});

const rec = (status: number, body: unknown): Recording => ({
  phase: 'p',
  recordedAt: 'x',
  steps: [{ name: 's', request: { name: 's', method: 'GET', path: '/r' }, response: { status, contentType: 'application/json', body } }],
});

describe('replayRecording', () => {
  const app = Fastify();
  app.get('/r', async () => ({ b: 1, a: { d: 2, c: 3 } }));

  it('matches when object keys come in a different order', async () => {
    const r = await replayRecording(app, rec(200, { a: { c: 3, d: 2 }, b: 1 }));
    expect(r).toEqual([{ name: 's', ok: true }]);
  });

  it('fails with a diff on a changed status or body', async () => {
    for (const bad of [rec(201, { a: { c: 3, d: 2 }, b: 1 }), rec(200, { a: { c: 3, d: 9 }, b: 1 })]) {
      const [r] = await replayRecording(app, bad);
      expect(r?.ok).toBe(false);
      expect(r?.diff).toEqual(expect.stringMatching(/\S/));
    }
  });
});
