import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

const base = { DATABASE_URL: 'postgres://x/y' };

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
      COOKIE_SECURE: 'true',
      COOKIE_SAMESITE: 'None',
      LOG_LEVEL: 'debug',
      SEED_ADMIN_EMAIL: 'a@b.test',
      SEED_ADMIN_PASSWORD: 'pw',
    });
    expect(c).toMatchObject({
      port: 9090,
      cookieSecure: true,
      cookieSameSite: 'none',
      logLevel: 'debug',
      seedAdmin: { email: 'a@b.test', password: 'pw' },
    });
  });

  it('defaults logLevel to info and cookieSecure to false', () => {
    expect(loadConfig(base)).toMatchObject({ logLevel: 'info', cookieSecure: false });
    expect(loadConfig({ ...base, COOKIE_SECURE: 'yes' }).cookieSecure).toBe(false);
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
});
