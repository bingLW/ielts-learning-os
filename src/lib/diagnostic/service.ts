/**
 * 诊断域服务：会话、作答、评分、快照、报告与计划草案。
 *
 * 硬约束：
 * 1. 原始作答只写一次；重试由唯一键与 clientRequestId 去重。
 * 2. 技术无效的作答不产生 EvidenceRecord，也不计分。
 * 3. 报告 append-only：同一会话只生成一次，补测创建新会话/新报告。
 * 4. 计划只是 DRAFT，用户确认后仅标记 ACTIVE，不自动创建 PlanTask。
 */

import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { EvidenceSkill } from '@/lib/types';
import { addDays, listDateRange } from '@/lib/date';
import { businessToday } from '@/lib/businessTime';
import { READINESS_COVERAGE_MIN } from '@/lib/constants';
import { getBudgetRange } from '@/lib/queries/budget';
import {
  DIAGNOSTIC_AUX_SKILLS,
  DIAGNOSTIC_BLUEPRINT_VERSION,
  DIAGNOSTIC_CORE_SKILLS,
  DIAGNOSTIC_SKILLS,
  DIAG_DISCLAIMER_ZH,
  DIAG_MIN_WORDS_OPEN,
  DIAG_SAMPLES_MEDIUM,
  type DiagnosticSkill,
} from './constants';
import { ensureDiagnosticBank, pickInitialItemCodes } from './bank';
import {
  buildReportDraft,
  decideNextObjectiveItem,
  estimateSkillProfile,
  levelBelow,
  scoreObjectiveItem,
  type SkillSample,
} from './routing';
import { buildPlanDraft, type PlanProfileInput } from './plan';
import { evaluateOpenResponse } from './ai';
import { decodeDiagnosticAudioDataUrl } from '@/lib/schema/diagnostics';
import { AudioValidationError, validateAudioUpload, type ValidatedAudio } from '@/lib/services/audioStorage';
import { deleteUploadedFile, normalizeUploadReference, storageErrorCode, writeUploadedFile, type StoredFile } from '@/lib/storage';
import {
  deleteDiagnosticAudioWithoutReferences,
  hasDiagnosticAudioReference,
  queueDiagnosticAudioDeletion,
  recordDiagnosticAudioDeletionFailure,
} from '@/lib/services/fileDeletionRetry';

export interface DiagnosticDb {
  prisma: PrismaClient;
}

export interface CreateSessionInput {
  includeEmlr: boolean;
  goals: string[];
  background: Record<string, unknown>;
  retest?: {
    sourceReportId: string;
    sourceEvidenceIds: string[];
    targetSkills: string[];
    targetSubskills: string[];
    priorityItemIds: string[];
    attemptedItemIds: string[];
  };
}

const diagnosticSessionInclude = {
  attempts: { include: { item: true, assessment: true } },
  snapshots: true,
} satisfies Prisma.DiagnosticSessionInclude;

const diagnosticReportInclude = {
  session: { include: diagnosticSessionInclude },
} satisfies Prisma.PlacementReportInclude;

type DiagnosticReportWithEvidence = Prisma.PlacementReportGetPayload<{ include: typeof diagnosticReportInclude }>;
type DiagnosticAttemptWithItem = DiagnosticReportWithEvidence['session']['attempts'][number];
type DiagnosticSnapshot = DiagnosticReportWithEvidence['session']['snapshots'][number];

async function loadDiagnosticEvidenceChain(
  prisma: PrismaClient,
  report: DiagnosticReportWithEvidence,
  visited = new Set<string>(),
): Promise<{ attempts: DiagnosticAttemptWithItem[]; snapshots: DiagnosticSnapshot[] }> {
  if (visited.has(report.id)) return { attempts: [], snapshots: [] };
  visited.add(report.id);
  const sourceReportId = parsePlan(report.session.planJson).sourceReportId;
  if (!sourceReportId) return { attempts: report.session.attempts, snapshots: report.session.snapshots };
  const source = await prisma.placementReport.findUnique({
    where: { id: sourceReportId },
    include: diagnosticReportInclude,
  });
  if (!source || source.session.blueprintId !== report.session.blueprintId) {
    return { attempts: report.session.attempts, snapshots: report.session.snapshots };
  }
  const inherited = await loadDiagnosticEvidenceChain(prisma, source, visited);
  return {
    attempts: [...inherited.attempts, ...report.session.attempts],
    snapshots: [...report.session.snapshots, ...inherited.snapshots],
  };
}

function isLaterScored(attempt: DiagnosticAttemptWithItem, later: DiagnosticAttemptWithItem): boolean {
  return later.status === 'SCORED' && later.itemId === attempt.itemId
    && (later.submittedAt > attempt.submittedAt
      || (later.submittedAt.getTime() === attempt.submittedAt.getTime() && later.id > attempt.id));
}

const EVIDENCE_SKILL_MAP: Record<DiagnosticSkill, EvidenceSkill | null> = {
  LISTENING: 'LISTENING',
  READING: 'READING',
  SPEAKING: 'SPEAKING',
  WRITING: 'WRITING',
  GRAMMAR: 'GRAMMAR',
  VOCABULARY: 'VOCABULARY',
  SENTENCE_STRUCTURE: 'GRAMMAR',
  EMLR: null,
};

interface PlanState {
  includeEmlr: boolean;
  queue: string[];
  routing: Array<{ itemId: string; rationale: string }>;
  sourceReportId?: string | null;
  sourceEvidenceIds?: string[];
  targetSkills?: string[];
  targetSubskills?: string[];
}

function removeFirst(queue: string[], itemId: string): string[] {
  const index = queue.indexOf(itemId);
  if (index < 0) return [...queue];
  return [...queue.slice(0, index), ...queue.slice(index + 1)];
}

