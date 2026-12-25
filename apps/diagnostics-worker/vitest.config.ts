import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export default defineConfig({
  resolve: {
    alias: {
      '@closure/shared-contracts': path.join(rootDir, 'packages/shared-contracts/src'),
    },
  },
  test: { include: ['test/**/*.test.ts'], pool: 'threads', testTimeout: 30_000 },
});
