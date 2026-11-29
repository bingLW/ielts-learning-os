import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { normalizeLocalUploadReference } from '../backup-bundle.mjs';

const project = resolve(fileURLToPath(new URL('..', import.meta.url)), '..');
const helper = join(project, 'scripts/backup-bundle.mjs');
const restoreScript = join(project, 'scripts/restore.sh');
const sqlite = '/usr/bin/sqlite3';
const migrationScripts = readdirSync(join(project, 'scripts/migrations'))
  .filter((name) => /^v\d+(?:\.\d+)*\.mjs$/.test(name))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

function temporaryRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'ielts-backup-script-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(args, { env = {}, input } = {}) {
  return spawnSync(process.execPath, args, {
    cwd: project, encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
}

function checksumOnly(script, databasePath) {
  const result = run([script, '--checksum-only'], { env: { DATABASE_URL: `file:${databasePath}` } });
  assert.equal(result.status, 0, `${script} checksum-only 失败：${result.stderr}`);
  assert.match(result.stdout, /^[a-f0-9]{16,128}\n$/, `${script} 必须只输出一行权威 checksum`);
  return result.stdout.trim();
}

function sq(db, sqlText) {
  return execFileSync(sqlite, ['-batch', '-bail', '-noheader', '-list', db], {
    input: sqlText, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function isolatedDatabase(root, checksumOverrides = {}) {
  const prisma = join(root, 'prisma');
  mkdirSync(prisma, { recursive: true });
  const db = join(prisma, 'dev.db');
  const missingDb = join(root, 'no-db.db');
  const rows = migrationScripts.map((name, index) => {
    const version = name.slice(0, -'.mjs'.length);
    const checksum = checksumOverrides[version] ?? checksumOnly(join(project, 'scripts/migrations', name), missingDb);
    return `('test-${index}','${version}','${checksum}','2026-11-27T00:00:00.000Z','isolated test')`;
  }).join(',\n');
  sq(db, `
    CREATE TABLE "AppMigration"("id" TEXT PRIMARY KEY, "version" TEXT UNIQUE, "checksum" TEXT, "appliedAt" TEXT, "note" TEXT);
    CREATE TABLE "AudioAsset"("id" TEXT PRIMARY KEY,"filePath" TEXT,"sizeBytes" INTEGER,"sha256" TEXT);
    CREATE TABLE "RecordingAsset"("id" TEXT PRIMARY KEY,"filePath" TEXT,"sizeBytes" INTEGER,"sha256" TEXT);
    CREATE TABLE "DiagnosticAsset"("id" TEXT PRIMARY KEY,"storagePath" TEXT,"sizeBytes" INTEGER,"sha256" TEXT);
    CREATE TABLE "MaterialAsset"("id" TEXT PRIMARY KEY,"relativePath" TEXT,"sizeBytes" INTEGER,"sha256" TEXT);
    CREATE TABLE "EvidenceAttachment"("id" TEXT PRIMARY KEY,"fileUri" TEXT,"sizeBytes" INTEGER,"checksum" TEXT);
    CREATE TABLE "LearningOutput"("id" TEXT PRIMARY KEY,"uri" TEXT);
    INSERT INTO "AppMigration" VALUES ${rows};
  `);
  assert.equal(existsSync(missingDb), false, '测试账本构造不得创建 checksum-only 数据库');
  return db;
}

function createBundle(db, uploads, output) {
  return run([helper, 'create', '--db', db, '--uploads', uploads, '--output', output]);
}

test('所有迁移脚本的 checksum-only 模式不读/写数据库', (t) => {
  const root = temporaryRoot(t);
  const missingDb = join(root, 'must-not-be-created.db');
  assert.ok(migrationScripts.length > 0, '仓库必须存在迁移脚本');
  for (const name of migrationScripts) {
    const checksum = checksumOnly(join(project, 'scripts/migrations', name), missingDb);
    assert.ok(checksum.length >= 16, `${name} checksum 长度无效`);
  }
  assert.equal(existsSync(missingDb), false, 'checksum-only 不得创建数据库');
});

test('本地附件路径规范化拒绝绝对路径、URI 与穿越，并忽略外部 URL', () => {
  for (const value of ['/tmp/escape.wav', 'C:\\escape.wav', '../escape.wav', 'audio/../../escape.wav', 'audio\\escape.wav', 'file:///tmp/escape.wav', 'data:audio/wav;base64,AAAA', 'ftp://example.com/audio.wav']) {
    assert.throws(() => normalizeLocalUploadReference(value), /拒绝|路径穿越|不安全/, `${value} 必须被拒绝`);
  }
  assert.equal(normalizeLocalUploadReference('https://example.com/audio.wav'), null);
  assert.equal(normalizeLocalUploadReference('http://example.com/audio.wav'), null);
  assert.equal(normalizeLocalUploadReference('storage/uploads/audio/sample.wav', { prefixed: true }), 'audio/sample.wav');
  assert.equal(normalizeLocalUploadReference('audio/sample.wav'), 'audio/sample.wav');
});

test('createBundle 在 uploads 缺失时失败且不发布产物', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  const uploads = join(root, 'storage/uploads');
  mkdirSync(join(root, 'storage'), { recursive: true });
  const output = join(root, 'missing-uploads.tar');

  const result = createBundle(db, uploads, output);
  assert.notEqual(result.status, 0, 'uploads 缺失时备份必须失败');
  assert.match(result.stderr, /目录不存在：.*storage\/uploads/);
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(`${output}.sha256`), false);
});

test('合法空 uploads 被明确记录并能恢复到空目录', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  const sourceHash = readFileSync(db);
  const uploads = join(root, 'storage/uploads');
  mkdirSync(uploads, { recursive: true });
  const bundle = join(root, 'empty-uploads.tar');

  const created = createBundle(db, uploads, bundle);
  assert.equal(created.status, 0, created.stderr);
  const manifest = JSON.parse(execFileSync('/usr/bin/tar', ['-xOf', bundle, 'manifest.json'], { encoding: 'utf8' }));
  assert.deepEqual(manifest.uploads, { path: 'storage/uploads', empty: true, fileCount: 0 });
  assert.deepEqual(Object.keys(manifest.files), ['prisma/dev.db']);
  assert.deepEqual(readFileSync(db), sourceHash, '备份不得修改隔离源库');

  const restored = spawnSync('/bin/bash', [restoreScript, bundle], {
    cwd: project, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NODE_BIN: process.execPath, IELTS_DB_PATH: '' },
  });
  assert.equal(restored.status, 0, restored.stderr);
  const target = restored.stdout.match(/^RESTORED target=(.+)$/m)?.[1];
  assert.ok(target?.startsWith('/tmp/ielts-restore-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const restoredUploads = join(target, 'storage/uploads');
  assert.equal(existsSync(restoredUploads), true, '空 uploads 目录必须存在');
  assert.deepEqual(readdirSync(restoredUploads), []);
  assert.equal(sq(join(target, 'prisma/dev.db'), 'PRAGMA integrity_check;'), 'ok');
});

test('createBundle 拒绝数据库引用但 uploads 中缺失的文件', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  const uploads = join(root, 'storage/uploads');
  mkdirSync(uploads, { recursive: true });
  sq(db, ' INSERT INTO "AudioAsset" VALUES(\'audio-missing\',\'audio/missing.wav\',12,NULL);');
  const output = join(root, 'missing-reference.tar');

  const result = createBundle(db, uploads, output);
  assert.notEqual(result.status, 0, '数据库引用缺失时必须拒绝备份');
  assert.match(result.stderr, /业务附件引用文件不存在：.*AudioAsset/);
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(`${output}.sha256`), false);
});

