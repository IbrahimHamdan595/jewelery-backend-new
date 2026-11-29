import { loadConfig, type Config } from '../src/config.js';
import { createDb } from '../src/db/client.js';
import { seedDatabase } from '../src/db/seed.js';

function configOrExit(): Config | null {
  try {
    const config = loadConfig();
    if (!config.seedAdmin) throw new Error('SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are required to seed');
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
