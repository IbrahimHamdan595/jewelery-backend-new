import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

// production is the default environment, and production needs a real secret (F6)
const base = { DATABASE_URL: 'postgres://x/y', JWT_SECRET: 'x'.repeat(32) };

describe('loadConfig', () => {
  it('treats only development/dev/local/test as non-production', () => {
    for (const v of [' Dev ', 'LOCAL', 'test', 'development']) {
      expect(loadConfig({ ...base, ENVIRONMENT: v }).isProduction).toBe(false);
    }
    for (const v of ['', 'prod', 'staging', 'devv', undefined]) {
      expect(loadConfig({ ...base, ENVIRONMENT: v }).isProduction).toBe(true);
    }
  });

  it('refuses to load without DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  it('parses CORS origins and defaults', () => {
    const c = loadConfig({ ...base, CORS_ORIGINS: ' http://a , ,http://b', SEED_ADMIN_EMAIL: 'a@b.test' });
    expect(c.corsOrigins).toEqual(['http://a', 'http://b']);
    expect(c.port).toBe(8001);
    expect(c.cookieSameSite).toBe('lax');
    expect(c.seedAdmin).toBeNull();
  });

  it('reads every optional variable when set', () => {
    const c = loadConfig({
      ...base,
      PORT: '9090',
      HOST: '0.0.0.0',
      COOKIE_SECURE: 'true',
      COOKIE_SAMESITE: 'None',
      LOG_LEVEL: 'debug',
      SEED_ADMIN_EMAIL: 'a@b.test',
      SEED_ADMIN_PASSWORD: 'pw',
    });
    expect(c).toMatchObject({
      port: 9090,
      host: '0.0.0.0',
      cookieSecure: true,
      cookieSameSite: 'none',
      logLevel: 'debug',
      seedAdmin: { email: 'a@b.test', password: 'pw' },
    });
  });

  it('defaults logLevel to info, host to 127.0.0.1, cookieSecure to isProduction', () => {
    expect(loadConfig(base)).toMatchObject({ logLevel: 'info', host: '127.0.0.1', cookieSecure: true });
    expect(loadConfig({ ...base, ENVIRONMENT: 'dev' }).cookieSecure).toBe(false);
    expect(loadConfig({ ...base, ENVIRONMENT: 'dev', COOKIE_SECURE: '' }).cookieSecure).toBe(false);
    expect(loadConfig({ ...base, COOKIE_SECURE: '' }).cookieSecure).toBe(true);
    expect(loadConfig({ ...base, HOST: '' }).host).toBe('127.0.0.1');
  });

  it.each(['1', 'true', 'T', 'YES', 'y', ' On '])('parses COOKIE_SECURE=%j as true', (v) => {
    expect(loadConfig({ ...base, ENVIRONMENT: 'dev', COOKIE_SECURE: v }).cookieSecure).toBe(true);
  });

  it.each(['0', 'false', 'F', 'No', 'n', 'OFF'])('parses COOKIE_SECURE=%j as false', (v) => {
    expect(loadConfig({ ...base, ENVIRONMENT: 'dev', COOKIE_SECURE: v }).cookieSecure).toBe(false);
  });

  it('rejects an unknown boolean naming the variable', () => {
    expect(() => loadConfig({ ...base, ENVIRONMENT: 'dev', COOKIE_SECURE: 'maybe' })).toThrow(/COOKIE_SECURE/);
  });

  it('refuses insecure cookies in production and SameSite=None without Secure', () => {
    expect(() => loadConfig({ ...base, COOKIE_SECURE: 'false' })).toThrow(/production/);
    expect(() => loadConfig({ ...base, ENVIRONMENT: 'dev', COOKIE_SAMESITE: 'none' })).toThrow(/SAMESITE/);
    expect(loadConfig({ ...base, ENVIRONMENT: 'dev', COOKIE_SAMESITE: 'none', COOKIE_SECURE: 'true' }).cookieSecure).toBe(true);
  });

  it('defaults: empty environment, no CORS origins, trimmed case-insensitive SAMESITE', () => {
    expect(loadConfig(base)).toMatchObject({ environment: '', corsOrigins: [] });
    expect(loadConfig({ ...base, COOKIE_SAMESITE: ' Strict ' }).cookieSameSite).toBe('strict');
  });

  it('needs both seed admin variables', () => {
    expect(loadConfig({ ...base, SEED_ADMIN_PASSWORD: 'pw' }).seedAdmin).toBeNull();
    expect(loadConfig({ ...base, SEED_ADMIN_EMAIL: 'a@b.test' }).seedAdmin).toBeNull();
  });

  it('rejects a bad COOKIE_SAMESITE naming the variable', () => {
    expect(() => loadConfig({ ...base, COOKIE_SAMESITE: 'sometimes' })).toThrow(/COOKIE_SAMESITE/);
  });

  it.each(['abc', '0', '65536', '80.5', '-1', ''])('rejects PORT=%j', (port) => {
    expect(() => loadConfig({ ...base, PORT: port })).toThrow(/PORT/);
  });

  it('accepts the PORT range edges', () => {
    expect(loadConfig({ ...base, PORT: '1' }).port).toBe(1);
    expect(loadConfig({ ...base, PORT: '65535' }).port).toBe(65535);
  });

  it("JWT defaults are Python's: HS256, 480 minutes, HMAC accepted, no keys, no secret", () => {
    expect(loadConfig({ DATABASE_URL: 'postgres://x/y', ENVIRONMENT: 'test' }).jwt).toEqual({ secret: '', algorithm: 'HS256', expiresMinutes: 480, privateKey: '', publicKey: '', acceptHs256: true });
  });

  it('reads the JWT variables, with PEMs cleaned as Python cleans them', () => {
    const c = loadConfig({
      ...base,
      JWT_SECRET: 's',
      JWT_ALGORITHM: 'HS512',
      JWT_EXPIRES_MINUTES: '60',
      JWT_ACCEPT_HS256: 'false',
      JWT_PRIVATE_KEY: ' "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----" ',
      JWT_PUBLIC_KEY: "'x\\ny'",
    });
    expect(c.jwt).toEqual({
      secret: 's',
      algorithm: 'HS512',
      expiresMinutes: 60,
      acceptHs256: false,
      privateKey: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      publicKey: 'x\ny',
    });
  });

  it('accepts JWT_EXPIRES_MINUTES=1, the smallest whole number', () => {
    expect(loadConfig({ ...base, JWT_EXPIRES_MINUTES: '1' }).jwt.expiresMinutes).toBe(1);
  });

  it.each([
    ['"abc"', 'abc'],
    ['""abc""', 'abc'],
    ["'abc'", 'abc'],
    ['abc""', 'abc'],
    ['""abc', 'abc'],
    ['"  abc  "', 'abc'],
    ['a"b\\nc', 'a"b\nc'],
    ['abc', 'abc'],
  ])('JWT_PRIVATE_KEY %j is read as %j', (raw, want) => {
    expect(loadConfig({ ...base, JWT_PRIVATE_KEY: raw }).jwt.privateKey).toBe(want);
  });

  it.each(['0', '-5', '1.5', 'abc', ''])('rejects JWT_EXPIRES_MINUTES=%j', (v) => {
    expect(() => loadConfig({ ...base, JWT_EXPIRES_MINUTES: v })).toThrow(/JWT_EXPIRES_MINUTES/);
  });

  it('rejects an unknown JWT_ACCEPT_HS256 naming the variable', () => {
    expect(() => loadConfig({ ...base, JWT_ACCEPT_HS256: 'maybe' })).toThrow(/JWT_ACCEPT_HS256/);
  });

  it.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['0', false],
    ['00', false],
    ['1', 1],
    [' 2 ', 2],
    ['true', true],
    [' YES ', true],
    ['on', true],
    ['10.0.0.1, 10.0.0.0/8', '10.0.0.1, 10.0.0.0/8'],
  ])('TRUST_PROXY=%j → %j', (v, want) => {
    expect(loadConfig({ ...base, TRUST_PROXY: v }).trustProxy).toBe(want);
  });

  describe('JWT checks (F6)', () => {
    const prod = { ...base, ENVIRONMENT: 'production', COOKIE_SECURE: 'true' };
    const strong = 'y'.repeat(32);

    it.each(['HS999', 'none', 'hs256', 'RS512', ' '])('refuses JWT_ALGORITHM=%j in every environment, naming the variable', (v) => {
      expect(() => loadConfig({ ...base, ENVIRONMENT: 'test', JWT_ALGORITHM: v })).toThrow(/JWT_ALGORITHM must be one of HS256, HS384, HS512, RS256/);
    });

    it.each(['HS256', 'HS384', 'HS512', 'RS256'])('accepts JWT_ALGORITHM=%s', (v) => {
      expect(loadConfig({ ...base, ENVIRONMENT: 'test', JWT_ALGORITHM: v }).jwt.algorithm).toBe(v);
    });

    it('reads an empty JWT_ALGORITHM as HS256, as Python and the other settings do', () => {
      expect(loadConfig({ ...base, ENVIRONMENT: 'test', JWT_ALGORITHM: '' }).jwt.algorithm).toBe('HS256');
    });

    it.each([
      ['empty', ''],
      ['whitespace only', ' '.repeat(40)],
      ['31 bytes', 'x'.repeat(31)],
      ['16 characters of 2 bytes would pass; 15 of them do not', 'é'.repeat(15)],
    ])('production refuses a %s JWT_SECRET when HMAC signs', (_n, secret) => {
      expect(() => loadConfig({ ...prod, JWT_SECRET: secret })).toThrow(/JWT_SECRET must be at least 32 bytes/);
    });

    it('production accepts 32 bytes, counted in bytes not characters', () => {
      expect(loadConfig({ ...prod, JWT_SECRET: strong }).jwt.secret).toBe(strong);
      expect(loadConfig({ ...prod, JWT_SECRET: 'é'.repeat(16) }).jwt.secret).toHaveLength(16);
    });

    it('production refuses a short secret while HMAC tokens are still accepted beside RS256', () => {
      expect(() => loadConfig({ ...prod, JWT_PRIVATE_KEY: 'k', JWT_SECRET: 'short' })).toThrow(/JWT_SECRET must be at least 32 bytes/);
    });

    it('production needs no secret for RS256 when the secret is empty: jwt.ts never accepts HMAC with an empty secret', () => {
      expect(loadConfig({ ...prod, JWT_SECRET: '', JWT_PRIVATE_KEY: 'k' }).jwt.acceptHs256).toBe(true);
      expect(() => loadConfig({ ...prod, JWT_SECRET: '   ', JWT_PRIVATE_KEY: 'k' })).toThrow(/JWT_SECRET must be at least 32 bytes/);
    });

    it('production needs no secret for RS256 with HMAC acceptance off', () => {
      expect(loadConfig({ ...prod, JWT_SECRET: '', JWT_PRIVATE_KEY: 'k', JWT_ACCEPT_HS256: 'false' }).jwt.secret).toBe('');
    });

    it('outside production a short secret is fine', () => {
      expect(loadConfig({ ...base, ENVIRONMENT: 'test', JWT_SECRET: 'short' }).jwt.secret).toBe('short');
    });
  });
});
