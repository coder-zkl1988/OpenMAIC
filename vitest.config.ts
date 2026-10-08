import { availableParallelism } from 'node:os';
import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(__dirname, '.'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup-env.ts', 'tests/pg-contract-database.ts'],
    // Bound workers to keep large DOM/document suites within memory.
    maxWorkers: Math.min(4, availableParallelism()),
  },
});
