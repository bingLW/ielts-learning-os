import { execFileSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { assertSafeDatabaseUrl, databaseUrl, repoRoot, resultsDir, runDir, storageRoot } from './env';

const prismaCli = resolve(repoRoot, 'node_modules/prisma/build/index.js');
const schemaRevisions = [
  { version: 'v2.1', revision: '6b0f96e' },
  { version: 'v2.2', revision: 'e7234b4' },
  { version: 'v2.3', revision: 'b51c5dd' },
  { version: 'v2.4', revision: 'e348a8f' },
  { version: 'v2.4.1', revision: '5475f65' },
  { version: 'v2.4.2', revision: '0df07bd' },
  { version: 'v2.5', revision: '7622f57' },
  { version: 'v2.6', revision: 'f87b0f6' },
  { version: 'v2.7.1', revision: 'c4911cf' },
  { version: 'v2.7.2', revision: 'b73e10c063ae190ac40d7159cfce120a3e56f616' },
  { version: 'v2.7.4', revision: null },
] as const;
const authoritativeAppMigrations = ['v2.2', 'v2.3', 'v2.4', 'v2.4.1', 'v2.4.2', 'v2.5', 'v2.6', 'v2.7', 'v2.7.1', 'v2.7.2', 'v2.7.4'];

function prisma(args: string[], encoding: 'utf8' | 'buffer' = 'utf8'): string | Buffer {
  return execFileSync(process.execPath, [prismaCli, ...args], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding,
  });
}

function prepareAuthoritativeMigrationChain(): string[] {
  const workspace = resolve(runDir, 'prisma-migrations');
  const schemas = resolve(workspace, 'schemas');
  const migrations = resolve(workspace, 'migrations');
  mkdirSync(schemas, { recursive: true });
  mkdirSync(migrations, { recursive: true });
  copyFileSync(resolve(repoRoot, 'prisma/schema.prisma'), resolve(workspace, 'schema.prisma'));
  writeFileSync(resolve(migrations, 'migration_lock.toml'), 'provider = "sqlite"\n', 'utf8');

  const applied: string[] = [];
  for (const [index, entry] of schemaRevisions.entries()) {
    const target = resolve(schemas, `${entry.version.replaceAll('.', '_')}.prisma`);
    if (entry.revision) {
      writeFileSync(target, execFileSync('git', ['show', `${entry.revision}:prisma/schema.prisma`], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }), 'utf8');
    } else {
      copyFileSync(resolve(repoRoot, 'prisma/schema.prisma'), target);
    }
    const migrationName = `202601010000${String(index).padStart(2, '0')}_${entry.version.replaceAll('.', '_')}`;
    const migrationDir = resolve(migrations, migrationName);
    mkdirSync(migrationDir, { recursive: true });
    const from = index === 0 ? ['--from-empty'] : ['--from-schema-datamodel', resolve(schemas, `${schemaRevisions[index - 1].version.replaceAll('.', '_')}.prisma`)];
    const sql = prisma(['migrate', 'diff', ...from, '--to-schema-datamodel', target, '--script'], 'utf8') as string;
    if (!sql.trim()) throw new Error(`权威迁移 ${entry.version} 生成了空 SQL`);
    writeFileSync(resolve(migrationDir, 'migration.sql'), sql, 'utf8');
    applied.push(migrationName);
  }
  prisma(['migrate', 'deploy', '--schema', resolve(workspace, 'schema.prisma')]);
  return applied;
}

async function prepareE2E(): Promise<void> {
  assertSafeDatabaseUrl(databaseUrl);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(storageRoot, { recursive: true });
  mkdirSync(resultsDir, { recursive: true });
  process.env.DATABASE_URL = databaseUrl;
  process.env.IELTS_STORAGE_ROOT = storageRoot;

  const appliedMigrations = prepareAuthoritativeMigrationChain();

  execFileSync(process.execPath, [
    resolve(repoRoot, 'node_modules/tsx/dist/cli.mjs'),
    resolve(repoRoot, 'prisma/seed.ts'),
  ], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
  });

  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const databasePath = resolve(runDir, 'database.sqlite');
    chmodSync(databasePath, 0o600);
    accessSync(databasePath, constants.R_OK | constants.W_OK);
    const firstUseStateCount = await prisma.firstUseState.count();
    if (firstUseStateCount !== 0) throw new Error('E2E 空库不得预置首次向导状态');
    await prisma.aIEngineSetting.upsert({
      where: { id: 'default' },
      create: {
        id: 'default', externalAiEnabled: true, dailyBudgetUsd: 10, monthlyBudgetUsd: 100,
        warnPercent: 80, directTeachingDefault: false, explainLanguage: 'ZH_MIXED',
      },
      update: { externalAiEnabled: true },
    });
    for (const version of authoritativeAppMigrations) {
      const checksum = execFileSync(process.execPath, [resolve(repoRoot, 'scripts/migrations', `${version}.mjs`), '--checksum-only'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (!/^[a-f0-9]{16,64}$/.test(checksum)) throw new Error(`${version} checksum 无效`);
      await prisma.appMigration.upsert({
        where: { version },
        create: { id: `appmig-${version}`, version, checksum, note: 'E2E 空库完整迁移链登记' },
        update: {},
      });
    }
    const migrationRows = await prisma.$queryRawUnsafe<Array<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }>>(
      'SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations" ORDER BY migration_name',
    );
    if (migrationRows.length !== appliedMigrations.length || migrationRows.some((row) => !row.finished_at || row.rolled_back_at)) {
      throw new Error('Prisma 权威迁移链未完整应用');
    }
    const [stages, studyRecords, mistakes, planTasks, reports, attempts, evidence, uploads, appMigrations] = await Promise.all([
      prisma.stage.count(), prisma.studyRecord.count(), prisma.mistake.count(), prisma.planTask.count(),
      prisma.placementReport.count(), prisma.diagnosticAttempt.count(), prisma.evidenceRecord.count(),
      prisma.audioAsset.count(), prisma.appMigration.count(),
    ]);
    const metadata = {
      databaseUrl, storageRoot, initializedAt: new Date().toISOString(),
      migrationStrategy: 'prisma migrate deploy from empty through authoritative v2.1-v2.7.4 schema revisions',
      appliedMigrations, appMigrations,
      staticSeedCounts: { stages, studyRecords, mistakes, planTasks, reports, attempts, evidence, uploads },
    };
    writeFileSync(resolve(resultsDir, 'e2e-env.json'), `${JSON.stringify(metadata, null, 2)}\n`);
    if (appMigrations !== authoritativeAppMigrations.length) throw new Error('权威应用迁移账本不完整');
    if ([studyRecords, mistakes, planTasks, reports, attempts, evidence, uploads].some((count) => count !== 0)) {
      throw new Error('静态 seed 写入了伪造学习记录');
    }
  } finally {
    await prisma.$disconnect();
  }
}

prepareE2E().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