function parsePlan(raw: string | null): PlanState {
  if (!raw) return { includeEmlr: false, queue: [], routing: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<PlanState>;
    return {
      includeEmlr: Boolean(parsed.includeEmlr),
      queue: Array.isArray(parsed.queue) ? parsed.queue.filter((id) => typeof id === 'string') : [],
      routing: Array.isArray(parsed.routing) ? parsed.routing : [],
      sourceReportId: typeof parsed.sourceReportId === 'string' ? parsed.sourceReportId : null,
      sourceEvidenceIds: Array.isArray(parsed.sourceEvidenceIds)
        ? parsed.sourceEvidenceIds.filter((id): id is string => typeof id === 'string')
        : [],
      targetSkills: Array.isArray(parsed.targetSkills)
        ? parsed.targetSkills.filter((skill): skill is string => typeof skill === 'string')
        : [],
      targetSubskills: Array.isArray(parsed.targetSubskills)
        ? parsed.targetSubskills.filter((subskill): subskill is string => typeof subskill === 'string')
        : [],
    };
  } catch {
    return { includeEmlr: false, queue: [], routing: [] };
  }
}

function skillLabel(skill: DiagnosticSkill): string {
  return skill;
}

function selectRetestQueue(
  items: Array<{ id: string; skill: string; subskill: string }>,
  targetSkills: string[],
  targetSubskills: string[],
  priorityItemIds: string[],
  attemptedItemIds: string[],
): string[] {
  const priority = new Set(priorityItemIds);
  const attempted = new Set(attemptedItemIds);
  const targetedSubskills = new Set(targetSubskills);
  const ordered = [...items].sort((a, b) => {
    const rank = (item: typeof a) => priority.has(item.id) ? 0
      : targetedSubskills.has(item.subskill) && !attempted.has(item.id) ? 1
        : attempted.has(item.id) ? 3 : 2;
    return rank(a) - rank(b);
  });
  const queue: string[] = [];
  const counts = new Map<string, number>();
  for (const item of ordered) {
    if (!targetSkills.includes(item.skill)) continue;
    const count = counts.get(item.skill) ?? 0;
    if (count >= (priority.has(item.id) ? 3 : 2)) continue;
    queue.push(item.id);
    counts.set(item.skill, count + 1);
  }
  return queue;
}

/** 创建会话：写入学习者背景快照，只选取题库中的基础题。 */
export async function createDiagnosticSession(
  prisma: PrismaClient,
  input: CreateSessionInput,
): Promise<{ sessionId: string }> {
  const { blueprintId } = await ensureDiagnosticBank(prisma);
  const retest = input.retest;
  if (retest) {
    const source = await prisma.placementReport.findUnique({
      where: { id: retest.sourceReportId },
      select: { session: { select: { blueprintId: true } } },
    });
    if (!source || source.session.blueprintId !== blueprintId) {
      throw new Error('补测源报告不存在或与当前诊断蓝图不一致');
    }
  }
  const items = await prisma.diagnosticItem.findMany({
    where: {
      blueprintId,
      active: true,
      sourceType: { not: 'AI_PRACTICE' },
      ...(retest
        ? {
            OR: [
              { skill: { in: retest.targetSkills }, subskill: { in: retest.targetSubskills } },
              { skill: { in: retest.targetSkills } },
            ],
          }
        : { itemCode: { in: pickInitialItemCodes(input.includeEmlr) } }),
    },
    select: { id: true, itemCode: true, skill: true, subskill: true, sortOrder: true },
    orderBy: { sortOrder: 'asc' },
  });
  const queue = retest
    ? selectRetestQueue(
        items,
        retest.targetSkills,
        retest.targetSubskills,
        retest.priorityItemIds,
        retest.attemptedItemIds,
      )
    : pickInitialItemCodes(input.includeEmlr)
      .map((code) => items.find((item) => item.itemCode === code)?.id)
      .filter((id): id is string => Boolean(id));
  if (queue.length === 0) throw new Error('诊断题库为空，请先初始化题库');

  const plan: PlanState = {
    includeEmlr: input.includeEmlr,
    queue,
    routing: [],
    ...(retest ?? {}),
  };

  const profile = await prisma.learnerProfile.upsert({
    where: { id: 'default' },
    create: {
      id: 'default',
      goalsJson: JSON.stringify(input.goals),
      backgroundJson: JSON.stringify(input.background),
    },
    update: {
      goalsJson: JSON.stringify(input.goals),
      backgroundJson: JSON.stringify(input.background),
    },
  });

  const session = await prisma.diagnosticSession.create({
    data: {
      blueprintId,
      status: 'IN_PROGRESS',
      goalSnapshotJson: JSON.stringify({
        goals: input.goals,
        background: input.background,
        profileId: profile.id,
        ...(retest ?? {}),
      }),
      planJson: JSON.stringify(plan),
      currentItemId: queue[0],
      startedAt: new Date(),
      lastActivityAt: new Date(),
    },
  });

  await prisma.diagnosticItem.updateMany({
    where: { id: { in: queue } },
    data: { exposureCount: { increment: 1 } },
  });

  return { sessionId: session.id };
}

export interface SubmitAttemptInput {
  sessionId: string;
  itemId: string;
  responseText: string;
  timeSpentSec?: number;
  technicalFailed?: boolean;
  technicalReason?: string;
  clientRequestId?: string;
  audioDataUrl?: string;
  audioMime?: string;
  audioDurationSec?: number;
}

export type SubmitResult =
  | { ok: true; status: string; nextItemId: string | null; pendingEvaluation: boolean }
  | { ok: false; code: string; message: string };

function requestKeyOf(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { clientRequestId?: string };
    return parsed.clientRequestId ?? null;
  } catch {
    return null;
  }
}

