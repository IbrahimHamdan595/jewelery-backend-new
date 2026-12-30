export type JwtConfig = {
  secret: string;
  /** HS256, HS384, HS512 or RS256 (any other value is refused at load). RS256 is switched on by privateKey, never by this; named here it means HS256. */
  algorithm: string;
  expiresMinutes: number;
  /** PEM, cleaned; when set, tokens are signed RS256. */
  privateKey: string;
  /** PEM; derived from privateKey when empty. */
  publicKey: string;
  /** Keep accepting HMAC tokens beside RS256 (the cutover window). */
  acceptHs256: boolean;
};

export type GoldConfig = {
  apiUrl: string;
  apiKey: string;
  goldpriceUrl: string;
  refreshMinutes: number;
  alertFailureThreshold: number;
  pollerEnabled: boolean;
};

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
  jwt: JwtConfig;
  gold: GoldConfig;
  /** Alerts for the gold feed; an empty webhook turns them off. */
  discord: { webhookUrl: string; alertUserId: string };
  /** false, true (every hop), a hop count (the n nearest proxies), or the proxies' IP/CIDR list; app.ts turns a count into Fastify's function form. */
  trustProxy: boolean | number | string;
  /** Cloudflare R2 for product photos; null when none of its variables is set (an upload then answers 503). */
  r2: {
    accountId: string;
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    publicUrl: string;
    endpoint: string;
  } | null;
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

/** Pydantic's lax boolean words, shared with query strings. */
export const TRUE_WORDS = new Set(['1', 'true', 't', 'yes', 'y', 'on']);
export const FALSE_WORDS = new Set(['0', 'false', 'f', 'no', 'n', 'off']);

// pydantic-style booleans; unset or empty gives the fallback
function parseBool(name: string, raw: string | undefined, fallback: boolean): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return fallback;
  if (TRUE_WORDS.has(v)) return true;
  if (FALSE_WORDS.has(v)) return false;
  throw new Error(`${name} must be a boolean (true/false, 1/0, yes/no, on/off)`);
}

function parseCookies(env: NodeJS.ProcessEnv, isProduction: boolean) {
  const cookieSecure = parseBool('COOKIE_SECURE', env.COOKIE_SECURE, isProduction);
  const cookieSameSite = parseSameSite(env.COOKIE_SAMESITE);
  if (isProduction && !cookieSecure) throw new Error('COOKIE_SECURE must be true in production');
  if (cookieSameSite === 'none' && !cookieSecure) throw new Error('COOKIE_SAMESITE=none requires COOKIE_SECURE=true');
  return { cookieSecure, cookieSameSite };
}

function parseExpiresMinutes(raw: string | undefined): number {
  const n = Number(raw ?? 480);
  if (!Number.isInteger(n) || n < 1) throw new Error('JWT_EXPIRES_MINUTES must be a whole number of minutes, at least 1');
  return n;
}

