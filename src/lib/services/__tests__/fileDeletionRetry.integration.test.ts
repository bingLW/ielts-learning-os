import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { prisma, cleanup } = await createTestDb({ connectionLimit: 2 });
const storage = await import('@/lib/storage');
const { deleteMaterialWithCascade } = await import('@/lib/services/materialDeletion');
const fileDeletionRetry = await import('@/lib/services/fileDeletionRetry');
const { listPendingFileDeletionRetries, recordDiagnosticAudioDeletionFailure, retryPendingFileDeletions } = fileDeletionRetry;
const { retryFileDeletionsAction } = await import('@/lib/actions/fileDeletionRetry');
const { deleteMaterialAction } = await import('@/lib/actions/materials');
const { finalizeMaterialUpload } = await import('@/lib/materials/upload');

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

const materialRetryWhere = (subjectId: string) => ({
  subjectType_subjectId: { subjectType: 'MATERIAL' as const, subjectId },
});

const materialRetryFilter = (subjectId: string) => ({ subjectType: 'MATERIAL' as const, subjectId });

async function createMaterial(materialId?: string): Promise<string> {
  const id = materialId ?? `cm${randomBytes(8).toString('hex')}`;
  await prisma.learningMaterial.create({
    data: {
      id,
      title: `retry-${id}`,
      format: 'PASTED_TEXT',
      sourceType: 'user_upload',
      language: 'en',
      contentHash: `hash-${id}`,
      status: 'ready',
      charCount: 4,
      wordCount: 1,
    },
  });
  storage.writeOriginalMaterialFile(Buffer.from('test'), id, 'txt');
  return id;
}

const materialReferenceKinds = [
  'DiagnosticAsset.storagePath',
  'AudioAsset.filePath',
  'RecordingAsset.filePath',
  'EvidenceAttachment.fileUri',
  'LearningOutput.uri',
  'MaterialAsset.relativePath',
] as const;

type MaterialReferenceKind = typeof materialReferenceKinds[number];

interface MaterialReferenceFixture {
  assertPresent: () => Promise<void>;
  remove: () => Promise<void>;
}

