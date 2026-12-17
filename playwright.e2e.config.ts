import { defineConfig } from '@playwright/test';

/** End-to-end tests of the Live Swarm Dashboard (real CLI, real swarm, real Chromium). */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  timeout: 300_000,
  expect: { timeout: 30_000 },
  use: { headless: true, viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 },
});
