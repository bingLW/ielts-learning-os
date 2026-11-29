import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';

const script = resolve('scripts/migrations/v2.7.2.mjs');
const roots = [];

function sql(db, text) {
  return execFileSync('/usr/bin/sqlite3', ['-batch', '-bail', '-noheader', db], {
    input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function baseline(root, malformed = false) {
  const db = join(root, 'baseline.db');
  sql(db, `
    CREATE TABLE AppMigration(id TEXT PRIMARY KEY, version TEXT UNIQUE NOT NULL, checksum TEXT NOT NULL, note TEXT);
    CREATE TABLE PlacementReport(id TEXT PRIMARY KEY, payload TEXT);
    INSERT INTO AppMigration VALUES('m-v27','v2.7','8563a351ba6ba475','baseline');
    INSERT INTO PlacementReport VALUES('historical-report','keep-me');
    ${malformed ? 'CREATE TABLE FirstUseState(id TEXT PRIMARY KEY);' : ''}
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

test('v2.7.2 迁移纯加法、保留历史行、可重复执行并登记权威 checksum', () => {
  const root = mkdtempSync(join(tmpdir(), 'ielts-v272-migration-'));
  roots.push(root);
  const db = baseline(root);
  const checksum = run(null, '--checksum-only').trim();
  assert.match(checksum, /^[a-f0-9]{64}$/);
  const dryRun = JSON.parse(run(db, '--dry-run'));
  assert.equal(dryRun.checksum, checksum);
  assert.ok(dryRun.pendingStatements.some((statement) => statement.includes('ADD COLUMN "confirmedAt"')));
  assert.ok(!sql(db, "SELECT count(*) FROM sqlite_master WHERE name='FirstUseState';").includes('1'));
  const first = JSON.parse(run(db));
  const second = JSON.parse(run(db));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(sql(db, "SELECT payload FROM PlacementReport WHERE id='historical-report';"), 'keep-me');
  assert.equal(sql(db, `SELECT checksum FROM AppMigration WHERE version='v2.7.2';`), checksum);
  assert.equal(sql(db, 'PRAGMA integrity_check;'), 'ok');
  assert.equal(sql(db, 'PRAGMA foreign_key_check;'), '');
});

test('v2.7.2 迁移拒绝远程 URL、真实 dev.db 和已存在的错误表定义', () => {
  const root = mkdtempSync(join(tmpdir(), 'ielts-v272-migration-guard-'));
  roots.push(root);
  assert.throws(() => run(null), /SQLite file: URL/);
  assert.throws(() => run(resolve('prisma/dev.db')), /禁止迁移真实/);
  const malformed = baseline(root, true);
  assert.throws(() => run(malformed), /FirstUseState\.id 定义不正确/);
  assert.equal(sql(malformed, "SELECT payload FROM PlacementReport WHERE id='historical-report';"), 'keep-me');
});