async function createMaterialDirectoryReference(
  kind: MaterialReferenceKind,
  materialId: string,
  referencePath: string,
): Promise<MaterialReferenceFixture> {
  switch (kind) {
    case 'DiagnosticAsset.storagePath': {
      const suffix = randomBytes(8).toString('hex');
      const blueprint = await prisma.diagnosticBlueprint.create({
        data: { code: `bp-${suffix}`, version: 'v1', title: 'material reference blueprint' },
      });
      const item = await prisma.diagnosticItem.create({
        data: {
          blueprintId: blueprint.id, itemCode: `item-${suffix}`, skill: 'READING', subskill: 'GIST',
          targetLevelMin: 'A2', targetLevelMax: 'B1', taskType: 'SHORT_ANSWER', sourceType: 'VERIFIED', prompt: 'read',
        },
      });
      const session = await prisma.diagnosticSession.create({ data: { blueprintId: blueprint.id } });
      const attempt = await prisma.diagnosticAttempt.create({
        data: { sessionId: session.id, itemId: item.id, sequence: 0 },
      });
      const asset = await prisma.diagnosticAsset.create({
        data: { attemptId: attempt.id, kind: 'MATERIAL', storagePath: referencePath },
      });
      return {
        assertPresent: async () => {
          expect(await prisma.diagnosticAsset.findUnique({ where: { id: asset.id } })).toMatchObject({
            storagePath: referencePath,
          });
        },
        remove: async () => { await prisma.diagnosticAsset.deleteMany({ where: { id: asset.id } }); },
      };
    }
    case 'AudioAsset.filePath': {
      const asset = await prisma.audioAsset.create({
        data: { title: `material-audio-${materialId}`, filePath: referencePath },
      });
      return {
        assertPresent: async () => {
          expect(await prisma.audioAsset.findUnique({ where: { id: asset.id } })).toMatchObject({ filePath: referencePath });
        },
        remove: async () => { await prisma.audioAsset.deleteMany({ where: { id: asset.id } }); },
      };
    }
    case 'RecordingAsset.filePath': {
      const asset = await prisma.recordingAsset.create({ data: { filePath: referencePath } });
      return {
        assertPresent: async () => {
          expect(await prisma.recordingAsset.findUnique({ where: { id: asset.id } })).toMatchObject({ filePath: referencePath });
        },
        remove: async () => { await prisma.recordingAsset.deleteMany({ where: { id: asset.id } }); },
      };
    }
    case 'EvidenceAttachment.fileUri': {
      const attachment = await prisma.evidenceAttachment.create({
        data: {
          fileUri: referencePath, evidenceType: 'COURSE_MATERIAL',
          linkedEntity: 'EVIDENCE_RECORD', linkedId: materialId,
        },
      });
      return {
        assertPresent: async () => {
          expect(await prisma.evidenceAttachment.findUnique({ where: { id: attachment.id } })).toMatchObject({
            fileUri: referencePath,
          });
        },
        remove: async () => { await prisma.evidenceAttachment.deleteMany({ where: { id: attachment.id } }); },
      };
    }
    case 'LearningOutput.uri': {
      const mediated = await prisma.englishMediatedSession.create({
        data: {
          sessionDate: '2026-11-29', subject: 'SCIENCE', topic: 'material reference',
          primarySkill: 'READING', durationMinutes: 5, understanding: 'FULL', translationDependency: 'NONE',
        },
      });
      const output = await prisma.learningOutput.create({
        data: { mediatedId: mediated.id, outputType: 'RECORDING', uri: referencePath },
      });
      return {
        assertPresent: async () => {
          expect(await prisma.learningOutput.findUnique({ where: { id: output.id } })).toMatchObject({ uri: referencePath });
        },
        remove: async () => { await prisma.learningOutput.deleteMany({ where: { id: output.id } }); },
      };
    }
    case 'MaterialAsset.relativePath': {
      const ownerMaterialId = await createMaterial();
      const asset = await prisma.materialAsset.create({
        data: { materialId: ownerMaterialId, kind: 'ORIGINAL_FILE', relativePath: referencePath },
      });
      return {
        assertPresent: async () => {
          expect(await prisma.materialAsset.findUnique({ where: { id: asset.id } })).toMatchObject({
            materialId: ownerMaterialId, relativePath: referencePath,
          });
        },
        remove: async () => {
          await prisma.materialAsset.deleteMany({ where: { id: asset.id } });
          await prisma.learningMaterial.deleteMany({ where: { id: ownerMaterialId } });
          storage.deleteMaterialDir(ownerMaterialId);
        },
      };
    }
  }
}

