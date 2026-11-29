import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteMaterialDir,
  deleteUploadedFile,
  materialRelativePath,
  normalizeEvidenceFileUri,
  redactStoragePaths,
  resolveUploadPath,
  storageErrorMessage,
  storageRoot,
  writeDerivedMaterialFile,
  writeOriginalMaterialFile,
  writeUploadedFile,
} from '@/lib/storage';

const suiteRoot = mkdtempSync(join(tmpdir(), 'ielts-storage-security-'));
const previousRoot = process.env.IELTS_STORAGE_ROOT;
let root = '';

beforeEach(() => {
  root = mkdtempSync(join(suiteRoot, 'case-'));
  process.env.IELTS_STORAGE_ROOT = root;
});

afterAll(() => {
  if (previousRoot === undefined) delete process.env.IELTS_STORAGE_ROOT;
  else process.env.IELTS_STORAGE_ROOT = previousRoot;
  rmSync(suiteRoot, { recursive: true, force: true });
});

describe('IELTS_STORAGE_ROOT 与存储边界', () => {
  it('按配置根目录隔离落盘，并使用私有目录/音频权限', () => {
    const stored = writeUploadedFile(Buffer.from('audio'), '.wav');
    expect(storageRoot()).toBe(resolve(root));
    expect(stored.absolutePath.startsWith(join(realpathSync(root), 'uploads') + '/')).toBe(true);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, 'uploads')).mode & 0o777).toBe(0o700);
    expect(statSync(stored.absolutePath).mode & 0o777).toBe(0o600);
  });

  it('相对配置根按当前工作目录解析', () => {
    process.env.IELTS_STORAGE_ROOT = relative(process.cwd(), root);
    expect(storageRoot()).toBe(resolve(root));
  });

  it('拒绝路径穿越、非规范路径和 uploads 外文件删除', () => {
    writeUploadedFile(Buffer.from('inside'), 'wav');
    const outside = join(root, 'outside.wav');
    writeFileSync(outside, 'keep');
    for (const candidate of ['../outside.wav', './inside.wav', 'nested/../inside.wav', '/tmp/outside.wav', '..\\outside.wav']) {
      expect(() => resolveUploadPath(candidate)).toThrow('非法文件路径');
      expect(() => deleteUploadedFile(candidate)).toThrow('非法文件路径');
    }
    expect(readFileSync(outside, 'utf8')).toBe('keep');
  });

  it('拒绝文件与材料目录符号链接，不删除链接目标', () => {
    const uploads = join(root, 'uploads');
    mkdirSync(uploads, { recursive: true });
    const outsideFile = join(root, 'outside.txt');
    const outsideDir = join(root, 'outside-dir');
    writeFileSync(outsideFile, 'keep-file');
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, 'keep.txt'), 'keep-dir');
    symlinkSync(outsideFile, join(uploads, 'linked.wav'));
    symlinkSync(outsideDir, join(uploads, 'materials'));

    expect(() => deleteUploadedFile('linked.wav')).toThrow('文件路径包含符号链接');
    expect(() => deleteMaterialDir('material123')).toThrow('材料目录为符号链接');
    expect(readFileSync(outsideFile, 'utf8')).toBe('keep-file');
    expect(readFileSync(join(outsideDir, 'keep.txt'), 'utf8')).toBe('keep-dir');
  });

  it('拒绝可执行/伪装扩展名和派生文件穿越或符号链接', () => {
    expect(() => writeUploadedFile(Buffer.from('x'), 'exe')).toThrow('不支持的音频扩展名');
    expect(() => writeOriginalMaterialFile(Buffer.from('x'), 'material123', 'exe')).toThrow('不支持的材料扩展名');
    expect(() => writeOriginalMaterialFile(Buffer.from('x'), 'material123', 't?xt')).toThrow('不支持的材料扩展名');
    expect(() => writeOriginalMaterialFile(Buffer.from('x'), '../escape', 'txt')).toThrow('非法材料 ID');
    expect(() => writeDerivedMaterialFile(Buffer.from('x'), 'material123', '../escape.json')).toThrow('非法派生文件名');

    const dir = join(root, 'uploads', 'materials', 'material123');
    mkdirSync(dir, { recursive: true });
    const target = join(root, 'target.json');
    writeFileSync(target, 'unchanged');
    symlinkSync(target, join(dir, 'parsed.json'));
    expect(() => writeDerivedMaterialFile(Buffer.from('changed'), 'material123', 'parsed.json')).toThrow('文件路径包含符号链接');
    expect(readFileSync(target, 'utf8')).toBe('unchanged');
  });

  it('证据附件引用规范为 uploads 相对路径，并拒绝穿越与目录', () => {
    const uploads = join(root, 'uploads');
    mkdirSync(uploads, { recursive: true });
    const file = join(uploads, 'answer.txt');
    writeFileSync(file, 'answer');
    expect(normalizeEvidenceFileUri(file)).toBe('storage/uploads/answer.txt');
    expect(normalizeEvidenceFileUri('storage/uploads/answer.txt')).toBe('storage/uploads/answer.txt');
    expect(normalizeEvidenceFileUri('uploads/answer.txt')).toBe('storage/uploads/answer.txt');
    expect(normalizeEvidenceFileUri('answer.txt')).toBe('storage/uploads/answer.txt');
    expect(normalizeEvidenceFileUri('https://example.invalid/answer.txt')).toBe('https://example.invalid/answer.txt');
    expect(() => normalizeEvidenceFileUri(join(root, 'outside.txt'))).toThrow('storage/uploads');
    expect(() => normalizeEvidenceFileUri('../outside.txt')).toThrow('非法文件路径');
    expect(() => normalizeEvidenceFileUri('missing.txt')).toThrow();
    mkdirSync(join(uploads, 'answer-dir'));
    expect(() => normalizeEvidenceFileUri('answer-dir')).toThrow('不是普通文件');
    symlinkSync(file, join(uploads, 'answer-link.txt'));
    expect(() => normalizeEvidenceFileUri('answer-link.txt')).toThrow('符号链接');
  });

  it('历史错误和队列错误不暴露绝对路径', () => {
    const absolute = join(root, 'materials', 'secret');
    expect(redactStoragePaths(`failed to remove ${absolute}`)).not.toContain(absolute);
    expect(storageErrorMessage(new Error(`failed to remove ${absolute}`))).toBe('文件删除失败');
    expect(storageErrorMessage(Object.assign(new Error(absolute), { code: 'EACCES' }))).toBe('存储目录权限不足，文件删除失败');
  });

  it('配置根目录本身为符号链接时拒绝写入', () => {
    const target = join(suiteRoot, 'root-target');
    mkdirSync(target, { recursive: true });
    const link = join(suiteRoot, 'root-link');
    symlinkSync(target, link);
    process.env.IELTS_STORAGE_ROOT = link;
    expect(() => writeUploadedFile(Buffer.from('x'), 'wav')).toThrow('存储根目录包含符号链接');
    expect(existsSync(join(target, 'uploads'))).toBe(false);
  });

  it('材料相对路径由服务端 ID 生成且不接受穿越 ID', () => {
    expect(materialRelativePath('material123')).toBe('materials/material123');
    expect(() => materialRelativePath('../../escape')).toThrow('非法材料 ID');
    expect(lstatSync(root).isDirectory()).toBe(true);
  });
});
