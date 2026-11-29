import { mkdirSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export const repoRoot = process.cwd();
export const resultsDir = resolve(repoRoot, 'test-results');

function isolatedRunDir(): string {
  const configured = process.env.PLAYWRIGHT_E2E_RUN_DIR;
  if (!configured || !isAbsolute(configured)) {
    throw new Error('PLAYWRIGHT_E2E_RUN_DIR 必须由 playwright.config.ts 设置为绝对 /tmp 路径');
  }
  const absolute = resolve(configured);
  if (!absolute.startsWith('/tmp/ielts-e2e-v272-')) {
    throw new Error(`拒绝非隔离 E2E 目录：${absolute}`);
  }
  if (absolute.includes('..') || absolute === '/tmp') {
    throw new Error(`拒绝不安全的 E2E 目录：${absolute}`);
  }
  mkdirSync(absolute, { recursive: true });
  return absolute;
}

export const runDir = isolatedRunDir();
export const databaseUrl = `file:${resolve(runDir, 'database.sqlite')}`;
export const storageRoot = resolve(runDir, 'storage');

export function assertSafeDatabaseUrl(value: string): void {
  if (!value.startsWith('file:/tmp/ielts-e2e-v272-') || value.includes('/prisma/') || value.endsWith('/dev.db')) {
    throw new Error(`拒绝连接非 E2E 数据库：${value}`);
  }
}

assertSafeDatabaseUrl(databaseUrl);
