import path from 'node:path';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { acquireSqlitePlanningWriteLock } from '@/lib/services/sqlitePlanningGuard';
import {
  deleteMaterialDir,
  deleteUploadedFile,
  isAllowedExtension,
  materialRelativePath,
  normalizeUploadReference,
  redactStoragePaths,
  storageErrorMessage,
} from '@/lib/storage';

export interface PendingFileDeletionRetry {
  subjectType: 'MATERIAL' | 'DIAGNOSTIC_AUDIO';
  subjectId: string;
  relativePath: string;
  attempts: number;
  lastError: string | null;
  updatedAt: Date;
}

export interface FileDeletionRetrySummary {
  attempted: number;
  resolved: number;
  failed: number;
  skipped: number;
}

function assertDiagnosticAudioPath(relativePath: string): void {
  let normalized: string | null = null;
  try {
    normalized = normalizeUploadReference(relativePath, true);
  } catch {
    throw new Error('诊断音频重试路径不是合法的上传文件');
  }
  if (!normalized || normalized !== relativePath || !isAllowedExtension(path.extname(relativePath))) {
    throw new Error('诊断音频重试路径不是合法的上传文件');
  }
}

export async function listPendingFileDeletionRetries(): Promise<PendingFileDeletionRetry[]> {
  const rows = await prisma.fileDeletionRetry.findMany({
    where: { status: 'PENDING' },
    orderBy: { updatedAt: 'asc' },
    select: {
      subjectType: true,
      subjectId: true,
      relativePath: true,
      attempts: true,
      lastError: true,
      updatedAt: true,
    },
  });
  return rows.map((row) => ({
    ...row,
    subjectType: row.subjectType === 'DIAGNOSTIC_AUDIO' ? 'DIAGNOSTIC_AUDIO' : 'MATERIAL',
    lastError: row.lastError ? redactStoragePaths(row.lastError) : null,
  }));
}

type FileDeletionSubjectType = 'MATERIAL' | 'DIAGNOSTIC_AUDIO';

async function queueFileDeletion(
  tx: Prisma.TransactionClient,
  subjectType: FileDeletionSubjectType,
  subjectId: string,
  relativePath: string,
): Promise<void> {
  await tx.fileDeletionRetry.upsert({
    where: { subjectType_subjectId: { subjectType, subjectId } },
    create: {
      subjectType,
      subjectId,
      relativePath,
      status: 'PENDING',
      attempts: 0,
      lastError: null,
    },
    update: {
      relativePath,
      status: 'PENDING',
      attempts: 0,
      lastError: null,
      resolvedAt: null,
    },
  });
}

async function resolveFileDeletion(
  db: Prisma.TransactionClient | typeof prisma,
  subjectType: FileDeletionSubjectType,
  subjectId: string,
  relativePath: string,
): Promise<void> {
  const result = await db.fileDeletionRetry.updateMany({
    where: {
      subjectType,
      subjectId,
      relativePath,
      status: 'PENDING',
    },
    data: {
      status: 'RESOLVED',
      attempts: { increment: 1 },
      lastError: null,
      resolvedAt: new Date(),
    },
  });
  if (result.count !== 1) throw new Error('待清理记录不存在或已更新');
}

export async function queueMaterialFileDeletion(
  tx: Prisma.TransactionClient,
  materialId: string,
): Promise<void> {
  await queueFileDeletion(tx, 'MATERIAL', materialId, materialRelativePath(materialId));
}

export async function resolveMaterialFileDeletion(materialId: string): Promise<void> {
  await resolveFileDeletion(prisma, 'MATERIAL', materialId, materialRelativePath(materialId));
}

export async function queueDiagnosticAudioDeletion(
  tx: Prisma.TransactionClient,
  subjectId: string,
  relativePath: string,
): Promise<void> {
  assertDiagnosticAudioPath(relativePath);
  await queueFileDeletion(tx, 'DIAGNOSTIC_AUDIO', subjectId, relativePath);
}