export async function submitDiagnosticAttempt(
  prisma: PrismaClient,
  input: SubmitAttemptInput,
): Promise<SubmitResult> {
  const session = await prisma.diagnosticSession.findUnique({ where: { id: input.sessionId } });
  if (!session) return { ok: false, code: 'NOT_FOUND', message: '诊断会话不存在' };
  if (session.status === 'COMPLETED' || session.status === 'FINALIZING') {
    return { ok: false, code: 'PRECONDITION', message: '会话已结束，请对新报告发起补测' };
  }
  if (session.status === 'PAUSED') {
    return { ok: false, code: 'PRECONDITION', message: '会话已暂停，请先继续' };
  }

  const item = await prisma.diagnosticItem.findUnique({ where: { id: input.itemId } });
  if (!item || !item.active) return { ok: false, code: 'NOT_FOUND', message: '诊断题目不存在或已停用' };
  if (!session.blueprintId || item.blueprintId !== session.blueprintId) {
    return { ok: false, code: 'PRECONDITION', message: '该题不属于本轮诊断蓝图' };
  }
  const blueprint = await prisma.diagnosticBlueprint.findUnique({
    where: { id: session.blueprintId },
    select: { version: true },
  });
  const blueprintVersion = blueprint?.version ?? DIAGNOSTIC_BLUEPRINT_VERSION;

  const attempts = await prisma.diagnosticAttempt.findMany({
    where: { sessionId: session.id },
    orderBy: [{ submittedAt: 'asc' }, { createdAt: 'asc' }],
  });
  const existingAttempts = attempts.filter((attempt) => attempt.itemId === item.id);
  // 幂等优先于队列/顺序校验：重放已成功提交的请求必须返回成功，而不是被当前题目拦住。
  if (input.clientRequestId) {
    const duplicated = attempts.find(
      (attempt) => attempt.itemId === item.id
        && requestKeyOf(attempt.technicalStatusJson) === input.clientRequestId,
    );
    if (duplicated) {
      const duplicatedIndex = attempts.findIndex((attempt) => attempt.id === duplicated.id);
      const followingAttempt = attempts[duplicatedIndex + 1];
      const plan = parsePlan(session.planJson);
      // PENDING_EVAL 尚未提交会话队列；其余已落库状态使用提交后的持久化队列。
      const replayQueue = duplicated.status === 'PENDING_EVAL'
        ? removeFirst(plan.queue, item.id)
        : plan.queue;
      return {
        ok: true,
        status: duplicated.status,
        nextItemId: followingAttempt?.itemId ?? replayQueue[0] ?? null,
        pendingEvaluation: duplicated.status === 'PENDING_EVAL' || duplicated.status === 'NEEDS_REVIEW',
      };
    }
  }

  const plan = parsePlan(session.planJson);
  if (!plan.queue.includes(item.id)) {
    return { ok: false, code: 'PRECONDITION', message: '该题不在本轮队列中（可能已作答）' };
  }
  if (session.currentItemId && session.currentItemId !== item.id) {
    return { ok: false, code: 'PRECONDITION', message: '请按顺序完成当前题目' };
  }

  const sequence = existingAttempts.length + 1;
  const technicalStatusJson = JSON.stringify({
    clientRequestId: input.clientRequestId ?? randomUUID(),
    failed: Boolean(input.technicalFailed),
    reason: input.technicalReason ?? null,
    device: 'browser',
  });

  let queue = removeFirst(plan.queue, item.id);

  // 技术无效：不计分、不产生证据，重新排队以便补测。
  if (input.technicalFailed) {
    queue = [...queue, item.id];
    await prisma.$transaction(async (tx) => {
      await tx.diagnosticAttempt.create({
        data: {
          sessionId: session.id,
          itemId: item.id,
          sequence,
          status: 'INVALID',
          responseText: null,
          timeSpentSec: input.timeSpentSec ?? null,
          technicalStatusJson,
          evaluatorType: 'SYSTEM',
          confidence: 'LOW',
          rubricVersion: item.rubricVersion,
        },
      });
      await tx.diagnosticSession.update({
        where: { id: session.id },
        data: {
          planJson: JSON.stringify({ ...plan, queue }),
          currentItemId: queue[0] ?? null,
          lastActivityAt: new Date(),
        },
      });
    });
    return { ok: true, status: 'INVALID', nextItemId: queue[0] ?? null, pendingEvaluation: false };
  }

  const responseText = input.responseText.trim();
  const isOpen = item.taskType === 'OPEN_TASK';
  if (isOpen) {
    const words = responseText.split(/\s+/).filter(Boolean).length;
    if (words < DIAG_MIN_WORDS_OPEN && !input.audioDataUrl) {
      return {
        ok: false,
        code: 'VALIDATION',
        message: `开放任务至少需要 ${DIAG_MIN_WORDS_OPEN} 个词，或提供录音；样本过短无法评估`,
      };
    }
  } else if (!responseText) {
    return { ok: false, code: 'VALIDATION', message: '请先作答' };
  }

  let validatedAudio: { bytes: Buffer; validated: ValidatedAudio } | undefined;
  if (input.audioDataUrl !== undefined) {
    const profile = await prisma.learnerProfile.findUnique({
      where: { id: 'default' },
      select: { recordingConsent: true },
    });
    if (!profile?.recordingConsent) {
      return { ok: false, code: 'PRECONDITION', message: '尚未获得录音同意，不能保存诊断录音；可改用文字作答' };
    }
    let bytes: Buffer;
    try {
      bytes = decodeDiagnosticAudioDataUrl(input.audioDataUrl);
    } catch (error) {
      return { ok: false, code: 'VALIDATION', message: error instanceof Error ? error.message : '录音格式无效' };
    }
    try {
      validatedAudio = {
        bytes,
        validated: validateAudioUpload({
          bytes,
          fileName: 'diagnostic-recording.webm',
          declaredMimeType: input.audioMime ?? 'audio/webm',
          declaredDurationSec: input.audioDurationSec,
          recording: true,
        }),
      };
    } catch (error) {
      return {
        ok: false,
        code: 'VALIDATION',
        message: error instanceof AudioValidationError ? error.message : '录音校验失败',
      };
    }
  }

  // ── 客观题：确定性判分 ─────────────────────────────────────
  if (!isOpen) {
    const scored = scoreObjectiveItem(item, responseText);
    if (!scored) return { ok: false, code: 'PRECONDITION', message: '该题不是客观题' };
    const level = scored.correct ? item.targetLevelMax : levelBelow(item.targetLevelMax);

    const outcome = await prisma.$transaction(async (tx) => {
      const attempt = await tx.diagnosticAttempt.create({
        data: {
          sessionId: session.id,
          itemId: item.id,
          sequence,
          status: 'SCORED',
          responseText,
          timeSpentSec: input.timeSpentSec ?? null,
          technicalStatusJson,
          score: scored.score,
          maxScore: scored.maxScore,
          evaluatorType: 'DETERMINISTIC',
          confidence: 'MEDIUM',
          rubricVersion: 'objective.v1',
        },
      });

      const assessment = await tx.assessmentResult.create({
        data: {
          attemptId: attempt.id,
          skill: item.skill,
          subskill: item.subskill,
          dimensionJson: JSON.stringify([{
            criterion: item.subskill,
            score: scored.score,
            evidence: responseText,
            comment: scored.correct ? '回答与标准答案一致' : '回答与标准答案不一致',
          }]),
          estimatedLevel: level,
          confidence: 'MEDIUM',
          rubricVersion: 'objective.v1',
          evidenceRefsJson: JSON.stringify([item.itemCode]),
          limitationsJson: JSON.stringify([item.answerExplanation ?? '本题为单题抽样，不外推为整体等级。']),
          assessorType: 'DETERMINISTIC',
        },
      });

      const evidenceSkill = EVIDENCE_SKILL_MAP[item.skill as DiagnosticSkill];
      if (evidenceSkill) {
        const evidence = await tx.evidenceRecord.create({
          data: {
            skill: evidenceSkill,
            evidenceType: 'BASELINE',
            level: 'QUICK',
            conditionJson: JSON.stringify({
              source: 'v2.7.2-diagnostic',
              toolsAllowed: [],
              sessionId: session.id,
              sourceReportId: plan.sourceReportId ?? null,
              itemId: item.id,
              attemptId: attempt.id,
              assessmentId: assessment.id,
              blueprintId: item.blueprintId,
              itemCode: item.itemCode,
              sourceType: item.sourceType,
              subskill: item.subskill,
              taskType: item.taskType,
              timeSpentSec: input.timeSpentSec ?? null,
              blueprintVersion,
              rubricVersion: item.rubricVersion,
              scoringVersion: 'objective.v1',
              aiCallLogId: null,
              aiModelId: null,
              aiPromptVersionId: null,
            }),
            outputText: responseText.slice(0, 4000),
            score: scored.score,
            dimensionsJson: JSON.stringify({ subskill: item.subskill, correct: scored.correct }),
            evidenceAnchor: item.itemCode,
            assistanceLevel: 'A0',
            assessorType: 'EXAM',
            confidence: 'MEDIUM',
            privacyLevel: 'PRIVATE',
            note: '系统按已验证题库自动判分（非官方考试）',
          },
        });
        await tx.diagnosticAttempt.update({
          where: { id: attempt.id },
          data: { evidenceId: evidence.id },
        });
        await tx.assessmentResult.update({
          where: { id: assessment.id },
          data: {
            evidenceRefsJson: JSON.stringify([
              `item:${item.id}`,
              `attempt:${attempt.id}`,
              `evidence:${evidence.id}`,
            ]),
          },
        });
      }

      let updatedQueue = [...queue];
      const skillAttemptCount = await tx.diagnosticAttempt.count({
        where: {
          sessionId: session.id,
          status: { not: 'INVALID' },
          item: { skill: item.skill },
        },
      });
      const decision = decideNextObjectiveItem({
        items: await tx.diagnosticItem.findMany({
          where: { active: true, blueprintId: item.blueprintId },
          select: {
            id: true,
            itemCode: true,
            skill: true,
            difficulty: true,
            sourceType: true,
            active: true,
          },
        }),
        skill: item.skill as DiagnosticSkill,
        attemptedCount: skillAttemptCount,
        lastDifficulty: item.difficulty,
        lastCorrect: scored.correct,
        seenItemIds: [
          ...(await tx.diagnosticAttempt.findMany({
            where: { sessionId: session.id },
            select: { itemId: true },
          })).map((row) => row.itemId),
          item.id,
        ],
      });

      if (decision.itemId) {
        // 自适应平行题可能已经在初始队列中；插到队首时必须先去重。
        updatedQueue = [decision.itemId, ...updatedQueue.filter((id) => id !== decision.itemId)];
        await tx.diagnosticItem.update({
          where: { id: decision.itemId },
          data: { exposureCount: { increment: 1 } },
        });
      }

      await tx.diagnosticSession.update({
        where: { id: session.id },
        data: {
          planJson: JSON.stringify({
            ...plan,
            queue: updatedQueue,
            routing: [...plan.routing, { itemId: item.id, rationale: decision.rationale }],
          }),
          currentItemId: updatedQueue[0] ?? null,
          lastActivityAt: new Date(),
        },
      });

      return { attemptId: attempt.id, nextItemId: updatedQueue[0] ?? null };
    });

    return {
      ok: true,
      status: 'SCORED',
      nextItemId: outcome.nextItemId,
      pendingEvaluation: false,
    };
  }

  // ── 开放任务：先落原始作答，再尝试 AI 评估 ────────────────────
  let storedAudio: StoredFile | undefined;
  if (validatedAudio) {
    try {
      storedAudio = writeUploadedFile(validatedAudio.bytes, validatedAudio.validated.extension);
    } catch {
      return { ok: false, code: 'INTERNAL', message: '录音落盘失败' };
    }
  }

  let attempt;
  try {
    attempt = await prisma.$transaction(async (tx) => {
      const created = await tx.diagnosticAttempt.create({
        data: {
          sessionId: session.id,
          itemId: item.id,
          sequence,
          status: 'PENDING_EVAL',
          responseText,
          timeSpentSec: input.timeSpentSec ?? null,
          technicalStatusJson,
          evaluatorType: 'AI',
          confidence: 'LOW',
          rubricVersion: item.rubricVersion,
        },
      });
      if (storedAudio && validatedAudio) {
        await tx.diagnosticAsset.create({
          data: {
            attemptId: created.id,
            kind: 'AUDIO',
            storagePath: storedAudio.relativePath,
            mimeType: validatedAudio.validated.inspection.mimeType,
            sizeBytes: storedAudio.sizeBytes,
            sha256: storedAudio.sha256,
            // 与统一音频入口一致：真实容器时长四舍五入到 Int，最短按 1 秒保存。
            durationSec: validatedAudio.validated.durationSec,
          },
        });
      }
      return created;
    });
  } catch {
    // Attempt 与 Asset 必须同事务；DB 任一步失败都清理本次刚写入的文件。
    if (storedAudio) {
      try {
        deleteUploadedFile(storedAudio.relativePath);
      } catch (cleanupError) {
        console.error('diagnostic_audio_compensation_failed', { code: storageErrorCode(cleanupError) });
        try {
          await recordDiagnosticAudioDeletionFailure(`upload:${storedAudio.relativePath}`, storedAudio.relativePath, cleanupError);
          return { ok: false, code: 'INTERNAL', message: '原始作答保存失败；音频清理失败，已加入重试队列' };
        } catch (queueError) {
          console.error('diagnostic_audio_compensation_queue_failed', { code: storageErrorCode(queueError) });
          return { ok: false, code: 'INTERNAL', message: '原始作答保存失败；音频清理与重试记录写入均失败，请检查存储与数据库状态' };
        }
      }
    }
    return { ok: false, code: 'INTERNAL', message: '原始作答保存失败' };
  }

  const rubric = item.rubricJson ? JSON.parse(item.rubricJson) as { dimensions: Array<{ labelZh: string; descriptor: string }> } : { dimensions: [] };
  const rubricSummary = rubric.dimensions
    .map((dimension) => `${dimension.labelZh}：${dimension.descriptor}`)
    .join('；');
  const learnerProfile = await prisma.learnerProfile.findUnique({ where: { id: 'default' } });

  const evaluation = await evaluateOpenResponse({
    prisma,
    kind: item.skill === 'SPEAKING' ? 'diag_speaking' : 'diag_writing',
    itemPrompt: item.prompt,
    rubricSummary,
    learnerAnswer: responseText,
    learnerBackground: learnerProfile?.backgroundJson ?? undefined,
    externalAiConsent: learnerProfile?.externalAiConsent === true,
  });

  if (!evaluation.ok) {
    await prisma.diagnosticAttempt.update({
      where: { id: attempt.id },
      data: { status: 'NEEDS_REVIEW' },
    });
    const updatedQueue = queue;
    await prisma.diagnosticSession.update({
      where: { id: session.id },
      data: {
        planJson: JSON.stringify({ ...plan, queue: updatedQueue }),
        currentItemId: updatedQueue[0] ?? null,
        lastActivityAt: new Date(),
      },
    });
    return {
      ok: true,
      status: 'NEEDS_REVIEW',
      nextItemId: updatedQueue[0] ?? null,
      pendingEvaluation: true,
    };
  }

  const data = evaluation.data;
  const avg = data.dimensions.reduce((sum, dimension) => sum + dimension.score, 0) / data.dimensions.length;
  const score = Math.max(0, Math.min(2, Math.round(avg)));

  await prisma.$transaction(async (tx) => {
    const assessment = await tx.assessmentResult.create({
      data: {
        attemptId: attempt.id,
        skill: item.skill,
        subskill: item.subskill,
        dimensionJson: JSON.stringify(data.dimensions),
        estimatedLevel: data.estimated_level,
        levelRangeJson: JSON.stringify(data.level_range),
        confidence: data.confidence,
        rubricVersion: item.rubricVersion,
        evidenceRefsJson: JSON.stringify(data.dimensions.map((dimension) => dimension.evidence).filter(Boolean)),
        limitationsJson: JSON.stringify([data.limitations]),
        needsFollowUp: data.needs_follow_up,
        assessorType: 'AI',
        aiCallLogId: evaluation.callLogId,
        aiModelId: evaluation.modelId,
        aiPromptVersionId: evaluation.promptVersionId,
      },
    });

    await tx.diagnosticAttempt.update({
      where: { id: attempt.id },
      data: {
        status: 'SCORED',
        score,
        maxScore: 2,
        confidence: data.confidence,
      },
    });

    const evidenceSkill = EVIDENCE_SKILL_MAP[item.skill as DiagnosticSkill];
    if (evidenceSkill) {
      const evidence = await tx.evidenceRecord.create({
        data: {
          skill: evidenceSkill,
          evidenceType: 'BASELINE',
          level: 'QUICK',
          conditionJson: JSON.stringify({
            source: 'v2.7.2-diagnostic',
            toolsAllowed: [],
            sessionId: session.id,
            itemId: item.id,
            attemptId: attempt.id,
            assessmentId: assessment.id,
            blueprintId: item.blueprintId,
            itemCode: item.itemCode,
            sourceType: item.sourceType,
            blueprintVersion,
            subskill: item.subskill,
            taskType: item.taskType,
            rubricVersion: item.rubricVersion,
            scoringVersion: 'ai-rubric-v1',
            aiCallLogId: evaluation.callLogId,
            aiModelId: evaluation.modelId,
            aiPromptVersionId: evaluation.promptVersionId,
            hasAudio: Boolean(input.audioDataUrl),
          }),
          outputText: responseText.slice(0, 4000),
          score,
          dimensionsJson: JSON.stringify(data.dimensions),
          evidenceAnchor: item.itemCode,
          assistanceLevel: 'A0',
          assessorType: 'AI',
          confidence: data.confidence,
          privacyLevel: 'PRIVATE',
          note: `${DIAG_DISCLAIMER_ZH}（AI 辅助评估）`,
        },
      });
      await tx.diagnosticAttempt.update({
        where: { id: attempt.id },
        data: { evidenceId: evidence.id },
      });
      await tx.assessmentResult.update({
        where: { id: assessment.id },
        data: {
          evidenceRefsJson: JSON.stringify([
            ...data.dimensions.map((dimension) => dimension.evidence).filter(Boolean),
            `item:${item.id}`,
            `attempt:${attempt.id}`,
            `evidence:${evidence.id}`,
          ]),
        },
      });
    }

    await tx.diagnosticSession.update({
      where: { id: session.id },
      data: {
        planJson: JSON.stringify({ ...plan, queue }),
        currentItemId: queue[0] ?? null,
        lastActivityAt: new Date(),
      },
    });
  });

  return { ok: true, status: 'SCORED', nextItemId: queue[0] ?? null, pendingEvaluation: false };
}

