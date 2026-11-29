import { migrateDatabase } from '../src/db/migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Missing required environment variable DATABASE_URL');
  process.exitCode = 1;
} else {
  await migrateDatabase(url);
  console.log('migrations applied');
}
