#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SQLITE3 = '/usr/bin/sqlite3';
const VERSION = 'v2.7.2';
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const LIVE_DB = path.join(ROOT, 'prisma', 'dev.db');
const ALTER = 'ALTER TABLE "PlacementReport" ADD COLUMN "confirmedAt" DATETIME;';
const TABLES = [
  `CREATE TABLE IF NOT EXISTS "FirstUseState" (
    "id" INTEGER NOT NULL PRIMARY KEY,
    "status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "currentStep" TEXT NOT NULL DEFAULT 'HEALTH',
    "healthJson" TEXT,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS "FileDeletionRetry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "subjectType" TEXT NOT NULL DEFAULT 'MATERIAL',
    "subjectId" TEXT NOT NULL,
    "relativePath" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "resolvedAt" DATETIME
  );`,
];
const INDEXES = [
  'CREATE UNIQUE INDEX IF NOT EXISTS "FileDeletionRetry_subjectType_subjectId_key" ON "FileDeletionRetry"("subjectType", "subjectId");',
  'CREATE INDEX IF NOT EXISTS "FileDeletionRetry_status_updatedAt_idx" ON "FileDeletionRetry"("status", "updatedAt");',
];
const CHECKSUM = createHash('sha256').update([ALTER, ...TABLES, ...INDEXES].join('\n')).digest('hex');

