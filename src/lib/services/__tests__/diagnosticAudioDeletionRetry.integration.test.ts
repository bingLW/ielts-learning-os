import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { prisma, cleanup } = await createTestDb({ connectionLimit: 2 });
const storage = await import('@/lib/storage');
const { deleteDiagnosticSession } = await import('@/lib/diagnostic/service');
const {
  listPendingFileDeletionRetries,
  recordDiagnosticAudioDeletionFailure,
  retryPendingFileDeletions,
} = await import('@/lib/services/fileDeletionRetry');

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

async function diagnosticAudio(relativePath: string) {
  const blueprint = await prisma.diagnosticBlueprint.create({
    data: { code: `BP-${randomUUID()}`, version: '1', title: '删除重试测试' },
  });
  const item = await prisma.diagnosticItem.create({
    data: {
      blueprintId: blueprint.id,
      itemCode: `ITEM-${randomUUID()}`,
      skill: 'SPEAKING',
      subskill: 'FLUENCY',
      targetLevelMin: 'A2',
      targetLevelMax: 'B1',
      taskType: 'OPEN_SPEAKING',
      sourceType: 'RUBRIC',
      prompt: '合成测试题',
    },
  });
  const session = await prisma.diagnosticSession.create({
    data: { status: 'COMPLETED', blueprintId: blueprint.id },
  });
  const attempt = await prisma.diagnosticAttempt.create({
    data: { sessionId: session.id, itemId: item.id, sequence: 1, status: 'SCORED' },
  });
  const asset = await prisma.diagnosticAsset.create({
    data: { attemptId: attempt.id, kind: 'AUDIO', storagePath: relativePath },
  });
  return { session, attempt, asset };
}

