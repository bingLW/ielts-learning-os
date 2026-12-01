import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';

const script = resolve('scripts/migrations/v2.7.4.mjs');
const roots = [];

function sql(db, text) {
  return execFileSync('/usr/bin/sqlite3', ['-batch', '-bail', '-noheader', db], {
    input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function baseline(root) {
  const db = join(root, 'baseline.db');
  sql(db, `
    CREATE TABLE AppMigration(id TEXT PRIMARY KEY, version TEXT UNIQUE NOT NULL, checksum TEXT, appliedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, note TEXT);
    CREATE TABLE AILearningSession(id TEXT NOT NULL PRIMARY KEY);
    CREATE TABLE PromptVersion(id TEXT NOT NULL PRIMARY KEY);
    CREATE TABLE AICallLog(
      id TEXT NOT NULL PRIMARY KEY, sessionId TEXT, provider TEXT NOT NULL, model TEXT NOT NULL,
      promptVersionId TEXT, requestId TEXT NOT NULL, latencyMs INTEGER NOT NULL,
      inputTokens INTEGER NOT NULL, outputTokens INTEGER NOT NULL, estimatedCostUsd REAL NOT NULL,
      status TEXT NOT NULL, errorCode TEXT, redactedMetadataJson TEXT, materialId TEXT, materialJobId TEXT,
      createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(sessionId) REFERENCES AILearningSession(id) ON DELETE SET NULL ON UPDATE CASCADE,
      FOREIGN KEY(promptVersionId) REFERENCES PromptVersion(id) ON DELETE SET NULL ON UPDATE CASCADE
    );
    CREATE INDEX AICallLog_createdAt_idx ON AICallLog(createdAt);
    CREATE INDEX AICallLog_status_idx ON AICallLog(status);
    CREATE INDEX AICallLog_sessionId_idx ON AICallLog(sessionId);
    CREATE INDEX AICallLog_materialId_idx ON AICallLog(materialId);
    INSERT INTO AILearningSession VALUES('session-1');
    INSERT INTO PromptVersion VALUES('prompt-1');
    INSERT INTO AICallLog VALUES('log-1','session-1','openai-compatible','synthetic','prompt-1','request-1',12,10,5,0.001,'ERROR','NETWORK',NULL,NULL,NULL,'2026-01-01 00:00:00');
  `);
  return db;
}

function run(db, ...args) {
  return execFileSync(process.execPath, [script, ...(db ? ['--db', db] : []), ...args], {
    env: { ...process.env, DATABASE_URL: db ? `file:${db}` : 'postgresql://unused' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('v2.7.4 迁移保留历史日志、外键与索引，支持 dry-run 和幂等', () => {
  const root = mkdtempSync(join(tmpdir(), 'ielts-v274-migration-'));
  roots.push(root);
  const db = baseline(root);
  const checksum = run(null, '--checksum-only').trim();
  assert.match(checksum, /^[a-f0-9]{64}$/);
  const before = sql(db, 'SELECT * FROM AICallLog;');
  const dryRun = JSON.parse(run(db, '--dry-run'));
  assert.equal(dryRun.needsRebuild, true);
  assert.equal(sql(db, 'SELECT * FROM AICallLog;'), before);
  const first = JSON.parse(run(db));
  const second = JSON.parse(run(db));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.needsRebuild, false);
  assert.equal(sql(db, 'SELECT * FROM AICallLog;'), before);
  assert.equal(sql(db, 'PRAGMA integrity_check;'), 'ok');
  assert.equal(sql(db, 'PRAGMA foreign_key_check;'), '');
  assert.equal(sql(db, `SELECT checksum FROM AppMigration WHERE version='v2.7.4';`), checksum);
  for (const column of ['inputTokens', 'outputTokens', 'estimatedCostUsd']) {
    assert.match(sql(db, `PRAGMA table_info(AICallLog);`), new RegExp(`\\|${column}\\|[^|]+\\|0\\|`));
  }
  sql(db, "INSERT INTO AICallLog(id,provider,model,requestId,latencyMs,status) VALUES('log-unknown','openai-compatible','synthetic','request-2',1,'ERROR');");
  assert.equal(sql(db, "SELECT inputTokens IS NULL AND outputTokens IS NULL AND estimatedCostUsd IS NULL FROM AICallLog WHERE id='log-unknown';"), '1');
});

test('v2.7.4 迁移拒绝真实库、远程 URL 和 checksum 漂移', () => {
  const root = mkdtempSync(join(tmpdir(), 'ielts-v274-migration-guard-'));
  roots.push(root);
  assert.throws(() => run(null), /SQLite file: URL/);
  assert.throws(() => run(resolve('prisma/dev.db')), /禁止迁移真实/);
  const db = baseline(root);
  const hardlink = join(root, 'hardlink.db');
  linkSync(db, hardlink);
  assert.throws(() => run(hardlink), /硬链接/);
  assert.equal(statSync(db).nlink >= 2, true);
  unlinkSync(hardlink);
  const checksum = run(null, '--checksum-only').trim();
  sql(db, `INSERT INTO AppMigration VALUES('m-v274','v2.7.4','${'0'.repeat(64)}',CURRENT_TIMESTAMP,'tampered');`);
  assert.throws(() => run(db), /checksum 不一致/);
  assert.equal(sql(db, `SELECT count(*) FROM AICallLog;`), '1');
  assert.equal(run(null, '--checksum-only').trim(), checksum);
  assert.equal(spawnSync(process.execPath, [script, '--db', '/tmp/does-not-exist-v274.db'], { encoding: 'utf8' }).status, 1);
});
