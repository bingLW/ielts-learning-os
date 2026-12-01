#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SQLITE3 = '/usr/bin/sqlite3';
const VERSION = 'v2.7.4';
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const LIVE_DB = path.join(ROOT, 'prisma', 'dev.db');
const TABLE = 'AICallLog';
const COLUMNS = ['inputTokens', 'outputTokens', 'estimatedCostUsd'];
const CREATE_TABLE = `CREATE TABLE "new_AICallLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "sessionId" TEXT,
  "provider" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "promptVersionId" TEXT,
  "requestId" TEXT NOT NULL,
  "latencyMs" INTEGER NOT NULL,
  "inputTokens" INTEGER,
  "outputTokens" INTEGER,
  "estimatedCostUsd" REAL,
  "status" TEXT NOT NULL,
  "errorCode" TEXT,
  "redactedMetadataJson" TEXT,
  "materialId" TEXT,
  "materialJobId" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("sessionId") REFERENCES "AILearningSession"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  FOREIGN KEY ("promptVersionId") REFERENCES "PromptVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE
);`;
const INDEXES = [
  `CREATE INDEX "AICallLog_createdAt_idx" ON "AICallLog"("createdAt");`,
  `CREATE INDEX "AICallLog_status_idx" ON "AICallLog"("status");`,
  `CREATE INDEX "AICallLog_sessionId_idx" ON "AICallLog"("sessionId");`,
  `CREATE INDEX "AICallLog_materialId_idx" ON "AICallLog"("materialId");`,
];
const REBUILD = [
  CREATE_TABLE,
  `INSERT INTO "new_AICallLog" SELECT * FROM "AICallLog";`,
  `DROP TABLE "AICallLog";`,
  `ALTER TABLE "new_AICallLog" RENAME TO "AICallLog";`,
  ...INDEXES,
];
const CHECKSUM = createHash('sha256').update([...REBUILD, `appmig-v2.7.4:${VERSION}`].join('\n')).digest('hex');
const REGISTER = `INSERT INTO "AppMigration"(id,version,checksum,note) VALUES('appmig-v2.7.4','${VERSION}','${CHECKSUM}','AI 调用日志允许未知 Token 与费用；失败不伪装零成本') ON CONFLICT(version) DO NOTHING;`;

