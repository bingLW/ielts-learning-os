import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, linkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveIsolatedSmokeDatabase } from '../helpers/providerSmokeSafety.mts';

const directory = mkdtempSync('/tmp/ielts-provider-safety-');
const isolatedPath = join(directory, 'database.sqlite');
const live = resolve('prisma/dev.db');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
writeFileSync(isolatedPath, 'isolated');
const isolated = realpathSync(isolatedPath);

test.after(() => rmSync(directory, { recursive: true, force: true }));

test('发布版本一致且开发/生产服务只绑定回环地址', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string; scripts: Record<string, string> };
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as { version: string; packages: Record<string, { version?: string }> };
  assert.equal(manifest.version, '2.7.3');
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
  assert.equal(manifest.scripts.dev, 'next dev --hostname 127.0.0.1');
  assert.equal(manifest.scripts.start, 'next start --hostname 127.0.0.1');
});

function preflight(omit: string[] = [], overrides: NodeJS.ProcessEnv = {}): { status: string; reason: string; exitCode: number } {
  const env = { ...process.env };
  for (const key of [
    'AI_SMOKE_OPT_IN', 'AI_SMOKE_CONSENT', 'AI_PROVIDER_API_KEY', 'OPENAI_API_KEY',
    'AI_PROVIDER_BASE_URL', 'AI_PROVIDER_MODEL', 'DATABASE_URL',
    'AI_SMOKE_INPUT_PRICE_PER_MTOK', 'AI_SMOKE_OUTPUT_PRICE_PER_MTOK',
  ]) delete env[key];
  Object.assign(env, {
    AI_SMOKE_OPT_IN: '1',
    AI_SMOKE_CONSENT: '1',
    AI_PROVIDER_API_KEY: 'synthetic-preflight-key',
    AI_PROVIDER_BASE_URL: 'http://127.0.0.1:1/v1',
    AI_PROVIDER_MODEL: 'synthetic-preflight-model',
    AI_SMOKE_INPUT_PRICE_PER_MTOK: '0',
    AI_SMOKE_OUTPUT_PRICE_PER_MTOK: '0',
    DATABASE_URL: `file:${isolated}`,
  }, overrides);
  for (const key of omit) delete env[key];
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/provider-smoke.mts'], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  return JSON.parse(result.stdout.trim()) as { status: string; reason: string; exitCode: number };
}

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

test('拒绝多硬链接数据库，避免写入共享文件', () => {
  const link = join(directory, 'hardlink.sqlite');
  linkSync(isolatedPath, link);
  try {
    const result = resolveIsolatedSmokeDatabase(`file:${link}`, live);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /硬链接/);
  } finally {
    rmSync(link, { force: true });
  }
});

test('拒绝相对路径、缺失数据库、目录和非 file URL', () => {
  assert.equal(resolveIsolatedSmokeDatabase('file:relative.sqlite', live).ok, false);
  assert.equal(resolveIsolatedSmokeDatabase(`file:${join(directory, 'missing.sqlite')}`, live).ok, false);
  assert.equal(resolveIsolatedSmokeDatabase(`file:${directory}`, live).ok, false);
  assert.equal(resolveIsolatedSmokeDatabase('postgresql://localhost/smoke', live).ok, false);
});

test('缺少模型标识时返回 NOT_CONFIGURED，不发起 Provider 请求', () => {
  const result = preflight(['AI_PROVIDER_MODEL']);
  assert.equal(result.status, 'NOT_CONFIGURED');
  assert.match(result.reason, /AI_PROVIDER_MODEL/);
  assert.equal(result.exitCode, 0);
});

test('缺少显式模型价格时返回 NOT_CONFIGURED，不把未知成本记录为 0', () => {
  const result = preflight(['AI_SMOKE_INPUT_PRICE_PER_MTOK']);
  assert.equal(result.status, 'NOT_CONFIGURED');
  assert.match(result.reason, /AI_SMOKE_INPUT_PRICE_PER_MTOK/);
  assert.equal(result.exitCode, 0);
});
