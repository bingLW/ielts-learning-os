import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_DB = resolve(ROOT, 'prisma', 'dev.db');

function parseOptions(argv: string[], databaseUrl: string | undefined): string {
  if (argv.length !== 2 || argv[0] !== '--db' || !argv[1] || !databaseUrl?.startsWith('file:')) {
    throw new Error('用法：DATABASE_URL=file:/tmp/new.db tsx scripts/install-v274.mts --db /tmp/new.db');
  }
  const fromUrl = databaseUrl.slice(5).split('?', 1)[0];
  const target = resolve(argv[1]);
  if (!fromUrl.startsWith('/') || resolve(fromUrl) !== target) throw new Error('安全阻断：--db 必须是 DATABASE_URL 中的绝对路径');
  if (target === LIVE_DB) throw new Error('安全阻断：首次安装不得覆盖真实 prisma/dev.db');
  if (!existsSync(dirname(target))) throw new Error('数据库父目录不存在');
  const realParent = realpathSync(dirname(target));
  const roots = new Set([realpathSync(tmpdir()), realpathSync('/private/tmp')]);
  if (![...roots].some((root) => realParent === root || realParent.startsWith(`${root}/`))) {
    throw new Error('安全阻断：新库只能建立在系统临时目录');
  }
  if (existsSync(target) && (lstatSync(target).isSymbolicLink() || lstatSync(target).size !== 0)) {
    throw new Error('安全阻断：目标必须是不存在的全新数据库或空文件');
  }
  return target;
}

const db = parseOptions(process.argv.slice(2), process.env.DATABASE_URL);
const env = { ...process.env, DATABASE_URL: `file:${db}` };
execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'scripts/install-v272.mts'), '--db', db], {
  cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
});
const migration = execFileSync(process.execPath, [join(ROOT, 'scripts/migrations/v2.7.4.mjs'), '--db', db], {
  cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});
const report = JSON.parse(migration) as { ok?: boolean; checksum?: string; rowsAfter?: number };
if (report.ok !== true) throw new Error('v2.7.4 迁移登记失败');
console.log(JSON.stringify({ ok: true, version: 'v2.7.4', mode: 'new', database: db, migration: report }, null, 2));
