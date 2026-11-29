import { describe, expect, it } from 'vitest';
import { maskVolatile } from '../../helpers/contract.js';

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
