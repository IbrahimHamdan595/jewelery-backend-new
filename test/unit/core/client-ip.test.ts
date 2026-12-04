import { describe, expect, it } from 'vitest';
import { canonicalIp, clientIp } from '../../../src/core/client-ip.js';

describe('canonicalIp', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::1', '::1'],
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['2001:db8:0::1', '2001:db8::1'],
    ['::ffff:127.0.0.1', '127.0.0.1'],
    ['::FFFF:10.0.0.1', '10.0.0.1'],
    ['::ffff:10.20.30.40', '10.20.30.40'], // multi-digit octets after the first
    ['::ffff:8.8.8.8', '8.8.8.8'], // a one-digit first octet
    ['::ffff:192.168.100.200', '192.168.100.200'], // three-digit octets after the first
    ['1::ffff:1.2.3.4', '1::ffff:102:304'], // only a leading ::ffff: is a mapped address
  ])('%s → %s', (raw, want) => {
    expect(canonicalIp(raw)).toBe(want);
  });

  it.each(['', 'unknown', '01.2.3.4', '256.1.1.1', '1.2.3.4:80', ' 1.2.3.4', 'fe80::1%eth0', '[::1]'])('%j is not an address', (raw) => {
    expect(canonicalIp(raw)).toBeNull();
  });

  it('undefined is not an address', () => {
    expect(canonicalIp(undefined)).toBeNull();
  });
});

describe('clientIp', () => {
  it('uses req.ip when it is an address, in canonical form', () => {
    expect(clientIp({ ip: '2001:DB8::1', socket: { remoteAddress: '127.0.0.1' } })).toBe('2001:db8::1');
  });

  it('falls back to the socket peer when req.ip is not an address', () => {
    expect(clientIp({ ip: 'unknown', socket: { remoteAddress: '::FFFF:127.0.0.1' } })).toBe('127.0.0.1');
  });

  it('keeps an odd socket peer as it is, and is null without one', () => {
    expect(clientIp({ ip: 'x', socket: { remoteAddress: 'fe80::1%lo0' } })).toBe('fe80::1%lo0');
    expect(clientIp({ ip: 'x', socket: {} })).toBeNull();
  });
});
