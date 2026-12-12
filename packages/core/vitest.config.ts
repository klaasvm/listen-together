import { defineConfig } from 'vitest/config';

// Live tests talk to real Nostr relays: run with `LIVE=1 npm test`.
export default defineConfig({
  test: { exclude: process.env.LIVE ? [] : ['**/*.live.test.ts', '**/node_modules/**'] },
});
