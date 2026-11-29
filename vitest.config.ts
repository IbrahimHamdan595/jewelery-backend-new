import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/helpers/global-setup.ts'],
    reporters: ['default', ['json', { outputFile: 'coverage/vitest-results.json' }]],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/server.ts', 'src/db/schema.ts', 'src/db/relations.ts'],
      thresholds: {
        'src/core/**': { lines: 95, branches: 90 },
        'src/**': { lines: 85, branches: 80 },
      },
      reporter: ['text', 'json-summary'],
    },
  },
});