describe('材料文件删除失败与重试', () => {
  it('业务行删除前同事务持久化 PENDING，物理清理成功后关闭队列', async () => {
    const materialId = await createMaterial();
    const directory = storage.resolveUploadPath(storage.materialRelativePath(materialId));
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER material_retry_required_before_delete
      BEFORE DELETE ON "LearningMaterial"
      WHEN OLD.id = '${materialId}'
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM "FileDeletionRetry"
          WHERE subjectType = 'MATERIAL' AND subjectId = OLD.id AND status = 'PENDING'
        ) THEN RAISE(ABORT, 'missing pending material deletion retry') END;
      END
    `);
    try {
      const result = await deleteMaterialWithCascade(materialId);
      expect(result?.warning).toBeNull();
      expect(await prisma.learningMaterial.findUnique({ where: { id: materialId } })).toBeNull();
      expect(existsSync(directory)).toBe(false);
      expect(await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) })).toMatchObject({
        status: 'RESOLVED', attempts: 1, lastError: null, resolvedAt: expect.any(Date),
      });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS material_retry_required_before_delete');
      await prisma.learningMaterial.deleteMany({ where: { id: materialId } });
      storage.deleteMaterialDir(materialId);
    }
  });

  it('删除主行后落盘失败会写 PENDING；Server Action 重试后删除目录并写 RESOLVED', async () => {
    const materialId = await createMaterial();
    const directory = storage.resolveUploadPath(storage.materialRelativePath(materialId));
    const failure = Object.assign(new Error(`cannot remove ${directory}`), { code: 'EACCES' });
    vi.spyOn(storage, 'deleteMaterialDir').mockImplementationOnce(() => { throw failure; });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await deleteMaterialWithCascade(materialId);
    expect(result?.warning).toContain('已加入重试队列');
    expect(await prisma.learningMaterial.findUnique({ where: { id: materialId } })).toBeNull();
    const queued = await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) });
    expect(queued).toMatchObject({ status: 'PENDING', attempts: 1, relativePath: `materials/${materialId}` });
    expect(queued.lastError).toBe('存储目录权限不足，文件删除失败');
    expect(queued.lastError).not.toContain(directory);
    expect(existsSync(directory)).toBe(true);

    const pending = await listPendingFileDeletionRetries();
    expect(pending).toEqual([expect.objectContaining({ subjectType: 'MATERIAL', subjectId: materialId, attempts: 1 })]);

    const retried = await retryFileDeletionsAction();
    expect(retried).toMatchObject({ ok: true, data: { attempted: 1, resolved: 1, failed: 0, skipped: 0 } });
    expect(existsSync(directory)).toBe(false);
    expect(await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) })).toMatchObject({
      status: 'RESOLVED', attempts: 2, lastError: null,
    });
    expect(await prisma.fileDeletionRetry.count({
      where: { status: 'RESOLVED', subjectType: 'MATERIAL', subjectId: materialId },
    })).toBe(1);
  });

  it('重试队列预写失败时业务行和文件均保留', async () => {
    const materialId = await createMaterial();
    const directory = storage.resolveUploadPath(storage.materialRelativePath(materialId));
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER material_retry_insert_failure
      BEFORE INSERT ON "FileDeletionRetry"
      BEGIN SELECT RAISE(ABORT, 'simulated retry queue write failure'); END
    `);
    try {
      await expect(deleteMaterialWithCascade(materialId)).rejects.toThrow();
      expect(await prisma.learningMaterial.findUnique({ where: { id: materialId } })).not.toBeNull();
      expect(await prisma.fileDeletionRetry.count({ where: { subjectType: 'MATERIAL', subjectId: materialId } })).toBe(0);
      expect(existsSync(directory)).toBe(true);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS material_retry_insert_failure');
      await prisma.learningMaterial.deleteMany({ where: { id: materialId } });
      storage.deleteMaterialDir(materialId);
    }
  });

  it('重试路径被篡改时拒绝删除；材料主行重新出现时也拒绝删除', async () => {
    const materialId = `cm${randomBytes(8).toString('hex')}`;
    const otherId = `cm${randomBytes(8).toString('hex')}`;
    storage.writeOriginalMaterialFile(Buffer.from('keep'), materialId, 'txt');
    storage.writeOriginalMaterialFile(Buffer.from('keep-other'), otherId, 'txt');
    await prisma.fileDeletionRetry.create({
      data: { subjectType: 'MATERIAL', subjectId: materialId, relativePath: `materials/${otherId}`, status: 'PENDING', attempts: 1 },
    });

    expect(await retryPendingFileDeletions()).toEqual({ attempted: 1, resolved: 0, failed: 1, skipped: 0 });
    expect(existsSync(storage.resolveUploadPath(storage.materialRelativePath(otherId)))).toBe(true);
    expect((await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) })).lastError).toContain('不一致');

    await prisma.fileDeletionRetry.update({
      where: materialRetryWhere(materialId), data: { relativePath: `materials/${materialId}` },
    });
    await prisma.learningMaterial.create({
      data: {
        id: materialId, title: 'reappeared', format: 'PASTED_TEXT', sourceType: 'user_upload',
        language: 'en', contentHash: `hash-${materialId}`, status: 'ready', charCount: 4, wordCount: 1,
      },
    });
    expect(await retryPendingFileDeletions()).toMatchObject({ attempted: 1, resolved: 0, failed: 1 });
    expect(existsSync(storage.resolveUploadPath(storage.materialRelativePath(materialId)))).toBe(true);
    expect((await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) })).lastError).toContain('材料记录仍存在');

    await prisma.learningMaterial.delete({ where: { id: materialId } });
    expect(await retryPendingFileDeletions()).toMatchObject({ attempted: 1, resolved: 1, failed: 0 });
    expect(existsSync(join(storage.uploadsDir(), storage.materialRelativePath(materialId)))).toBe(false);
    storage.deleteMaterialDir(otherId);
  });

  it('重试 Action 在数据库读取失败时返回 INTERNAL，不向外抛异常', async () => {
    vi.spyOn(fileDeletionRetry, 'retryPendingFileDeletions').mockRejectedValueOnce(new Error('db unavailable'));
    await expect(retryFileDeletionsAction()).resolves.toMatchObject({
      ok: false, code: 'INTERNAL', error: '文件删除重试失败，请稍后再试',
    });
  });
  it('诊断音频重试拒绝仍被资产记录引用的文件', async () => {
    const stored = storage.writeUploadedFile(Buffer.from('diagnostic audio'), 'wav');
    const suffix = randomBytes(5).toString('hex');
    const blueprint = await prisma.diagnosticBlueprint.create({
      data: { code: `bp-${suffix}`, version: 'v1', title: 'retry blueprint' },
    });
    const item = await prisma.diagnosticItem.create({
      data: {
        blueprintId: blueprint.id, itemCode: `item-${suffix}`, skill: 'SPEAKING_PRODUCTION', subskill: 'FLUENCY',
        targetLevelMin: 'A1', targetLevelMax: 'B1', taskType: 'OPEN_SPEAKING', sourceType: 'VERIFIED', prompt: 'speak',
      },
    });
    const session = await prisma.diagnosticSession.create({ data: { blueprintId: blueprint.id } });
    const attempt = await prisma.diagnosticAttempt.create({
      data: { sessionId: session.id, itemId: item.id, sequence: 0 },
    });
    const asset = await prisma.diagnosticAsset.create({
      data: { attemptId: attempt.id, kind: 'AUDIO', storagePath: stored.relativePath },
    });
    await recordDiagnosticAudioDeletionFailure(asset.id, stored.relativePath, new Error('busy'));

    expect(await retryPendingFileDeletions()).toMatchObject({ attempted: 1, resolved: 0, failed: 1 });
    expect(existsSync(stored.absolutePath)).toBe(true);
    expect((await prisma.fileDeletionRetry.findUniqueOrThrow({
      where: { subjectType_subjectId: { subjectType: 'DIAGNOSTIC_AUDIO', subjectId: asset.id } },
    })).lastError).toContain('仍被资产记录引用');

    await prisma.diagnosticAsset.delete({ where: { id: asset.id } });
    expect(await retryPendingFileDeletions()).toMatchObject({ attempted: 1, resolved: 1, failed: 0 });
    expect(existsSync(stored.absolutePath)).toBe(false);
  });

  it('诊断音频队列拒绝路径穿越', async () => {
    await expect(recordDiagnosticAudioDeletionFailure('asset-1', '../outside.wav', new Error('busy')))
      .rejects.toThrow('不是合法的上传文件');
  });
});

