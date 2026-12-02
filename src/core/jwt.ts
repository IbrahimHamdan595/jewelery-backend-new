import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';
import type { JwtConfig } from '../config.js';

// NEX-54, as in Python: the server's configuration chooses how sessions are signed, never the token.
//   JWT_PRIVATE_KEY set → RS256; the public key (given, or derived from the private one) verifies.
//   otherwise           → HMAC with JWT_SECRET; JWT_ALGORITHM picks HS256, HS384 or HS512.
// HMAC tokens stay accepted beside RS256 while JWT_ACCEPT_HS256 is on and a secret is set (the cutover window).

const RS256 = 'RS256';
const HMAC = new Set(['HS256', 'HS384', 'HS512']);

const UNREADABLE = 'JWT_PRIVATE_KEY / JWT_PUBLIC_KEY is set but is not a readable RSA key in PEM format';
const CANNOT_SIGN = 'JWT_PRIVATE_KEY cannot sign: it is not an RSA private key';
const MISMATCH = 'JWT_PUBLIC_KEY does not match JWT_PRIVATE_KEY';
const HMAC_REFUSED =
  'JWT_ACCEPT_HS256 is false but JWT_PRIVATE_KEY is not set: sessions would be signed with JWT_SECRET and then refused. ' +
  'Set JWT_PRIVATE_KEY, or leave JWT_ACCEPT_HS256 true until it is.';
const NO_SECRET = 'JWT_SECRET is empty and JWT_PRIVATE_KEY is not set: there is nothing to sign sessions with';

export class InvalidTokenError extends Error {
  constructor() {
    super('Invalid token');
    this.name = 'InvalidTokenError';
  }
}

export type TokenUser = { id: string; role: string; tokenVersion: number };
/** What the session check reads: `sub` ('' when absent) and `ver` (0 when absent, as Python's payload.get("ver", 0)). */
export type TokenClaims = { sub: string; ver: unknown };
export type Jwt = {
  issueToken(user: TokenUser): Promise<string>;
  verifyToken(token: string): Promise<TokenClaims>;
};

/** A key and the one algorithm it signs or verifies with. */
type PinnedKey = { alg: string; key: KeyObject | Uint8Array };

function rsa(load: () => KeyObject): KeyObject {
  let key: KeyObject;
  try {
    key = load();
  } catch {
    throw new Error(UNREADABLE);
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error(UNREADABLE);
  return key;
}

function privateKeyOf(pem: string): KeyObject | null {
  if (!pem) return null;
  // a public key pasted where the private one belongs: readable, but it can never sign
  if (/-----BEGIN (RSA )?PUBLIC KEY-----/.test(pem)) throw new Error(CANNOT_SIGN);
  return rsa(() => createPrivateKey(pem));
}

// Derived when JWT_PUBLIC_KEY is unset, so the backend never issues a token it would then refuse
function publicKeyOf(pem: string, priv: KeyObject | null): KeyObject | null {
  if (pem) return rsa(() => createPublicKey(pem));
  return priv && createPublicKey(priv);
}

/** Python's check_jwt_keys: a configuration that gets past here accepts the tokens it issues. Messages never carry key material. */
async function checkKeys(c: JwtConfig, priv: KeyObject | null, pub: KeyObject | null): Promise<void> {
  if (!priv || !pub) {
    if (!c.acceptHs256) throw new Error(HMAC_REFUSED);
    if (!c.secret) throw new Error(NO_SECRET);
    return;
  }
  const probe = await new SignJWT({ sub: 'startup-self-check' })
    .setProtectedHeader({ alg: RS256 })
    .sign(priv)
    .catch(() => {
      throw new Error(CANNOT_SIGN); // also an RSA key under 2048 bits, which jose (and the frontend) refuse
    });
  await jwtVerify(probe, pub, { algorithms: [RS256] }).catch(() => {
    throw new Error(MISMATCH);
  });
}

async function verifyWith(keys: PinnedKey[], token: string): Promise<TokenClaims> {
  let alg: unknown;
  try {
    alg = decodeProtectedHeader(token).alg;
  } catch {
    throw new InvalidTokenError();
  }
  // The unverified header only picks among the keys configured here, and each key checks its own algorithm,
  // so "none" and an HMAC token keyed with the public key's text have nothing to match.
  const pinned = keys.find((k) => k.alg === alg);
  if (!pinned) throw new InvalidTokenError();
  // no leeway (Python's default); exp required, as the frontend middleware requires it
  const { payload } = await jwtVerify(token, pinned.key, { algorithms: [pinned.alg], requiredClaims: ['exp'] }).catch(() => {
    throw new InvalidTokenError();
  });
  return { sub: typeof payload.sub === 'string' ? payload.sub : '', ver: 'ver' in payload ? payload.ver : 0 };
}

/** Loads the keys once and refuses to start on a setup that could not accept its own tokens. */
export async function createJwt(c: JwtConfig): Promise<Jwt> {
  const priv = privateKeyOf(c.privateKey);
  const pub = publicKeyOf(c.publicKey, priv);
  await checkKeys(c, priv, pub);
  // JWT_ALGORITHM only ever names the HMAC flavour; anything else (RS256 included) means HS256
  const hmac: PinnedKey = { alg: HMAC.has(c.algorithm) ? c.algorithm : 'HS256', key: new TextEncoder().encode(c.secret) };
  const signer: PinnedKey = priv ? { alg: RS256, key: priv } : hmac;
  const verifiers: PinnedKey[] = [...(pub ? [{ alg: RS256, key: pub }] : []), ...(c.acceptHs256 && c.secret ? [hmac] : [])];
  return {
    issueToken: (user) =>
      // exactly Python's claims: sub, exp, role, ver
      new SignJWT({ sub: user.id, exp: Math.floor(Date.now() / 1000) + c.expiresMinutes * 60, role: user.role, ver: user.tokenVersion })
        .setProtectedHeader({ alg: signer.alg, typ: 'JWT' })
        .sign(signer.key),
    verifyToken: (token) => verifyWith(verifiers, token),
  };
}
