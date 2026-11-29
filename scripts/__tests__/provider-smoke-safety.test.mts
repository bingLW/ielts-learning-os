import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { resolveIsolatedSmokeDatabase } from '../helpers/providerSmokeSafety.mts';

const directory = mkdtempSync('/tmp/ielts-provider-safety-');
const isolatedPath = join(directory, 'database.sqlite');
const live = resolve('prisma/dev.db');
writeFileSync(isolatedPath, 'isolated');
const isolated = realpathSync(isolatedPath);

test.after(() => rmSync(directory, { recursive: true, force: true }));

test('接受 /tmp 内已有数据库并保留连接参数', () => {
  const result = resolveIsolatedSmokeDatabase(`file:${isolated}?connection_limit=4`, live);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.path, isolated);
    assert.equal(result.databaseUrl, `file:${isolated}?connection_limit=4`);
  }
});

test('拒绝 /tmp/../ 路径穿越', () => {
  const escaped = `/tmp/../${live.slice(1)}`;
  const result = resolveIsolatedSmokeDatabase(`file:${escaped}`, live);
  assert.equal(result.ok, false);
});

test('拒绝指向真实开发库的符号链接', () => {
  const link = join(directory, 'live-link.sqlite');
  symlinkSync(live, link);
  const result = resolveIsolatedSmokeDatabase(`file:${link}`, live);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /真实 prisma\/dev\.db/);
});

test('拒绝逃逸到 /tmp 外的符号链接', () => {
  const outside = resolve(`ielts-provider-outside-${process.pid}.sqlite`);
  const link = join(directory, 'outside-link.sqlite');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, link);
  try {
    const result = resolveIsolatedSmokeDatabase(`file:${link}`, live);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /符号链接逃逸/);
  } finally {
    rmSync(outside, { force: true });
  }
});

test('拒绝相对路径、缺失数据库、目录和非 file URL', () => {
  assert.equal(resolveIsolatedSmokeDatabase('file:relative.sqlite', live).ok, false);
  assert.equal(resolveIsolatedSmokeDatabase(`file:${join(directory, 'missing.sqlite')}`, live).ok, false);
  assert.equal(resolveIsolatedSmokeDatabase(`file:${directory}`, live).ok, false);
  assert.equal(resolveIsolatedSmokeDatabase('postgresql://localhost/smoke', live).ok, false);
});
