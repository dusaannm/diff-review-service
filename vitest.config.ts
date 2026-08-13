import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Deterministic ordering makes fixture failures reproducible.
    sequence: { shuffle: false },
  },
});