export async function resolveDiagnosticAudioDeletion(
  subjectId: string,
  relativePath: string,
): Promise<void> {
  assertDiagnosticAudioPath(relativePath);
  await resolveFileDeletion(prisma, 'DIAGNOSTIC_AUDIO', subjectId, relativePath);
}

async function recordFileDeletionFailure(
  subjectType: 'MATERIAL' | 'DIAGNOSTIC_AUDIO',
  subjectId: string,
  relativePath: string,
  error: unknown,
): Promise<void> {
  await prisma.fileDeletionRetry.upsert({
    where: { subjectType_subjectId: { subjectType, subjectId } },
    create: {
      subjectType,
      subjectId,
      relativePath,
      status: 'PENDING',
      attempts: 1,
      lastError: storageErrorMessage(error),
    },
    update: {
      relativePath,
      status: 'PENDING',
      attempts: { increment: 1 },
      lastError: storageErrorMessage(error),
      resolvedAt: null,
    },
  });
}

export async function recordMaterialFileDeletionFailure(materialId: string, error: unknown): Promise<void> {
  await recordFileDeletionFailure('MATERIAL', materialId, materialRelativePath(materialId), error);
}

export async function recordDiagnosticAudioDeletionFailure(
  subjectId: string,
  relativePath: string,
  error: unknown,
): Promise<void> {
  assertDiagnosticAudioPath(relativePath);
  await recordFileDeletionFailure('DIAGNOSTIC_AUDIO', subjectId, relativePath, error);
}

export class MaterialDeletionConflictError extends Error {
  constructor() {
    super('材料文件仍被其他学习记录引用，请先解除引用后再删除材料');
    this.name = 'MaterialDeletionConflictError';
  }
}

export async function hasMaterialDirectoryReference(
  db: Prisma.TransactionClient | typeof prisma,
  materialId: string,
  excludedMaterialAssetIds: string[] = [],
): Promise<boolean> {
  const directory = materialRelativePath(materialId);
  const isInside = (value: string | null): boolean =>
    (normalizeUploadReference(value, true)?.startsWith(`${directory}/`)) ?? false;
  const [assets, audio, recordings, attachments, outputs, materials] = await Promise.all([
    db.diagnosticAsset.findMany({ select: { storagePath: true } }),
    db.audioAsset.findMany({ select: { filePath: true } }),
    db.recordingAsset.findMany({ select: { filePath: true } }),
    db.evidenceAttachment.findMany({ select: { fileUri: true } }),
    db.learningOutput.findMany({ select: { uri: true } }),
    db.materialAsset.findMany({
      where: { materialId: { not: materialId }, ...(excludedMaterialAssetIds.length > 0 ? { id: { notIn: excludedMaterialAssetIds } } : {}) },
      select: { relativePath: true },
    }),
  ]);
  return assets.some((row) => isInside(row.storagePath))
    || audio.some((row) => isInside(row.filePath))
    || recordings.some((row) => isInside(row.filePath))
    || attachments.some((row) => isInside(row.fileUri))
    || outputs.some((row) => isInside(row.uri))
    || materials.some((row) => isInside(row.relativePath));
}