// A PEM as pasted into an env-var UI: often one line with literal "\n", sometimes still in quotes (Python's _pem)
const pem = (raw: string | undefined): string =>
  (raw ?? '').trim().replace(/^["']+|["']+$/g, '').replaceAll('\\n', '\n').trim();

const JWT_ALGORITHMS = ['HS256', 'HS384', 'HS512', 'RS256'];
const MIN_SECRET_BYTES = 32;

function parseJwt(env: NodeJS.ProcessEnv, isProduction: boolean): JwtConfig {
  const secret = env.JWT_SECRET ?? '';
  const algorithm = env.JWT_ALGORITHM || 'HS256'; // empty means unset, as in Python and the other settings
  if (!JWT_ALGORITHMS.includes(algorithm)) throw new Error(`JWT_ALGORITHM must be one of ${JWT_ALGORITHMS.join(', ')}`);
  const privateKey = pem(env.JWT_PRIVATE_KEY);
  const acceptHs256 = parseBool('JWT_ACCEPT_HS256', env.JWT_ACCEPT_HS256, true);
  // HMAC signs (no private key) or still verifies (acceptHs256 with a secret set; jwt.ts ignores an empty one): the secret must then be unguessable
  if (isProduction && (!privateKey || (acceptHs256 && secret !== '')) && (secret.trim() === '' || Buffer.byteLength(secret) < MIN_SECRET_BYTES)) {
    throw new Error(`JWT_SECRET must be at least ${MIN_SECRET_BYTES} bytes (not blank) in production while HS256 signs or JWT_ACCEPT_HS256 is true`);
  }
  return {
    secret,
    algorithm,
    expiresMinutes: parseExpiresMinutes(env.JWT_EXPIRES_MINUTES),
    privateKey,
    publicKey: pem(env.JWT_PUBLIC_KEY),
    acceptHs256,
  };
}

// Digits only is a hop count (0 is off, so "1" is no longer the boolean word); the boolean words used everywhere else;
// any other value is an IP/CIDR list, which Fastify checks when the app starts
function parseTrustProxy(raw: string | undefined): boolean | number | string {
  const v = (raw ?? '').trim();
  if (/^\d+$/.test(v)) return Number(v) || false;
  if (TRUE_WORDS.has(v.toLowerCase())) return true;
  return v === '' || FALSE_WORDS.has(v.toLowerCase()) ? false : v;
}

// empty means unset, as everywhere else
function wholeAtLeast1(name: string, raw: string | undefined, fallback: number): number {
  const v = (raw ?? '').trim();
  if (v === '') return fallback;
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a whole number, at least 1`);
  return n;
}

// a day at most: setInterval above 2^31-1 ms fires every 1 ms
function refreshMinutes(raw: string | undefined): number {
  const n = wholeAtLeast1('GOLD_REFRESH_MINUTES', raw, 15);
  if (n > 1440) throw new Error('GOLD_REFRESH_MINUTES must be at most 1440 (one day)');
  return n;
}

function httpUrl(name: string, raw: string | undefined, fallback: string): string {
  const v = (raw ?? '').trim();
  if (v === '') return fallback;
  if (!URL.canParse(v) || !/^https?:$/.test(new URL(v).protocol)) throw new Error(`${name} must be an http(s) URL`);
  return v;
}

function parseGold(env: NodeJS.ProcessEnv): GoldConfig {
  return {
    apiUrl: httpUrl('GOLD_API_URL', env.GOLD_API_URL, 'https://www.goldapi.io/api/XAU/USD'),
    apiKey: env.GOLD_API_KEY ?? '',
    goldpriceUrl: httpUrl('GOLDPRICE_URL', env.GOLDPRICE_URL, 'https://data-asg.goldprice.org/dbXRates/USD'),
    refreshMinutes: refreshMinutes(env.GOLD_REFRESH_MINUTES),
    alertFailureThreshold: wholeAtLeast1('GOLD_ALERT_FAILURE_THRESHOLD', env.GOLD_ALERT_FAILURE_THRESHOLD, 3),
    pollerEnabled: parseBool('GOLD_POLLER_ENABLED', env.GOLD_POLLER_ENABLED, true),
  };
}

const R2_VARS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME', 'R2_PUBLIC_URL'] as const;

const trimmed = (v: string | undefined): string => (v ?? '').trim();

// The five values, or null when none is set; a half-set group stops the start (Python found out at the first upload)
function r2Values(env: NodeJS.ProcessEnv): string[] | null {
  const missing = R2_VARS.filter((name) => trimmed(env[name]) === '');
  if (missing.length === R2_VARS.length) return null;
  if (missing.length > 0) {
    throw new Error(`R2 is half configured; set all of ${R2_VARS.join(', ')} or none (missing: ${missing.join(', ')})`);
  }
  return R2_VARS.map((name) => trimmed(env[name]));
}

function parseR2(env: NodeJS.ProcessEnv): Config['r2'] {
  const v = r2Values(env);
  if (!v) return null;
  const [accountId = '', accessKeyId = '', secretAccessKey = '', bucket = '', publicUrl = ''] = v;
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    publicUrl: httpUrl('R2_PUBLIC_URL', publicUrl, ''),
    endpoint: httpUrl('R2_ENDPOINT', trimmed(env.R2_ENDPOINT) || `https://${accountId}.r2.cloudflarestorage.com`, ''),
  };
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
    jwt: parseJwt(env, isProduction),
    gold: parseGold(env),
    discord: { webhookUrl: httpUrl('DISCORD_WEBHOOK_URL', env.DISCORD_WEBHOOK_URL, ''), alertUserId: (env.DISCORD_ALERT_USER_ID ?? '').trim() },
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    r2: parseR2(env),
  };
}
