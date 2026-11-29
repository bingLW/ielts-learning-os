import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { createDiagnosticBaselineFixture } from '@/lib/__tests__/helpers/diagnosticBaseline';

const { prisma, cleanup } = await createTestDb();
const { applyCarryover, loadOverdueTasks, previewCarryover } = await import('@/lib/services/carryoverApply');
const { carryoverPolicy, carryoverTaskFingerprint } = await import('@/lib/domain/carryover');

const AS_OF = '2026-11-25';
const STAGE_ID = 'stage-carryover-filter';

async function task(id: string, overrides: Record<string, unknown> = {}) {
  await prisma.planTask.create({
    data: {
      id,
      stageId: STAGE_ID,
      planDate: '2026-11-24',
      module: 'READING',
      skill: 'READING',
      primarySkill: 'READING',
      plannedMinutes: 30,
      actualMinutes: 0,
      status: 'MISSED',
      priority: 'P0',
      sourceKind: 'CORE',
      splittable: true,
      minChunkMinutes: 5,
      planVersion: 1,
      timerStatus: 'IDLE',
      ...overrides,
    },
  });
}

async function session(
  taskId: string,
  id: string,
  activeMinutes: number,
  terminatedReason: string,
  splits: Array<{ date: string; minutes: number }> = [{ date: '2026-11-24', minutes: activeMinutes }],
) {
  await prisma.studySession.create({
    data: {
      id,
      taskId,
      startedAt: new Date('2026-11-24T01:00:00Z'),
      endedAt: new Date('2026-11-24T01:30:00Z'),
      activeMinutes,
      terminatedReason,
      sessionDate: '2026-11-24',
      skill: 'READING',
      daySplits: { create: splits },
    },
  });
}

beforeAll(async () => {
  await createDiagnosticBaselineFixture(prisma, { active: true });
  await prisma.stage.create({ data: { id: STAGE_ID, code: 'CARRYOVER_FILTER', nameZh: '滚存过滤测试', estDaysMin: 30, status: 'ACTIVE' } });
  await task('has-effective-time', { actualMinutes: 999 });
  await session('has-effective-time', 'session-effective', 999, 'COMPLETED', [{ date: '2026-11-24', minutes: 20 }]);
  await task('session-over-snapshot', { plannedMinutes: 60, actualMinutes: 20 });
  await session('session-over-snapshot', 'session-over-snapshot', 30, 'COMPLETED');
  await task('done-by-session', { plannedMinutes: 20 });
  await session('done-by-session', 'session-done', 20, 'COMPLETED');
  await task('abandoned-session', { plannedMinutes: 20 });
  await session('abandoned-session', 'session-abandoned', 20, 'ABANDONED');
  await task('timeout-session', { plannedMinutes: 20 });
  await session('timeout-session', 'session-timeout', 20, 'TIMEOUT');
  await task('running', { timerStatus: 'RUNNING' });
  await task('deferred-recent', { status: 'DEFERRED', planDate: '2026-11-24' });
  await task('deferred-rotate', { status: 'DEFERRED', planDate: '2026-11-18' });
  await task('done', { status: 'DONE' });
  await task('cancelled', { status: 'CANCELLED' });
  await task('future', { planDate: AS_OF });
});

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

