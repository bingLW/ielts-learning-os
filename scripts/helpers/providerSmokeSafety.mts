import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface IsolatedSmokeDatabase {
  ok: true;
  databaseUrl: string;
  path: string;
}

export interface RejectedSmokeDatabase {
  ok: false;
  reason: string;
}

function canonicalExisting(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

export function resolveIsolatedSmokeDatabase(
  databaseUrl: string | undefined,
  liveDatabasePath: string,
): IsolatedSmokeDatabase | RejectedSmokeDatabase {
  if (!databaseUrl?.startsWith('file:')) {
    return { ok: false, reason: '冒烟测试只允许 file: 下的显式隔离数据库' };
  }
  const raw = databaseUrl.slice('file:'.length);
  const queryIndex = raw.indexOf('?');
  const rawPath = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : raw.slice(queryIndex);
  if (!isAbsolute(rawPath)) {
    return { ok: false, reason: '冒烟测试数据库必须使用绝对路径' };
  }
  const candidate = resolve(rawPath);
  if (!existsSync(candidate)) {
    return { ok: false, reason: '冒烟测试数据库必须已存在，且位于 /tmp 隔离目录' };
  }
  let databasePath: string;
  try {
    const stats = statSync(candidate);
    if (!stats.isFile()) {
      return { ok: false, reason: '冒烟测试数据库路径必须是普通文件' };
    }
    if (stats.nlink !== 1) {
      return { ok: false, reason: '安全阻断：冒烟测试数据库不得是硬链接，避免写入其他路径共享的数据库' };
    }
    databasePath = realpathSync(candidate);
  } catch {
    return { ok: false, reason: '无法解析冒烟测试数据库的真实路径' };
  }
  const livePath = canonicalExisting(liveDatabasePath);
  if (databasePath === livePath) {
    return { ok: false, reason: '安全阻断：不得对真实 prisma/dev.db 执行 Provider 冒烟测试' };
  }
  const temporaryRoot = realpathSync('/tmp');
  const withinTemporaryRoot = relative(temporaryRoot, databasePath);
  if (!withinTemporaryRoot || withinTemporaryRoot === '..'
    || withinTemporaryRoot.startsWith(`..${sep}`) || isAbsolute(withinTemporaryRoot)) {
    return { ok: false, reason: '安全阻断：数据库真实路径必须严格位于 /tmp 内，禁止 .. 或符号链接逃逸' };
  }
  return { ok: true, databaseUrl: `file:${databasePath}${query}`, path: databasePath };
}
