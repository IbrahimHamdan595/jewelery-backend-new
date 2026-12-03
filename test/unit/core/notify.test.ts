import { describe, expect, it } from 'vitest';
import { discordPayload } from '../../../src/core/notify.js';

describe('discordPayload', () => {
  it('mention prefixes the user and allows only that user', () => {
    expect(discordPayload('hi', true, '42')).toEqual({ content: '<@42> hi', allowed_mentions: { parse: [], users: ['42'] } });
  });

  it('no mention still sets parse: []', () => {
    expect(discordPayload('@everyone hi', false, '42')).toEqual({ content: '@everyone hi', allowed_mentions: { parse: [] } });
  });

  it('content is cut at 1900 code points, emoji intact', () => {
    const c = discordPayload('😀'.repeat(2000), false, '').content;
    expect(Array.from(c)).toHaveLength(1900);
    expect(c).toBe('😀'.repeat(1900));
    expect(discordPayload('a'.repeat(1900), false, '').content).toHaveLength(1900);
  });

  it('mention without a user id sends the plain message', () => {
    expect(discordPayload('hi', true, '')).toEqual({ content: 'hi', allowed_mentions: { parse: [] } });
  });
});