export async function setSessionPaused(
  prisma: PrismaClient,
  sessionId: string,
  paused: boolean,
): Promise<SubmitResult> {
  const session = await prisma.diagnosticSession.findUnique({ where: { id: sessionId } });
  if (!session) return { ok: false, code: 'NOT_FOUND', message: '诊断会话不存在' };
  if (session.status === 'COMPLETED') {
    return { ok: false, code: 'PRECONDITION', message: '会话已完成' };
  }
  await prisma.diagnosticSession.update({
    where: { id: sessionId },
    data: { status: paused ? 'PAUSED' : 'IN_PROGRESS', lastActivityAt: new Date() },
  });
  return { ok: true, status: paused ? 'PAUSED' : 'IN_PROGRESS', nextItemId: session.currentItemId, pendingEvaluation: false };
}

/** 生成快照、报告与计划草案；幂等：已存在报告直接返回。 */
export async function finalizeDiagnosticSession(
  prisma: PrismaClient,
  sessionId: string,
): Promise<{ ok: true; reportId: string; provisional: boolean } | { ok: false; code: string; message: string }> {
  const session = await prisma.diagnosticSession.findUnique({
    where: { id: sessionId },
    include: {
      ...diagnosticSessionInclude,
      report: { select: { id: true, status: true } },
    },
  });
  if (!session) return { ok: false, code: 'NOT_FOUND', message: '诊断会话不存在' };
  if (session.report) {
    return { ok: true, reportId: session.report.id, provisional: session.report.status === 'PROVISIONAL' };
  }
  const plan = parsePlan(session.planJson);
  const sourceReport = plan.sourceReportId
    ? await prisma.placementReport.findUnique({ where: { id: plan.sourceReportId }, include: diagnosticReportInclude })
    : null;
  if (plan.sourceReportId && !sourceReport) {
    return { ok: false, code: 'PRECONDITION', message: '补测源报告已不存在，不能生成断层报告' };
  }
  if (sourceReport && sourceReport.session.blueprintId !== session.blueprintId) {
    return { ok: false, code: 'PRECONDITION', message: '补测源报告与当前蓝图不一致' };
  }
  const inherited = sourceReport
    ? await loadDiagnosticEvidenceChain(prisma, sourceReport)
    : { attempts: [], snapshots: [] };
  const attempts = [...inherited.attempts, ...session.attempts];
  if (attempts.length === 0) {
    return { ok: false, code: 'PRECONDITION', message: '还没有任何作答，无法生成报告' };
  }

  const scored = attempts.filter((attempt) => attempt.status === 'SCORED');
  const pending = attempts.filter((attempt) =>
    (attempt.status === 'NEEDS_REVIEW' || attempt.status === 'PENDING_EVAL')
    && !attempts.some((later) => isLaterScored(attempt, later)),
  );

  const samplesBySkill = new Map<DiagnosticSkill, SkillSample[]>();
  for (const attempt of scored) {
    const skill = attempt.item.skill as DiagnosticSkill;
    const list = samplesBySkill.get(skill) ?? [];
    if (attempt.item.taskType === 'OPEN_TASK') {
      list.push({
        skill,
        subskill: attempt.item.subskill,
        level: attempt.assessment?.estimatedLevel ?? levelBelow(attempt.item.targetLevelMax),
        confidence: (attempt.assessment?.confidence as 'LOW' | 'MEDIUM' | 'HIGH') ?? 'LOW',
        sourceType: 'RUBRIC',
      });
    } else {
      const correct = (attempt.score ?? 0) >= 2;
      list.push({
        skill,
        subskill: attempt.item.subskill,
        level: correct ? attempt.item.targetLevelMax : levelBelow(attempt.item.targetLevelMax),
        confidence: 'MEDIUM',
        sourceType: 'VERIFIED',
      });
    }
    samplesBySkill.set(skill, list);
  }
  for (const attempt of pending) {
    const skill = attempt.item.skill as DiagnosticSkill;
    const list = samplesBySkill.get(skill) ?? [];
    list.push({
      skill,
      subskill: attempt.item.subskill,
      level: 'A1',
      confidence: 'LOW',
      sourceType: 'RUBRIC',
      pending: true,
    });
    samplesBySkill.set(skill, list);
  }

  const allItems = await prisma.diagnosticItem.findMany({
    where: { active: true, blueprintId: session.blueprintId ?? undefined },
    select: { skill: true, subskill: true },
  });
  const expectedBySkill = new Map<string, string[]>();
  for (const item of allItems) {
    const list = expectedBySkill.get(item.skill) ?? [];
    if (!list.includes(item.subskill)) list.push(item.subskill);
    expectedBySkill.set(item.skill, list);
  }

  const skillsToProfile: DiagnosticSkill[] = [
    ...DIAGNOSTIC_CORE_SKILLS,
    ...DIAGNOSTIC_AUX_SKILLS,
  ];
  if (samplesBySkill.has('EMLR')) skillsToProfile.push('EMLR');

  const profiles = skillsToProfile.map((skill) =>
    estimateSkillProfile(skill, samplesBySkill.get(skill) ?? [], expectedBySkill.get(skill) ?? []),
  );

  const draft = buildReportDraft(profiles, skillLabel, pending.length);

  const asOfDate = await businessToday();
  const budgetDays = await getBudgetRange(
    listDateRange(asOfDate, addDays(asOfDate, 89)),
  );
  const planProfiles: PlanProfileInput[] = profiles.map((profile) => ({
    skill: profile.skill,
    estimatedLevel: profile.estimatedLevel,
    levelRange: profile.levelRange,
    confidence: profile.confidence,
    needsFollowUp: profile.needsFollowUp,
    evidenceCount: profile.evidenceCount,
  }));
  const draftPlan = buildPlanDraft(
    planProfiles,
    [...budgetDays.values()].sort((a, b) => a.date.localeCompare(b.date)),
    asOfDate,
  );

  const reportId = await prisma.$transaction(async (tx) => {
    await tx.diagnosticSession.update({
      where: { id: session.id },
      data: { status: 'FINALIZING', lastActivityAt: new Date() },
    });

    for (const profile of profiles) {
      await tx.skillProfileSnapshot.upsert({
        where: { sessionId_skill: { sessionId: session.id, skill: profile.skill } },
        create: {
          sessionId: session.id,
          skill: profile.skill,
          estimatedLevel: profile.estimatedLevel,
          levelRangeJson: JSON.stringify(profile.levelRange),
          confidence: profile.confidence,
          coverageJson: JSON.stringify({
            ratio: profile.coverageRatio,
            subskills: profile.subskills,
            expectedSubskills: expectedBySkill.get(profile.skill) ?? [],
          }),
          evidenceCount: profile.evidenceCount,
          limitationsJson: JSON.stringify(profile.limitations),
          needsFollowUp: profile.needsFollowUp,
        },
        update: {
          estimatedLevel: profile.estimatedLevel,
          levelRangeJson: JSON.stringify(profile.levelRange),
          confidence: profile.confidence,
          coverageJson: JSON.stringify({
            ratio: profile.coverageRatio,
            subskills: profile.subskills,
            expectedSubskills: expectedBySkill.get(profile.skill) ?? [],
          }),
          evidenceCount: profile.evidenceCount,
          limitationsJson: JSON.stringify(profile.limitations),
          needsFollowUp: profile.needsFollowUp,
        },
      });
    }

    const report = await tx.placementReport.create({
      data: {
        sessionId: session.id,
        version: 1,
        status: draft.provisional ? 'PROVISIONAL' : 'FINAL',
        summary: draft.summary,
        strengthsJson: JSON.stringify(draft.strengths),
        gapsJson: JSON.stringify(draft.gaps),
        coverageJson: JSON.stringify(
          profiles.map((profile) => ({
            skill: profile.skill,
            evidenceCount: profile.evidenceCount,
            coverageRatio: profile.coverageRatio,
            subskills: profile.subskills,
          })),
        ),
        suggestionsJson: JSON.stringify([
          ...draft.suggestions,
          ...profiles.filter((profile) => profile.needsFollowUp).map(
            (profile) => `补测建议：${profile.skill}（${profile.limitations[0] ?? '样本不足'}）`,
          ),
        ]),
        confidence: draft.confidence,
        limitationsJson: JSON.stringify(draft.limitations),
      },
    });

    await tx.planProposal.create({
      data: {
        reportId: report.id,
        status: 'DRAFT',
        horizonDays: 90,
        tasksJson: JSON.stringify(draftPlan.phases),
        rationaleJson: JSON.stringify(draftPlan.rationale),
        budgetJson: JSON.stringify(draftPlan.budget),
      },
    });

    await tx.diagnosticSession.update({
      where: { id: session.id },
      data: { status: 'COMPLETED', completedAt: new Date(), lastActivityAt: new Date() },
    });

    return report.id;
  });

  return { ok: true, reportId, provisional: draft.provisional };
}

