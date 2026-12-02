import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JwtConfig } from '../../../src/config.js';
import { createJwt, InvalidTokenError } from '../../../src/core/jwt.js';

const cfg = (o: Partial<JwtConfig> = {}): JwtConfig => ({
  secret: 'unit-secret',
  algorithm: 'HS256',
  expiresMinutes: 480,
  privateKey: '',
  publicKey: '',
  acceptHs256: true,
  ...o,
});
const rsaPair = (bits = 2048) =>
  generateKeyPairSync('rsa', {
    modulusLength: bits,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const A = rsaPair();
const B = rsaPair();
const user = { id: 'u1', role: 'ADMIN', tokenVersion: 3 };
const part = (token: string, i: 0 | 1) => JSON.parse(Buffer.from(token.split('.')[i] ?? '', 'base64url').toString()) as Record<string, unknown>;
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);
const key = (s: string) => new TextEncoder().encode(s);
const hs256 = (claims: Record<string, unknown>, secret = 'unit-secret') => new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(key(secret));

afterEach(() => {
  vi.useRealTimers();
});

describe('issueToken', () => {
  it('HS256 by default, with exactly the claims sub, exp, role and ver', async () => {
    const token = await (await createJwt(cfg())).issueToken(user);
    expect(part(token, 0)).toEqual({ alg: 'HS256', typ: 'JWT' });
    const claims = part(token, 1);
    expect(Object.keys(claims).sort()).toEqual(['exp', 'role', 'sub', 'ver']);
    expect(claims).toMatchObject({ sub: 'u1', role: 'ADMIN', ver: 3 });
  });

  it('exp is now plus JWT_EXPIRES_MINUTES, in whole seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00.900Z'));
    const token = await (await createJwt(cfg({ expiresMinutes: 30 }))).issueToken(user);
    expect(part(token, 1).exp).toBe(Date.parse('2026-12-01T10:00:00Z') / 1000 + 30 * 60);
  });

  it.each([
    ['HS384', 'HS384'],
    ['HS512', 'HS512'],
    ['RS256', 'HS256'],
    ['hs384', 'HS256'],
    ['', 'HS256'],
  ])('JWT_ALGORITHM=%j signs with %s', async (algorithm, alg) => {
    const jwt = await createJwt(cfg({ algorithm }));
    const token = await jwt.issueToken(user);
    expect(part(token, 0).alg).toBe(alg);
    await expect(jwt.verifyToken(token)).resolves.toEqual({ sub: 'u1', ver: 3 });
  });

  it('RS256 when JWT_PRIVATE_KEY is set; the public key is derived when JWT_PUBLIC_KEY is not', async () => {
    const signer = await createJwt(cfg({ privateKey: A.privateKey }));
    const token = await signer.issueToken(user);
    expect(part(token, 0)).toEqual({ alg: 'RS256', typ: 'JWT' });
    await expect(signer.verifyToken(token)).resolves.toEqual({ sub: 'u1', ver: 3 });
    await expect((await createJwt(cfg({ publicKey: A.publicKey }))).verifyToken(token)).resolves.toEqual({ sub: 'u1', ver: 3 });
    await expect((await createJwt(cfg({ publicKey: B.publicKey }))).verifyToken(token)).rejects.toBeInstanceOf(InvalidTokenError);
  });
});

describe('InvalidTokenError', () => {
  it('has the message and name the guard and the logs rely on', () => {
    const e = new InvalidTokenError();
    expect(e.message).toBe('Invalid token');
    expect(e.name).toBe('InvalidTokenError');
  });
});

