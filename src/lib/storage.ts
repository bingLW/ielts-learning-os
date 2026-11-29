/**
 * v2.5 本地文件存储：音频上传与录音落盘。
 *
 * 原则（架构不变量）：音频二进制**绝不写 SQLite**，只落 `storage/uploads/`，
 * DB 只存相对路径 + sha256 + 大小 + MIME。所有写盘走 `node:fs`，路径经校验，
 * 防目录穿越。
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { AUDIO_ALLOWED_EXTENSIONS, STORAGE_DIR, UPLOAD_DIR } from './constants';

/** 项目根目录（storage 所在）。 */
export function storageRoot(): string {
  const configured = process.env.IELTS_STORAGE_ROOT?.trim();
  return path.resolve(configured || path.join(process.cwd(), STORAGE_DIR));
}

function ensureStorageRoot(): string {
  const root = storageRoot();
  if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (lstatSync(root).isSymbolicLink()) throw new Error('存储根目录包含符号链接');
  const canonical = realpathSync(root);
  if (!lstatSync(canonical).isDirectory()) throw new Error('存储根目录不是目录');
  return canonical;
}

/** storage/uploads 的绝对路径。 */
export function uploadsDir(): string {
  return path.join(storageRoot(), 'uploads');
}

/** 确保存储目录存在，返回绝对路径；根目录及父目录都不得经 symlink 逃逸。 */
export function ensureUploadsDir(): string {
  const dir = path.join(ensureStorageRoot(), 'uploads');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error('上传目录为符号链接');
  if (realpathSync(dir) !== dir) throw new Error('上传目录为符号链接');
  return dir;
}