describe('材料目录跨表物理引用保护', () => {
  it.each(materialReferenceKinds)('%s 引用材料目录时拒绝删除，解除引用后可删除', async (kind) => {
    const materialId = await createMaterial();
    const relativePath = `${storage.materialRelativePath(materialId)}/original.txt`;
    const referencePath = kind === 'MaterialAsset.relativePath' ? relativePath : `uploads/${relativePath}`;
    const directory = storage.resolveUploadPath(storage.materialRelativePath(materialId));
    const filePath = storage.resolveUploadPath(relativePath);
    const reference = await createMaterialDirectoryReference(kind, materialId, referencePath);
    try {
      expect(await prisma.fileDeletionRetry.count({ where: materialRetryFilter(materialId) })).toBe(0);
      const result = await deleteMaterialAction({ materialId, confirmText: 'DELETE' });
      expect(result).toMatchObject({
        ok: false,
        code: 'PRECONDITION',
        error: expect.stringContaining('仍被其他学习记录引用'),
      });
      expect(await prisma.learningMaterial.findUnique({ where: { id: materialId } })).not.toBeNull();
      await reference.assertPresent();
      expect(existsSync(directory)).toBe(true);
      expect(existsSync(filePath)).toBe(true);
      expect(await prisma.fileDeletionRetry.count({ where: materialRetryFilter(materialId) })).toBe(0);

      await reference.remove();
      expect(await deleteMaterialAction({ materialId, confirmText: 'DELETE' })).toMatchObject({ ok: true });
      expect(await prisma.learningMaterial.findUnique({ where: { id: materialId } })).toBeNull();
      expect(existsSync(directory)).toBe(false);
      expect(existsSync(filePath)).toBe(false);
      expect(await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) })).toMatchObject({
        status: 'RESOLVED', attempts: 1,
      });
    } finally {
      await reference.remove();
      await prisma.learningMaterial.deleteMany({ where: { id: materialId } });
      await prisma.fileDeletionRetry.deleteMany({ where: materialRetryFilter(materialId) });
      storage.deleteMaterialDir(materialId);
    }
  });

  it('历史 PENDING 队列遇到附件引用时保留文件，删除附件后重试 resolved', async () => {
    const materialId = await createMaterial();
    const relativePath = `${storage.materialRelativePath(materialId)}/original.txt`;
    const directory = storage.resolveUploadPath(storage.materialRelativePath(materialId));
    const failure = Object.assign(new Error(`cannot remove ${directory}`), { code: 'EACCES' });
    vi.spyOn(storage, 'deleteMaterialDir').mockImplementationOnce(() => { throw failure; });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const deleted = await deleteMaterialWithCascade(materialId);
    expect(deleted?.warning).toContain('已加入重试队列');
    expect(await prisma.learningMaterial.findUnique({ where: { id: materialId } })).toBeNull();
    expect(existsSync(directory)).toBe(true);
    expect(await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) })).toMatchObject({
      status: 'PENDING', attempts: 1, relativePath: storage.materialRelativePath(materialId),
    });

    const attachment = await prisma.evidenceAttachment.create({
      data: {
        fileUri: `uploads/${relativePath}`, evidenceType: 'COURSE_MATERIAL',
        linkedEntity: 'EVIDENCE_RECORD', linkedId: `deleted-material-${materialId}`,
      },
    });
    try {
      expect(await retryPendingFileDeletions()).toEqual({ attempted: 1, resolved: 0, failed: 1, skipped: 0 });
      expect(existsSync(directory)).toBe(true);
      expect(existsSync(storage.resolveUploadPath(relativePath))).toBe(true);
      expect(await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) })).toMatchObject({
        status: 'PENDING', attempts: 2,
      });

      await prisma.evidenceAttachment.delete({ where: { id: attachment.id } });
      expect(await retryPendingFileDeletions()).toEqual({ attempted: 1, resolved: 1, failed: 0, skipped: 0 });
      expect(existsSync(directory)).toBe(false);
      expect(await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(materialId) })).toMatchObject({
        status: 'RESOLVED', attempts: 3, lastError: null,
      });
    } finally {
      await prisma.evidenceAttachment.deleteMany({ where: { id: attachment.id } });
      await prisma.fileDeletionRetry.deleteMany({ where: materialRetryFilter(materialId) });
      storage.deleteMaterialDir(materialId);
    }
  });
});

