import { defineConfig, devices } from '@playwright/test';

/**
 * These tests run against a stack that is already up (`pnpm dev:up`, plus the dashboard).
 * There is no `webServer` block on purpose: starting Postgres, Redis, Redpanda, the API,
 * the redirect service, the ingest consumer and the aggregator from a test runner would
 * take longer than the tests and would hide which component broke when it failed.
 */
export default defineConfig({
  testDir: './tests',
  // Refuses to start until a probe click has reached the rollups. Three runs across
  // Phases 7b and 7c failed on the lifecycle spec's ninety-second poll with nothing wrong
  // with the system -- a cold consumer group or a benchmark's backlog, reported as a
  // product assertion. See global-setup.ts.
  globalSetup: './global-setup.ts',
  // The pipeline is asynchronous end to end, so an assertion that a click has landed has
  // to outlast a Kafka batch plus an aggregator flush.
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  // One worker: these tests create links and assert on click counts, and running them
  // concurrently would have them competing for the same per-IP create rate limit.
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.WEB_URL ?? 'http://localhost:3002',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