export async function savePlanProposalDraft(
  prisma: PrismaClient,
  proposalId: string,
  editedPhases?: unknown,
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const proposal = await prisma.planProposal.findUnique({ where: { id: proposalId } });
  if (!proposal) return { ok: false, code: 'NOT_FOUND', message: '计划草案不存在' };
  if (proposal.status !== 'DRAFT') {
    return { ok: false, code: 'PRECONDITION', message: '这份计划草案已经处理，不能再次确认' };
  }

  await prisma.planProposal.update({
    where: { id: proposalId },
    data: {
      status: 'DRAFT',
      activatedAt: null,
      ...(editedPhases !== undefined ? { tasksJson: JSON.stringify(editedPhases) } : {}),
    },
  });
  return { ok: true };
}

export async function requestDiagnosticReview(
  prisma: PrismaClient,
  reportId: string,
  reason: string,
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const report = await prisma.placementReport.findUnique({ where: { id: reportId } });
  if (!report) return { ok: false, code: 'NOT_FOUND', message: '报告不存在' };
  await prisma.diagnosticReviewRequest.create({
    data: { reportId, reason: reason.slice(0, 1000), status: 'OPEN' },
  });
  return { ok: true };
}

/** 补测：创建只覆盖低置信度/缺测维度的新会话；旧基线在用户确认前保持有效。 */
export async function createRetestSession(
  prisma: PrismaClient,
  reportId: string,
): Promise<{ ok: true; sessionId: string } | { ok: false; code: string; message: string }> {
  const report = await prisma.placementReport.findUnique({
    where: { id: reportId },
    include: diagnosticReportInclude,
  });
  if (!report) return { ok: false, code: 'NOT_FOUND', message: '报告不存在' };
  const goal = report.session.goalSnapshotJson
    ? (JSON.parse(report.session.goalSnapshotJson) as { goals?: string[]; background?: Record<string, unknown> })
    : {};
  const plan = parsePlan(report.session.planJson);
  const inherited = await loadDiagnosticEvidenceChain(prisma, report);
  const attempts = inherited.attempts;
  const snapshots = inherited.snapshots;
  const unresolved = attempts.filter((attempt) =>
    ['INVALID', 'NEEDS_REVIEW', 'PENDING_EVAL'].includes(attempt.status)
    && !attempts.some((later) => isLaterScored(attempt, later)),
  );
  const targetSkills = new Set<string>(unresolved.map((attempt) => attempt.item.skill));
  const targetSubskills = new Set<string>();
  for (const snapshot of snapshots) {
    let coverage: { ratio?: unknown; expectedSubskills?: unknown; subskills?: unknown } = {};
    try { coverage = JSON.parse(snapshot.coverageJson ?? '{}') as typeof coverage; } catch { /* legacy null */ }
    const ratio = typeof coverage.ratio === 'number' ? coverage.ratio : null;
    if (snapshot.needsFollowUp || !['MEDIUM', 'HIGH'].includes(snapshot.confidence)
      || snapshot.evidenceCount < DIAG_SAMPLES_MEDIUM || ratio === null || ratio < READINESS_COVERAGE_MIN) {
      targetSkills.add(snapshot.skill);
      const expected = Array.isArray(coverage.expectedSubskills)
        ? coverage.expectedSubskills.filter((value): value is string => typeof value === 'string')
        : [];
      const covered = Array.isArray(coverage.subskills)
        ? coverage.subskills.filter((value): value is string => typeof value === 'string')
        : [];
      for (const subskill of expected) if (!covered.includes(subskill)) targetSubskills.add(subskill);
    }
  }
  for (const skill of DIAGNOSTIC_CORE_SKILLS) {
    if (attempts.filter((attempt) => attempt.item.skill === skill && attempt.status === 'SCORED').length < DIAG_SAMPLES_MEDIUM) {
      targetSkills.add(skill);
    }
  }
  if (targetSkills.size === 0) {
    return { ok: false, code: 'PRECONDITION', message: '当前报告没有需要定向补测的低置信度或缺失维度' };
  }
  try {
    const created = await createDiagnosticSession(prisma, {
      includeEmlr: plan.includeEmlr,
      goals: goal.goals ?? [],
      background: goal.background ?? {},
      retest: {
        sourceReportId: report.id,
        sourceEvidenceIds: attempts.map((attempt) => attempt.evidenceId).filter((id): id is string => Boolean(id)),
        targetSkills: [...targetSkills],
        targetSubskills: [...targetSubskills],
        priorityItemIds: unresolved.map((attempt) => attempt.itemId),
        attemptedItemIds: attempts.map((attempt) => attempt.itemId),
      },
    });
    return { ok: true, sessionId: created.sessionId };
  } catch (error) {
    return { ok: false, code: 'PRECONDITION', message: error instanceof Error ? error.message : '无法创建定向补测' };
  }
}

