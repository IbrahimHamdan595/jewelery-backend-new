import { parse } from 'pg-connection-string';
import { loadConfig, type Config } from '../src/config.js';
import { seedAccounting } from '../src/core/coa.js';
import { HttpError } from '../src/core/http-errors.js';
import { createDb } from '../src/db/client.js';
import { seedDatabase } from '../src/db/seed.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const REFERENCE_PASSWORD = 'Reference-Pass-2026';

// The host pg really dials: the URL's (a ?host= parameter wins), else PGHOST, else localhost. A socket directory is local.
function isLocalDatabase(url: string): boolean {
  const host = (parse(url).host || process.env.PGHOST || 'localhost').toLowerCase();
  return LOCAL_HOSTS.has(host) || host.startsWith('/');
}

function checkSeedGuards(config: Config & { seedAdmin: NonNullable<Config['seedAdmin']> }): void {
  if (!isLocalDatabase(config.databaseUrl) && process.env.ALLOW_REMOTE_SEED !== '1')
    throw new Error('refusing to seed a non-local database; set ALLOW_REMOTE_SEED=1 to override');
  const { email, password } = config.seedAdmin;
  if (email.trim() === '') throw new Error('SEED_ADMIN_EMAIL must not be empty');
  if (password.length < 12) throw new Error('SEED_ADMIN_PASSWORD must be at least 12 characters');
  if (password === REFERENCE_PASSWORD) throw new Error('SEED_ADMIN_PASSWORD must not be the documented reference password');
}

function configOrExit(): Config | null {
  try {
    const config = loadConfig();
    if (!config.seedAdmin) throw new Error('SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are required to seed');
    checkSeedGuards({ ...config, seedAdmin: config.seedAdmin });
    return config;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
    return null;
  }
}

const config = configOrExit();
if (config?.seedAdmin) {
  const { db, pool } = createDb(config.databaseUrl);
  try {
    const { adminCreated } = await seedDatabase(db, config.seedAdmin);
    console.log(adminCreated ? 'seeded: admin created' : 'seeded: admin already existed');
    const { accounts, taxCodes } = await seedAccounting(db);
    console.log(`chart: ${accounts} new accounts, tax codes: ${taxCodes} new`);
  } catch (e) {
    // a refused chart seed (a taken code) is the operator's to fix: one line, no stack
    if (!(e instanceof HttpError)) throw e;
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
