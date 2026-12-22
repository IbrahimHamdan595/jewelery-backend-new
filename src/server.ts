import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { checkSchema } from './db/schema-guard.js';

// Render waits 30 s after SIGTERM before SIGKILL: exit on our own terms first
const SHUTDOWN_LIMIT_MS = 25_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const schema = await checkSchema(config.databaseUrl);
  if (schema.refuse) {
    console.error(schema.message);
    process.exitCode = 1;
    return;
  }
  if (schema.state === 'current') console.log(schema.message);
  else console.warn(schema.message);

  const app = await buildApp({ config });
  await app.listen({ port: config.port, host: config.host });

  // the shutdown order lives in app.ts's preClose/onClose hooks; close() runs them all
  const shutdown = (): void => {
    process.off('SIGTERM', shutdown).off('SIGINT', shutdown); // a second signal kills at once
    setTimeout(() => process.exit(1), SHUTDOWN_LIMIT_MS).unref();
    app.close().then(
      () => process.exit(0),
      (e: unknown) => {
        app.log.error({ err: e }, 'shutdown failed');
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', shutdown).on('SIGINT', shutdown);
}

await main();
