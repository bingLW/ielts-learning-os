import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const runDir = '/tmp/ielts-e2e-v272-active';
process.env.PLAYWRIGHT_E2E_RUN_DIR = runDir;
process.env.DATABASE_URL = `file:${resolve(runDir, 'database.sqlite')}`;
process.env.IELTS_STORAGE_ROOT = resolve(runDir, 'storage');
const resultsDir = resolve(process.cwd(), 'test-results');
mkdirSync(resultsDir, { recursive: true });

const aiPort = 43127;
const nextPort = 43128;
const baseURL = `http://127.0.0.1:${nextPort}`;
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  globalSetup: './e2e/globalSetup.ts',
  outputDir: resolve(resultsDir, 'artifacts'),
  reporter: [
    ['list'],
    ['json', { outputFile: resolve(resultsDir, 'results.json') }],
  ],
  use: {
    baseURL,
    browserName: 'chromium',
    channel: 'chrome',
    launchOptions: { executablePath: chrome },
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
  },
  webServer: [
    {
      command: `node e2e/fixtures/ai-provider.mjs > "${resolve(resultsDir, 'ai-provider.log')}" 2>&1`,
      url: `http://127.0.0.1:${aiPort}/__health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { E2E_AI_PORT: String(aiPort) },
    },
    {
      command: `node node_modules/tsx/dist/cli.mjs e2e/prepare.ts && node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port ${nextPort} > "${resolve(resultsDir, 'next-server.log')}" 2>&1`,
      url: baseURL,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL,
        IELTS_STORAGE_ROOT: process.env.IELTS_STORAGE_ROOT,
        AI_PROVIDER_API_KEY: 'e2e-local-fixture-key',
        AI_PROVIDER_BASE_URL: `http://127.0.0.1:${aiPort}/v1`,
        AI_PROVIDER_MODEL: 'e2e-local-fixture',
        NEXT_TELEMETRY_DISABLED: '1',
      },
    },
  ],
});