describe('诊断音频删除失败与重试', () => {
  it('删除会话前同事务登记独占音频，且不删除其他会话仍引用的文件', async () => {
    const exclusive = storage.writeUploadedFile(Buffer.from('exclusive-audio'), 'wav');
    const shared = storage.writeUploadedFile(Buffer.from('shared-audio'), 'wav');
    const { session, attempt, asset } = await diagnosticAudio(exclusive.relativePath);
    const sharedAsset = await prisma.diagnosticAsset.create({
      data: { attemptId: attempt.id, kind: 'AUDIO', storagePath: shared.relativePath },
    });
    const other = await diagnosticAudio(shared.relativePath);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER diagnostic_retry_required_before_delete
      BEFORE DELETE ON "DiagnosticSession"
      WHEN OLD.id = '${session.id}'
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM "FileDeletionRetry"
          WHERE subjectType = 'DIAGNOSTIC_AUDIO' AND subjectId = '${asset.id}'
            AND relativePath = '${exclusive.relativePath}' AND status = 'PENDING'
        ) THEN RAISE(ABORT, 'missing pending diagnostic audio deletion retry') END;
      END
    `);
    try {
      const result = await deleteDiagnosticSession(prisma, session.id);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.warning).toContain('仍被引用');
      expect(await prisma.diagnosticSession.findUnique({ where: { id: session.id } })).toBeNull();
      expect(await prisma.diagnosticAsset.findUnique({ where: { id: sharedAsset.id } })).toBeNull();
      expect(await prisma.diagnosticAsset.findUnique({ where: { id: other.asset.id } })).not.toBeNull();
      expect(existsSync(exclusive.absolutePath)).toBe(false);
      expect(existsSync(shared.absolutePath)).toBe(true);
      expect(await prisma.fileDeletionRetry.findUniqueOrThrow({
        where: { subjectType_subjectId: { subjectType: 'DIAGNOSTIC_AUDIO', subjectId: asset.id } },
      })).toMatchObject({ status: 'RESOLVED', relativePath: exclusive.relativePath });
      expect(await prisma.fileDeletionRetry.count({
        where: { subjectType: 'DIAGNOSTIC_AUDIO', subjectId: sharedAsset.id },
      })).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS diagnostic_retry_required_before_delete');
      await prisma.diagnosticSession.deleteMany({ where: { id: { in: [session.id, other.session.id] } } });
      rmSync(exclusive.absolutePath, { force: true });
      rmSync(shared.absolutePath, { force: true });
    }
  });

  it.each(['bare', 'dot', 'uploads', 'storage', 'absolute'] as const)('%s 引用形式按规范路径登记并删除独占音频', async (form) => {
    const stored = storage.writeUploadedFile(Buffer.from('path-normalization-audio'), 'wav');
    const reference = form === 'bare' ? stored.relativePath
      : form === 'dot' ? `./${stored.relativePath}`
        : form === 'uploads' ? `uploads/${stored.relativePath}`
          : form === 'storage' ? `storage/uploads/${stored.relativePath}`
            : stored.absolutePath;
    const { session, asset } = await diagnosticAudio(reference);
    const result = await deleteDiagnosticSession(prisma, session.id);
    expect(result.ok).toBe(true);
    expect(existsSync(stored.absolutePath)).toBe(false);
    expect(await prisma.fileDeletionRetry.findUniqueOrThrow({
      where: { subjectType_subjectId: { subjectType: 'DIAGNOSTIC_AUDIO', subjectId: asset.id } },
    })).toMatchObject({ status: 'RESOLVED', relativePath: stored.relativePath });
  });

  it('非法本地音频路径阻断会话删除且不静默遗留资产', async () => {
    const { session, asset } = await diagnosticAudio('../escape.wav');
    await expect(deleteDiagnosticSession(prisma, session.id)).rejects.toThrow();
    expect(await prisma.diagnosticSession.findUnique({ where: { id: session.id } })).not.toBeNull();
    expect(await prisma.diagnosticAsset.findUnique({ where: { id: asset.id } })).not.toBeNull();
    expect(await prisma.fileDeletionRetry.count({ where: { subjectType: 'DIAGNOSTIC_AUDIO', subjectId: asset.id } })).toBe(0);
    await prisma.diagnosticAsset.delete({ where: { id: asset.id } });
    await prisma.diagnosticSession.delete({ where: { id: session.id } });
  });

  it('队列预写失败时会话、资产与音频均保留', async () => {
    const stored = storage.writeUploadedFile(Buffer.from('synthetic-audio'), 'wav');
    const { session, asset } = await diagnosticAudio(stored.relativePath);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER diagnostic_retry_insert_failure
      BEFORE INSERT ON "FileDeletionRetry"
      BEGIN SELECT RAISE(ABORT, 'simulated diagnostic retry queue write failure'); END
    `);
    try {
      await expect(deleteDiagnosticSession(prisma, session.id)).rejects.toThrow();
      expect(await prisma.diagnosticSession.findUnique({ where: { id: session.id } })).not.toBeNull();
      expect(await prisma.diagnosticAsset.findUnique({ where: { id: asset.id } })).not.toBeNull();
      expect(await prisma.fileDeletionRetry.count({
        where: { subjectType: 'DIAGNOSTIC_AUDIO', subjectId: asset.id },
      })).toBe(0);
      expect(existsSync(stored.absolutePath)).toBe(true);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS diagnostic_retry_insert_failure');
      await prisma.diagnosticSession.deleteMany({ where: { id: session.id } });
      rmSync(stored.absolutePath, { force: true });
    }
  });

  it('会话删除后物理删除失败会登记，重试成功后关闭队列', async () => {
    const stored = storage.writeUploadedFile(Buffer.from('synthetic-audio'), 'wav');
    const { session, asset } = await diagnosticAudio(stored.relativePath);
    vi.spyOn(storage, 'deleteUploadedFile').mockImplementationOnce(() => {
      throw Object.assign(new Error(`cannot remove ${stored.absolutePath}`), { code: 'EACCES' });
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await deleteDiagnosticSession(prisma, session.id);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.warning).toContain('重试队列');
    expect(await prisma.diagnosticSession.findUnique({ where: { id: session.id } })).toBeNull();
    expect(await prisma.diagnosticAsset.findUnique({ where: { id: asset.id } })).toBeNull();
    expect(existsSync(stored.absolutePath)).toBe(true);
    expect(await listPendingFileDeletionRetries()).toEqual([
      expect.objectContaining({
        subjectType: 'DIAGNOSTIC_AUDIO', subjectId: asset.id,
        relativePath: stored.relativePath, attempts: 1,
      }),
    ]);

    expect(await retryPendingFileDeletions()).toEqual({ attempted: 1, resolved: 1, failed: 0, skipped: 0 });
    expect(existsSync(stored.absolutePath)).toBe(false);
    expect(await listPendingFileDeletionRetries()).toEqual([]);
  });

  it('跨表等价物理引用在会话删除和失败重试时均保留音频', async () => {
    const stored = storage.writeUploadedFile(Buffer.from('cross-reference-audio'), 'wav');
    const { session } = await diagnosticAudio(stored.relativePath);
    const attachment = await prisma.evidenceAttachment.create({
      data: {
        fileUri: `storage/uploads/${stored.relativePath}`,
        evidenceType: 'RECORDING', linkedEntity: 'EVIDENCE_RECORD', linkedId: 'external-evidence',
      },
    });
    const deleted = await deleteDiagnosticSession(prisma, session.id);
    expect(deleted.ok).toBe(true);
    if (deleted.ok) expect(deleted.warning).toContain('仍被引用');
    expect(existsSync(stored.absolutePath)).toBe(true);
    await prisma.evidenceAttachment.delete({ where: { id: attachment.id } });

    const retryStored = storage.writeUploadedFile(Buffer.from('cross-reference-retry-audio'), 'wav');
    const { asset } = await diagnosticAudio(retryStored.relativePath);
    await recordDiagnosticAudioDeletionFailure(asset.id, retryStored.relativePath, new Error('EACCES'));
    const audio = await prisma.audioAsset.create({
      data: { title: '共享物理音频', filePath: `uploads/${retryStored.relativePath}` },
    });
    expect(await retryPendingFileDeletions()).toEqual({ attempted: 1, resolved: 0, failed: 1, skipped: 0 });
    expect(existsSync(retryStored.absolutePath)).toBe(true);
    expect((await listPendingFileDeletionRetries())[0]?.lastError).toContain('仍被资产记录引用');
    await prisma.audioAsset.delete({ where: { id: audio.id } });
    await prisma.diagnosticAsset.delete({ where: { id: asset.id } });
    expect((await retryPendingFileDeletions()).resolved).toBe(1);
    expect(existsSync(retryStored.absolutePath)).toBe(false);
  });

  it('音频仍被引用时拒绝删除，非法路径不能进入队列', async () => {
    const stored = storage.writeUploadedFile(Buffer.from('synthetic-audio'), 'wav');
    const { asset } = await diagnosticAudio(stored.relativePath);
    await recordDiagnosticAudioDeletionFailure(asset.id, stored.relativePath, new Error('EACCES'));

    expect(await retryPendingFileDeletions()).toEqual({ attempted: 1, resolved: 0, failed: 1, skipped: 0 });
    expect(existsSync(stored.absolutePath)).toBe(true);
    expect((await listPendingFileDeletionRetries())[0]?.lastError).toContain('仍被资产记录引用');
    await expect(recordDiagnosticAudioDeletionFailure('bad', '../escape.wav', new Error('EACCES')))
      .rejects.toThrow('合法的上传文件');

    await prisma.diagnosticAsset.delete({ where: { id: asset.id } });
    expect((await retryPendingFileDeletions()).resolved).toBe(1);
    expect(existsSync(stored.absolutePath)).toBe(false);
  });
});