describe('verifyToken', () => {
  it('accepts HMAC tokens beside RS256 only while JWT_ACCEPT_HS256 is on and a secret is set', async () => {
    const hmacToken = await (await createJwt(cfg())).issueToken(user);
    await expect((await createJwt(cfg({ privateKey: A.privateKey }))).verifyToken(hmacToken)).resolves.toEqual({ sub: 'u1', ver: 3 });
    await expect((await createJwt(cfg({ privateKey: A.privateKey, acceptHs256: false }))).verifyToken(hmacToken)).rejects.toBeInstanceOf(InvalidTokenError);
    await expect((await createJwt(cfg({ privateKey: A.privateKey, secret: '' }))).verifyToken(hmacToken)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('only the configured HMAC algorithm: an HS512 token is refused by an HS256 server', async () => {
    const hs512 = await (await createJwt(cfg({ algorithm: 'HS512' }))).issueToken(user);
    await expect((await createJwt(cfg())).verifyToken(hs512)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it.each([
    ['alg none', async () => `${b64({ alg: 'none' })}.${b64({ sub: 'u1', exp: nowS() + 60 })}.`],
    ['an HS256 token keyed with the public key text (algorithm confusion)', async () => hs256({ sub: 'u1', exp: nowS() + 60 }, A.publicKey)],
    ['a wrong signature', async () => hs256({ sub: 'u1', exp: nowS() + 60 }, 'other-secret')],
    ['a token whose exp is this very second (no leeway)', async () => hs256({ sub: 'u1', exp: nowS() })],
    ['a token that expired a second ago', async () => hs256({ sub: 'u1', exp: nowS() - 1 })],
    ['a token without exp', async () => hs256({ sub: 'u1' })],
    ['an algorithm nobody configured', async () => `${b64({ alg: 'ES256' })}.${b64({ sub: 'u1', exp: nowS() + 60 })}.c2ln`],
    ['garbage', async () => 'not-a-token'],
  ])('refuses %s', async (_name, make) => {
    const jwt = await createJwt(cfg({ privateKey: A.privateKey }));
    await expect(jwt.verifyToken(await make())).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('an RS256 token sent to an HMAC-only server is refused', async () => {
    const token = await new SignJWT({ sub: 'u1', exp: nowS() + 60 }).setProtectedHeader({ alg: 'RS256' }).sign(createPrivateKey(A.privateKey));
    await expect((await createJwt(cfg())).verifyToken(token)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('a token signed with another secret → InvalidTokenError', async () => {
    const other = await (await createJwt(cfg({ secret: 'another-secret' }))).issueToken(user);
    await expect((await createJwt(cfg())).verifyToken(other)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('alg none → InvalidTokenError', async () => {
    const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u1', exp: nowS() + 60, role: 'ADMIN', ver: 3 })}.`;
    await expect((await createJwt(cfg())).verifyToken(token)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('reads sub and ver: a missing ver is 0, a null ver stays null, a missing sub is ""', async () => {
    const jwt = await createJwt(cfg());
    await expect(jwt.verifyToken(await hs256({ sub: 'u1', exp: nowS() + 60 }))).resolves.toEqual({ sub: 'u1', ver: 0 });
    await expect(jwt.verifyToken(await hs256({ sub: 'u1', exp: nowS() + 60, ver: null }))).resolves.toEqual({ sub: 'u1', ver: null });
    await expect(jwt.verifyToken(await hs256({ exp: nowS() + 60 }))).resolves.toEqual({ sub: '', ver: 0 });
  });
});

describe("startup self-check (Python's check_jwt_keys)", () => {
  const ec = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const UNREADABLE = 'JWT_PRIVATE_KEY / JWT_PUBLIC_KEY is set but is not a readable RSA key in PEM format';
  const CANNOT_SIGN = 'JWT_PRIVATE_KEY cannot sign: it is not an RSA private key';

  it.each([
    ['an unreadable private key', { privateKey: 'garbage' }, UNREADABLE],
    ['an unreadable public key', { publicKey: 'garbage' }, UNREADABLE],
    ['a key that is not RSA', { privateKey: ec.privateKey }, UNREADABLE],
    ['a public key pasted as the private one', { privateKey: A.publicKey }, CANNOT_SIGN],
    ['an RSA key under 2048 bits', { privateKey: rsaPair(1024).privateKey }, CANNOT_SIGN],
    ['a public key from another pair', { privateKey: A.privateKey, publicKey: B.publicKey }, 'JWT_PUBLIC_KEY does not match JWT_PRIVATE_KEY'],
    [
      'HMAC refused with no private key',
      { acceptHs256: false },
      'JWT_ACCEPT_HS256 is false but JWT_PRIVATE_KEY is not set: sessions would be signed with JWT_SECRET and then refused. Set JWT_PRIVATE_KEY, or leave JWT_ACCEPT_HS256 true until it is.',
    ],
    ['an empty secret with no private key', { secret: '' }, 'JWT_SECRET is empty and JWT_PRIVATE_KEY is not set: there is nothing to sign sessions with'],
  ])('refuses %s', async (_name, o, message) => {
    await expect(createJwt(cfg(o))).rejects.toThrow(message);
  });

  it('a private key alone is enough, with no secret and HMAC turned off', async () => {
    await expect(createJwt(cfg({ privateKey: A.privateKey, secret: '', acceptHs256: false }))).resolves.toBeDefined();
  });
});
