export type Config = {
  port: number;
  databaseUrl: string;
  environment: string;
  isProduction: boolean;
  corsOrigins: string[];
  cookieSecure: boolean;
  cookieSameSite: 'lax' | 'strict' | 'none';
  seedAdmin: { email: string; password: string } | null;
};

const NON_PRODUCTION = new Set(['development', 'dev', 'local', 'test']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Missing required environment variable DATABASE_URL');
  const environment = env.ENVIRONMENT ?? '';
  const email = env.SEED_ADMIN_EMAIL;
  const password = env.SEED_ADMIN_PASSWORD;
  return {
    port: Number(env.PORT ?? 8001),
    databaseUrl,
    environment,
    // unset, empty or a typo means production
    isProduction: !NON_PRODUCTION.has(environment.trim().toLowerCase()),
    corsOrigins: (env.CORS_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    cookieSecure: env.COOKIE_SECURE === 'true',
    cookieSameSite: (env.COOKIE_SAMESITE ?? 'lax') as Config['cookieSameSite'],
    seedAdmin: email && password ? { email, password } : null,
  };
}
