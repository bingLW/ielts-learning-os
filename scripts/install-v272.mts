import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync,
  renameSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_DB = resolve(ROOT, 'prisma', 'dev.db');
const SQLITE3 = '/usr/bin/sqlite3';
const MIGRATIONS = ['v2.2', 'v2.3', 'v2.4', 'v2.4.1', 'v2.4.2', 'v2.5', 'v2.6', 'v2.7', 'v2.7.1', 'v2.7.2'];
const LEARNING_TABLES = [
  'planTask', 'planVersion', 'evidenceRecord', 'studySession', 'diagnosticAttempt',
  'placementReport', 'vocabWord', 'mistake', 'reviewTask', 'audioAsset', 'recordingAsset',
] as const;

interface Options {
  mode: 'new' | 'rebuild-local-dev';
  db: string;
  confirmed: boolean;
}

function usage(): never {
  throw new Error('用法：DATABASE_URL=file:/tmp/new.db tsx scripts/install-v272.mts --db /tmp/new.db；或 DATABASE_URL=file:./dev.db tsx scripts/install-v272.mts --rebuild-local-dev --confirm-discard-local-dev');
}

function parseOptions(argv: string[], databaseUrl: string | undefined): Options {
  let db: string | null = null;
  let rebuild = false;
  let confirmed = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--db') db = argv[++index] ?? '';
    else if (arg === '--rebuild-local-dev') rebuild = true;
    else if (arg === '--confirm-discard-local-dev') confirmed = true;
    else usage();
  }
  if (rebuild) {
    if (db || !confirmed) usage();
    if (databaseUrl !== 'file:./dev.db' && databaseUrl !== `file:${LIVE_DB}`) {
      throw new Error('安全阻断：重建本地开发库要求 DATABASE_URL 明确指向 file:./dev.db');
    }
    return { mode: 'rebuild-local-dev', db: LIVE_DB, confirmed };
  }
  if (!db || confirmed || !databaseUrl || !databaseUrl.startsWith('file:')) {
    throw new Error('安全阻断：必须显式提供 SQLite DATABASE_URL 与全新数据库 --db 路径');
  }
  const fromUrl = databaseUrl.slice(5).split('?', 1)[0];
  const target = resolve(db);
  if (!fromUrl.startsWith('/') || resolve(fromUrl) !== target) throw new Error('安全阻断：--db 必须是 DATABASE_URL 中的绝对路径');
  if (target === LIVE_DB) throw new Error('安全阻断：首次安装不得覆盖真实 prisma/dev.db');
  const realParent = realpathSync(dirname(target));
  const temporaryRoots = new Set([realpathSync(tmpdir()), realpathSync('/private/tmp')]);
  if (![...temporaryRoots].some((root) => realParent === root || realParent.startsWith(root + '/') || realParent.startsWith(root + '/'))) {
    throw new Error('安全阻断：新库只能建立在系统临时目录');
  }
  if (existsSync(target) && statSync(target).size !== 0) throw new Error('安全阻断：目标数据库非空');
  return { mode: 'new', db: target, confirmed: false };
}

