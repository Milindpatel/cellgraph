import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const engineSrc = fileURLToPath(new URL('./packages/engine/src/index.ts', import.meta.url));
const alias = { '@cellgraph/engine': engineSrc };

export default defineConfig({
  test: {
    projects: [
      { resolve: { alias }, test: { name: 'engine', include: ['packages/engine/test/**/*.test.ts'] } },
      { resolve: { alias }, test: { name: 'web', include: ['packages/web/test/**/*.test.ts'] } },
      { resolve: { alias }, test: { name: 'server-unit', include: ['packages/server/test/unit/**/*.test.ts'] } },
      {
        resolve: { alias },
        test: {
          name: 'server-integration',
          include: ['packages/server/test/integration/**/*.test.ts'],
          // Integration suites share one database; run files sequentially.
          fileParallelism: false,
          testTimeout: 20_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