export async function hasDiagnosticAudioReference(
  db: Prisma.TransactionClient | typeof prisma,
  relativePath: string,
  excludedDiagnosticAssetIds: string[] = [],
): Promise<boolean> {
  const target = normalizeUploadReference(relativePath, true);
  if (!target) throw new Error('诊断音频重试路径不是合法的上传文件');
  const matches = (value: string | null) => normalizeUploadReference(value, true) === target;
  const [assets, audio, recordings, attachments, outputs, materials] = await Promise.all([
    db.diagnosticAsset.findMany({
      where: excludedDiagnosticAssetIds.length > 0 ? { id: { notIn: excludedDiagnosticAssetIds } } : {},
      select: { storagePath: true },
    }),
    db.audioAsset.findMany({ select: { filePath: true } }),
    db.recordingAsset.findMany({ select: { filePath: true } }),
    db.evidenceAttachment.findMany({ select: { fileUri: true } }),
    db.learningOutput.findMany({ select: { uri: true } }),
    db.materialAsset.findMany({ select: { relativePath: true } }),
  ]);
  return assets.some((row) => matches(row.storagePath))
    || audio.some((row) => matches(row.filePath))
    || recordings.some((row) => matches(row.filePath))
    || attachments.some((row) => matches(row.fileUri))
    || outputs.some((row) => matches(row.uri))
    || materials.some((row) => matches(row.relativePath));
}

export async function deleteDiagnosticAudioWithoutReferences(
  subjectId: string,
  relativePath: string,
): Promise<void> {
  assertDiagnosticAudioPath(relativePath);
  await prisma.$transaction(async (tx) => {
    await acquireSqlitePlanningWriteLock(tx);
    if (await hasDiagnosticAudioReference(tx, relativePath)) {
      throw new Error('诊断音频仍被资产记录引用，已停止文件删除重试');
    }
    deleteUploadedFile(relativePath);
    await resolveFileDeletion(tx, 'DIAGNOSTIC_AUDIO', subjectId, relativePath);
  }, { maxWait: 10_000, timeout: 30_000 });
}

export async function deleteMaterialDirectoryWithoutReferences(materialId: string, expectedPath?: string): Promise<void> {
  const relativePath = materialRelativePath(materialId);
  if (expectedPath !== undefined && expectedPath !== relativePath) {
    throw new Error('重试记录的相对路径与材料 ID 不一致');
  }
  await prisma.$transaction(async (tx) => {
    await acquireSqlitePlanningWriteLock(tx);
    const material = await tx.learningMaterial.findUnique({ where: { id: materialId }, select: { id: true } });
    if (material) throw new Error('材料记录仍存在，已停止文件删除重试');
    if (await hasMaterialDirectoryReference(tx, materialId)) throw new MaterialDeletionConflictError();
    deleteMaterialDir(materialId);
    await resolveFileDeletion(tx, 'MATERIAL', materialId, relativePath);
  }, { maxWait: 10_000, timeout: 30_000 });
}

export async function retryPendingFileDeletions(): Promise<FileDeletionRetrySummary> {
  const pending = await prisma.fileDeletionRetry.findMany({
    where: { status: 'PENDING' },
    orderBy: { updatedAt: 'asc' },
    select: { id: true, subjectType: true, subjectId: true, relativePath: true },
  });

  const summary: FileDeletionRetrySummary = { attempted: 0, resolved: 0, failed: 0, skipped: 0 };

  for (const candidate of pending) {
    const retry = await prisma.fileDeletionRetry.findUnique({
      where: { id: candidate.id },
      select: { subjectType: true, subjectId: true, relativePath: true, status: true },
    });
    if (!retry || retry.status !== 'PENDING') {
      summary.skipped += 1;
      continue;
    }

    summary.attempted += 1;
    try {
      if (retry.subjectType === 'MATERIAL') {
        await deleteMaterialDirectoryWithoutReferences(retry.subjectId, retry.relativePath);
      } else if (retry.subjectType === 'DIAGNOSTIC_AUDIO') {
        await deleteDiagnosticAudioWithoutReferences(retry.subjectId, retry.relativePath);
      } else {
        throw new Error('未知的文件删除重试类型');
      }

      summary.resolved += 1;
    } catch (error) {
      await prisma.fileDeletionRetry.updateMany({
        where: { id: candidate.id, status: 'PENDING' },
        data: {
          status: 'PENDING',
          attempts: { increment: 1 },
          lastError: storageErrorMessage(error),
          resolvedAt: null,
        },
      });
      summary.failed += 1;
    }
  }

  return summary;
}
