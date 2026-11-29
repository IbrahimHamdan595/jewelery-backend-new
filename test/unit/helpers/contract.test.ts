import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { maskVolatile, replayRecording, type Recording } from '../../helpers/contract.js';

describe('maskVolatile', () => {
  it('maskVolatile masks id, *_id, *_at, *hash, access_token at any depth and leaves other keys', () => {
    const input = {
      id: 'a',
      user: { actor_user_id: 'b', created_at: 'c', name: 'n' },
      entry_hash: 'h',
      items: [{ id: 'x' }],
    };
    const copy = structuredClone(input);
    expect(maskVolatile(input)).toEqual({
      id: '<masked>',
      user: { actor_user_id: '<masked>', created_at: '<masked>', name: 'n' },
      entry_hash: '<masked>',
      items: [{ id: '<masked>' }],
    });
    expect(input).toEqual(copy);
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
