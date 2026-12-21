import { defineConfig } from 'vitest/config';

// Cross-realm DOMException (`AbortError`) fails `instanceof Error` checks inside `vmThreads`.
const THREADS_COMPAT_TESTS = ['test/streaming.test.ts', 'test/sseIdleWatchdog.test.ts'];

export default defineConfig({
  test: {
    testTimeout: process.env.CI ? 60_000 : 30_000,
    hookTimeout: process.env.CI ? 60_000 : 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit-vm',
          environment: 'node',
          pool: 'vmThreads',
          vmMemoryLimit: '512MiB',
          include: ['**/*.test.ts'],
          exclude: ['node_modules/**', 'dist/**', ...THREADS_COMPAT_TESTS],
        },
      },
      {
        extends: true,
        test: {
          name: 'compat-threads',
          environment: 'node',
          pool: 'threads',
          include: THREADS_COMPAT_TESTS,
        },
      },
    ],
  },
});