function sql(db: string, text: string): string {
  return execFileSync(SQLITE3, ['-batch', '-bail', '-noheader', db], {
    input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function metadata(db: string) {
  const stat = statSync(db);
  return {
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    sha256: sha256(db),
    logicalSha256: createHash('sha256').update(sql(db, '.dump')).digest('hex'),
    integrity: sql(db, 'PRAGMA integrity_check;'),
    foreignKeyViolations: sql(db, 'PRAGMA foreign_key_check;') ? sql(db, 'PRAGMA foreign_key_check;').split('\n').length : 0,
  };
}

async function initialize(db: string): Promise<Record<string, unknown>> {
  const databaseUrl = `file:${db}`;
  execFileSync(process.execPath, [
    resolve(ROOT, 'node_modules', 'prisma', 'build', 'index.js'),
    'db', 'push', '--schema', resolve(ROOT, 'prisma', 'schema.prisma'), '--skip-generate',
  ], { cwd: ROOT, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: ['ignore', 'pipe', 'pipe'] });

  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    const before = Object.fromEntries(await Promise.all(LEARNING_TABLES.map(async (table) => [table, await (prisma[table] as { count(): Promise<number> }).count()])));
    if (Object.values(before).some((count) => count !== 0)) throw new Error('新库中检测到学习记录，拒绝 seed');
    const { seedDatabase } = await import('../prisma/seed.ts');
    await seedDatabase(prisma);
    await prisma.stage.updateMany({ where: { code: 'S0_PREP' }, data: { status: 'NOT_STARTED', startedAt: null } });
    await prisma.firstUseState.upsert({
      where: { id: 1 },
      create: { id: 1 },
      update: {},
    });
    const registered: Array<{ version: string; checksum: string }> = [];
    for (const version of MIGRATIONS) {
      const checksum = execFileSync(process.execPath, [resolve(ROOT, 'scripts', 'migrations', `${version}.mjs`), '--checksum-only'], {
        cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (!/^[a-f0-9]{16,64}$/.test(checksum)) throw new Error(`${version} checksum 无效`);
      await prisma.appMigration.upsert({
        where: { version },
        create: { id: `appmig-${version}`, version, checksum, note: 'v2.7.2 全新安装：schema 已建，登记权威迁移 checksum' },
        update: {},
      });
      registered.push({ version, checksum });
    }
    const after = Object.fromEntries(await Promise.all(LEARNING_TABLES.map(async (table) => [table, await (prisma[table] as { count(): Promise<number> }).count()])));
    if (Object.values(after).some((count) => count !== 0)) throw new Error('seed 写入了学习记录');
    const integrity = await prisma.$queryRawUnsafe('PRAGMA integrity_check;') as Array<{ integrity_check: string }>;
    const foreignKeys = await prisma.$queryRawUnsafe('PRAGMA foreign_key_check;') as unknown[];
    if (integrity[0]?.integrity_check !== 'ok' || foreignKeys.length !== 0) throw new Error('新库完整性或外键校验失败');
    return { learningRows: after, migrations: registered, integrity: 'ok', foreignKeyViolations: 0 };
  } finally {
    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2), process.env.DATABASE_URL);
  if (!existsSync(dirname(options.db))) throw new Error('数据库父目录不存在');
  if (!existsSync(SQLITE3)) throw new Error('找不到 sqlite3');

  if (options.mode === 'new') {
    if (existsSync(options.db) && lstatSync(options.db).isSymbolicLink()) throw new Error('安全阻断：目标不得为符号链接');
    const result = await initialize(options.db);
    console.log(JSON.stringify({ ok: true, mode: options.mode, database: options.db, ...result }, null, 2));
    return;
  }

  if (!existsSync(LIVE_DB)) throw new Error('本地开发库不存在');
  if (lstatSync(LIVE_DB).isSymbolicLink() || realpathSync(LIVE_DB) !== LIVE_DB) {
    throw new Error('安全阻断：本地开发库路径包含符号链接');
  }
  const sidecars = [`${LIVE_DB}-wal`, `${LIVE_DB}-shm`].filter((file) => existsSync(file));
  if (sidecars.length > 0) throw new Error(`安全阻断：存在 WAL/SHM，必须先由数据库正常关闭并处理：${sidecars.join(', ')}`);
  let holders = '';
  try {
    holders = execFileSync('lsof', ['-t', LIVE_DB], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
  if (holders) throw new Error(`安全阻断：数据库仍被进程占用：${holders}`);
  const before = metadata(LIVE_DB);
  if (before.integrity !== 'ok' || before.foreignKeyViolations !== 0) throw new Error('旧开发库完整性或外键检查失败');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archiveDir = resolve(ROOT, 'backups', 'database', 'v2.7.2', stamp);
  mkdirSync(archiveDir, { recursive: true });
  const archivedOriginal = join(archiveDir, 'dev.db.original');
  const archivedSnapshot = join(archiveDir, 'dev.db');
  const candidate = resolve(ROOT, 'prisma', `.ielts-v272-install-${stamp}.db`);
  if (existsSync(candidate)) throw new Error('安装候选库路径已存在');
  execFileSync(SQLITE3, ['-batch', '-bail', LIVE_DB], {
    input: `.backup '${archivedSnapshot.replaceAll("'", "''")}'\n`, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const snapshot = metadata(archivedSnapshot);
  if (snapshot.integrity !== 'ok' || snapshot.foreignKeyViolations !== 0 || snapshot.logicalSha256 !== before.logicalSha256) {
    throw new Error('归档快照校验失败，未替换开发库');
  }
  const initialized = await initialize(candidate);
  const candidateMetadata = metadata(candidate);
  if (candidateMetadata.integrity !== 'ok' || candidateMetadata.foreignKeyViolations !== 0) throw new Error('候选库校验失败');
  const unchanged = metadata(LIVE_DB);
  if (unchanged.sha256 !== before.sha256 || unchanged.size !== before.size || unchanged.mtime !== before.mtime) {
    throw new Error('旧开发库在安装期间发生变化，已安全停止');
  }

  renameSync(LIVE_DB, archivedOriginal);
  try {
    renameSync(candidate, LIVE_DB);
    chmodSync(LIVE_DB, 0o600);
  } catch (error) {
    renameSync(archivedOriginal, LIVE_DB);
    throw error;
  }
  const after = metadata(LIVE_DB);
  if (after.integrity !== 'ok' || after.foreignKeyViolations !== 0) throw new Error('替换后开发库校验失败');
  const report = {
    ok: true, mode: options.mode, database: LIVE_DB, archiveDir,
    archivedOriginal, archivedSnapshot, before, archived: snapshot, after,
    sidecarsPresent: sidecars, processHolders: [], ...initialized,
  };
  writeFileSync(join(archiveDir, 'install-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error: unknown) => {
  console.error(`v2.7.2 安装失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