test('createBundle 拒绝业务引用大小不一致', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  const uploads = join(root, 'storage/uploads');
  mkdirSync(uploads, { recursive: true });
  const bytes = Buffer.from('known attachment');
  writeFileSync(join(uploads, 'known.bin'), bytes);
  sq(db, ` INSERT INTO "AudioAsset" VALUES('audio-size','known.bin',${bytes.length + 1},'${createHash('sha256').update(bytes).digest('hex')}');`);
  const output = join(root, 'size-mismatch.tar');

  const result = createBundle(db, uploads, output);
  assert.notEqual(result.status, 0, '业务引用大小不一致时必须拒绝备份');
  assert.match(result.stderr, /业务附件引用大小不一致：.*AudioAsset/);
  assert.equal(existsSync(output), false);
});

test('createBundle 拒绝业务引用 sha256 不符', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  const uploads = join(root, 'storage/uploads');
  mkdirSync(uploads, { recursive: true });
  const bytes = Buffer.from('known attachment');
  writeFileSync(join(uploads, 'known.bin'), bytes);
  const wrongHash = '0'.repeat(64);
  assert.notEqual(wrongHash, createHash('sha256').update(bytes).digest('hex'));
  sq(db, ` INSERT INTO "AudioAsset" VALUES('audio-hash','known.bin',${bytes.length},'${wrongHash}');`);
  const output = join(root, 'hash-mismatch.tar');

  const result = createBundle(db, uploads, output);
  assert.notEqual(result.status, 0, '业务引用 sha256 不符时必须拒绝备份');
  assert.match(result.stderr, /业务附件引用 sha256 不符：.*AudioAsset/);
  assert.equal(existsSync(output), false);
});

