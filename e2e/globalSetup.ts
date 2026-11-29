import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertSafeDatabaseUrl, databaseUrl, resultsDir, storageRoot } from './env';

interface PreparedEnvironment {
  databaseUrl: string;
  storageRoot: string;
  appliedMigrations: string[];
  appMigrations: number;
  staticSeedCounts: Record<string, number>;
}

export default async function globalSetup(): Promise<void> {
  assertSafeDatabaseUrl(databaseUrl);
  const metadata = JSON.parse(readFileSync(resolve(resultsDir, 'e2e-env.json'), 'utf8')) as PreparedEnvironment;
  if (metadata.databaseUrl !== databaseUrl || metadata.storageRoot !== storageRoot) {
    throw new Error('E2E 准备元数据与当前隔离环境不一致');
  }
  if (metadata.appMigrations !== 10 || metadata.appliedMigrations.length !== 10) {
    throw new Error('E2E 权威迁移链元数据不完整');
  }
  for (const key of ['studyRecords', 'mistakes', 'planTasks', 'reports', 'attempts', 'evidence', 'uploads']) {
    if (metadata.staticSeedCounts[key] !== 0) throw new Error(`E2E 静态 seed 写入了伪造数据：${key}`);
  }
}
