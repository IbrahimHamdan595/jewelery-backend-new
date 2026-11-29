export type Config = {
  port: number;
  host: string;
  databaseUrl: string;
  environment: string;
  isProduction: boolean;
  corsOrigins: string[];
  cookieSecure: boolean;
  cookieSameSite: 'lax' | 'strict' | 'none';
  logLevel: string;
  seedAdmin: { email: string; password: string } | null;
};

const SAMESITE = ['lax', 'strict', 'none'] as const;

function parsePort(raw: string | undefined): number {
  const port = Number(raw ?? 8001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  return port;
}

function parseSameSite(raw: string | undefined): Config['cookieSameSite'] {
  const v = (raw ?? 'lax').trim().toLowerCase();
  const hit = SAMESITE.find((s) => s === v);
  if (!hit) throw new Error('COOKIE_SAMESITE must be one of lax, strict, none');
  return hit;
}

const TRUE = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
const FALSE = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

// pydantic-style booleans; unset or empty gives the fallback
function parseBool(name: string, raw: string | undefined, fallback: boolean): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return fallback;
  if (TRUE.has(v)) return true;
  if (FALSE.has(v)) return false;
  throw new Error(`${name} must be a boolean (true/false, 1/0, yes/no, on/off)`);
}

function parseCookies(env: NodeJS.ProcessEnv, isProduction: boolean) {
  const cookieSecure = parseBool('COOKIE_SECURE', env.COOKIE_SECURE, isProduction);
  const cookieSameSite = parseSameSite(env.COOKIE_SAMESITE);
  if (isProduction && !cookieSecure) throw new Error('COOKIE_SECURE must be true in production');
  if (cookieSameSite === 'none' && !cookieSecure) throw new Error('COOKIE_SAMESITE=none requires COOKIE_SECURE=true');
  return { cookieSecure, cookieSameSite };
}

const NON_PRODUCTION = new Set(['development', 'dev', 'local', 'test']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Missing required environment variable DATABASE_URL');
  const environment = env.ENVIRONMENT ?? '';
  const email = env.SEED_ADMIN_EMAIL;
  const password = env.SEED_ADMIN_PASSWORD;
  const isProduction = !NON_PRODUCTION.has(environment.trim().toLowerCase());
  const { cookieSecure, cookieSameSite } = parseCookies(env, isProduction);
  return {
    port: parsePort(env.PORT),
    host: env.HOST || '127.0.0.1',
    databaseUrl,
    environment,
    // unset, empty or a typo means production
    isProduction,
    corsOrigins: (env.CORS_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    cookieSecure,
    cookieSameSite,
    logLevel: env.LOG_LEVEL || 'info',
    seedAdmin: email && password ? { email, password } : null,
  };
}
