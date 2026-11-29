import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db/client.js';
import { seedDatabase } from '../src/db/seed.js';

const { databaseUrl, seedAdmin } = loadConfig();
if (!seedAdmin) throw new Error('SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are required to seed');
const { db, pool } = createDb(databaseUrl);
try {
  const { adminCreated } = await seedDatabase(db, seedAdmin);
  console.log(adminCreated ? 'seeded: admin created' : 'seeded: admin already existed');
} finally {
  await pool.end();
}
