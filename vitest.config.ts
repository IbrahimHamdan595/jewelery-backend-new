import { defineConfig } from 'vitest/config';

// metrics reads this file: only the `test:coverage` run may write it (Stryker's partial runs must not)
const reporters = process.argv.includes('--coverage')
  ? ['default', ['json', { outputFile: 'coverage/vitest-results.json' }]]
  : ['default'];

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // bcrypt-heavy and database-cloning files run in parallel workers; under load a 5 s default failed tests that pass alone.
    // A longer limit keeps every worker busy, where capping maxWorkers would slow the whole suite for a few slow files.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    globalSetup: ['test/helpers/global-setup.ts'],
    reporters: reporters as ('default' | ['json', { outputFile: string }])[],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/server.ts', 'src/db/schema.ts', 'src/db/relations.ts'],
      thresholds: {
        'src/core/**': { lines: 95, branches: 90 },
        'src/**': { lines: 85, branches: 80 },
      },
      reporter: ['text', 'json-summary'],
    },
  },
});
