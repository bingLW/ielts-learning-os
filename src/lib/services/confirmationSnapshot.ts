import type { Prisma } from '@prisma/client';
import { canonicalizePlanningValue } from '@/lib/domain/planningSnapshot';
import { toFactorsJson } from '@/lib/domain/taskPriority';
import type { PlanningSnapshotResult } from '@/lib/services/planningSnapshot';

export class PlanningSnapshotImmutableError extends Error {
  constructor() {
    super('该快照已被正式计划版本引用，不能修改；请生成新的计划预览');
    this.name = 'PlanningSnapshotImmutableError';
  }
}

export class PlanningSnapshotIdentityError extends Error {
  constructor() {
    super('计划快照身份与预览不一致，请刷新预览再确认');
    this.name = 'PlanningSnapshotIdentityError';
  }
}

export async function assertPlanningSnapshotMutable(
  tx: Prisma.TransactionClient,
  snapshotId: string,
): Promise<void> {
  const confirmed = await tx.planVersion.findFirst({
    where: { snapshotId },
    select: { id: true },
  });
  if (confirmed) throw new PlanningSnapshotImmutableError();
}

/**
 * 将“只读装配”的确认快照写入调用方事务。
 *
 * planningSnapshot.ts 的独立持久化事务无法加入外层 PlanTask/PlanVersion 事务；
 * 此写入器只序列化已经装配好的不可变结果，不重新读库、不重新评分。
 */
export async function persistConfirmationSnapshotInTransaction(
  tx: Prisma.TransactionClient,
  prepared: PlanningSnapshotResult,
  input: { purpose: 'GENERATE' | 'REPLAN' | 'WEEKLY'; asOfDate: string; layer?: string | null; snapshotId?: string },
): Promise<string> {
  const existing = await tx.planningSnapshot.findUnique({
    where: {
      purpose_asOfDate_inputHash: {
        purpose: input.purpose,
        asOfDate: input.asOfDate,
        inputHash: prepared.inputHash,
      },
    },
    select: { id: true },
  });
  if (existing) {
    if (input.snapshotId && existing.id !== input.snapshotId) {
      throw new PlanningSnapshotIdentityError();
    }
    if (prepared.context.candidates.length > 0) {
      const count = await tx.taskCandidate.count({ where: { snapshotId: existing.id } });
      if (count === 0) throw new Error('已有计划快照缺少候选解释数据，请修正后再确认');
    }
    return existing.id;
  }

  const { context } = prepared;
  const budget = {
    minutes: context.budget.minutes,
    tierCode: context.budget.tierCode,
    isRestDay: context.budget.isRestDay,
    source: context.budget.source,
    isInitialSuggestion: context.budget.isSuggestion,
  };
  const config = {
    stage: context.stage,
    goal: context.goal,
    horizonDays: context.horizonDays,
    layer: input.layer ?? null,
    minTaskMinutes: context.legacy.minTaskMinutes,
    p0CapRatio: context.legacy.p0CapRatio,
    coreMinRatio: context.legacy.coreMinRatio,
  };
  const profile = {
    baselineReportId: context.baselineReportId,
    profiles: [context.stage.profileCode],
    gaps: context.gaps,
    uncertainties: context.uncertainties,
    unknowns: context.unknowns,
  };
  const snapshotId = input.snapshotId ?? `confirm-${prepared.inputHash}`;
  const created = await tx.planningSnapshot.create({
    data: {
      id: snapshotId,
      purpose: input.purpose,
      asOfDate: input.asOfDate,
      inputHash: prepared.inputHash,
      ruleVersion: prepared.ruleVersion,
      budgetJson: JSON.stringify(canonicalizePlanningValue(budget)),
      profileJson: JSON.stringify(canonicalizePlanningValue(profile)),
      workloadJson: JSON.stringify(canonicalizePlanningValue(context.execution)),
      candidatesJson: JSON.stringify(canonicalizePlanningValue(context.candidates)),
      configJson: JSON.stringify(canonicalizePlanningValue({
        ...config,
        budgetDays: context.budgetDays,
        proposal: context.proposal,
      })),
      validationJson: JSON.stringify(canonicalizePlanningValue(context.validation)),
    },
    select: { id: true },
  });

  const gaps = [...context.gaps, ...context.uncertainties, ...context.unknowns];
  if (gaps.length > 0) {
    await tx.skillGap.createMany({
      data: gaps.map((gap) => ({
        snapshotId: created.id,
        dimensionKind: gap.dimensionKind,
        skill: gap.skill,
        subskill: gap.subskill,
        kind: gap.kind,
        confidence: gap.confidence,
        evidenceCount: gap.evidenceCount,
        independentCount: gap.independentCount,
        freshnessDays: gap.freshnessDays,
        coverageRatio: gap.coverageRatio,
        severity: gap.severity,
        reason: gap.reason,
        evidenceIdsJson: JSON.stringify(gap.evidenceIds),
        missingEvidenceJson: JSON.stringify(gap.missingEvidence),
        status: 'PENDING',
      })),
    });
  }

  if (context.candidates.length > 0) {
    const gapRows = await tx.skillGap.findMany({
      where: { snapshotId: created.id },
      select: { id: true, dimensionKind: true, skill: true, subskill: true },
    });
    const gapIdByKey = new Map(gapRows.map((row) => [`${row.dimensionKind}:${row.skill}:${row.subskill}`, row.id]));
    const decisionByKey = new Map(context.decisions.map((row) => [row.candidateKey, row]));
    for (const candidate of context.candidates) {
      const skillGapId = candidate.skillGapKey ? gapIdByKey.get(candidate.skillGapKey) ?? null : null;
      const row = await tx.taskCandidate.create({
        data: {
          snapshotId: created.id,
          sourceKind: candidate.sourceKind,
          sourceRef: candidate.sourceRef,
          candidateKey: candidate.candidateKey,
          module: candidate.module,
          targetSkill: candidate.targetSkill,
          skillGapId,
          title: candidate.title,
          estMinutes: candidate.estMinutes,
          minMinutes: candidate.minMinutes,
          maxBlockMinutes: candidate.maxBlockMinutes,
          prerequisitesJson: JSON.stringify(candidate.prerequisites),
          validationStatus: candidate.validationStatus,
          difficultyScore: candidate.difficultyScore,
          isAiSuggested: candidate.isAiSuggested,
          aiCallLogId: candidate.aiCallLogId,
        },
        select: { id: true },
      });
      const decision = decisionByKey.get(candidate.candidateKey);
      if (!decision) continue;
      await tx.taskPriorityDecision.create({
        data: {
          candidateId: row.id,
          snapshotId: created.id,
          skillGapId,
          weightsVersion: decision.weightsVersion,
          factorsJson: JSON.stringify(toFactorsJson(decision)),
          score: decision.score,
          priority: decision.priority,
          rationale: decision.rationale,
          consequenceIfSkipped: decision.consequenceIfSkipped,
          eligibility: decision.eligibility,
          blockedReason: decision.blockedReason,
        },
      });
    }
  }
  return created.id;
}