test('六类业务引用、外部 URL 与孤儿报告可共存', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  const uploads = join(root, 'storage/uploads');
  mkdirSync(join(uploads, 'audio'), { recursive: true });
  mkdirSync(join(uploads, 'materials'), { recursive: true });
  const bytes = Buffer.from('shared attachment');
  const hash = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(uploads, 'audio/sample.wav'), bytes);
  writeFileSync(join(uploads, 'materials/sample.txt'), bytes);
  const orphan = Buffer.from('retain me');
  writeFileSync(join(uploads, 'orphan.bin'), orphan);
  sq(db, `
    INSERT INTO "AudioAsset" VALUES('audio-local','audio/sample.wav',${bytes.length},'${hash}');
    INSERT INTO "AudioAsset" VALUES('audio-external','https://example.com/audio.wav',NULL,NULL);
    INSERT INTO "RecordingAsset" VALUES('recording-local','audio/sample.wav',${bytes.length},'${hash}');
    INSERT INTO "DiagnosticAsset" VALUES('diagnostic-local','audio/sample.wav',${bytes.length},'${hash}');
    INSERT INTO "MaterialAsset" VALUES('material-local','materials/sample.txt',${bytes.length},'${hash}');
    INSERT INTO "EvidenceAttachment" VALUES('evidence-local','storage/uploads/audio/sample.wav',${bytes.length},'${hash}');
    INSERT INTO "EvidenceAttachment" VALUES('evidence-external','https://example.com/evidence.pdf',999,'not-a-local-hash');
    INSERT INTO "LearningOutput" VALUES('output-local','storage/uploads/materials/sample.txt');
  `);
  const bundle = join(root, 'references.tar');

  const created = createBundle(db, uploads, bundle);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /CHECKED attachments references=6 referenced_files=2 orphans=1/);
  assert.match(created.stdout, new RegExp(`ORPHAN storage\\/uploads\\/orphan\\.bin size=${orphan.length}`));
  const manifest = JSON.parse(execFileSync('/usr/bin/tar', ['-xOf', bundle, 'manifest.json'], { encoding: 'utf8' }));
  assert.deepEqual(manifest.attachmentConsistency, {
    referenceCount: 6,
    referencedFiles: ['audio/sample.wav', 'materials/sample.txt'],
    orphanCount: 1,
    orphanFiles: [{ path: 'orphan.bin', size: orphan.length }],
  });

  const restored = spawnSync('/bin/bash', [restoreScript, bundle], {
    cwd: project, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NODE_BIN: process.execPath, IELTS_DB_PATH: '' },
  });
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /VERIFIED attachments references=6 referenced_files=2 orphans=1/);
  const target = restored.stdout.match(/^RESTORED target=(.+)$/m)?.[1];
  assert.ok(target?.startsWith('/tmp/ielts-restore-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  assert.deepEqual(readFileSync(join(target, 'storage/uploads/orphan.bin')), orphan, '孤儿只能报告，不得删除');
});

