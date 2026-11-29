import { loadConfig, type Config } from '../src/config.js';
import { createDb } from '../src/db/client.js';
import { seedDatabase } from '../src/db/seed.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '']); // '' = unix socket
const REFERENCE_PASSWORD = 'Reference-Pass-2026';

function checkSeedGuards(config: Config & { seedAdmin: NonNullable<Config['seedAdmin']> }): void {
  const url = new URL(config.databaseUrl);
  const host = (url.searchParams.get('host') ?? url.hostname).toLowerCase();
  if (!LOCAL_HOSTS.has(host) && process.env.ALLOW_REMOTE_SEED !== '1')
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
  } finally {
    await pool.end();
  }
}