describe('v2.7.2 阶段 C：滚存来源与状态', () => {
  it('只读取过去未完成且计时空闲的任务，实际分钟只取当前计划周期内的 DaySplit', async () => {
    const before = await prisma.planTask.findMany({ orderBy: { id: 'asc' } });
    const value = await previewCarryover(AS_OF, 100);
    const ids = value.decisions.map((decision) => decision.taskId).sort();

    expect(ids).toEqual(['abandoned-session', 'deferred-rotate', 'has-effective-time', 'session-over-snapshot', 'timeout-session']);
    expect(value.decisions.some((decision) => decision.taskId === 'deferred-recent')).toBe(false);
    expect(value.decisions.find((decision) => decision.taskId === 'deferred-rotate')).toMatchObject({ action: 'BACKLOG', finalPriority: null });
    expect(value.decisions.find((decision) => decision.taskId === 'has-effective-time')).toMatchObject({ plannedMinutes: 30, actualMinutes: 20, remainingMinutes: 10 });
    expect(value.decisions.find((decision) => decision.taskId === 'session-over-snapshot')).toMatchObject({ plannedMinutes: 60, actualMinutes: 30, remainingMinutes: 30 });
    expect(value.decisions.find((decision) => decision.taskId === 'abandoned-session')).toMatchObject({ actualMinutes: 0, remainingMinutes: 20 });
    expect(await prisma.planTask.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('StudySession.activeMinutes 与 PlanTask.actualMinutes 不冒充真值，旧周期和其他任务拆分不计入', async () => {
    await prisma.studySession.deleteMany();
    await prisma.planTask.deleteMany();
    await task('split-truth', { plannedMinutes: 30, actualMinutes: 999 });
    await task('other-task', { plannedMinutes: 200 });
    await session('split-truth', 'split-truth-session', 999, 'COMPLETED', [
      { date: '2026-11-23', minutes: 50 },
      { date: '2026-11-24', minutes: 5 },
      { date: '2026-11-25', minutes: 7 },
    ]);
    await session('other-task', 'other-task-session', 999, 'COMPLETED', [{ date: '2026-11-24', minutes: 100 }]);

    const overdue = await loadOverdueTasks(AS_OF);
    expect(overdue.find((item) => item.taskId === 'split-truth')).toMatchObject({
      plannedMinutes: 30,
      actualMinutes: 12,
    });
    expect(overdue.find((item) => item.taskId === 'other-task')).toMatchObject({
      plannedMinutes: 200,
      actualMinutes: 100,
    });
    expect(overdue.some((item) => item.taskId === 'split-truth' && item.actualMinutes >= item.plannedMinutes)).toBe(false);
  });

  it('DEFERRED 满 7 天按周轮换为 P2，未满 7 天不进入预览', async () => {
    await prisma.studySession.deleteMany();
    await prisma.planTask.deleteMany();
    await task('deferred-p0', { status: 'DEFERRED', priority: 'P0', plannedMinutes: 20, planDate: '2026-11-18' });
    await task('deferred-p1', { status: 'DEFERRED', priority: 'P1', plannedMinutes: 20, planDate: '2026-11-18' });
    await task('deferred-recent', { status: 'DEFERRED', priority: 'P0', plannedMinutes: 20, planDate: '2026-11-24' });

    const value = await previewCarryover(AS_OF, 200);
    expect(value.decisions.find((decision) => decision.taskId === 'deferred-p0')).toMatchObject({ action: 'DEMOTE', finalPriority: 'P2' });
    expect(value.decisions.find((decision) => decision.taskId === 'deferred-p1')).toMatchObject({ action: 'DEMOTE', finalPriority: 'P2' });
    expect(value.decisions.some((decision) => decision.taskId === 'deferred-recent')).toBe(false);

    const applied = await applyCarryover({
      targetDate: AS_OF,
      decisions: value.decisions.map((decision) => ({
        taskId: decision.taskId,
        overdueDays: decision.overdueDays,
        verdict: { action: 'DEMOTE' as const, toPriority: 'P2' as const, reason: decision.reason },
      })),
      expectedFingerprint: value.fingerprint,
      budgetMinutes: 200,
    });
    expect(applied.ok).toBe(true);
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'deferred-p0' } })).toMatchObject({
      status: 'TODO', planDate: AS_OF, movedCount: 1, priority: 'P2',
    });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'deferred-p1' } })).toMatchObject({
      status: 'TODO', planDate: AS_OF, movedCount: 1, priority: 'P2',
    });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'deferred-recent' } })).toMatchObject({
      status: 'DEFERRED', planDate: '2026-11-24', movedCount: 0,
    });
  });

  it('连续两次滚存只扣一次历史实际分钟，旧周期会话不进入新周期', async () => {
    await prisma.studySession.deleteMany();
    await prisma.planTask.deleteMany();
    await task('repeat-deduction', { plannedMinutes: 60, actualMinutes: 20 });
    await session('repeat-deduction', 'session-repeat', 30, 'COMPLETED');

    const firstOverdue = await loadOverdueTasks(AS_OF);
    const firstTask = firstOverdue.find((item) => item.taskId === 'repeat-deduction');
    expect(firstTask).toMatchObject({ plannedMinutes: 60, actualMinutes: 30 });
    const firstPolicy = carryoverPolicy({ asOfDate: AS_OF, overdue: [firstTask!], budgetMinutes: 200 });
    const first = await applyCarryover({
      targetDate: AS_OF,
      decisions: firstPolicy.decisions,
      expectedFingerprint: carryoverTaskFingerprint([firstTask!]),
      budgetMinutes: 200,
    });
    expect(first.ok).toBe(true);
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'repeat-deduction' } })).toMatchObject({
      planDate: AS_OF,
      plannedMinutes: 30,
      actualMinutes: 0,
      movedCount: 1,
    });

    const secondOverdue = await loadOverdueTasks('2026-11-26');
    const secondTask = secondOverdue.find((item) => item.taskId === 'repeat-deduction');
    expect(secondTask).toMatchObject({ planDate: AS_OF, plannedMinutes: 30, actualMinutes: 0 });
    const secondPolicy = carryoverPolicy({ asOfDate: '2026-11-26', overdue: [secondTask!], budgetMinutes: 200 });
    const second = await applyCarryover({
      targetDate: '2026-11-26',
      decisions: secondPolicy.decisions,
      expectedFingerprint: carryoverTaskFingerprint([secondTask!]),
      budgetMinutes: 200,
    });
    expect(second.ok).toBe(true);
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'repeat-deduction' } })).toMatchObject({
      planDate: '2026-11-26',
      plannedMinutes: 30,
      actualMinutes: 0,
      movedCount: 2,
    });
  });

  it('四策略保留原始日期/来源/原因，独立确认幂等回放不重复写入', async () => {
    await prisma.studySession.deleteMany();
    await prisma.planTask.deleteMany();
    await prisma.planVersion.deleteMany();
    await task('policy-promote', { planDate: '2026-11-23', originalScheduledDate: '2026-11-21', priority: 'P0', plannedMinutes: 10 });
    await task('policy-demote', { planDate: '2026-11-20', originalScheduledDate: '2026-11-18', priority: 'P0', plannedMinutes: 5 });
    await task('policy-backlog', { priority: 'P1', plannedMinutes: 10 });
    await task('policy-abandon', { priority: 'P3', plannedMinutes: 10 });
    const overdue = await loadOverdueTasks(AS_OF);
    const policy = carryoverPolicy({ asOfDate: AS_OF, overdue, budgetMinutes: 100 });
    expect(Object.fromEntries(policy.decisions.map((row) => [row.taskId, row.verdict.action]))).toEqual({
      'policy-promote': 'PROMOTE', 'policy-demote': 'DEMOTE', 'policy-backlog': 'BACKLOG', 'policy-abandon': 'ABANDON',
    });
    const input = {
      targetDate: AS_OF, decisions: policy.decisions,
      expectedFingerprint: carryoverTaskFingerprint(overdue), budgetMinutes: 100, idempotencyKey: 'carryover-four-policy-replay',
    };
    const first = await applyCarryover(input);
    const replay = await applyCarryover(input);
    expect(first).toEqual(replay);
    expect(await prisma.planVersion.count({ where: { idempotencyKey: input.idempotencyKey } })).toBe(1);
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'policy-promote' } })).toMatchObject({
      planDate: AS_OF, originalScheduledDate: '2026-11-21', movedFromDate: '2026-11-21', movedCount: 1,
      plannedMinutes: 10, actualMinutes: 0, status: 'TODO', sourceKind: 'CORE',
      rescheduleReason: policy.decisions.find((row) => row.taskId === 'policy-promote')!.verdict.action === 'PROMOTE'
        ? (policy.decisions.find((row) => row.taskId === 'policy-promote')!.verdict as { reason: string }).reason : null,
    });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'policy-backlog' } })).toMatchObject({
      status: 'DEFERRED', movedCount: 1, deferReason: '进入 backlog，按周轮换摊平，不占用今日 P0/P1',
    });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'policy-abandon' } })).toMatchObject({
      status: 'CANCELLED', rescheduleReason: '拓展任务过期即放弃，不滚存',
    });
  });

  it('确认时重算预算与完整决策，拒绝同指纹下篡改 action/优先级/原因/天数', async () => {
    await prisma.studySession.deleteMany();
    await prisma.planTask.deleteMany();
    await task('tamper-decision', { plannedMinutes: 10 });
    const overdue = await loadOverdueTasks(AS_OF);
    const policy = carryoverPolicy({ asOfDate: AS_OF, overdue, budgetMinutes: 100 });
    const fingerprint = carryoverTaskFingerprint(overdue);
    const valid = policy.decisions[0];
    for (const decisions of [
      [{ ...valid, verdict: { action: 'BACKLOG' as const, reason: valid.verdict.action === 'PROMOTE' ? valid.verdict.reason : '' } }],
      [{ ...valid, verdict: { action: 'PROMOTE' as const, toPriority: 'P3' as const, reason: valid.verdict.action === 'PROMOTE' ? valid.verdict.reason : '' } }],
      [{ ...valid, verdict: { action: 'PROMOTE' as const, toPriority: 'P0' as const, reason: '伪造原因' } }],
      [{ ...valid, overdueDays: 99 }],
    ]) {
      await expect(applyCarryover({ targetDate: AS_OF, decisions, expectedFingerprint: fingerprint, budgetMinutes: 100 }))
        .resolves.toMatchObject({ ok: false, code: 'CONFLICT' });
    }
    await expect(applyCarryover({ targetDate: AS_OF, decisions: policy.decisions, expectedFingerprint: fingerprint, budgetMinutes: 0 }))
      .resolves.toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'tamper-decision' } })).toMatchObject({ movedCount: 0, status: 'MISSED' });
  });

  it('决策 ID 重复或缺失时拒绝写入', async () => {
    await task('decision-set', { plannedMinutes: 10 });
    const overdue = await loadOverdueTasks(AS_OF);
    const taskInput = overdue.find((item) => item.taskId === 'decision-set');
    expect(taskInput).toBeDefined();
    const policy = carryoverPolicy({ asOfDate: AS_OF, overdue: [taskInput!], budgetMinutes: 100 });
    const fingerprint = carryoverTaskFingerprint([taskInput!]);

    await expect(applyCarryover({
      targetDate: AS_OF,
      decisions: [policy.decisions[0], policy.decisions[0]],
      expectedFingerprint: fingerprint,
    })).resolves.toMatchObject({ ok: false, code: 'CONFLICT' });
    await expect(applyCarryover({
      targetDate: AS_OF,
      decisions: [],
      expectedFingerprint: fingerprint,
    })).resolves.toMatchObject({ ok: false, code: 'CONFLICT' });
    expect((await prisma.planTask.findUniqueOrThrow({ where: { id: 'decision-set' } })).movedCount).toBe(0);
  });

  it('预览绑定已确认基线，基线变化或无基线时拒绝滚存写入', async () => {
    await prisma.studySession.deleteMany();
    await prisma.planTask.deleteMany();
    await task('baseline-carryover', { plannedMinutes: 10 });
    const preview = await previewCarryover(AS_OF, 100);
    const originalBaselineId = preview.baselineReportId;
    expect(originalBaselineId).toBeTruthy();
    const overdue = await loadOverdueTasks(AS_OF);
    const policy = carryoverPolicy({ asOfDate: AS_OF, overdue, budgetMinutes: 100 });
    const input = {
      targetDate: AS_OF,
      decisions: policy.decisions,
      expectedFingerprint: carryoverTaskFingerprint(overdue),
      expectedBaselineReportId: originalBaselineId!,
      budgetMinutes: 100,
    };

    const versionsBefore = await prisma.planVersion.count();
    await prisma.placementReport.update({ where: { id: originalBaselineId! }, data: { status: 'SUPERSEDED' } });
    const replacement = await createDiagnosticBaselineFixture(prisma, { active: true });
    const changed = await applyCarryover(input);
    expect(changed.ok).toBe(false);
    if (!changed.ok) expect(changed.code).toBe('CONFLICT');
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: 'baseline-carryover' } })).toMatchObject({ movedCount: 0, status: 'MISSED' });

    await prisma.placementReport.update({ where: { id: replacement.reportId }, data: { status: 'SUPERSEDED' } });
    try {
      const missing = await applyCarryover({
        targetDate: AS_OF,
        decisions: [],
        expectedFingerprint: carryoverTaskFingerprint([]),
        budgetMinutes: 100,
      });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.code).toBe('PRECONDITION');
      expect(await prisma.planVersion.count()).toBe(versionsBefore);
    } finally {
      await createDiagnosticBaselineFixture(prisma, { active: true });
    }
  });
});