for (const table of ['AudioAsset', 'RecordingAsset', 'DiagnosticAsset', 'MaterialAsset', 'EvidenceAttachment', 'LearningOutput']) {
  test(`createBundle 在缺少必需表 ${table} 时失败`, (t) => {
    const root = temporaryRoot(t);
    const db = isolatedDatabase(root);
    sq(db, `DROP TABLE "${table}";`);
    const uploads = join(root, 'storage/uploads');
    mkdirSync(uploads, { recursive: true });
    const output = join(root, `missing-${table}.tar`);
    const result = createBundle(db, uploads, output);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`缺少必需表：${table}`));
    assert.equal(existsSync(output), false);
  });
}

test('createBundle 在必需附件路径列缺失时失败', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  sq(db, 'ALTER TABLE "AudioAsset" RENAME TO "AudioAssetOld"; CREATE TABLE "AudioAsset"("id" TEXT PRIMARY KEY,"sizeBytes" INTEGER,"sha256" TEXT);');
  const uploads = join(root, 'storage/uploads');
  mkdirSync(uploads, { recursive: true });
  const output = join(root, 'missing-path-column.tar');
  const result = createBundle(db, uploads, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /缺少必需列：AudioAsset\.filePath/);
  assert.equal(existsSync(output), false);
});

test('createBundle 在迁移账本缺行时拒绝发布', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  sq(db, 'DELETE FROM "AppMigration" WHERE version=(SELECT min(version) FROM "AppMigration");');
  const uploads = join(root, 'storage/uploads');
  mkdirSync(uploads, { recursive: true });
  const output = join(root, 'missing-migration.tar');
  const result = createBundle(db, uploads, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /版本不兼容|migrations=/);
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(`${output}.sha256`), false);
  assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('.ielts-backup-publish-')), [], '失败备份不得遗留发布暂存目录');
});

test('createBundle 拒绝非空但不是 sha256 的业务 checksum', (t) => {
  const root = temporaryRoot(t);
  const db = isolatedDatabase(root);
  const uploads = join(root, 'storage/uploads');
  mkdirSync(uploads, { recursive: true });
  writeFileSync(join(uploads, 'known.bin'), 'known');
  sq(db, 'INSERT INTO "EvidenceAttachment" VALUES(\'evidence-bad\',\'storage/uploads/known.bin\',5,\'not-sha256\');');
  const output = join(root, 'invalid-reference-checksum.tar');

  const result = createBundle(db, uploads, output);
  assert.notEqual(result.status, 0, '非空非法 checksum 必须拒绝备份');
  assert.match(result.stderr, /业务附件引用 checksum 非空但不是 sha256/);
  assert.equal(existsSync(output), false);
});

test('createBundle 拒绝格式合法但非权威的 AppMigration checksum', (t) => {
  const root = temporaryRoot(t);
  const authoritative = checksumOnly(join(project, 'scripts/migrations/v2.2.mjs'), join(root, 'no-db.db'));
  const altered = authoritative === 'deadbeefdeadbeef' ? 'cafebabecafebabe' : 'deadbeefdeadbeef';
  const db = isolatedDatabase(root, { 'v2.2': altered });
  const uploads = join(root, 'storage/uploads');
  mkdirSync(uploads, { recursive: true });
  const output = join(root, 'bad-checksum.tar');

  const result = createBundle(db, uploads, output);
  assert.notEqual(result.status, 0, '非权威 checksum 必须拒绝备份');
  assert.match(result.stderr, /AppMigration checksum 与迁移脚本权威值不一致：v2\.2/);
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(`${output}.sha256`), false);
});
