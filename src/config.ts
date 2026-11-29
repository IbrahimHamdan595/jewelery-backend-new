export type Config = {
  port: number;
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

const NON_PRODUCTION = new Set(['development', 'dev', 'local', 'test']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Missing required environment variable DATABASE_URL');
  const environment = env.ENVIRONMENT ?? '';
  const email = env.SEED_ADMIN_EMAIL;
  const password = env.SEED_ADMIN_PASSWORD;
  return {
    port: parsePort(env.PORT),
    databaseUrl,
    environment,
    // unset, empty or a typo means production
    isProduction: !NON_PRODUCTION.has(environment.trim().toLowerCase()),
    corsOrigins: (env.CORS_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    cookieSecure: env.COOKIE_SECURE === 'true',
    cookieSameSite: parseSameSite(env.COOKIE_SAMESITE),
    logLevel: env.LOG_LEVEL || 'info',
    seedAdmin: email && password ? { email, password } : null,
  };
}
