import { execFileSync } from 'node:child_process';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve('scripts/install-v272.mts');
const tsx = resolve('node_modules/.bin/tsx');
const roots: string[] = [];

function run(args: string[], databaseUrl?: string) {
  return execFileSync(tsx, [script, ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...(databaseUrl ? { DATABASE_URL: databaseUrl } : { DATABASE_URL: '' }) },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('v2.7.2 数据库安装护栏', () => {
  it('在隔离空库建立定义数据、完整账本和首次使用状态，不生成学习记录', () => {
    const root = mkdtempSync(join(tmpdir(), 'ielts-install-v272-'));
    roots.push(root);
    const database = join(root, 'new.db');
    const output = run(['--db', database], `file:${database}`);
    const result = JSON.parse(output.slice(output.indexOf('{\n  "ok"'))) as {
      ok: boolean;
      migrations: Array<{ version: string }>;
      learningRows: Record<string, number>;
      integrity: string;
      foreignKeyViolations: number;
    };
    expect(result.ok).toBe(true);
    expect(result.migrations.map((row) => row.version)).toEqual([
      'v2.2', 'v2.3', 'v2.4', 'v2.4.1', 'v2.4.2', 'v2.5', 'v2.6', 'v2.7', 'v2.7.1', 'v2.7.2',
    ]);
    expect(Object.values(result.learningRows).every((count) => count === 0)).toBe(true);
    expect(result.integrity).toBe('ok');
    expect(result.foreignKeyViolations).toBe(0);
  }, 120_000);

  it('拒绝 PostgreSQL、路径不一致、非空库和缺少显式确认的本地重建', () => {
    const root = mkdtempSync(join(tmpdir(), 'ielts-install-v272-guard-'));
    roots.push(root);
    const database = join(root, 'new.db');
    expect(() => run(['--db', database], 'postgresql://user:pass@example.invalid/db')).toThrow(/SQLite DATABASE_URL/);
    expect(() => run(['--db', database], `file:${join(root, 'other.db')}`)).toThrow(/绝对路径/);
    writeFileSync(database, 'keep-existing-data');
    expect(() => run(['--db', database], `file:${database}`)).toThrow(/目标数据库非空/);
    expect(() => run(['--rebuild-local-dev'], 'file:./dev.db')).toThrow(/用法/);
    expect(() => run(['--rebuild-local-dev', '--confirm-discard-local-dev'], 'file:/tmp/other.db')).toThrow(/明确指向/);
  }, 120_000);

  it('拒绝把真实开发库当作新库目标', () => {
    const database = resolve('prisma/dev.db');
    expect(() => run(['--db', database], `file:${database}`)).toThrow(/首次安装不得覆盖真实/);
  });

  it('本地重建拒绝 dev.db 符号链接，保留链接和原目标且不产生归档', () => {
    const root = mkdtempSync(join(tmpdir(), 'ielts-install-v272-symlink-'));
    roots.push(root);
    const scripts = join(root, 'scripts');
    const prisma = join(root, 'prisma');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(prisma, { recursive: true });
    copyFileSync(script, join(scripts, 'install-v272.mts'));
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
    const target = join(root, 'outside-dev.db');
    const linkedDatabase = join(prisma, 'dev.db');
    writeFileSync(target, 'keep-target-database');
    symlinkSync(target, linkedDatabase);
    const before = readFileSync(target, 'utf8');
    const databaseUrl = 'file:./dev.db';
    let message = '';
    try {
      execFileSync(tsx, [join(scripts, 'install-v272.mts'), '--rebuild-local-dev', '--confirm-discard-local-dev'], {
        cwd: root,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      });
    } catch (error) {
      message = `${(error as { stdout?: string }).stdout ?? ''}${(error as { stderr?: string }).stderr ?? ''}`;
    }
    expect(message).toContain('符号链接');
    expect(lstatSync(linkedDatabase).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(before);
    expect(existsSync(join(root, 'backups'))).toBe(false);
  });
});