/** 生成唯一文件名（日期前缀 + 随机 hex + 扩展名）。 */
export function uniqueFileName(extension: string): string {
  const safe = extension.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${day}-${randomBytes(8).toString('hex')}.${safe || 'bin'}`;
}

/** sha256（hex）。 */
export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export interface StoredFile {
  /** 相对 UPLOAD_DIR 的文件名（DB 存这个，可重建绝对路径）。 */
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  sha256: string;
}

/**
 * 把 Buffer 落盘到 storage/uploads，返回存储元数据。
 * 同名冲突由 uniqueFileName 规避；音频和录音统一以 0600 私有权限落盘。
 */
export function writeUploadedFile(buffer: Buffer, extension: string): StoredFile {
  if (!isAllowedExtension(extension)) throw new Error('不支持的音频扩展名');
  const dir = ensureUploadsDir();
  const name = uniqueFileName(extension);
  const absolutePath = path.join(dir, name);
  writeFileSync(absolutePath, buffer, { flag: 'wx', mode: 0o600 });
  if (realpathSync(absolutePath) !== absolutePath) {
    rmSync(absolutePath, { force: true });
    throw new Error('落盘路径包含符号链接');
  }
  return {
    relativePath: name,
    absolutePath,
    sizeBytes: buffer.byteLength,
    sha256: sha256Hex(buffer),
  };
}

/** 词法解析上传路径；不存在文件的 realpath 校验由调用方决定。 */
function resolveUploadPathLexical(relativePath: string): string {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.includes('\0') || relativePath.includes('\\')) {
    throw new Error('非法文件路径');
  }
  const dir = ensureUploadsDir();
  if (path.posix.normalize(relativePath) !== relativePath) throw new Error('非法文件路径');
  const resolved = path.resolve(dir, relativePath);
  if (!resolved.startsWith(dir + path.sep)) throw new Error('非法文件路径');
  return resolved;
}

/** 由相对路径还原绝对路径（防穿越：解析后必须仍在 uploads 目录内）。 */
export function resolveUploadPath(relativePath: string): string {
  const resolved = resolveUploadPathLexical(relativePath);
  // realpath 同时拒绝文件 symlink 和中间目录 symlink；必须与词法路径完全一致。
  if (realpathSync(resolved) !== resolved) throw new Error('文件路径包含符号链接');
  return resolved;
}

/** 将证据附件引用规范为 storage/uploads 相对路径；外部 HTTP(S) 链接原样保留。 */
export function normalizeEvidenceFileUri(value: string): string {
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
    throw new Error('非法附件路径');
  }
  const uploads = path.resolve(uploadsDir());
  let candidate = trimmed;
  if (path.isAbsolute(candidate)) {
    const resolved = path.resolve(candidate);
    const relativePath = path.relative(uploads, resolved);
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      throw new Error('附件必须位于 storage/uploads 目录内');
    }
    candidate = relativePath;
  } else if (candidate.startsWith(`${UPLOAD_DIR}/`)) {
    candidate = candidate.slice(UPLOAD_DIR.length + 1);
  } else if (candidate.startsWith('uploads/')) {
    candidate = candidate.slice('uploads/'.length);
  }
  const normalized = candidate.split(path.sep).join('/');
  const absolute = resolveUploadPath(normalized);
  if (!lstatSync(absolute).isFile()) throw new Error('附件路径不是普通文件');
  return `${UPLOAD_DIR}/${normalized}`;
}

/** 将本地上传文件的不同引用形式归一为物理文件名；外部引用返回 null。 */
export function normalizeUploadReference(value: string | null | undefined, strict = false): string | null {
  const trimmed = value?.trim();
  if (strict && trimmed && (trimmed.includes('\0') || trimmed.includes('\\'))) throw new Error('非法文件路径');
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')
    || /^https?:\/\//i.test(trimmed) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) {
    return null;
  }
  try {
    const uploads = path.resolve(uploadsDir());
    const canonicalUploads = existsSync(uploads) ? realpathSync(uploads) : uploads;
    let candidate = trimmed;
    if (path.isAbsolute(candidate)) {
      const absolute = path.resolve(candidate);
      const relativeToCanonical = path.relative(canonicalUploads, absolute);
      candidate = relativeToCanonical && relativeToCanonical !== '..' && !relativeToCanonical.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relativeToCanonical)
        ? relativeToCanonical
        : path.relative(uploads, absolute);
      if (!candidate || candidate.startsWith('..') || path.isAbsolute(candidate)) {
        if (strict) throw new Error('非法文件路径');
        return null;
      }
    } else if (candidate.startsWith(`${UPLOAD_DIR}/`)) {
      candidate = candidate.slice(UPLOAD_DIR.length + 1);
    } else if (candidate.startsWith('uploads/')) {
      candidate = candidate.slice('uploads/'.length);
    }
    candidate = path.posix.normalize(candidate);
    if (!candidate || candidate === '.' || candidate === '..' || candidate.startsWith('../') || path.isAbsolute(candidate)) {
      if (strict) throw new Error('非法文件路径');
      return null;
    }
    const resolved = resolveUploadPathLexical(candidate);
    const canonicalCandidate = path.resolve(canonicalUploads, candidate);
    if (existsSync(resolved) && realpathSync(resolved) !== canonicalCandidate) {
      if (strict) throw new Error('文件路径包含符号链接');
      return null;
    }
    return candidate;
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

/** 校验文件扩展名是否在允许集合内。 */
export function isAllowedExtension(extension: string): boolean {
  return AUDIO_ALLOWED_EXTENSIONS.includes(
    extension.replace(/^\./, '').toLowerCase() as (typeof AUDIO_ALLOWED_EXTENSIONS)[number],
  );
}

/** 从文件名或 MIME 推断扩展名（仅做落盘命名用，非安全边界）。 */
export function extensionFromMime(mimeType: string | null | undefined): string {
  const map: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/aac': 'aac',
  };
  return (mimeType && map[mimeType]) || 'bin';
}

/** 删除本地文件：不存在视为成功，路径不安全或真实删除失败必须抛错。 */
export function deleteUploadedFile(relativePath: string): void {
  const resolved = resolveUploadPathLexical(relativePath);
  try {
    const stat = lstatSync(resolved);
    if (stat.isSymbolicLink() || realpathSync(resolved) !== resolved) {
      throw new Error('文件路径包含符号链接');
    }
    unlinkSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

// ───────────────────── v2.6 学习材料（只追加，不改上面的既有函数） ─────────────────────

/** 材料文件允许的扩展名（小写、不带点）。 */
export const MATERIAL_ALLOWED_EXTENSIONS = [
  'txt',
  'md',
  'markdown',
  'html',
  'htm',
  'pdf',
  'docx',
] as const;

/** 材料文件根目录：storage/uploads/materials。 */
export function materialsDir(): string {
  return path.join(uploadsDir(), 'materials');
}

/** 确保材料目录存在，返回 canonical 绝对路径，并拒绝 symlink 逃逸。 */
export function ensureMaterialsDir(): string {
  const dir = path.join(ensureUploadsDir(), 'materials');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error('材料目录为符号链接');
  if (realpathSync(dir) !== dir) throw new Error('材料目录为符号链接');
  return dir;
}

/** materialId 只允许 ASCII 字母数字（cuid/本地 hex id 都满足），用于阻断路径穿越。 */
function assertSafeMaterialId(materialId: string): string {
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(materialId)) {
    throw new Error('非法材料 ID');
  }
  return materialId;
}

/** 材料目录在 uploads 根下的唯一合法相对路径。 */
export function materialRelativePath(materialId: string): string {
  return path.posix.join('materials', assertSafeMaterialId(materialId));
}

function ensureMaterialDir(materialId: string): string {
  const dir = path.join(ensureMaterialsDir(), assertSafeMaterialId(materialId));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error('材料目录为符号链接');
  if (realpathSync(dir) !== dir) throw new Error('材料目录为符号链接');
  return dir;
}

/** 统一扩展名形态：去点、小写；非字母数字字符一律拒绝，不做静默改写。 */
export function normalizeMaterialExtension(extension: string): string {
  return extension.replace(/^\./, '').toLowerCase();
}

/** 从文件名取扩展名（无扩展名返回空串；非落盘安全边界，仅用于选择解析器）。 */
export function extensionFromFileName(fileName: string): string {
  const base = path.basename(fileName.replace(/\\/g, '/'));
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return normalizeMaterialExtension(base.slice(dot + 1));
}

/** 扩展名是否在材料白名单内。 */
export function isAllowedMaterialExtension(extension: string): boolean {
  const normalized = normalizeMaterialExtension(extension);
  return (MATERIAL_ALLOWED_EXTENSIONS as readonly string[]).includes(normalized);
}

export interface StoredMaterialFile {
  /** 相对 storage/uploads 的路径：materials/{materialId}/original.{ext}（绝不进前端 DTO）。 */
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  sha256: string;
}

/**
 * 落盘材料原文：`storage/uploads/materials/{materialId}/original.{ext}`。
 *
 * 三条硬约束（架构 §6.6）：
 * 1. `flag:'wx'` —— 绝不覆盖已有文件（同名说明逻辑上重跑，宁可失败）；
 * 2. 写后 `chmod 0444` —— 原文是审计基线，任何后续流程都不得改写；
 * 3. 客户端永不提交路径，路径完全由 materialId + 服务端扩展名拼出。
 */
export function writeOriginalMaterialFile(
  buffer: Buffer,
  materialId: string,
  extension: string,
): StoredMaterialFile {
  const safeId = assertSafeMaterialId(materialId);
  const ext = normalizeMaterialExtension(extension);
  if (!isAllowedMaterialExtension(ext)) throw new Error('不支持的材料扩展名');
  const dir = ensureMaterialDir(safeId);
  const absolutePath = path.join(dir, `original.${ext}`);
  writeFileSync(absolutePath, buffer, { flag: 'wx' });
  try {
    chmodSync(absolutePath, 0o444);
  } catch {
    // 某些文件系统（容器挂载）不支持改权限：不影响正确性，只是少一层保护
  }
  return {
    relativePath: path.posix.join(materialRelativePath(safeId), `original.${ext}`),
    absolutePath,
    sizeBytes: buffer.byteLength,
    sha256: sha256Hex(buffer),
  };
}

/**
 * 落盘派生文件（解析快照等）：`storage/uploads/materials/{materialId}/{fileName}`。
 *
 * 与原文的差别：派生文件**允许覆盖**（重跑解析会重写同一路径），因此用 `flag:'w'`
 * 且不 chmod 0444；它随时可以由原文重新生成，不承担审计基线职责。
 *
 * @param fileName 只允许字母数字与点（如 `parsed.json`），防止路径穿越
 */
export function writeDerivedMaterialFile(
  buffer: Buffer,
  materialId: string,
  fileName: string,
): StoredMaterialFile {
  const safeId = assertSafeMaterialId(materialId);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(fileName)) throw new Error('非法派生文件名');
  const safeName = fileName;
  const dir = ensureMaterialDir(safeId);
  const absolutePath = path.join(dir, safeName);
  if (existsSync(absolutePath)) {
    const existing = lstatSync(absolutePath);
    if (existing.isSymbolicLink() || realpathSync(absolutePath) !== absolutePath) {
      throw new Error('文件路径包含符号链接');
    }
  }
  writeFileSync(absolutePath, buffer, { flag: 'w' });
  return {
    relativePath: path.posix.join(materialRelativePath(safeId), safeName),
    absolutePath,
    sizeBytes: buffer.byteLength,
    sha256: sha256Hex(buffer),
  };
}

/** 删除某材料的整个目录：不存在视为成功，路径不安全或真实删除失败必须抛错。 */
export function deleteMaterialDir(materialId: string): void {
  const safeId = assertSafeMaterialId(materialId);
  const dir = path.join(ensureMaterialsDir(), safeId);
  try {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || realpathSync(dir) !== dir) {
      throw new Error('材料目录为符号链接');
    }
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/** 兼容清理队列中的历史错误文本，避免旧记录把绝对路径带到 UI。 */
export function redactStoragePaths(message: string): string {
  return message.replace(/(?:[A-Za-z]:[\\/]|\/)[^\s"'（）]+/g, '[storage-path]');
}

/** 面向队列/UI 的存储错误：保留可操作原因，但绝不泄露绝对路径。 */
export function storageErrorMessage(error: unknown): string {
  if (error instanceof Error && [
    '非法文件路径',
    '文件路径包含符号链接',
    '材料目录为符号链接',
    '上传目录为符号链接',
    '存储根目录包含符号链接',
    '存储根目录不是目录',
    '不支持的材料扩展名',
    '重试记录的相对路径与材料 ID 不一致',
    '材料记录仍存在，已停止文件删除重试',
    '诊断音频重试路径不是合法的上传文件',
    '诊断音频仍被资产记录引用，已停止文件删除重试',
    '未知的文件删除重试类型',
  ].includes(error.message)) {
    return error.message;
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return '存储目录权限不足，文件删除失败';
    case 'EBUSY':
      return '文件仍被占用，文件删除失败';
    case 'ENOTEMPTY':
    case 'EEXIST':
      return '材料目录仍包含文件，文件删除失败';
    default:
      return code ? `文件删除失败（${code}）` : '文件删除失败';
  }
}

/** 日志只记录稳定错误码，不记录用户路径或文件内容。 */
export function storageErrorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN';
}

export { STORAGE_DIR, UPLOAD_DIR };