describe('上传事务失败补偿', () => {
  it('回滚后清理失败会登记重试，且不产生 LearningMaterial 行', async () => {
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER material_upload_rollback_probe
      BEFORE INSERT ON "LearningMaterial"
      BEGIN SELECT RAISE(ABORT, 'forced material upload transaction rollback'); END
    `);
    try {
      vi.spyOn(storage, 'deleteMaterialDir').mockImplementationOnce(() => {
        throw Object.assign(new Error('cleanup denied'), { code: 'EBUSY' });
      });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const form = new FormData();
      form.append('meta', JSON.stringify({
        pastedText: 'rollback compensation text',
        source: { sourceType: 'user_upload', rightsConfirmed: true },
      }));

      const result = await finalizeMaterialUpload(form);
      expect(result).toMatchObject({ ok: false, code: 'INTERNAL' });
      if (!result.ok) expect(result.error).toContain('已加入重试队列');
      expect(await prisma.learningMaterial.count()).toBe(0);
      const queued = await prisma.fileDeletionRetry.findFirstOrThrow({ where: { status: 'PENDING' } });
      expect(queued.attempts).toBe(1);

      const retried = await retryFileDeletionsAction();
      expect(retried).toMatchObject({ ok: true, data: { attempted: 1, resolved: 1, failed: 0, skipped: 0 } });
      expect(await prisma.fileDeletionRetry.findUniqueOrThrow({ where: materialRetryWhere(queued.subjectId) })).toMatchObject({
        status: 'RESOLVED',
      });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS material_upload_rollback_probe');
    }
  });
});