/** 删除会话及其证据与原始音频；用于隐私删除。 */
export async function deleteDiagnosticSession(
  prisma: PrismaClient,
  sessionId: string,
): Promise<{ ok: true; warning?: string } | { ok: false; code: string; message: string }> {
  const attempts = await prisma.diagnosticAttempt.findMany({
    where: { sessionId },
    select: { evidenceId: true },
  });
  const evidenceIds = attempts.map((attempt) => attempt.evidenceId).filter((id): id is string => Boolean(id));

  const { audioAssets, hasSharedAudio } = await prisma.$transaction(async (tx) => {
    const sessionAssets = await tx.diagnosticAsset.findMany({
      where: { attempt: { sessionId } },
      select: { id: true, kind: true, storagePath: true },
    });
    const sessionAudioAssets = sessionAssets.filter(
      (asset): asset is typeof asset & { storagePath: string } =>
        asset.kind === 'AUDIO' && Boolean(asset.storagePath),
    );
    const storagePaths = [...new Set(sessionAudioAssets.map((asset) => {
      const normalized = normalizeUploadReference(asset.storagePath, true);
      if (!normalized) throw new Error('诊断音频路径不是合法的上传文件');
      return normalized;
    }))];
    const candidates = new Map<string, { id: string; storagePath: string }>();
    for (const relativePath of storagePaths) {
      const asset = sessionAudioAssets.find((row) => normalizeUploadReference(row.storagePath, true) === relativePath)!;
      if (await hasDiagnosticAudioReference(tx, relativePath, sessionAssets.map((row) => row.id))) {
        continue;
      }
      candidates.set(relativePath, { id: asset.id, storagePath: relativePath });
    }

    // 每个待删文件先在同事务登记；任一路径校验或队列写入失败都会回滚会话删除。
    for (const asset of candidates.values()) {
      await queueDiagnosticAudioDeletion(tx, asset.id, asset.storagePath);
    }
    if (evidenceIds.length > 0) {
      await tx.evidenceRecord.deleteMany({ where: { id: { in: evidenceIds } } });
    }
    await tx.diagnosticSession.delete({ where: { id: sessionId } });
    return {
      audioAssets: [...candidates.values()],
      hasSharedAudio: candidates.size < storagePaths.length,
    };
  });

  const warnings: string[] = [];
  if (hasSharedAudio) warnings.push('部分诊断音频仍被引用，已保留文件');
  for (const asset of audioAssets) {
    try {
      await deleteDiagnosticAudioWithoutReferences(asset.id, asset.storagePath);
    } catch (error) {
      console.error('diagnostic_audio_deletion_failed', { code: storageErrorCode(error) });
      try {
        await recordDiagnosticAudioDeletionFailure(asset.id, asset.storagePath, error);
        warnings.push('部分诊断音频未能删除，已加入重试队列');
      } catch (queueError) {
        console.error('diagnostic_audio_deletion_queue_failed', { code: storageErrorCode(queueError) });
        warnings.push('部分诊断音频未能删除，且重试记录更新失败，请检查存储与数据库状态');
      }
      continue;
    }
  }
  return { ok: true, ...(warnings.length > 0 ? { warning: [...new Set(warnings)].join('；') } : {}) };
}

export function isDiagnosticSkill(value: string): value is DiagnosticSkill {
  return (DIAGNOSTIC_SKILLS as readonly string[]).includes(value);
}