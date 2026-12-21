import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Run files in parallel, each in its own forked process with a fresh module
    // graph. Isolation must stay on: with `--no-isolate` Vitest reuses one
    // module graph and process environment per worker, and tests that set
    // proxy env vars or stub fetch leak into later files (hundreds of failures).
    fileParallelism: true,
    isolate: true,
    // The Cloudflare neuron meter asks Cloudflare's analytics API for the
    // account's own count in the background; that call would land in every
    // test's fetch mock. Its own tests switch it back on.
    env: { CLOUDFLARE_NEURON_ANALYTICS: '0' },
    include: ['src/__tests__/**/*.test.ts'],
    coverage: {
      enabled: process.env.COVERAGE === '1',
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/__tests__/**', 'src/db/migrate/**', 'src/scripts/**', 'src/index.ts'],
      reporter: ['text', 'text-summary'],
    },
  },
});