function sql(db, text, list = false) {
  return execFileSync(SQLITE3, ['-batch', '-bail', '-noheader', ...(list ? ['-list'] : []), db], {
    input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function quote(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function parseArgs(argv) {
  let db = null;
  let dryRun = false;
  let checksumOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--db') db = argv[++index];
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--checksum-only') checksumOnly = true;
    else if (arg === '-h' || arg === '--help') return { help: true };
    else throw new Error(`未知参数：${arg}`);
    if (arg === '--db' && !db) throw new Error('--db 需要一个路径');
  }
  if (checksumOnly) return { checksumOnly, help: false, dryRun: false, db: null };
  const databaseUrl = process.env.DATABASE_URL;
  if (db && databaseUrl && databaseUrl !== `file:${path.resolve(db)}` && !databaseUrl.startsWith(`file:${path.resolve(db)}?`)) {
    throw new Error('--db 与 DATABASE_URL 不一致');
  }
  if (!db && databaseUrl) {
    if (!databaseUrl.startsWith('file:')) throw new Error('DATABASE_URL 必须是 SQLite file: URL');
    db = databaseUrl.slice(5).split('?', 1)[0];
  }
  if (!db) throw new Error('必须显式提供隔离数据库');
  return { db: path.resolve(db), dryRun, checksumOnly: false, help: false };
}

function assertIsolated(db) {
  if (path.resolve(db) === path.resolve(LIVE_DB)) throw new Error('安全阻断：禁止迁移真实 prisma/dev.db');
  if (!existsSync(path.dirname(db))) throw new Error('数据库父目录不存在');
  const realTarget = existsSync(db) ? realpathSync(db) : path.join(realpathSync(path.dirname(db)), path.basename(db));
  const roots = new Set(['/tmp', '/private/tmp', os.tmpdir()].map((directory) => realpathSync(directory)));
  if (![...roots].some((root) => realTarget === root || realTarget.startsWith(root + path.sep))) {
    throw new Error('安全阻断：迁移只允许系统临时目录下的隔离数据库');
  }
  if (!existsSync(db)) throw new Error('隔离数据库不存在');
  const targetStat = statSync(db);
  if (targetStat.nlink !== 1) {
    throw new Error('安全阻断：隔离数据库不得存在硬链接，防止绕过真实库保护');
  }
  if (existsSync(LIVE_DB)) {
    const liveStat = statSync(LIVE_DB);
    if (targetStat.dev === liveStat.dev && targetStat.ino === liveStat.ino) {
      throw new Error('安全阻断：检测到隔离路径与真实 prisma/dev.db 指向同一文件');
    }
  }
  return realTarget;
}

function definitions(db) {
  const output = sql(db, `PRAGMA table_info("${TABLE}");`, true);
  return output ? output.split('\n').map((row) => {
    const [, name, type, notNull, defaultValue, primaryKey] = row.split('|');
    return { name, type: type.toUpperCase(), notNull: Number(notNull), defaultValue, primaryKey: Number(primaryKey) };
  }) : [];
}

function rows(db) {
  return sql(db, `SELECT * FROM "${TABLE}" ORDER BY "id";`, true);
}

function integrity(db) {
  return {
    integrity: sql(db, 'PRAGMA integrity_check;'),
    foreignKeys: sql(db, 'PRAGMA foreign_key_check;'),
  };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(`用法：DATABASE_URL=file:/tmp/example.db node scripts/migrations/v2.7.4.mjs [--db /tmp/example.db] [--dry-run]；--checksum-only 输出权威 checksum。仅允许临时目录隔离库。`);
    return;
  }
  if (options.checksumOnly) {
    console.log(CHECKSUM);
    return;
  }
  const db = assertIsolated(options.db);
  const tables = sql(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;", true);
  if (!tables.includes('AppMigration') || !tables.includes(TABLE)) throw new Error('缺少基线表 AppMigration 或 AICallLog');
  const registered = sql(db, `SELECT checksum FROM AppMigration WHERE version='${VERSION}';`);
  if (registered && registered !== CHECKSUM) throw new Error('AppMigration checksum 不一致');
  const beforeDefinitions = definitions(db);
  for (const name of COLUMNS) {
    if (!beforeDefinitions.some((column) => column.name === name)) throw new Error(`AICallLog 缺少列 ${name}`);
  }
  const beforeRows = rows(db);
  const beforeCount = Number(sql(db, `SELECT count(*) FROM "${TABLE}";`));
  const beforeIntegrity = integrity(db);
  if (beforeIntegrity.integrity !== 'ok' || beforeIntegrity.foreignKeys) throw new Error('迁移前完整性或外键检查失败');
  const needsRebuild = COLUMNS.some((name) => beforeDefinitions.find((column) => column.name === name)?.notNull === 1);
  const pending = [...(needsRebuild ? REBUILD : []), REGISTER];
  if (options.dryRun) {
    console.log(JSON.stringify({ version: VERSION, database: db, checksum: CHECKSUM, needsRebuild, pendingStatements: pending }, null, 2));
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join(path.dirname(db), `${path.basename(db)}.pre-${VERSION}-${stamp}.db`);
  execFileSync(SQLITE3, ['-batch', '-bail', db], { input: `.backup ${quote(backup)}\n`, stdio: ['pipe', 'pipe', 'pipe'] });
  const backupIntegrity = integrity(backup);
  if (backupIntegrity.integrity !== 'ok' || backupIntegrity.foreignKeys || rows(backup) !== beforeRows) {
    throw new Error('自动备份校验失败，未执行迁移');
  }

  try {
    sql(db, ['PRAGMA foreign_keys=ON;', 'BEGIN IMMEDIATE;', ...pending, 'COMMIT;'].join('\n'));
  } catch (error) {
    throw new Error(`迁移事务失败并回滚：${error.stderr || error.message}`);
  }

  const afterDefinitions = definitions(db);
  const afterRows = rows(db);
  const afterCount = Number(sql(db, `SELECT count(*) FROM "${TABLE}";`));
  const afterIntegrity = integrity(db);
  const actualIndexes = sql(db, `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='${TABLE}' AND name NOT LIKE 'sqlite_%' ORDER BY name;`, true);
  const expectedIndexes = INDEXES.map((statement) => statement.match(/"([^"]+)" ON/)[1]).sort();
  const definitionIssues = COLUMNS.filter((name) => {
    const column = afterDefinitions.find((entry) => entry.name === name);
    return !column || column.notNull !== 0 || (name === 'estimatedCostUsd' ? column.type !== 'REAL' : column.type !== 'INTEGER');
  });
  const registry = sql(db, `SELECT checksum FROM AppMigration WHERE version='${VERSION}';`);
  const ok = afterIntegrity.integrity === 'ok' && !afterIntegrity.foreignKeys
    && afterCount === beforeCount && afterRows === beforeRows && definitionIssues.length === 0
    && JSON.stringify(actualIndexes.split('\n').sort()) === JSON.stringify(expectedIndexes) && registry === CHECKSUM;
  const report = {
    version: VERSION, database: db, checksum: CHECKSUM, backup, ok, needsRebuild,
    integrity: afterIntegrity.integrity, foreignKeyViolations: afterIntegrity.foreignKeys ? afterIntegrity.foreignKeys.split('\n').length : 0,
    rowsBefore: beforeCount, rowsAfter: afterCount, rowContentPreserved: afterRows === beforeRows,
    definitionIssues, indexesPreserved: JSON.stringify(actualIndexes.split('\n').sort()) === JSON.stringify(expectedIndexes),
  };
  const reportPath = path.join(path.dirname(db), `${path.basename(db)}.${VERSION}-${stamp}.json`);
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ...report, reportPath }, null, 2));
  if (!ok) throw new Error('迁移后校验失败；可用自动备份恢复隔离库');
}

try {
  main();
} catch (error) {
  console.error(`v2.7.4 迁移失败：${error.message}`);
  process.exitCode = 1;
}
