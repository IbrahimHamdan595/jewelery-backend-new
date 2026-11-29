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
});