function sql(db, text, list = false) {
  return execFileSync(SQLITE3, ['-batch', '-bail', '-noheader', ...(list ? ['-list'] : []), db], {
    input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function quote(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function usage() {
  console.log(`用法：DATABASE_URL=file:/tmp/example.db node scripts/migrations/v2.7.2.mjs [--db /tmp/example.db] [--dry-run]
       node scripts/migrations/v2.7.2.mjs --checksum-only
仅允许 /tmp 或 /private/tmp 下的显式隔离数据库；真实 prisma/dev.db 由安全安装流程重建。`);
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

function tableNames(db) {
  const output = sql(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;", true);
  return output ? output.split('\n') : [];
}

function columns(db, table) {
  const output = sql(db, `PRAGMA table_info("${table}");`, true);
  return new Set(output ? output.split('\n').map((row) => row.split('|')[1]) : []);
}

function counts(db, names) {
  return Object.fromEntries(names.map((table) => [table, Number(sql(db, `SELECT count(*) FROM "${table}";`))]));
}

function columnDefinitions(db, table) {
  const output = sql(db, `PRAGMA table_info("${table}");`, true);
  return output ? output.split('\n').map((row) => {
    const [, name, type, notNull, defaultValue, primaryKey] = row.split('|');
    return { name, type: type.toUpperCase(), notNull: Number(notNull), defaultValue, primaryKey: Number(primaryKey) };
  }) : [];
}

const EXPECTED_DEFINITIONS = {
  FirstUseState: [
    ['id', 'INTEGER', 1, '1', 1], ['status', 'TEXT', 1, "'NOT_STARTED'", 0],
    ['currentStep', 'TEXT', 1, "'HEALTH'", 0], ['healthJson', 'TEXT', 0, '', 0],
    ['completedAt', 'DATETIME', 0, '', 0], ['createdAt', 'DATETIME', 1, 'CURRENT_TIMESTAMP', 0],
    ['updatedAt', 'DATETIME', 1, '', 0],
  ],
  FileDeletionRetry: [
    ['id', 'TEXT', 1, '', 1], ['subjectType', 'TEXT', 1, "'MATERIAL'", 0], ['subjectId', 'TEXT', 1, '', 0],
    ['relativePath', 'TEXT', 1, '', 0], ['status', 'TEXT', 1, "'PENDING'", 0], ['attempts', 'INTEGER', 1, '0', 0],
    ['lastError', 'TEXT', 0, '', 0], ['createdAt', 'DATETIME', 1, 'CURRENT_TIMESTAMP', 0],
    ['updatedAt', 'DATETIME', 1, '', 0], ['resolvedAt', 'DATETIME', 0, '', 0],
  ],
};

function definitionProblems(db) {
  const problems = [];
  const confirmed = columnDefinitions(db, 'PlacementReport').find((column) => column.name === 'confirmedAt');
  if (confirmed && (confirmed.type !== 'DATETIME' || confirmed.notNull !== 0 || confirmed.defaultValue !== '')) {
    problems.push('PlacementReport.confirmedAt 定义不正确');
  }
  for (const [table, expected] of Object.entries(EXPECTED_DEFINITIONS)) {
    if (!tableNames(db).includes(table)) continue;
    const actual = columnDefinitions(db, table);
    for (const [name, type, notNull, defaultValue, primaryKey] of expected) {
      const column = actual.find((row) => row.name === name);
      const defaultMatches = table === 'FirstUseState' && name === 'id'
        ? column?.defaultValue === '' || column?.defaultValue === '1'
        : column?.defaultValue === defaultValue;
      if (!column || column.type !== type || column.notNull !== notNull || !defaultMatches || column.primaryKey !== primaryKey) {
        problems.push(`${table}.${name} 定义不正确或缺失`);
      }
    }
  }
  return problems;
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
  return realTarget;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return usage();
  if (options.checksumOnly) {
    console.log(CHECKSUM);
    return;
  }
  const db = assertIsolated(options.db);
  const names = tableNames(db);
  if (!names.includes('AppMigration') || !names.includes('PlacementReport')) throw new Error('缺少 v2.7 基线表');
  if (sql(db, "SELECT count(*) FROM AppMigration WHERE version='v2.7';") !== '1') throw new Error('尚未登记 v2.7');
  const registered = sql(db, `SELECT checksum FROM AppMigration WHERE version='${VERSION}';`);
  if (registered && registered !== CHECKSUM) throw new Error('AppMigration checksum 不一致');
  const beforeCounts = counts(db, names);
  const existingDefinitionProblems = definitionProblems(db);
  if (existingDefinitionProblems.length) throw new Error(existingDefinitionProblems.join('；'));
  const pending = [
    ...(columns(db, 'PlacementReport').has('confirmedAt') ? [] : [ALTER]),
    ...(names.includes('FirstUseState') ? [] : [TABLES[0]]),
    ...(names.includes('FileDeletionRetry') ? [] : [TABLES[1]]),
    ...INDEXES,
  ];
  if (sql(db, 'PRAGMA integrity_check;') !== 'ok' || sql(db, 'PRAGMA foreign_key_check;')) {
    throw new Error('迁移前完整性或外键检查失败');
  }
  if (options.dryRun) {
    console.log(JSON.stringify({ version: VERSION, database: db, checksum: CHECKSUM, pendingStatements: pending }, null, 2));
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join(path.dirname(db), `${path.basename(db)}.pre-${VERSION}-${stamp}.db`);
  execFileSync(SQLITE3, ['-batch', '-bail', db], { input: `.backup ${quote(backup)}\n`, stdio: ['pipe', 'pipe', 'pipe'] });
  const backupCounts = counts(backup, names);
  if (sql(backup, 'PRAGMA integrity_check;') !== 'ok' || sql(backup, 'PRAGMA foreign_key_check;') || names.some((name) => beforeCounts[name] !== backupCounts[name])) {
    throw new Error('自动备份校验失败，未执行迁移');
  }

  try {
    sql(db, [
      'PRAGMA foreign_keys=ON;', 'BEGIN IMMEDIATE;', ...pending,
      `INSERT INTO AppMigration(id,version,checksum,note) VALUES('appmig-v2.7.2','${VERSION}','${CHECKSUM}','首次使用状态、基线确认时间与文件删除重试；纯加法') ON CONFLICT(version) DO NOTHING;`,
      'COMMIT;',
    ].join('\n'));
  } catch (error) {
    throw new Error(`迁移事务失败并回滚：${error.stderr || error.message}`);
  }

  const afterNames = tableNames(db);
  const afterCounts = counts(db, afterNames);
  const rowDrift = names.filter((name) => name !== 'AppMigration' && beforeCounts[name] !== afterCounts[name]);
  const columnOk = columns(db, 'PlacementReport').has('confirmedAt');
  const tablesOk = afterNames.includes('FirstUseState') && afterNames.includes('FileDeletionRetry');
  const definitionIssues = definitionProblems(db);
  const integrity = sql(db, 'PRAGMA integrity_check;');
  const foreignKeys = sql(db, 'PRAGMA foreign_key_check;');
  const registry = sql(db, `SELECT checksum FROM AppMigration WHERE version='${VERSION}';`);
  const ok = integrity === 'ok' && !foreignKeys && rowDrift.length === 0 && columnOk && tablesOk && definitionIssues.length === 0 && registry === CHECKSUM;
  const report = {
    version: VERSION, database: db, checksum: CHECKSUM, backup, ok,
    integrity, foreignKeyViolations: foreignKeys ? foreignKeys.split('\n').length : 0,
    rowDrift, confirmedAtPresent: columnOk, tablesPresent: tablesOk, definitionIssues,
  };
  const reportPath = path.join(path.dirname(db), `${path.basename(db)}.${VERSION}-${stamp}.json`);
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ...report, reportPath }, null, 2));
  if (!ok) throw new Error('迁移后校验失败');
}

try {
  main();
} catch (error) {
  console.error(`v2.7.2 迁移失败：${error.message}`);
  process.exitCode = 1;
}
